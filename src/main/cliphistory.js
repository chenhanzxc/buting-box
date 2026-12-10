'use strict';

const fs = require('fs');
const path = require('path');
const { app, ipcMain, nativeImage, ClipboardItem } = require('electron');
const logger = require('./logger');
const { decodeClipboardPaths, encodeGbk } = require('./win-encoding');

const MAX_ITEMS = 50;
const POLL_MS = 1000;
const MAX_TEXT = 20000;
const MAX_IMAGE_BYTES = 6 * 1024 * 1024;
const FILE_NAME_TYPE = 'electron application/osclipboard;format="FileName"';

let timer = null;
let polling = false;
let registered = false;
let data = { enabled: true, items: [] };
// 由历史面板自己写回剪贴板时，跳过这一条，避免重复进历史
let suppressKey = '';
let suppressUntil = 0;

function dataFile() {
  return path.join(app.getPath('userData'), 'clipboard-data.json');
}

function imageDir() {
  return path.join(app.getPath('userData'), 'clipboard-images');
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    if (e.code !== 'ENOENT') logger.warn('[剪贴板] 读取文件失败', e.message);
    return fallback;
  }
}

function writeJson(file, value) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(value, null, 2), 'utf8');
    return true;
  } catch (e) {
    logger.error('[剪贴板] 写入文件失败', e.message);
    return false;
  }
}

function load() {
  const saved = readJson(dataFile(), {});
  const rawItems = Array.isArray(saved.items) ? saved.items : [];
  data = {
    enabled: saved.enabled !== false,
    items: rawItems.slice(0, MAX_ITEMS).map((it) => ({
      id: it.id || String(Date.now()) + Math.random().toString(36).slice(2, 6),
      type: it.type || 'text',
      text: typeof it.text === 'string' ? it.text : '',
      thumb: it.thumb || '',
      imageFile: it.imageFile || '',
      width: it.width || 0,
      height: it.height || 0,
      files: Array.isArray(it.files) ? it.files : [],
      at: it.at || Date.now()
    })).filter((it) => {
      // 旧版本把 GBK 路径当 UTF-8 读，存下了不可逆的乱码记录；启动时一次性清掉这类文件条目。
      if (it.type !== 'files') return true;
      const good = (it.files || []).filter((f) => {
        const p = String((f && f.path) || '');
        return p && !p.includes('\uFFFD');
      });
      if (!good.length) return false;
      it.files = good;
      return true;
    })
  };
}

function isPathLike(s) {
  return /^[a-zA-Z]:[\\/]/.test(s) || s.startsWith('\\\\');
}

function parseUriList(raw) {
  const out = [];
  for (const line of String(raw).split(/\r?\n/)) {
    const s = line.trim();
    if (!s || s.startsWith('#')) continue;
    let u = s;
    try { u = decodeURIComponent(s); } catch (e) { /* 路径里含裸 % 时保留原串 */ }
    if (u.startsWith('file:///')) out.push(u.slice(8).replace(/\//g, '\\'));
    else if (u.startsWith('file://')) out.push(u.slice(7).replace(/\//g, '\\'));
    else if (isPathLike(u)) out.push(u);
  }
  return out.slice(0, 50);
}

async function readItemContent(item) {
  const types = Array.isArray(item.types) ? item.types : [];
  const result = { files: [], image: null, text: '' };

  // 文件：优先 text/uri-list（UTF-8 + URL 编码，中文路径可靠）；
  // FileName 格式在中文 Windows 上是 GBK 字节，按 UTF-8 读会乱码，仅作为兜底并走专用解码。
  const uriType = types.find((t) => /uri-list/i.test(t));
  if (uriType) {
    try {
      const blob = await item.getType(uriType);
      result.files = parseUriList(Buffer.from(await blob.arrayBuffer()).toString('utf8'));
    } catch (e) { /* ignore */ }
  }
  if (!result.files.length) {
    const fileNameType = types.find((t) => t.toLowerCase() === FILE_NAME_TYPE.toLowerCase());
    if (fileNameType) {
      try {
        const blob = await item.getType(fileNameType);
        result.files = decodeClipboardPaths(Buffer.from(await blob.arrayBuffer()), isPathLike).slice(0, 50);
      } catch (e) { /* ignore */ }
    }
  }

  // 图片：Electron 45 的 read() 返回 ClipboardItem，图片在 image/* 里
  const imageType = types.find((t) => /^image\//i.test(t));
  if (imageType) {
    try {
      const blob = await item.getType(imageType);
      const buf = Buffer.from(await blob.arrayBuffer());
      const img = nativeImage.createFromBuffer(buf);
      if (!img.isEmpty()) {
        const size = img.getSize();
        if (size.width > 1 && size.height > 1) {
          const png = img.toPNG();
          let imageFile = '';
          if (png.length <= MAX_IMAGE_BYTES) {
            try {
              fs.mkdirSync(imageDir(), { recursive: true });
              imageFile = Date.now() + '-' + Math.random().toString(36).slice(2, 8) + '.png';
              fs.writeFileSync(path.join(imageDir(), imageFile), png);
            } catch (e) { imageFile = ''; }
          }
          const ratio = Math.min(1, 280 / Math.max(size.width, size.height));
          const thumbImg = ratio < 1
            ? img.resize({ width: Math.max(1, Math.round(size.width * ratio)), height: Math.max(1, Math.round(size.height * ratio)), quality: 'good' })
            : img;
          result.image = { thumb: thumbImg.toDataURL(), imageFile, width: size.width, height: size.height };
        }
      }
    } catch (e) { /* ignore */ }
  }

  // 文字：优先 text/plain
  const textType = types.find((t) => /^text\/plain/i.test(t));
  if (textType) {
    try {
      const blob = await item.getType(textType);
      result.text = Buffer.from(await blob.arrayBuffer()).toString('utf8').trim();
    } catch (e) { /* ignore */ }
  }
  return result;
}

function describeFiles(paths) {
  return paths.map((p) => {
    let size = 0;
    let isDir = false;
    try {
      const st = fs.statSync(p);
      size = st.isDirectory() ? 0 : st.size;
      isDir = st.isDirectory();
    } catch (e) { /* 文件可能已不存在，仍保留路径 */ }
    return { path: p, name: path.basename(p), size, isDir };
  });
}

function itemKey(item) {
  if (item.type === 'text') return 't:' + item.text;
  if (item.type === 'image') {
    const b = item.thumb || '';
    return 'i:' + b.length + ':' + b.slice(0, 100) + ':' + b.slice(-60);
  }
  return 'f:' + item.files.map((f) => f.path).join('|');
}

function removeOldImage(item) {
  if (!item || item.type !== 'image' || !item.imageFile) return;
  try { fs.unlinkSync(path.join(imageDir(), item.imageFile)); } catch (e) { /* ignore */ }
}

// 把历史条目写回系统剪贴板，并标记本次写入，轮询时不再把它当成“新复制”记录一遍。
async function writeClipboardItem(item) {
  const clip = require('electron').clipboard;
  if (!item) return { ok: false, reason: '记录不存在' };

  if (item.type === 'text') {
    const text = String(item.text || '');
    if (!text) return { ok: false, reason: '内容为空' };
    try {
      await clip.writeText(text);
      suppressKey = 't:' + text.trim();
      suppressUntil = 0;
      return { ok: true, type: 'text' };
    } catch (e) {
      return { ok: false, reason: e.message };
    }
  }

  if (item.type === 'files') {
    const valid = (item.files || [])
      .map((f) => (typeof f === 'string' ? f : (f && f.path)))
      .filter((p) => typeof p === 'string' && p)
      .slice(0, 50);
    if (!valid.length) return { ok: false, reason: '没有文件' };
    try {
      // uri-list 里的中文必须 URL 编码，否则部分程序按 UTF-8 读到裸字节
      const uri = valid.map((p) => 'file:///' + encodeURI(p.replace(/\\/g, '/'))).join('\r\n');
      const parts = { 'text/uri-list': new Blob([uri], { type: 'text/uri-list' }) };
      try {
        // FileName 按系统原生 GBK 写回，其他程序粘贴时中文路径才不会乱码
        parts[FILE_NAME_TYPE] = new Blob([encodeGbk(valid.join('\0') + '\0')], { type: FILE_NAME_TYPE });
      } catch (e) { /* 某些版本不接受自定义类型，只用 uri-list */ }
      await clip.write([new ClipboardItem(parts)]);
      suppressKey = 'f:' + valid.join('|');
      suppressUntil = 0;
      return { ok: true, type: 'files' };
    } catch (e) {
      return { ok: false, reason: e.message };
    }
  }

  if (item.type === 'image') {
    try {
      let img = null;
      if (item.imageFile) {
        const p = path.join(imageDir(), item.imageFile);
        if (fs.existsSync(p)) img = nativeImage.createFromPath(p);
      }
      if (!img || img.isEmpty()) img = nativeImage.createFromDataURL(item.thumb || '');
      if (!img || img.isEmpty()) return { ok: false, reason: '图片数据丢失' };
      await clip.write([new ClipboardItem({ 'image/png': new Blob([img.toPNG()], { type: 'image/png' }) })]);
      suppressKey = '';
      suppressUntil = Date.now() + 1800;
      return { ok: true, type: 'image' };
    } catch (e) {
      return { ok: false, reason: e.message };
    }
  }

  return { ok: false, reason: '不支持的记录类型' };
}

async function writeById(id) {
  const item = data.items.find((i) => i.id === id);
  if (!item) return { ok: false, reason: '记录不存在' };
  return writeClipboardItem(item);
}

async function poll() {
  if (!data.enabled || polling) return;
  polling = true;
  try {
    if (Date.now() < suppressUntil) return;
    const clip = require('electron').clipboard;
    if (!clip || typeof clip.read !== 'function') return;

    let text = '';
    try { text = (await clip.readText()) || ''; } catch (e) { text = ''; }
    if (typeof text !== 'string') text = '';
    text = text.trim();

    let files = [];
    let image = null;
    try {
      const items = (await clip.read()) || [];
      for (const item of items) {
        const c = await readItemContent(item);
        if (c.files.length && !files.length) files = c.files;
        if (c.image && !image) image = c.image;
        if (!text && c.text) text = c.text;
      }
    } catch (e) {
      if (!data._errLogged) { data._errLogged = true; logger.warn('[剪贴板] read() 异常', e.message); }
    }

    let item = null;
    if (files.length) {
      item = { type: 'files', files: describeFiles(files), text: '' };
    } else if (image && (!text || text.length <= 200)) {
      item = { type: 'image', text, thumb: image.thumb, imageFile: image.imageFile, width: image.width, height: image.height };
    } else if (text && text.length <= MAX_TEXT) {
      item = { type: 'text', text };
    } else if (image) {
      item = { type: 'image', text: '', thumb: image.thumb, imageFile: image.imageFile, width: image.width, height: image.height };
    }
    if (!item) return;

    item.id = Date.now() + '-' + Math.random().toString(36).slice(2, 8);
    item.at = Date.now();
    item.key = itemKey(item);
    if (suppressKey && item.key === suppressKey) {
      suppressKey = '';
      return;
    }
    if (suppressKey) suppressKey = '';
    const last = data.items[0];
    if (last && (last.key === item.key || itemKey(last) === item.key)) {
      removeOldImage(item);
      return;
    }

    data.items.unshift(item);
    while (data.items.length > MAX_ITEMS) removeOldImage(data.items.pop());

    try {
      const keep = new Set(data.items.filter((i) => i.type === 'image' && i.imageFile).map((i) => i.imageFile));
      for (const f of fs.readdirSync(imageDir())) {
        if (!keep.has(f)) fs.unlinkSync(path.join(imageDir(), f));
      }
    } catch (e) { /* ignore */ }

    writeJson(dataFile(), data);
  } catch (e) {
    if (!data._errLogged) { data._errLogged = true; logger.warn('[剪贴板] 读取异常', e.message); }
  } finally {
    polling = false;
  }
}

function registerIpc() {
  if (registered) return;
  registered = true;

  ipcMain.handle('clipboard:list', () => ({ enabled: data.enabled, items: data.items }));

  ipcMain.handle('clipboard:set-enabled', (_e, enabled) => {
    data.enabled = !!enabled;
    writeJson(dataFile(), data);
    return { ok: true, enabled: data.enabled };
  });

  ipcMain.handle('clipboard:clear', () => {
    for (const it of data.items) removeOldImage(it);
    data.items = [];
    writeJson(dataFile(), data);
    return { ok: true };
  });

  ipcMain.handle('clipboard:remove', (_e, index) => {
    const i = Number(index);
    if (!Number.isInteger(i) || i < 0 || i >= data.items.length) return { ok: false };
    removeOldImage(data.items[i]);
    data.items.splice(i, 1);
    writeJson(dataFile(), data);
    return { ok: true };
  });

  ipcMain.handle('clipboard:copy', async (_e, text) => {
    if (typeof text !== 'string' || !text) return { ok: false, reason: '内容为空' };
    return writeClipboardItem({ type: 'text', text });
  });

  ipcMain.handle('clipboard:copy-image', async (_e, id) => {
    const item = data.items.find((i) => i.id === id && i.type === 'image');
    if (!item) return { ok: false, reason: '记录不存在' };
    return writeClipboardItem(item);
  });

  ipcMain.handle('clipboard:copy-files', async (_e, targets) => {
    if (!Array.isArray(targets) || !targets.length) return { ok: false, reason: '没有文件' };
    return writeClipboardItem({ type: 'files', files: targets });
  });

}

function start() {
  load();
  registerIpc();
  if (timer) clearInterval(timer);
  timer = setInterval(poll, POLL_MS);
  if (timer.unref) timer.unref();
  logger.info('[剪贴板 v5] 历史记录模块已启动（文字/图片/文件，ClipboardItem API）');
}

function stop() {
  if (timer) clearInterval(timer);
  timer = null;
}

module.exports = { start, stop, writeById };
