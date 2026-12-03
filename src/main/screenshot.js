'use strict';

const path = require('path');
const fs = require('fs');
const {
  app, BrowserWindow, desktopCapturer, clipboard, ClipboardItem,
  screen, ipcMain, Notification, dialog
} = require('electron');
const logger = require('./logger');
const store = require('./store');

let mainWindow = null;
let overlayWin = null;
let countdownWin = null;
let lastImage = null;
let resolveCapture = null;
let busy = false;

function setMainWindow(win) { mainWindow = win; }

function getDefaultDir() {
  return path.join(app.getPath('pictures'), '百宝箱截图');
}

function getSaveDir() {
  const configured = store.load().captureDir;
  let dir = configured && typeof configured === 'string' ? configured : getDefaultDir();
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch (e) {
    logger.warn('自定义截图目录不可用，回退到默认目录', e.message);
    dir = getDefaultDir();
    try { fs.mkdirSync(dir, { recursive: true }); } catch (_) { /* 默认目录也不可写时由保存流程报错 */ }
  }
  return dir;
}

function timestampName() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `截图-${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}.png`;
}

function closeOverlay() {
  if (overlayWin && !overlayWin.isDestroyed()) overlayWin.destroy();
  overlayWin = null;
}
function closeCountdown() {
  if (countdownWin && !countdownWin.isDestroyed()) countdownWin.destroy();
  countdownWin = null;
}
function restoreMain() {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.show();
    mainWindow.focus();
  }
}

function finish(result) {
  closeOverlay();
  closeCountdown();
  lastImage = null;
  restoreMain();
  busy = false;
  if (resolveCapture) {
    const r = resolveCapture;
    resolveCapture = null;
    r(result);
  }
}

function showCountdown(display, seconds) {
  return new Promise((resolve) => {
    const w = 150, h = 150;
    countdownWin = new BrowserWindow({
      width: w, height: h,
      x: Math.round(display.bounds.x + (display.bounds.width - w) / 2),
      y: Math.round(display.bounds.y + 60),
      frame: false, transparent: true, alwaysOnTop: true, focusable: false,
      skipTaskbar: true, resizable: false, movable: false, hasShadow: false
    });
    const html = '<!doctype html><html><head><meta charset="utf-8"><style>' +
      'html,body{margin:0;height:100%;background:transparent;display:flex;align-items:center;justify-content:center;overflow:hidden}' +
      '#n{width:110px;height:110px;border-radius:50%;background:rgba(16,17,22,.88);color:#fff;font:600 54px "Segoe UI",sans-serif;' +
      'display:flex;align-items:center;justify-content:center;box-shadow:0 6px 30px rgba(0,0,0,.45);border:2px solid rgba(255,255,255,.25)}' +
      '</style></head><body><div id="n">' + seconds + '</div></body></html>';
    countdownWin.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html));
    let left = seconds;
    let done = false;
    const complete = () => { if (!done) { done = true; closeCountdown(); resolve(); } };
    countdownWin.webContents.on('did-finish-load', () => {
      const tick = () => {
        if (!countdownWin || countdownWin.isDestroyed()) return complete();
        countdownWin.webContents.executeJavaScript(
          "document.getElementById('n').textContent='" + left + "'"
        ).catch(() => {});
        left -= 1;
        if (left < 0) complete();
        else setTimeout(tick, 1000);
      };
      tick();
    });
  });
}

async function grabScreen(display) {
  // 用物理像素请求缩略图，保证高 DPI 屏上截图清晰、尺寸与选区换算一致
  const scale = display.scaleFactor || 1;
  const size = {
    width: Math.round(display.bounds.width * scale),
    height: Math.round(display.bounds.height * scale)
  };
  const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: size });
  // display.id 与 desktopCapturer 的 display_id 编码在不同平台可能不一致，
  // 用显示器的物理尺寸/序号兜底匹配，避免多显示器时截错屏。
  let source = sources.find((s) => String(s.display_id) === String(display.id));
  if (!source && sources.length === 1) source = sources[0];
  if (!source) {
    const match = sources.find((s) => {
      const sz = s.thumbnail.getSize();
      return Math.abs(sz.width - size.width) <= 2 && Math.abs(sz.height - size.height) <= 2;
    });
    source = match || sources[0];
  }
  if (!source || source.thumbnail.isEmpty()) throw new Error('无法截取屏幕画面');
  return source.thumbnail;
}

function showOverlay(display, image) {
  return new Promise((resolve) => {
    const imgSize = image.getSize();
    overlayWin = new BrowserWindow({
      x: display.bounds.x, y: display.bounds.y,
      width: display.bounds.width, height: display.bounds.height,
      frame: false, transparent: true, alwaysOnTop: true,
      resizable: false, movable: false, skipTaskbar: true,
      show: false,
      webPreferences: {
        preload: path.join(__dirname, '..', 'capture-preload.js'),
        contextIsolation: true, nodeIntegration: false
      }
    });
    overlayWin.setBounds(display.bounds);
    overlayWin.loadFile(path.join(__dirname, '..', 'renderer', 'capture.html'));
    overlayWin.webContents.on('did-finish-load', () => {
      overlayWin.webContents.send('capture:init', {
        dataUrl: image.toDataURL(),
        imgW: imgSize.width,
        imgH: imgSize.height,
        viewW: display.bounds.width,
        viewH: display.bounds.height
      });
      overlayWin.show();
      overlayWin.focus();
      resolve();
    });
  });
}

async function saveAndCopy(image) {
  const png = image.toPNG();
  const dir = getSaveDir();
  const file = path.join(dir, timestampName());
  try {
    fs.writeFileSync(file, png);
  } catch (e) {
    logger.error('保存截图失败', e.message);
    return { ok: false, reason: '保存失败：' + e.message };
  }
  // 复制到剪贴板：best-effort，失败不影响文件已保存的结果
  let copied = true;
  try {
    const blob = new Blob([png], { type: 'image/png' });
    await clipboard.write([new ClipboardItem({ 'image/png': blob })]);
  } catch (e) {
    copied = false;
    logger.warn('复制截图到剪贴板失败', e.message);
  }
  const size = image.getSize();
  return { ok: true, file, width: size.width, height: size.height, copied };
}

async function startCapture(options = {}) {
  if (busy) return { ok: false, reason: '已有截图正在进行' };
  busy = true;
  const mode = options.mode || 'rect';
  const delay = Math.max(0, Number(options.delay) || 0);
  try {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.hide();
    const display = screen.getPrimaryDisplay();
    if (delay > 0) await showCountdown(display, delay);
    const image = await grabScreen(display);
    lastImage = image;

    if (mode === 'full') {
      const result = await saveAndCopy(image);
      lastImage = null;
      busy = false;
      restoreMain();
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('capture:result', result);
      if (result.ok) {
        const tip = result.copied ? '已复制到剪贴板' : '剪贴板不可用，已保存到文件';
        new Notification({ title: '截图已保存', body: `${result.width} × ${result.height} · ${tip}\n${result.file}` }).show();
      }
      return result;
    }

    await showOverlay(display, image);
    return await new Promise((resolve) => { resolveCapture = resolve; });
  } catch (e) {
    logger.error('截图失败', e.message);
    closeOverlay();
    closeCountdown();
    lastImage = null;
    busy = false;
    restoreMain();
    const result = { ok: false, reason: e.message };
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('capture:result', result);
    return result;
  } finally {
    if (!resolveCapture) busy = false;
  }
}

function register() {
  ipcMain.handle('capture:start', (_e, options) => startCapture(options));
  ipcMain.handle('capture:default-dir', () => getDefaultDir());
  ipcMain.handle('capture:pick-dir', async () => {
    const result = await dialog.showOpenDialog(mainWindow || undefined, {
      title: '选择截图保存位置（会自动创建「百宝箱截图」子文件夹）',
      properties: ['openDirectory', 'createDirectory']
    });
    if (result.canceled || !result.filePaths || !result.filePaths[0]) return null;
    // 自动追加子文件夹，避免截图散落在用户选中的根目录
    const base = result.filePaths[0];
    const dir = path.basename(base) === '百宝箱截图' ? base : path.join(base, '百宝箱截图');
    try { fs.mkdirSync(dir, { recursive: true }); } catch (e) { logger.warn('预创建截图目录失败', e.message); }
    return dir;
  });

  ipcMain.on('capture:done', async (_e, pixels) => {
    if (!lastImage || !pixels) return finish({ ok: false, reason: '截图数据已丢失' });
    const imgSize = lastImage.getSize();
    const sx = imgSize.width / (pixels.viewW || imgSize.width);
    const sy = imgSize.height / (pixels.viewH || imgSize.height);
    const rect = {
      x: Math.max(0, Math.round(pixels.x * sx)),
      y: Math.max(0, Math.round(pixels.y * sy)),
      width: Math.max(1, Math.min(Math.round(pixels.width * sx), imgSize.width)),
      height: Math.max(1, Math.min(Math.round(pixels.height * sy), imgSize.height))
    };
    const result = await saveAndCopy(lastImage.crop(rect));
    finish(result);
  });

  ipcMain.on('capture:cancel', () => finish({ ok: false, reason: '已取消', canceled: true }));
}

module.exports = { register, setMainWindow };
