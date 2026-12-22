'use strict';

// 新安装软件检测：扫描 Windows 注册表卸载项 + 开始菜单快捷方式，
// 与本地快照对比发现新增软件。纯本机读取，不联网、不上传。
// 用于「百宝囊」在安装软件后提示/自动收录。

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { app, nativeImage } = require('electron');
const logger = require('./logger');
const tools = require('./tools');
const { decodeWinOutput } = require('./win-encoding');
const { atomicWriteJson, readJsonSafe } = require('./json-store');

const UNINSTALL_KEYS = [
  'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
  'HKLM\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
  'HKCU\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall'
];

function snapshotFile() {
  return path.join(app.getPath('userData'), 'software-snapshot.json');
}

// 旧版本把 GBK 软件名当 UTF-8 读，快照里留下了含 U+FFFD 的乱码名。
// 解码修正后正确中文名跟这些乱码对不上，会把已装软件全误报成"新装"。
function isGarbled(s) {
  return String(s || '').includes('\uFFFD');
}

// 一次性迁移：清掉旧版本按 UTF-8 误读留下的 GBK 乱码软件名。纳入 version 钩子后只跑一次。
function migrateSnapshot(raw) {
  const names = Array.isArray(raw.names) ? raw.names : [];
  const ignored = Array.isArray(raw.ignored) ? raw.ignored : [];
  raw.names = names.filter((n) => !isGarbled(n));
  raw.ignored = ignored.filter((n) => !isGarbled(n));
  return raw;
}

function readSnapshot() {
  const raw = readJsonSafe(snapshotFile(), { names: [], ignored: [], initialized: false }, {
    version: 1,
    label: '[新装软件]',
    migrate: migrateSnapshot
  });
  const names = Array.isArray(raw.names) ? raw.names : [];
  const ignored = Array.isArray(raw.ignored) ? raw.ignored : [];
  const cleanNames = names.filter((n) => !isGarbled(n));
  const cleanIgnored = ignored.filter((n) => !isGarbled(n));
  const snap = { names: cleanNames, ignored: cleanIgnored, initialized: !!raw.initialized };
  // 兜底：发现乱码仍即时写回（version 迁移之外再防一层，避免旧数据绕过钩子）
  if (cleanNames.length !== names.length || cleanIgnored.length !== ignored.length) {
    writeSnapshot(snap);
  }
  return snap;
}

function writeSnapshot(snap) {
  return atomicWriteJson(snapshotFile(), {
    initialized: !!snap.initialized,
    updatedAt: Date.now(),
    names: snap.names,
    ignored: Array.isArray(snap.ignored) ? snap.ignored : [],
    version: 1
  });
}

// 用 reg query 读取注册表卸载项。返回 { key, name, version, icon, location, publisher }
function scanRegistry() {
  const found = new Map();
  for (const hiveKey of UNINSTALL_KEYS) {
    let out = '';
    try {
      out = decodeWinOutput(execFileSync('reg', ['query', hiveKey, '/s'], {
        encoding: 'buffer', timeout: 15000, windowsHide: true, maxBuffer: 16 * 1024 * 1024
      }));
    } catch (e) {
      // reg query 在某些键不存在时返回非零，属正常情况
      continue;
    }
    let cur = null;
    const flush = () => {
      if (cur && cur.name) {
        const key = (cur.key || '').replace(/^HKEY_\w+\\/i, '');
        found.set(key + '|' + cur.name.toLowerCase(), {
          key,
          name: String(cur.name).slice(0, 120),
          version: (cur.version || '').slice(0, 40),
          icon: (cur.icon || '').slice(0, 500),
          location: (cur.location || '').slice(0, 500),
          publisher: (cur.publisher || '').slice(0, 120),
          source: 'registry'
        });
      }
      cur = null;
    };
    for (const line of out.split(/\r?\n/)) {
      if (/^HKEY_/i.test(line)) { flush(); cur = { key: line.trim() }; continue; }
      if (!cur) continue;
      const m = line.match(/^\s+(DisplayName|DisplayVersion|DisplayIcon|InstallLocation|Publisher)\s+REG_\w+\s+(.*)$/i);
      if (!m) continue;
      const prop = m[1].toLowerCase();
      let val = (m[2] || '').trim();
      if (prop === 'displayname') cur.name = val;
      else if (prop === 'displayversion') cur.version = val;
      else if (prop === 'displayicon') cur.icon = val;
      else if (prop === 'installlocation') cur.location = val;
      else if (prop === 'publisher') cur.publisher = val;
    }
    flush();
  }
  return [...found.values()];
}

// 扫描开始菜单快捷方式，补充绿色软件/未写卸载项的程序
function scanStartMenu() {
  const roots = [];
  if (process.env.APPDATA) roots.push(path.join(process.env.APPDATA, 'Microsoft', 'Windows', 'Start Menu', 'Programs'));
  if (process.env.PROGRAMDATA) roots.push(path.join(process.env.PROGRAMDATA, 'Microsoft', 'Windows', 'Start Menu', 'Programs'));
  const found = [];
  const walk = (dir, depth) => {
    if (depth > 3) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) { walk(full, depth + 1); continue; }
      if (!/\.lnk$/i.test(ent.name)) continue;
      const name = ent.name.replace(/\.lnk$/i, '').trim();
      // 过滤卸载入口和系统项，避免把「卸载 原神」「回收站」当成新软件
      if (/^(卸载|uninstall|remove|回收站|控制面板|此电脑|计算机|网络|打印机|windows 系统工具)/i.test(name)) continue;
      found.push({
        key: 'lnk|' + path.relative(roots[0] || '', full).toLowerCase(),
        name,
        icon: full,
        location: '',
        version: '',
        publisher: '',
        source: 'startmenu'
      });
    }
  };
  roots.forEach((r) => walk(r, 0));
  return found;
}

// 返回 { ok, software, firstRun, isNew: [...] }
function detect() {
  let all = [];
  try { all = all.concat(scanRegistry()); } catch (e) { logger.warn('[新装软件] 注册表扫描失败:', e.message); }
  try { all = all.concat(scanStartMenu()); } catch (e) { logger.warn('[新装软件] 开始菜单扫描失败:', e.message); }
  // 去重（同名只保留一条，优先注册表）
  const seen = new Set();
  const uniq = [];
  for (const s of all) {
    const n = s.name.toLowerCase().replace(/\s+/g, '');
    if (!n || seen.has(n)) continue;
    seen.add(n);
    uniq.push(s);
  }

  const snap = readSnapshot();
  const key = (s) => normalizeKey(s);
  // 已知软件 = 历史快照 ∪ 用户忽略列表。二者都只增不减，
  // 避免某一轮扫描漏掉（reg 超时/开始菜单变动）导致下轮被误判成"新装"反复提示。
  const known = new Set([...snap.names, ...snap.ignored].map(key));
  const isNew = uniq.filter((s) => {
    const k = key(s.name);
    return k && !known.has(k);
  });

  // 累积式更新：把本轮扫到的名字并入历史，绝不删除。
  // 这样只有「安装百宝箱之后真正新装、且从未出现/被忽略过」的软件才会被提示。
  const merged = [...new Set([...snap.names.map(key), ...uniq.map((s) => key(s.name))].filter(Boolean))];
  writeSnapshot({ initialized: true, names: merged, ignored: snap.ignored });

  return { ok: true, software: uniq, isNew: snap.initialized ? isNew : [], firstRun: !snap.initialized };
}

// 用户忽略某软件：写入忽略列表，之后永不提示（即使以后某轮从快照里消失）
function ignore(names) {
  const snap = readSnapshot();
  const key = (s) => normalizeKey(s);
  const merged = [...new Set([...snap.ignored.map(key), ...(names || []).map(key)].filter(Boolean))];
  writeSnapshot({ initialized: true, names: snap.names, ignored: merged });
  return { ok: true, count: merged.length };
}

function normalizeKey(name) {
  const k = String(name || '').toLowerCase().replace(/\s+/g, '');
  // 乱码名不参与对比，避免旧快照垃圾造成误报
  return isGarbled(k) ? '' : k;
}

// 推断软件所在文件夹：优先 InstallLocation，其次 DisplayIcon/快捷方式目标的目录。
// 仅对用户点击的单个软件调用，解析 lnk 的 PowerShell 开销可接受。
function folderOf(s) {
  if (!s) return { ok: false, reason: '无软件信息' };
  let info = s;
  if (s.source === 'startmenu' && /\.lnk$/i.test(s.icon || '')) {
    const target = tools.lnkTarget(s.icon);
    if (target) info = { ...s, icon: target, location: target, exe: target };
  }
  // InstallLocation 通常是安装根目录，优先用
  const loc = String(info.location || '').trim().replace(/^"|"$/g, '');
  if (loc && fs.existsSync(loc)) {
    try {
      if (fs.statSync(loc).isDirectory()) return { ok: true, folder: loc };
    } catch (e) { /* 继续尝试图标路径 */ }
  }
  const icon = String(info.icon || '').trim().replace(/,[-\d]+$/, '').replace(/^"|"$/g, '');
  if (icon && fs.existsSync(icon)) {
    const dir = path.dirname(icon);
    if (fs.existsSync(dir)) return { ok: true, folder: dir };
  }
  return { ok: false, reason: '找不到该软件的安装目录' };
}

// 从检测结果推断启动路径与图标：DisplayIcon 去掉 ,0 序号；否则用 InstallLocation
function resolvePaths(s) {
  let exe = '';
  let iconPath = '';
  const icon = String(s.icon || '').trim();
  if (icon) {
    const clean = icon.replace(/,[-\d]+$/, '').replace(/^"|"$/g, '').trim();
    if (fs.existsSync(clean)) {
      iconPath = clean;
      if (/\.exe$/i.test(clean)) exe = clean;
    }
  }
  const loc = String(s.location || '').trim().replace(/^"|"$/g, '');
  if (!exe && loc && fs.existsSync(loc)) exe = loc;
  return { exe, iconPath };
}

// 生成百宝囊工具条目（异步取图标）
async function toTool(s) {
  let info = s;
  // 开始菜单项只在真正要加入时解析一次快捷方式，避免每轮扫描起大量 PowerShell
  if (s.source === 'startmenu' && /\.lnk$/i.test(s.icon || '')) {
    const target = tools.lnkTarget(s.icon);
    if (target) info = { ...s, icon: target, location: target, exe: target };
  }
  const { exe, iconPath } = resolvePaths(info);
  let icon = '';
  const candidates = [iconPath, exe, info.exe].filter(Boolean);
  for (const file of candidates) {
    try {
      const image = await nativeImage.createThumbnailFromPath(file, { width: 48, height: 48 });
      if (image && typeof image.isEmpty === 'function' && !image.isEmpty()) { icon = image.toDataURL(); break; }
    } catch (e) { /* 换下一个 */ }
  }
  if (!icon) {
    for (const file of candidates) {
      try {
        const image = await app.getFileIcon(file, { size: 'large' });
        if (image && typeof image.isEmpty === 'function' && !image.isEmpty()) { icon = image.toDataURL(); break; }
      } catch (e) { /* 换下一个 */ }
    }
  }
  return {
    id: 't_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7),
    name: s.name,
    category: '自动收录',
    purpose: '检测到新安装的软件，自动收录。请补充具体用途。',
    path: exe || info.exe || s.icon || '',
    tags: ['新装软件'],
    note: s.version ? `版本 ${s.version}${s.publisher ? ' · ' + s.publisher : ''}` : '',
    icon,
    addedAt: Date.now(),
    usedAt: 0,
    uses: 0
  };
}

module.exports = { detect, toTool, folderOf, readSnapshot, writeSnapshot, ignore, normalizeKey };
