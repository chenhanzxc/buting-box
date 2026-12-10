'use strict';

// 百宝囊「卸载」：只调用软件自带的官方卸载器（注册表 Uninstall 项），不对绿色软件删文件。
// 卸载后扫描残留（注册表项 / 开始菜单快捷方式 / 安装目录剩余文件），由用户逐条勾选后移到回收站。
// 纯本机操作，不联网、不上传。

const fs = require('fs');
const path = require('path');
const { execFileSync, spawn } = require('child_process');
const { app, shell } = require('electron');
const logger = require('./logger');
const { decodeWinOutput } = require('./win-encoding');

const UNINSTALL_KEYS = [
  'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
  'HKLM\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
  'HKCU\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall'
];

function normalizeKey(s) {
  return String(s || '').toLowerCase().replace(/[\s_\-—_.()（）]/g, '').trim();
}

// 读取全部注册表卸载项，含 UninstallString / QuietUninstallString
function queryEntries() {
  const found = new Map();
  for (const hiveKey of UNINSTALL_KEYS) {
    let out = '';
    try {
      out = decodeWinOutput(execFileSync('reg', ['query', hiveKey, '/s'], {
        encoding: 'buffer', timeout: 15000, windowsHide: true, maxBuffer: 16 * 1024 * 1024
      }));
    } catch (e) {
      continue; // 某些键不存在时 reg 返回非零，属正常
    }
    let cur = null;
    const flush = () => {
      if (cur && cur.name) {
        const fullKey = (cur.key || '').trim();
        const shortKey = fullKey.replace(/^HKEY_\w+\\/i, '');
        found.set(shortKey + '|' + cur.name.toLowerCase(), {
          key: fullKey,
          shortKey,
          name: String(cur.name).slice(0, 120),
          version: (cur.version || '').slice(0, 40),
          publisher: (cur.publisher || '').slice(0, 120),
          location: (cur.location || '').slice(0, 500),
          icon: (cur.icon || '').slice(0, 500),
          uninstallString: (cur.uninstallString || '').slice(0, 1000),
          quietUninstallString: (cur.quietUninstallString || '').slice(0, 1000)
        });
      }
      cur = null;
    };
    for (const line of out.split(/\r?\n/)) {
      if (/^HKEY_/i.test(line)) { flush(); cur = { key: line.trim() }; continue; }
      if (!cur) continue;
      const m = line.match(/^\s+(DisplayName|DisplayVersion|Publisher|InstallLocation|DisplayIcon|UninstallString|QuietUninstallString)\s+REG_\w+\s+(.*)$/i);
      if (!m) continue;
      const prop = m[1].toLowerCase();
      const val = (m[2] || '').trim();
      if (prop === 'displayname') cur.name = val;
      else if (prop === 'displayversion') cur.version = val;
      else if (prop === 'publisher') cur.publisher = val;
      else if (prop === 'installlocation') cur.location = val;
      else if (prop === 'displayicon') cur.icon = val;
      else if (prop === 'uninstallstring') cur.uninstallString = val;
      else if (prop === 'quietuninstallstring') cur.quietUninstallString = val;
    }
    flush();
  }
  return [...found.values()];
}

// 注册表查不到时，在安装目录里找软件自带的卸载器（绿色软件或安全策略拦截 reg.exe 时兜底）
function findLocalInstaller(tool) {
  const toolPath = String((tool && tool.path) || '').trim();
  if (!toolPath || /^https?:\/\//i.test(toolPath)) return null;
  const dir = path.dirname(toolPath);
  if (!dir || !fs.existsSync(dir)) return null;
  let names = [];
  try { names = fs.readdirSync(dir); } catch (e) { return null; }
  const preferred = ['uninstall.exe', 'uninst.exe', 'uninstaller.exe', 'unins000.exe', 'unins001.exe'];
  let hit = null;
  for (const want of preferred) {
    hit = names.find((n) => n.toLowerCase() === want);
    if (hit) break;
  }
  if (!hit) hit = names.find((n) => /^(uninstall|uninst|unins\d*)\.exe$/i.test(n));
  if (!hit) return null;
  const exe = path.join(dir, hit);
  try { if (!fs.statSync(exe).isFile()) return null; } catch (e) { return null; }
  return {
    name: String((tool && tool.name) || path.basename(dir)),
    location: dir,
    uninstallString: '"' + exe + '"',
    quietUninstallString: '',
    viaFile: true
  };
}

// 按工具名称 / 路径匹配官方卸载器
function findInstaller(tool) {
  const entries = queryEntries();
  const nameKey = normalizeKey(tool && tool.name);
  const toolPath = String((tool && tool.path) || '');
  const toolDir = toolPath ? path.dirname(toolPath).toLowerCase() : '';
  let best = null;
  for (const e of entries) {
    if (!e.uninstallString) continue;
    let score = 0;
    if (nameKey && normalizeKey(e.name) === nameKey) score += 100;
    else if (nameKey && normalizeKey(e.name).includes(nameKey)) score += 50;
    const loc = (e.location || '').replace(/"/g, '').toLowerCase().replace(/[\\/]+$/, '');
    if (toolDir && loc && (toolDir === loc || toolDir.startsWith(loc + '\\'))) score += 40;
    const iconPath = (e.icon || '').replace(/"/g, '').replace(/,\d+$/, '').toLowerCase();
    if (toolPath && iconPath && path.dirname(iconPath) === toolDir) score += 20;
    if (score > (best ? best.score : 0)) best = { ...e, score };
  }
  // 注册表项存在但卸载器文件已不在原路径时，也走目录兜底
  if (best && best.score >= 40) {
    const cmd = parseCommand(best.quietUninstallString || best.uninstallString);
    const exe = cmd && cmd.exe ? cmd.exe : '';
    const looksLikePath = /[\\/]/.test(exe) || /^[A-Za-z]:/.test(exe);
    if (looksLikePath && !fs.existsSync(exe)) best = null;
  }
  if (!best || best.score < 40) {
    const local = findLocalInstaller(tool);
    if (local) return { ok: true, entry: local };
    return { ok: false, reason: '未找到这个软件的官方卸载器（可能是绿色软件或未写入卸载信息）' };
  }
  const { score, ...entry } = best;
  return { ok: true, entry };
}

// 把命令行拆成 exe + args（兼容带引号的路径）
function parseCommand(cmd) {
  const s = String(cmd || '').trim();
  if (!s) return null;
  if (s.startsWith('"')) {
    const end = s.indexOf('"', 1);
    if (end > 1) return { exe: s.slice(1, end), args: s.slice(end + 1).trim().split(/\s+/).filter(Boolean) };
  }
  const parts = s.split(/\s+/).filter(Boolean);
  return { exe: parts[0], args: parts.slice(1) };
}

// 调用官方卸载器（异步分离进程，不阻塞客户端）；返回是否成功启动
function runUninstall(entry) {
  const cmd = entry && (entry.quietUninstallString || entry.uninstallString);
  const parsed = parseCommand(cmd);
  if (!parsed) return { ok: false, reason: '卸载命令为空' };
  try {
    const child = spawn(parsed.exe, parsed.args, { detached: true, stdio: 'ignore', windowsHide: false });
    child.on('error', (err) => logger.warn('[卸载] 启动卸载器失败:', err.message));
    child.unref();
    return { ok: true, via: entry.quietUninstallString ? 'quiet' : 'normal' };
  } catch (e) {
    return { ok: false, reason: e.message };
  }
}

// 卸载器启动后持续观察主程序文件：连续两次不存在即认为卸载完成（避免卸载中途短暂消失误判）
function monitorUninstalled(tool, onDone) {
  const target = String((tool && tool.path) || '').trim();
  if (!target || /^https?:\/\//i.test(target) || !fs.existsSync(target)) return () => {};
  let missing = 0;
  let ticks = 0;
  const timer = setInterval(() => {
    ticks++;
    try {
      missing = fs.existsSync(target) ? 0 : missing + 1;
      if (missing >= 2) {
        clearInterval(timer);
        onDone();
      } else if (ticks >= 60) { // 最多观察 2 分钟
        clearInterval(timer);
      }
    } catch (e) { clearInterval(timer); }
  }, 2000);
  return () => clearInterval(timer);
}

function startMenuRoots() {
  const roots = [];
  if (process.env.APPDATA) roots.push(path.join(process.env.APPDATA, 'Microsoft', 'Windows', 'Start Menu', 'Programs'));
  if (process.env.PROGRAMDATA) roots.push(path.join(process.env.PROGRAMDATA, 'Microsoft', 'Windows', 'Start Menu', 'Programs'));
  return roots.filter((r) => fs.existsSync(r));
}

// 扫描卸载后残留；只读，不删任何东西
function scanResidue(tool, entry) {
  const items = [];
  const nameKey = normalizeKey(tool && tool.name);
  const entryKey = normalizeKey(entry && entry.name);

  // 1) 注册表卸载项是否还在
  if (entry && entry.key) {
    const key = entry.key;
    let present = false;
    try {
      execFileSync('reg', ['query', key], { encoding: 'utf8', timeout: 8000, windowsHide: true });
      present = true;
    } catch (e) { present = false; }
    if (present) items.push({
      id: 'reg:' + key,
      kind: 'registry',
      path: key,
      desc: '卸载信息残留（注册表）',
      selected: true
    });
  }

  // 2) 开始菜单快捷方式
  for (const root of startMenuRoots()) {
    const walk = (dir, depth) => {
      if (depth > 3) return;
      let ents = [];
      try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
      for (const ent of ents) {
        const full = path.join(dir, ent.name);
        if (ent.isDirectory()) { walk(full, depth + 1); continue; }
        if (!/\.lnk$/i.test(ent.name)) continue;
        const lnkKey = normalizeKey(ent.name.replace(/\.lnk$/i, ''));
        if (lnkKey && (lnkKey === nameKey || lnkKey === entryKey || (entryKey && lnkKey.includes(entryKey)))) {
          items.push({
            id: 'lnk:' + full,
            kind: 'file',
            path: full,
            desc: '开始菜单快捷方式残留',
            selected: true
          });
        }
      }
    };
    walk(root, 0);
  }

  // 3) 安装目录剩余文件（只列顶层，避免误把整个用户目录当成残留）
  const dirs = [];
  const loc = String((entry && entry.location) || '').replace(/"/g, '').trim();
  if (loc) dirs.push(loc);
  const toolPath = String((tool && tool.path) || '').trim();
  if (toolPath && !/^https?:\/\//i.test(toolPath)) {
    const dir = path.dirname(toolPath);
    if (dir && dirs.every((d) => d.toLowerCase() !== dir.toLowerCase())) dirs.push(dir);
  }
  for (const dir of dirs) {
    if (!dir || !fs.existsSync(dir)) continue;
    try {
      const st = fs.statSync(dir);
      if (!st.isDirectory()) {
        items.push({ id: 'file:' + dir, kind: 'file', path: dir, desc: '安装目录剩余文件', selected: true });
        continue;
      }
      // 只列仍存在的顶层条目，且排除用户个人目录本身（防止误清理 Desktop/Documents 等根目录）
      const base = path.basename(dir).toLowerCase();
      if (['desktop', 'downloads', 'documents', 'pictures', 'music', 'videos', 'users', 'windows', 'programdata'].includes(base)) continue;
      for (const name of fs.readdirSync(dir)) {
        const full = path.join(dir, name);
        items.push({
          id: 'file:' + full,
          kind: fs.statSync(full).isDirectory() ? 'folder' : 'file',
          path: full,
          desc: '安装目录残留',
          selected: true
        });
      }
    } catch (e) { /* 目录不可读时跳过 */ }
  }

  // 去重
  const seen = new Set();
  return items.filter((it) => {
    const k = it.kind + '|' + it.path.toLowerCase();
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

// 清理用户勾选的残留：文件/快捷方式移到回收站；注册表项仅在明确勾选时删除
async function cleanResidue(items) {
  const result = { ok: true, recycled: [], registryRemoved: [], failed: [] };
  if (!Array.isArray(items) || !items.length) return result;
  // Windows 回收站 API；失败时保留文件并记入 failed，绝不永久删除
  for (const it of items) {
    if (!it || !it.selected) continue;
    const p = String(it.path || '').trim();
    if (!p) continue;
    if (it.kind === 'registry') {
      if (!/^HKEY_(LOCAL_MACHINE|CURRENT_USER|USERS)\\/i.test(p)) {
        result.failed.push({ path: p, reason: '注册表路径不合法' });
        continue;
      }
      try {
        execFileSync('reg', ['delete', p, '/f'], { encoding: 'utf8', timeout: 8000, windowsHide: true });
        result.registryRemoved.push(p);
      } catch (e) {
        result.failed.push({ path: p, reason: e.message });
      }
      continue;
    }
    if (!fs.existsSync(p)) { result.failed.push({ path: p, reason: '路径已不存在' }); continue; }
    try {
      await shell.trashItem(p);
      result.recycled.push(p);
    } catch (e) {
      result.failed.push({ path: p, reason: e.message });
    }
  }
  return result;
}

module.exports = { findInstaller, runUninstall, monitorUninstalled, scanResidue, cleanResidue, normalizeKey, queryEntries };
