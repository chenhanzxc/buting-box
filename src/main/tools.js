'use strict';

// 工具清单：纯本地存储，不联网、不上传。
// 数据文件放在 userData/tools.json，与设置文件同目录，卸载客户端时随用户数据一起清除。

const fs = require('fs');
const path = require('path');
const { app, dialog, shell, nativeImage } = require('electron');
const { spawn, spawnSync, execFileSync } = require('child_process');
const logger = require('./logger');
const store = require('./store');
const { decodeWinOutput } = require('./win-encoding');

// 添加工具时从系统盘根目录（此电脑）开始，避免默认落到 Downloads
function systemRootDefault() {
  return (process.env.SystemDrive || 'C:') + '\\';
}

// 备份对话框默认目录：优先设置页指定的目录，其次上次用过的目录，都没有则不指定
function backupDefaultPath(fileName) {
  const s = store.load();
  const dir = String(s.backupDir || '').trim() || String(s.lastBackupDir || '').trim();
  if (!dir) return fileName || '';
  try {
    if (!fs.existsSync(dir)) return fileName || '';
    return fileName ? path.join(dir, fileName) : dir;
  } catch (e) { return fileName || ''; }
}

function rememberBackupDir(filePath) {
  try {
    const dir = path.dirname(filePath);
    const s = store.load();
    if (String(s.lastBackupDir || '') === dir) return;
    store.save({ ...s, lastBackupDir: dir });
  } catch (e) { /* 记住目录失败不影响导入导出 */ }
}

const MAX_FILE_SIZE = 20 * 1024 * 1024;
const MAX_ITEMS = 1000;
const MAX_ICON_LENGTH = 200 * 1024;

function getFile() {
  return path.join(app.getPath('userData'), 'tools.json');
}

function newId() {
  return 't_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
}

function normalize(item) {
  if (!item || typeof item !== 'object') return null;
  const name = String(item.name || '').trim();
  if (!name) return null;
  return {
    id: typeof item.id === 'string' && item.id ? item.id : newId(),
    name: name.slice(0, 120),
    category: String(item.category || '').trim().slice(0, 60),
    purpose: String(item.purpose || '').trim().slice(0, 2000),
    path: String(item.path || '').trim().slice(0, 1000),
    tags: Array.isArray(item.tags)
      ? item.tags.map((t) => String(t).trim().slice(0, 30)).filter(Boolean).slice(0, 12)
      : [],
    note: String(item.note || '').trim().slice(0, 500),
    icon: typeof item.icon === 'string' && item.icon.startsWith('data:image/') && item.icon.length <= MAX_ICON_LENGTH
      ? item.icon
      : '',
    addedAt: Number(item.addedAt) || Date.now(),
    usedAt: Number(item.usedAt) || 0,
    uses: Math.max(0, Number(item.uses) || 0),
    uninstalled: item.uninstalled === true,
    uninstalledAt: Number(item.uninstalledAt) || 0,
    // 卸载后扫描到的残留清单（软件管家式：有残留才保留记录，清完自动移除）
    residue: Array.isArray(item.residue)
      ? item.residue.slice(0, 100).map((r) => ({
          id: String(r && r.id || '').slice(0, 300),
          kind: ['registry', 'file', 'folder'].includes(r && r.kind) ? r.kind : 'file',
          path: String(r && r.path || '').slice(0, 500),
          desc: String(r && r.desc || '').slice(0, 120),
          selected: r && r.selected !== false
        })).filter((r) => r.path)
      : []
  };
}

function list() {
  try {
    const stat = fs.statSync(getFile());
    if (stat.size > MAX_FILE_SIZE) {
      logger.warn('[工具清单] 数据文件异常过大，已忽略');
      return [];
    }
    const raw = JSON.parse(fs.readFileSync(getFile(), 'utf8'));
    const arr = Array.isArray(raw) ? raw : (raw && Array.isArray(raw.items) ? raw.items : []);
    return arr.map(normalize).filter(Boolean);
  } catch (e) {
    if (e.code !== 'ENOENT') logger.warn('[工具清单] 读取失败', e.message);
    return [];
  }
}

function saveAll(items) {
  if (!Array.isArray(items)) return { ok: false, error: '数据格式错误' };
  if (items.length > MAX_ITEMS) return { ok: false, error: `最多保存 ${MAX_ITEMS} 条` };
  const clean = items.map(normalize).filter(Boolean);
  try {
    const file = getFile();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, items: clean }, null, 2), 'utf8');
    fs.renameSync(tmp, file); // 原子替换，避免写入中途断电损坏数据
    logger.info('[工具清单] 已保存', clean.length + ' 条');
    return { ok: true, items: clean };
  } catch (e) {
    logger.error('[工具清单] 保存失败', e.message);
    return { ok: false, error: e.message };
  }
}

function nameFromPath(p) {
  const base = path.basename(p);
  return base.replace(/\.[^.]+$/, '') || base;
}

function lnkTarget(p) {
  if (!/\.lnk$/i.test(p)) return '';
  try {
    const script = `$s = New-Object -ComObject WScript.Shell; $s.CreateShortcut('${p.replace(/'/g, "''")}').TargetPath`;
    const out = decodeWinOutput(execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      encoding: 'buffer', timeout: 2000, windowsHide: true
    })).trim();
    return out && fs.existsSync(out) ? out : '';
  } catch (e) {
    return '';
  }
}

async function iconForPath(p, target) {
  const candidates = [p, target].filter(Boolean);
  // Electron 45 的 createThumbnailFromPath 返回 Promise，且部分环境会抛错；失败就回退。
  for (const file of candidates) {
    try {
      const image = await nativeImage.createThumbnailFromPath(file, { width: 48, height: 48 });
      if (image && typeof image.isEmpty === 'function' && !image.isEmpty()) return image.toDataURL();
    } catch (e) { /* 换下一个候选 */ }
  }
  for (const file of candidates) {
    try {
      const image = await app.getFileIcon(file, { size: 'large' });
      if (image && typeof image.isEmpty === 'function' && !image.isEmpty()) return image.toDataURL();
    } catch (e) { /* 换下一个候选 */ }
  }
  return '';
}

async function pickFile(kind) {
  try {
    // Windows 下 openFile + openDirectory 同时存在会让对话框退化成纯文件夹选择，
    // 导致 exe 全部隐藏。必须拆成两个独立对话框：选程序文件用 openFile，选文件夹用 openDirectory。
    const isDir = kind === 'directory';
    const r = await dialog.showOpenDialog({
      title: isDir ? '选择工具文件夹' : '选择工具程序或快捷方式',
      defaultPath: systemRootDefault(),
      properties: isDir ? ['openDirectory'] : ['openFile'],
      // 仅文件模式加过滤器：优先显示可执行程序与快捷方式，另有「所有文件」兜底。
      // 文件夹模式不能带 filters，否则 Windows 会隐藏部分目录。
      filters: isDir ? [] : [
        { name: '程序与快捷方式', extensions: ['exe', 'lnk', 'bat', 'cmd', 'com', 'msi', 'app'] },
        { name: '所有文件', extensions: ['*'] }
      ]
    });
    if (r.canceled || !r.filePaths || !r.filePaths.length) return { ok: false, canceled: true };
    const picked = r.filePaths[0];
    const target = isDir ? '' : lnkTarget(picked);
    const icon = await iconForPath(picked, target);
    return { ok: true, path: picked, name: nameFromPath(picked), icon, targetPath: target, isDirectory: isDir };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

// 程序类条目固定以管理员身份启动（exe / lnk / bat / cmd 等）。
// UAC 弹窗由用户确认；取消提权时不静默降级为普通权限。
function runAsAdmin(p) {
  const quoted = `'${String(p).replace(/'/g, "''")}'`;
  const script = `Start-Process -FilePath ${quoted} -Verb RunAs`;
  try {
    const r = spawnSync('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script
    ], { windowsHide: true, timeout: 15000, encoding: 'buffer' });
    if (r.status !== 0) {
      const msg = decodeWinOutput(r.stderr || r.stdout || '').trim() || `退出码 ${r.status}`;
      return { ok: false, reason: `提权启动失败：${msg}` };
    }
    return { ok: true, via: 'runas' };
  } catch (e) {
    return { ok: false, reason: `提权启动失败：${e.message}` };
  }
}

async function open(target) {
  const p = typeof target === 'string' ? target.trim() : '';
  if (!p) return { ok: false, reason: '这条工具没有填写路径或网址' };

  if (/^https?:\/\//i.test(p)) {
    try {
      await shell.openExternal(p);
      return { ok: true, via: 'url' };
    } catch (e) {
      return { ok: false, reason: e.message };
    }
  }

  if (!fs.existsSync(p)) return { ok: false, reason: '找不到这个路径，请检查是否填写了完整路径' };

  if (fs.statSync(p).isDirectory()) {
    // 文件夹用资源管理器打开，管理员权限没有意义
    try {
      const err = await shell.openPath(p);
      if (!err) return { ok: true, via: 'shell' };
    } catch (e) { /* 继续尝试兜底 */ }
    try {
      const child = spawn('explorer.exe', [p], { detached: true, stdio: 'ignore', windowsHide: false });
      child.on('error', () => {});
      child.unref();
      return { ok: true, via: 'spawn' };
    } catch (e) {
      return { ok: false, reason: e.message };
    }
  }

  return runAsAdmin(p);
}

async function exportFile(items) {
  try {
    const r = await dialog.showSaveDialog({
      title: '导出工具清单备份',
      defaultPath: backupDefaultPath('工具清单.json'),
      filters: [{ name: 'JSON 文件', extensions: ['json'] }]
    });
    if (r.canceled || !r.filePath) return { ok: false, canceled: true };
    rememberBackupDir(r.filePath);
    fs.writeFileSync(r.filePath, JSON.stringify({
      version: 1,
      exportedAt: new Date().toISOString(),
      items: Array.isArray(items) ? items : []
    }, null, 2), 'utf8');
    return { ok: true, file: r.filePath };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

// 每 7 天自动把工具清单导出到客户端安装目录，覆盖 工具清单.json。
// 只在启动和白天定时检查时调用；时间写进设置，重启不会重置计时。
function autoExportIfDue() {
  const SEVEN_DAYS = 7 * 24 * 60 * 60 * 1000;
  try {
    const settings = store.load();
    const last = Date.parse(settings.lastToolExportAt || '');
    const now = Date.now();
    if (Number.isFinite(last) && now - last < SEVEN_DAYS) return { ok: true, skipped: true };
    // 客户端装在「不停、百宝箱」子目录时，工具清单放在父目录（和用户文档同级），
    // 避免安装器卸载子目录时碰到用户放在父目录里的文档。
    const appDir = path.dirname(process.execPath);
    const dir = path.basename(appDir) === '不停、百宝箱' ? path.dirname(appDir) : appDir;
    const file = path.join(dir, '工具清单.json');
    const exportedAt = new Date().toISOString();
    fs.writeFileSync(file, JSON.stringify({
      version: 1,
      exportedAt,
      items: list()
    }, null, 2), 'utf8');
    const saved = store.save({ ...settings, lastToolExportAt: exportedAt });
    if (!saved.ok) logger.warn('[百宝囊] 记录自动导出时间失败', saved.error);
    logger.info('[百宝囊] 已自动导出工具清单：' + file);
    return { ok: true, skipped: false, file };
  } catch (e) {
    logger.warn('[百宝囊] 自动导出失败', e.message);
    return { ok: false, error: e.message };
  }
}

async function importFile() {
  try {
    const r = await dialog.showOpenDialog({
      title: '导入工具清单备份',
      defaultPath: backupDefaultPath(''),
      properties: ['openFile'],
      filters: [{ name: 'JSON 文件', extensions: ['json'] }]
    });
    if (r.canceled || !r.filePaths || !r.filePaths.length) return { ok: false, canceled: true };
    const file = r.filePaths[0];
    rememberBackupDir(file);
    const stat = fs.statSync(file);
    if (stat.size > MAX_FILE_SIZE) return { ok: false, error: '备份文件过大' };
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    const arr = Array.isArray(raw) ? raw : (raw && Array.isArray(raw.items) ? raw.items : []);
    const items = arr.map(normalize).filter(Boolean);
    return { ok: true, items };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

module.exports = { list, saveAll, pickFile, open, exportFile, autoExportIfDue, importFile, lnkTarget, nameFromPath };
