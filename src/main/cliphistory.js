'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { app, ipcMain, nativeImage, ClipboardItem } = require('electron');
const logger = require('./logger');
const { decodeClipboardPaths, encodeGbk } = require('./win-encoding');
const { atomicWriteJson, readJsonSafe } = require('./json-store');

const MAX_ITEMS = 100;
const POLL_MS = 300;
const MAX_TEXT = 20000;
// 原图存储上限：从 6MB 放宽到 50MB，覆盖绝大多数截图/照片/设计稿，粘贴时 100% 还原原图。
// 超过 50MB 的极端图不存原始巨图，改用长边 2048 的高清 JPEG 兜底（见入库分支）。
const MAX_IMAGE_BYTES = 50 * 1024 * 1024;
const FILE_NAME_TYPE = 'electron application/osclipboard;format="FileName"';

let timer = null;
let polling = false;
let registered = false;
let data = { enabled: true, items: [] };
// 常用语：独立于剪贴板历史，不被自动记录、不被「清空历史」清掉。
// 存 clipboard-phrases.json（data-backup 的 SAFE_EXCLUDE 已排除它，不会进排查包）。
let phrases = { items: [], sortMode: 'manual' };
// 由历史面板自己写回剪贴板时，跳过这一条，避免重复进历史
let suppressKey = '';
let suppressUntil = 0;
// 新条目入库后通知剪贴板面板立即刷新（主进程 → 面板事件推送）
let onChanged = null;
function setOnChanged(fn) { onChanged = fn; }
function notifyChanged() {
  if (typeof onChanged !== 'function') return;
  try { onChanged(); } catch (e) { /* ignore */ }
}

function dataFile() {
  return path.join(app.getPath('userData'), 'clipboard-data.json');
}

function imageDir() {
  return path.join(app.getPath('userData'), 'clipboard-images');
}

function phrasesFile() {
  return path.join(app.getPath('userData'), 'clipboard-phrases.json');
}

const CLIP_VERSION = 1;

function readJson(file, fallback) {
  // 清洗逻辑（GBK 路径过滤、字段规范化）保留在 load/loadPhrases 里做幂等规范化，
  // 不搬进 migrate：这套逻辑复杂，写回未规范化的原数据有丢字段风险。
  // 这里只借 readJsonSafe 的损坏备份 + 补 version 能力。
  return readJsonSafe(file, fallback, { version: CLIP_VERSION, label: '[剪贴板]' });
}

function writeJson(file, value) {
  return atomicWriteJson(file, { ...value, version: CLIP_VERSION });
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
      hash: it.hash || '',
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

// 常用语：兼容早期无主空文件 []（理解为空列表），以及 { items, sortMode } 结构。
function loadPhrases() {
  const saved = readJson(phrasesFile(), { items: [] });
  const raw = Array.isArray(saved) ? saved : (Array.isArray(saved.items) ? saved.items : []);
  phrases = {
    sortMode: (!Array.isArray(saved) && saved.sortMode === 'uses') ? 'uses' : 'manual',
    items: raw.map((p) => ({
      id: p.id || String(Date.now()) + Math.random().toString(36).slice(2, 6),
      name: typeof p.name === 'string' ? p.name : '',
      text: typeof p.text === 'string' ? p.text : '',
      pinned: !!p.pinned,
      uses: Number(p.uses) || 0,
      at: Number(p.at) || Date.now()
    })).filter((p) => p.text)
  };
}

function savePhrases() {
  return writeJson(phrasesFile(), { items: phrases.items, sortMode: phrases.sortMode });
}

// 展示顺序：置顶优先；置顶组内部按手动顺序（数组原有次序），非置顶组按
// sortMode=uses 时用次数降序、否则保持手动顺序。手动上移/下移只在同一组内交换。
function sortedPhrases() {
  const arr = phrases.items.slice();
  const pinned = arr.filter((p) => p.pinned);
  const rest = arr.filter((p) => !p.pinned);
  if (phrases.sortMode === 'uses') rest.sort((a, b) => (b.uses - a.uses) || (b.at - a.at));
  return pinned.concat(rest);
}

function newPhraseId() {
  return Date.now() + '-' + Math.random().toString(36).slice(2, 8);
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

async function readItemContent(item, skipImageHash) {
  const types = Array.isArray(item.types) ? item.types : [];
  const result = { files: [], image: null, text: '', imageSkipped: false };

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
      // 去重提前到解码之前：先按原图字节算 hash，和最新一条相同就整张跳过，
      // 不做 toPNG / 写盘 / 缩略图缩放（这几步才是图片轮询的主要开销）。
      const hash = crypto.createHash('sha1').update(buf).digest('hex');
      if (skipImageHash && hash === skipImageHash) {
        result.imageSkipped = true;
      } else {
        const img = nativeImage.createFromBuffer(buf);
        if (!img.isEmpty()) {
          const size = img.getSize();
          if (size.width > 1 && size.height > 1) {
            const png = img.toPNG();
            let imageFile = '';
            try {
              fs.mkdirSync(imageDir(), { recursive: true });
              const base = Date.now() + '-' + Math.random().toString(36).slice(2, 8);
              if (png.length <= MAX_IMAGE_BYTES) {
                // 常规图（≤50MB）：存 100% 原图，粘贴出去不失真
                imageFile = base + '.png';
                fs.writeFileSync(path.join(imageDir(), imageFile), png);
              } else {
                // 极端超大图（>50MB）：不存原始巨图（省磁盘），存长边 2048 的
                // 高清 JPEG 作为可粘贴原图，远比只留 280px 缩略图清晰。
                const r = Math.min(1, 2048 / Math.max(size.width, size.height));
                const big = r < 1
                  ? img.resize({ width: Math.max(1, Math.round(size.width * r)), height: Math.max(1, Math.round(size.height * r)), quality: 'good' })
                  : img;
                imageFile = base + '.jpg';
                fs.writeFileSync(path.join(imageDir(), imageFile), big.toJPEG(88));
              }
            } catch (e) { imageFile = ''; }
            const ratio = Math.min(1, 280 / Math.max(size.width, size.height));
            const thumbImg = ratio < 1
              ? img.resize({ width: Math.max(1, Math.round(size.width * ratio)), height: Math.max(1, Math.round(size.height * ratio)), quality: 'good' })
              : img;
            result.image = { thumb: thumbImg.toDataURL(), imageFile, width: size.width, height: size.height, hash };
          }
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
    if (item.hash) return 'i:' + item.hash;
    // 旧数据没有 hash，回退到缩略图片段比对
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
      const png = img.toPNG();
      await clip.write([new ClipboardItem({ 'image/png': new Blob([png], { type: 'image/png' }) })]);
      // 精确抑制这一条，且 hash 必须用「读回的字节」算：
      // Windows 剪贴板底层存 DIB，Electron read() 时是从 DIB 重新编码成 PNG，
      // 字节和写进去的 png 不一样。若用写回 png 的 hash 做抑制，和 poll 读回算出的
      // hash 对不上 → 抑制失效 → 粘贴的图片又被当成新复制记一条（重复）。
      // 写回后主动读回一次，拿到和 poll 同一条编码路径的字节，hash 必然一致。
      let readBackHash = '';
      try {
        const written = (await clip.read()) || [];
        for (const ci of written) {
          const itype = (ci.types || []).find((t) => /^image\//i.test(t));
          if (!itype) continue;
          const blob = await ci.getType(itype);
          readBackHash = crypto.createHash('sha1').update(Buffer.from(await blob.arrayBuffer())).digest('hex');
          break;
        }
      } catch (e) { /* 读回失败走下面的时间窗兜底 */ }
      if (readBackHash) {
        suppressKey = 'i:' + readBackHash;
        suppressUntil = 0;
      } else {
        // 极端情况下读不到（剪贴板被别的程序抢先改写），退回短时间窗兜底，
        // 远短于原来的 1800ms，粘贴后很快就能继续记录新内容。
        suppressKey = '';
        suppressUntil = Date.now() + 900;
      }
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

// 写回常用语文本 + 使用次数 +1。抑制逻辑复用 writeClipboardItem，
// 保证这条不会被 poll 当成「新复制」重复记进历史。焦点/粘贴由 main.js 处理。
async function writePhraseById(id) {
  const item = phrases.items.find((p) => p.id === id);
  if (!item) return { ok: false, reason: '常用语不存在' };
  const r = await writeClipboardItem({ type: 'text', text: item.text });
  if (!r.ok) return r;
  item.uses = (Number(item.uses) || 0) + 1;
  savePhrases();
  notifyChanged();
  return { ok: true, type: 'text', uses: item.uses };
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
    let imageSkipped = false;
    const lastItem = data.items[0];
    const skipImageHash = (lastItem && lastItem.type === 'image' && lastItem.hash) ? lastItem.hash : '';
    try {
      const items = (await clip.read()) || [];
      for (const item of items) {
        const c = await readItemContent(item, skipImageHash);
        if (c.files.length && !files.length) files = c.files;
        if (c.image && !image) image = c.image;
        if (c.imageSkipped) imageSkipped = true;
        if (!text && c.text) text = c.text;
      }
    } catch (e) {
      if (!data._errLogged) { data._errLogged = true; logger.warn('[剪贴板] read() 异常', e.message); }
    }
    // 图片 hash 命中最新一条：整张跳过，不写盘不入库（开销降到一次 hash 计算）
    if (imageSkipped) return;

    let item = null;
    if (files.length) {
      item = { type: 'files', files: describeFiles(files), text: '' };
    } else if (image && (!text || text.length <= 200)) {
      item = { type: 'image', text, thumb: image.thumb, imageFile: image.imageFile, width: image.width, height: image.height, hash: image.hash };
    } else if (text && text.length <= MAX_TEXT) {
      item = { type: 'text', text };
    } else if (image) {
      item = { type: 'image', text: '', thumb: image.thumb, imageFile: image.imageFile, width: image.width, height: image.height, hash: image.hash };
    }
    if (!item) return;

    item.id = Date.now() + '-' + Math.random().toString(36).slice(2, 8);
    item.at = Date.now();
    item.key = itemKey(item);
    if (suppressKey) {
      if (item.key === suppressKey) {
        // 写回的内容（文字/图片/文件）会在剪贴板停留数秒，轮询反复读到它。
        // 抑制必须持续到用户复制了别的内容才解除：命中一次就清空的话，
        // 300ms 后下一次轮询会把这条非最新记录重复入库（历史里多一条一模一样的）。
        // 三种类型统一处理。
        return;
      }
      // 读到的是别的内容，说明用户已复制新东西，抑制使命结束
      suppressKey = '';
    }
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
    notifyChanged();
  } catch (e) {
    if (!data._errLogged) { data._errLogged = true; logger.warn('[剪贴板] 读取异常', e.message); }
  } finally {
    polling = false;
  }
}

function registerIpc() {
  if (registered) return;
  registered = true;

  // 列表只返回元数据，图片的缩略图 base64 不随列表传输（ thumb 体积大、条数多时会拖慢每次刷新）。
  // 面板图片卡片进入视口时再按 id 单独取，且面板会缓存。
  ipcMain.handle('clipboard:list', () => ({
    enabled: data.enabled,
    items: data.items.map((it) => {
      if (it.type !== 'image') return it;
      const { thumb, ...rest } = it;
      return { ...rest, hasThumb: !!thumb };
    })
  }));

  ipcMain.handle('clipboard:thumb', (_e, id) => {
    const item = data.items.find((i) => i.id === id && i.type === 'image');
    return item ? (item.thumb || '') : '';
  });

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

  // ---- 常用语 ----
  ipcMain.handle('phrase:list', () => ({
    items: sortedPhrases(),
    sortMode: phrases.sortMode
  }));

  ipcMain.handle('phrase:add', (_e, payload) => {
    const text = String((payload && payload.text) || '').trim();
    if (!text) return { ok: false, reason: '内容不能为空' };
    if (text.length > MAX_TEXT) return { ok: false, reason: '内容过长（上限 ' + MAX_TEXT + ' 字）' };
    const item = {
      id: newPhraseId(),
      name: String((payload && payload.name) || '').trim(),
      text,
      pinned: false,
      uses: 0,
      at: Date.now()
    };
    phrases.items.unshift(item);
    savePhrases();
    notifyChanged();
    return { ok: true, item };
  });

  ipcMain.handle('phrase:update', (_e, payload) => {
    const id = payload && payload.id;
    const item = phrases.items.find((p) => p.id === id);
    if (!item) return { ok: false, reason: '常用语不存在' };
    const text = String((payload.text != null ? payload.text : item.text)).trim();
    if (!text) return { ok: false, reason: '内容不能为空' };
    if (text.length > MAX_TEXT) return { ok: false, reason: '内容过长（上限 ' + MAX_TEXT + ' 字）' };
    if (payload.name != null) item.name = String(payload.name).trim();
    item.text = text;
    savePhrases();
    notifyChanged();
    return { ok: true, item };
  });

  ipcMain.handle('phrase:remove', (_e, id) => {
    const idx = phrases.items.findIndex((p) => p.id === id);
    if (idx < 0) return { ok: false, reason: '常用语不存在' };
    phrases.items.splice(idx, 1);
    savePhrases();
    notifyChanged();
    return { ok: true };
  });

  ipcMain.handle('phrase:toggle-pin', (_e, id) => {
    const item = phrases.items.find((p) => p.id === id);
    if (!item) return { ok: false, reason: '常用语不存在' };
    item.pinned = !item.pinned;
    savePhrases();
    notifyChanged();
    return { ok: true, pinned: item.pinned };
  });

  // 在同一 pinned 组内上移/下移：对展示序列交换位置后写回数组顺序。
  ipcMain.handle('phrase:move', (_e, payload) => {
    const id = payload && payload.id;
    const dir = payload && payload.dir;
    const shown = sortedPhrases();
    const idx = shown.findIndex((p) => p.id === id);
    if (idx < 0 || (dir !== 'up' && dir !== 'down')) return { ok: false };
    const to = idx + (dir === 'up' ? -1 : 1);
    if (to < 0 || to >= shown.length) return { ok: false };
    if (shown[idx].pinned !== shown[to].pinned) return { ok: false };
    const tmp = shown[idx]; shown[idx] = shown[to]; shown[to] = tmp;
    phrases.items = shown;
    savePhrases();
    notifyChanged();
    return { ok: true };
  });

  ipcMain.handle('phrase:set-sort-mode', (_e, mode) => {
    phrases.sortMode = mode === 'uses' ? 'uses' : 'manual';
    savePhrases();
    notifyChanged();
    return { ok: true, sortMode: phrases.sortMode };
  });

}

function start() {
  load();
  loadPhrases();
  registerIpc();
  if (timer) clearInterval(timer);
  timer = setInterval(poll, POLL_MS);
  if (timer.unref) timer.unref();
  logger.info('[剪贴板 v6] 历史记录模块已启动（文字/图片/文件 + 常用语，ClipboardItem API）');
}

function stop() {
  if (timer) clearInterval(timer);
  timer = null;
}

module.exports = { start, stop, writeById, writePhraseById, setOnChanged };
