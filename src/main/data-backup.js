'use strict';

// 本地数据备份 / 恢复 / 排查包导出。
// 用 Node 内置 zlib 手写 ZIP（deflate），不引入第三方依赖；文件名按 UTF-8 写入并设置 flag bit 11，
// 中文路径在 Windows 资源管理器里解压不会乱码（遵循 win-encoding.js 的统一编码约定，避免 UTF-8/GBK 混用）。

const fs = require('fs');
const path = require('path');
const os = require('os');
const zlib = require('zlib');
const { app, dialog, shell } = require('electron');
const logger = require('./logger');
const store = require('./store');

const BACKUP_VERSION = 1;
const MIN_FILE_SIZE = 1;

// 备份包含的用户数据文件（相对 userData 根目录）
const DATA_FILES = [
  'settings.json',
  'tools.json',
  'clipboard-data.json',
  'notifications.json',
  'software-snapshot.json',
  'env-guide.json'
];
// 登录态 / 剪贴板图片目录（整个目录递归打包；恢复时按相对路径写回）
const DATA_DIRS = ['qzone-profile', 'clipboard-images'];
// logs 里需要一起带上的用户数据（发说说当天标记 + 配图去重记录；日志本体不进普通备份）
const LOG_USER_DATA = /^(sent-.*\.marker|qzone_image_history\.json)$/;

function userDataDir() {
  return app.getPath('userData');
}

// 当前生效的备份目录（设置值 → 上次目录 → 系统文档目录），供设置页输入框占位提示使用。
// 只返回目录本身，不拼接文件名；渲染层只读展示，不写回 value，保留「留空回退」逻辑。
function effectiveBackupDir() {
  try {
    const s = store.load();
    return String(s.backupDir || '').trim() || String(s.lastBackupDir || '').trim() || app.getPath('documents');
  } catch (e) {
    return app.getPath('documents');
  }
}

function backupDefaultPath(prefix) {
  return path.join(effectiveBackupDir(), prefix);
}

function rememberBackupDir(file) {
  try {
    const dir = path.dirname(file);
    const s = store.load();
    if (s.backupDir === dir) return;
    store.save({ ...s, lastBackupDir: dir });
  } catch (e) { /* 记住目录失败不影响备份本身 */ }
}

// ---------- ZIP 写入 ----------
function crc32(buf) {
  let table = crc32.table;
  if (!table) {
    table = crc32.table = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
      table[n] = c >>> 0;
    }
  }
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = table[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function dosDateTime(d) {
  const year = Math.max(1980, d.getFullYear());
  const time = (d.getHours() << 11) | (d.getMinutes() << 5) | (Math.floor(d.getSeconds() / 2));
  const date = ((year - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
  return { time, date };
}

// entries: [{ name, data:Buffer }]，name 用 '/' 分隔，UTF-8
function writeZip(entries) {
  const locals = [];
  const centrals = [];
  const now = dosDateTime(new Date());
  let offset = 0;
  for (const e of entries) {
    const nameBuf = Buffer.from(e.name, 'utf8');
    const raw = Buffer.isBuffer(e.data) ? e.data : Buffer.from(e.data || '');
    const comp = zlib.deflateRawSync(raw, { level: 6 });
    const crc = crc32(raw);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);       // version needed
    local.writeUInt16LE(0x0800, 6);   // UTF-8 flag
    local.writeUInt16LE(8, 8);        // deflate
    local.writeUInt16LE(now.time, 10);
    local.writeUInt16LE(now.date, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(comp.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, nameBuf, comp);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);     // version made by
    central.writeUInt16LE(20, 6);     // version needed
    central.writeUInt16LE(0x0800, 8); // UTF-8 flag
    central.writeUInt16LE(8, 10);
    central.writeUInt16LE(now.time, 12);
    central.writeUInt16LE(now.date, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(comp.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuf);

    offset += local.length + nameBuf.length + comp.length;
  }
  const centralSize = centrals.reduce((n, b) => n + b.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...locals, ...centrals, eocd]);
}

// ---------- ZIP 读取 ----------
function readZip(buf) {
  // 找 EOCD（从末尾往前，最大注释 64KB）
  let eocd = -1;
  const min = Math.max(0, buf.length - 22 - 65535);
  for (let i = buf.length - 22; i >= min; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('不是有效的 zip 文件');
  const count = buf.readUInt16LE(eocd + 10);
  let pos = buf.readUInt32LE(eocd + 16);
  const out = [];
  for (let i = 0; i < count; i++) {
    if (buf.readUInt32LE(pos) !== 0x02014b50) throw new Error('zip 目录损坏');
    const method = buf.readUInt16LE(pos + 10);
    const compSize = buf.readUInt32LE(pos + 20);
    const rawSize = buf.readUInt32LE(pos + 24);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const localOff = buf.readUInt32LE(pos + 42);
    const name = buf.toString('utf8', pos + 46, pos + 46 + nameLen);
    if (buf.readUInt32LE(localOff) !== 0x04034b50) throw new Error('zip 本地头损坏：' + name);
    const lNameLen = buf.readUInt16LE(localOff + 26);
    const lExtraLen = buf.readUInt16LE(localOff + 28);
    const dataStart = localOff + 30 + lNameLen + lExtraLen;
    const comp = buf.slice(dataStart, dataStart + compSize);
    let raw;
    if (method === 0) raw = comp;
    else if (method === 8) raw = zlib.inflateRawSync(comp);
    else throw new Error('不支持的 zip 压缩方式：' + method);
    if (raw.length !== rawSize) throw new Error('zip 数据长度不符：' + name);
    out.push({ name, data: raw });
    pos += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}

function safeEntryName(name) {
  const n = String(name || '').replace(/\\/g, '/');
  if (!n || n.startsWith('/') || n.split('/').includes('..')) return '';
  return n;
}

// ---------- 收集要备份的数据 ----------
function collectEntries(includeLogs) {
  const root = userDataDir();
  const entries = [];
  const manifest = {
    version: BACKUP_VERSION,
    exportedAt: new Date().toISOString(),
    appVersion: app.getVersion(),
    files: []
  };

  for (const rel of DATA_FILES) {
    const p = path.join(root, rel);
    try {
      if (!fs.existsSync(p)) continue;
      const data = fs.readFileSync(p);
      entries.push({ name: rel, data });
      manifest.files.push({ name: rel, size: data.length });
    } catch (e) {
      logger.warn('[备份] 跳过 ' + rel + '：' + e.message);
    }
  }

  // 发说说标记属于用户数据（决定"今天是否已发"），日志本体只在排查包里导出
  try {
    const logsDir = path.join(root, 'logs');
    if (fs.existsSync(logsDir)) {
      for (const name of fs.readdirSync(logsDir)) {
        if (!LOG_USER_DATA.test(name)) continue;
        const p = path.join(logsDir, name);
        if (!fs.statSync(p).isFile()) continue;
        const data = fs.readFileSync(p);
        const rel = 'logs/' + name;
        entries.push({ name: rel, data });
        manifest.files.push({ name: rel, size: data.length });
      }
    }
  } catch (e) { logger.warn('[备份] 读取发说说标记失败：' + e.message); }

  for (const dir of DATA_DIRS) {
    const base = path.join(root, dir);
    if (!fs.existsSync(base)) continue;
    const walk = (d, prefix) => {
      for (const name of fs.readdirSync(d)) {
        const p = path.join(d, name);
        const rel = prefix + '/' + name;
        try {
          const st = fs.statSync(p);
          if (st.isDirectory()) walk(p, rel);
          else if (st.isFile() && st.size >= MIN_FILE_SIZE) {
            const data = fs.readFileSync(p);
            entries.push({ name: rel, data });
            manifest.files.push({ name: rel, size: data.length });
          }
        } catch (e) { logger.warn('[备份] 跳过 ' + rel + '：' + e.message); }
      }
    };
    try { walk(base, dir); } catch (e) { logger.warn('[备份] 遍历 ' + dir + ' 失败：' + e.message); }
  }

  if (includeLogs) {
    try {
      const logsDir = path.join(root, 'logs');
      if (fs.existsSync(logsDir)) {
        for (const name of fs.readdirSync(logsDir)) {
          if (!/\.(log|json)$/i.test(name)) continue;
          const p = path.join(logsDir, name);
          if (!fs.statSync(p).isFile()) continue;
          const data = fs.readFileSync(p);
          const rel = 'logs/' + name;
          // 去重：发说说标记可能已收集
          if (entries.some((e) => e.name === rel)) continue;
          entries.push({ name: rel, data });
          manifest.files.push({ name: rel, size: data.length });
        }
      }
    } catch (e) { logger.warn('[排查包] 读取日志失败：' + e.message); }
  }

  entries.unshift({ name: 'manifest.json', data: Buffer.from(JSON.stringify(manifest, null, 2), 'utf8') });
  return { entries, manifest };
}

function dayStamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '-' + p(d.getHours()) + p(d.getMinutes());
}

async function createBackup() {
  try {
    const r = await dialog.showSaveDialog({
      title: '导出本地数据备份',
      defaultPath: backupDefaultPath('百宝箱数据备份-' + dayStamp() + '.zip'),
      filters: [{ name: 'ZIP 压缩包', extensions: ['zip'] }]
    });
    if (r.canceled || !r.filePath) return { ok: false, canceled: true };
    rememberBackupDir(r.filePath);
    const { entries, manifest } = collectEntries(false);
    const zip = writeZip(entries);
    fs.writeFileSync(r.filePath, zip);
    logger.info('[备份] 已导出 ' + manifest.files.length + ' 项数据到 ' + r.filePath);
    return { ok: true, file: r.filePath, count: manifest.files.length, size: zip.length };
  } catch (e) {
    logger.error('[备份] 导出失败：' + e.message);
    return { ok: false, error: e.message };
  }
}

// 恢复前先给当前数据留一份安全快照，避免误覆盖无法回退
function safetySnapshot() {
  try {
    const { entries } = collectEntries(false);
    const zip = writeZip(entries);
    const dir = path.join(userDataDir(), 'backup-before-restore');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, '恢复前数据-' + dayStamp() + '.zip');
    fs.writeFileSync(file, zip);
    return file;
  } catch (e) {
    logger.warn('[备份] 恢复前安全快照失败：' + e.message);
    return '';
  }
}

async function restoreBackup() {
  try {
    const r = await dialog.showOpenDialog({
      title: '选择本地数据备份',
      defaultPath: backupDefaultPath(''),
      properties: ['openFile'],
      filters: [{ name: 'ZIP 压缩包', extensions: ['zip'] }]
    });
    if (r.canceled || !r.filePaths || !r.filePaths.length) return { ok: false, canceled: true };
    const file = r.filePaths[0];
    rememberBackupDir(file);
    const buf = fs.readFileSync(file);
    const entries = readZip(buf);
    const manifestEntry = entries.find((e) => e.name === 'manifest.json');
    if (!manifestEntry) return { ok: false, error: '备份文件里没有 manifest.json，可能不是本客户端导出的备份' };
    let manifest;
    try { manifest = JSON.parse(manifestEntry.data.toString('utf8')); }
    catch (e) { return { ok: false, error: '备份清单解析失败' }; }
    if (!manifest || manifest.version !== BACKUP_VERSION) return { ok: false, error: '备份版本不兼容（需要 v' + BACKUP_VERSION + '）' };

    const safety = safetySnapshot();
    const root = userDataDir();
    let count = 0;
    const skipped = [];
    const failed = [];
    for (const e of entries) {
      const rel = safeEntryName(e.name);
      if (!rel || rel === 'manifest.json') continue;
      const dest = path.join(root, rel.split('/').join(path.sep));
      try {
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, e.data);
        count++;
      } catch (err) {
        failed.push(rel + '：' + err.message);
      }
    }
    if (failed.length) logger.warn('[备份] 部分数据恢复失败：' + failed.join('; '));
    logger.info('[备份] 已从 ' + file + ' 恢复 ' + count + ' 项数据' + (skipped.length ? '，跳过 ' + skipped.length + ' 项' : ''));
    return { ok: true, count, safetyBackup: safety, failed };
  } catch (e) {
    logger.error('[备份] 恢复失败：' + e.message);
    return { ok: false, error: e.message };
  }
}

// ---------- 排查包（脱敏） ----------
function maskPaths(text) {
  let s = String(text || '');
  // 本机用户名目录
  const home = os.homedir();
  if (home) s = s.split(home).join('%USERPROFILE%');
  // 用户数据目录
  try { s = s.split(userDataDir()).join('%APPDATA%\\buting-box'); } catch (e) { /* ignore */ }
  // 通用 Windows 用户目录（含中文用户名）
  s = s.replace(/([A-Za-z]:\\Users\\)[^\\]+/gi, '$1%USER%');
  return s;
}

function sanitizeSettings() {
  try {
    const raw = fs.readFileSync(path.join(userDataDir(), 'settings.json'), 'utf8');
    const obj = JSON.parse(raw);
    const MASK = '（已脱敏）';
    if (obj.qqBotAppSecret) obj.qqBotAppSecret = MASK;
    if (obj.qqBotAppId) obj.qqBotAppId = MASK;
    if (obj.qqBotOpenid) obj.qqBotOpenid = MASK;
    if (obj.backupDir) obj.backupDir = maskPaths(obj.backupDir);
    if (obj.lastBackupDir) obj.lastBackupDir = maskPaths(obj.lastBackupDir);
    if (obj.profileDir) obj.profileDir = maskPaths(obj.profileDir);
    if (obj.sender && typeof obj.sender === 'object') {
      for (const k of Object.keys(obj.sender)) {
        if (typeof obj.sender[k] === 'string') obj.sender[k] = maskPaths(obj.sender[k]);
      }
    }
    return JSON.stringify(obj, null, 2);
  } catch (e) {
    return '{}';
  }
}

// 剪贴板历史脱敏：只保留排查所需的结构性元数据（类型/时间/尺寸/去重 hash/图片文件名），
// 正文（复制过的文字、文件路径、图片 base64）一律不外带，避免密码/验证码/token 明文泄露。
// 用白名单而非黑名单，将来新增条目字段也不会漏脱敏。
function sanitizeClipboard() {
  try {
    const raw = fs.readFileSync(path.join(userDataDir(), 'clipboard-data.json'), 'utf8');
    const obj = JSON.parse(raw);
    const MASK = '（已脱敏）';
    const KEEP = new Set(['type', 'at', 'width', 'height', 'hash', 'imageFile']);
    const items = Array.isArray(obj.items) ? obj.items.map((it) => {
      if (!it || typeof it !== 'object') return it;
      const out = {};
      for (const k of Object.keys(it)) {
        if (KEEP.has(k)) out[k] = it[k];
        else if (typeof it[k] === 'string') out[k] = `${MASK}（${it[k].length} 字符）`;
        else out[k] = MASK;
      }
      return out;
    }) : [];
    return JSON.stringify({ enabled: obj.enabled, itemCount: items.length, items }, null, 2);
  } catch (e) {
    return '{}';
  }
}

// 发说说诊断日志里的 QQ 号（uin=数字 / user.qzone.qq.com/数字 / http://<uin>.qzone.qq.com）
// 对外分享前打码。只针对这三种明确模式，不误伤耗时、字节数、行号等正常数字，保留排查价值。
function maskLogUin(text) {
  return String(text || '')
    .replace(/(https?:\/\/)(\d{5,})(\.qzone\.qq\.com)/gi, '$1<uin已脱敏>$3')
    .replace(/(user\.qzone\.qq\.com\/)(\d{5,})/gi, '$1<uin已脱敏>')
    .replace(/(uin\s*=\s*)(["']?)(\d{5,})/gi, '$1$2<uin已脱敏>');
}

function environmentInfo() {
  const lines = [
    '导出时间：' + new Date().toLocaleString('zh-CN'),
    '客户端版本：' + app.getVersion(),
    '系统：' + os.platform() + ' ' + os.release() + ' ' + (os.arch() || ''),
    'Node：' + process.version,
    'Electron：' + process.versions.electron,
    '用户数据目录：' + maskPaths(userDataDir()),
    ''
  ];
  // 数据文件清单（只看存在与否和大小，不含内容）
  for (const rel of DATA_FILES) {
    try {
      const p = path.join(userDataDir(), rel);
      lines.push(rel + '：' + (fs.existsSync(p) ? fs.statSync(p).size + ' 字节' : '不存在'));
    } catch (e) { lines.push(rel + '：读取失败'); }
  }
  return lines.join('\n');
}

async function exportDiagnostic() {
  try {
    const r = await dialog.showSaveDialog({
      title: '导出排查包',
      defaultPath: backupDefaultPath('百宝箱排查包-' + dayStamp() + '.zip'),
      filters: [{ name: 'ZIP 压缩包', extensions: ['zip'] }]
    });
    if (r.canceled || !r.filePath) return { ok: false, canceled: true };
    rememberBackupDir(r.filePath);
    const { entries } = collectEntries(true);
    // 用脱敏版 settings.json 替换原始文件
    const idx = entries.findIndex((e) => e.name === 'settings.json');
    const diagSettings = Buffer.from(sanitizeSettings(), 'utf8');
    if (idx >= 0) entries[idx] = { name: 'settings.json', data: diagSettings };
    else entries.push({ name: 'settings.json', data: diagSettings });
    // 用脱敏版 clipboard-data.json 替换原始文件：正文（复制过的文字、路径、图片 base64）
    // 一律不外带，仅留类型/时间/尺寸/hash 等结构性字段用于排查
    const cidx = entries.findIndex((e) => e.name === 'clipboard-data.json');
    const diagClipboard = Buffer.from(sanitizeClipboard(), 'utf8');
    if (cidx >= 0) entries[cidx] = { name: 'clipboard-data.json', data: diagClipboard };
    else entries.push({ name: 'clipboard-data.json', data: diagClipboard });
    // 排查包里不放登录态（cookies / 浏览器数据）和剪贴板图片原图（可能含用户截图）。
    // qzone_cookies.json 含 skey/superkey/uin 等 QQ 空间登录凭证，一旦外发等同交出登录态，必须排除。
    const SAFE_EXCLUDE = /(^|\/)(qzone_cookies|clipboard-phrases)\.json$/i;
    const isProfile = /(^|\/)qzone-profile\//i;
    const isClipboardImage = /(^|\/)clipboard-images\//i;
    const safe = entries.filter((e) =>
      !isProfile.test(e.name) &&
      !isClipboardImage.test(e.name) &&
      !SAFE_EXCLUDE.test(e.name));
    // 日志/JSON 里的 QQ 号（uin= / user.qzone.qq.com/）打码后再导出，保留其余排查信息。
    // 对所有 .log/.json 都兜底打码：即使将来新增含 uin 的数据文件也不会漏出去。
    for (const e of safe) {
      if (/\.(log|json)$/i.test(e.name)) {
        e.data = Buffer.from(maskLogUin(e.data.toString('utf8')), 'utf8');
      }
    }
    safe.push({ name: '环境信息.txt', data: Buffer.from(environmentInfo(), 'utf8') });
    safe.push({ name: '注意.txt', data: Buffer.from('本包已对密钥、AppID、OpenID、本机路径打码，剪贴板历史仅保留条数/类型/时间/尺寸等统计信息，正文（文字、路径、图片）已全部脱敏，日志里的 QQ 号已打码。\n仍可能包含软件列表、工具清单等隐私信息，分享前请自行检查。\n不含 QQ 空间登录态（cookie 快照与浏览器 profile 已排除）、浏览器缓存、剪贴板图片原图与常用语。', 'utf8') });
    const zip = writeZip(safe);
    fs.writeFileSync(r.filePath, zip);
    logger.info('[排查包] 已导出 ' + safe.length + ' 项到 ' + r.filePath);
    return { ok: true, file: r.filePath, size: zip.length };
  } catch (e) {
    logger.error('[排查包] 导出失败：' + e.message);
    return { ok: false, error: e.message };
  }
}

function openDataFolder() {
  try {
    const dir = userDataDir();
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    shell.openPath(dir);
    return { ok: true, path: dir };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

function dataFolderPath() {
  try { return { ok: true, path: userDataDir() }; }
  catch (e) { return { ok: false, error: e.message }; }
}

module.exports = {
  createBackup,
  restoreBackup,
  exportDiagnostic,
  openDataFolder,
  dataFolderPath,
  effectiveBackupDir
};
