'use strict';

const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');
const {
  app, BrowserWindow, desktopCapturer, clipboard, ClipboardItem,
  screen, ipcMain, dialog
} = require('electron');
const logger = require('./logger');
const store = require('./store');
const qzone = require('./modules/qzone');

let mainWindow = null;
let overlayWin = null;
let overlayReady = null;
let countdownWin = null;
let resolveCapture = null;
let busy = false;
let cancelRequested = false;
// 每次截图/取消带序号，避免旧的异步初始化在新一轮截图开始后把空壳遮罩显示出来
let captureSeq = 0;
let cancelSeq = -1;
// showOverlay 等待渲染层 ready 时挂起的闸门，取消时立即放行，避免空壳遮罩与 busy 卡死
let overlayGate = null;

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

function hideOverlay() {
  // 微信式：截图结束即销毁遮罩窗口，下次截图重建一个全新的。
  // 透明窗口直接销毁，不做 setOpacity 切换（该组合在 Windows 上曾导致合成异常），
  // 全屏无边框透明窗口 destroy 也不会触发系统关闭/缩放动画。
  closeOverlay();
}
function closeOverlay() {
  if (overlayWin && !overlayWin.isDestroyed()) overlayWin.destroy();
  overlayWin = null;
  overlayReady = null;
}
function closeCountdown() {
  if (countdownWin && !countdownWin.isDestroyed()) countdownWin.destroy();
  countdownWin = null;
}
function finish(result) {
  // 截图结束即销毁遮罩，下次截图重建全新窗口（微信式，无旧画面残留）
  hideOverlay();
  closeCountdown();
  // 截图结束后不主动唤起主窗口：窗口保持截图前的隐藏状态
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
    const complete = () => { if (!done) { done = true; closeCountdown(); resolve(!cancelRequested); } };
    countdownWin.webContents.on('did-finish-load', () => {
      const tick = () => {
        if (cancelRequested) return complete();
        if (!countdownWin || countdownWin.isDestroyed()) return complete();
        countdownWin.webContents.executeJavaScript(
          "document.getElementById('n').textContent='" + left + "'"
        ).catch(() => {});
        left -= 1;
        // 最后一个数字显示满 1 秒再结束，保证「3 秒」真的只等 3 秒
        if (left <= 0) setTimeout(complete, 1000);
        else setTimeout(tick, 1000);
      };
      tick();
    });
  });
}

// ---------- 常驻 GDI 抓屏助手：Electron desktopCapturer 单次固定 600~750ms，GDI 仅约 25ms ----------
let grabber = null;          // 常驻 python 子进程
let grabberReady = null;     // 启动/就绪 Promise
let grabberFailed = false;   // 彻底不可用时不再重试，回退 desktopCapturer
let grabberQueue = [];       // 串行化 grab 请求，避免 stdin/stdout 协议错乱
let grabberBusy = false;

function startGrabber() {
  if (grabberFailed) return Promise.resolve(false);
  if (grabberReady) return grabberReady;
  grabberReady = new Promise((resolve) => {
    let pythonCmd = '';
    try { pythonCmd = qzone.resolvePython(store.load().sender && store.load().sender.command); } catch (_) { /* 下面按无解释器处理 */ }
    if (!pythonCmd) {
      grabberFailed = true;
      logger.warn('[截图] 未找到带 playwright 的 Python，抓屏助手跳过，使用 Electron 抓屏');
      resolve(false);
      return;
    }
    const parts = (String(pythonCmd).match(/"[^"]+"|\S+/g) || []).map((s) => s.replace(/^"|"$/g, ''));
    const script = path.join(__dirname, '..', '..', 'tools', 'screen_grab.py');
    let child;
    try {
      child = spawn(parts[0], [...parts.slice(1), script], {
        stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true
      });
    } catch (e) {
      logger.warn('[截图] 抓屏助手启动失败，回退 Electron 抓屏', e.message);
      grabberFailed = true;
      resolve(false);
      return;
    }
    grabber = child;
    let buf = '';
    let settled = false;
    const fail = () => {
      if (settled) return;
      settled = true;
      grabberFailed = true;
      resolve(false);
    };
    const timer = setTimeout(fail, 6000); // 6 秒内没 READY 就放弃
    child.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      const nl = buf.indexOf('\n');
      if (nl < 0) return;
      const first = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!settled && first === 'READY') {
        settled = true;
        clearTimeout(timer);
        logger.info('[截图] GDI 抓屏助手已就绪');
        resolve(true);
        drainGrabberQueue();
      } else if (first.startsWith('ERR') || first.startsWith('OK')) {
        handleGrabberLine(first);
      }
    });
    child.stderr.on('data', () => { /* 忽略 python 警告，避免卡住管道 */ });
    child.on('error', (e) => {
      logger.warn('[截图] 抓屏助手启动失败，回退 Electron 抓屏', e.message);
      fail();
    });
    child.on('exit', () => {
      clearTimeout(timer);
      grabber = null;
      grabberReady = null;
      grabberFailed = true;
      // 把队列里等待的请求转给回退
      const pending = grabberQueue.splice(0);
      grabberBusy = false;
      for (const item of pending) item.reject(new Error('grabber exited'));
    });
  });
  return grabberReady;
}

function handleGrabberLine(line) {
  const item = grabberQueue[0];
  if (!item) return;
  clearTimeout(item.timer);
  grabberQueue.shift();
  grabberBusy = false;
  if (line.startsWith('OK ')) {
    try {
      item.resolve(Buffer.from(line.slice(3), 'base64'));
    } catch (e) {
      item.reject(e);
    }
  } else {
    item.reject(new Error(line));
  }
  drainGrabberQueue();
}

function drainGrabberQueue() {
  if (grabberBusy || !grabberQueue.length || !grabber || grabber.killed) return;
  const item = grabberQueue[0];
  grabberBusy = true;
  try {
    grabber.stdin.write('grab ' + item.width + ' ' + item.height + '\n');
    item.timer = setTimeout(() => {
      // 单次抓屏超时：拒绝并让进程误以为还忙， safest 是杀掉重建
      const idx = grabberQueue.indexOf(item);
      if (idx >= 0) grabberQueue.splice(idx, 1);
      grabberBusy = false;
      item.reject(new Error('grab timeout'));
      if (grabber && !grabber.killed) grabber.kill();
    }, 5000);
  } catch (e) {
    grabberBusy = false;
    grabberQueue.shift();
    item.reject(e);
    drainGrabberQueue();
  }
}

async function grabViaHelper(width, height) {
  const ok = await startGrabber();
  if (!ok || !grabber || grabber.killed) throw new Error('grabber unavailable');
  return new Promise((resolve, reject) => {
    grabberQueue.push({ width, height, resolve, reject, timer: null });
    drainGrabberQueue();
  });
}

async function grabScreen(display) {
  // 优先走常驻 GDI 抓屏（约 70~80ms），失败回退 Electron desktopCapturer（约 600~750ms）
  const scale = display.scaleFactor || 1;
  const logicalW = display.bounds.width;
  const logicalH = display.bounds.height;
  try {
    const png = await grabViaHelper(logicalW, logicalH);
    const img = nativeImageFromBuffer(png);
    if (img && !img.isEmpty()) return img;
  } catch (e) {
    logger.warn('[截图] GDI 抓屏失败，回退 Electron 抓屏', e.message);
  }
  return grabScreenElectron(display, logicalW, logicalH, scale);
}

function nativeImageFromBuffer(buf) {
  // Electron 的 nativeImage 通过主进程 require；延迟取用避免顶部引入冲突
  return require('electron').nativeImage.createFromBuffer(buf, { scaleFactor: 1 });
}

async function grabScreenElectron(display, logicalW, logicalH, scale) {
  // 用物理像素请求缩略图，保证高 DPI 屏上截图清晰、尺寸与选区换算一致
  const size = {
    width: Math.round(logicalW * scale),
    height: Math.round(logicalH * scale)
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

function ensureOverlay() {
  if (overlayWin && !overlayWin.isDestroyed()) return overlayReady || Promise.resolve();
  const display = screen.getPrimaryDisplay();
  overlayWin = new BrowserWindow({
    x: display.bounds.x, y: display.bounds.y,
    width: display.bounds.width, height: display.bounds.height,
    // 微信式：全屏透明窗口，不铺静态截图，用户直接看到实时桌面；渲染层只画蒙层和选框。
    // 注意：不对透明窗口做 setOpacity 动态切换（之前「透明+setOpacity」组合在 Windows 上合成异常），
    // 每轮结束直接销毁、下轮新建，天然没有旧画面。
    frame: false, transparent: true, backgroundColor: '#00000000', alwaysOnTop: true,
    resizable: false, movable: false, skipTaskbar: true,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, '..', 'capture-preload.js'),
      contextIsolation: true, nodeIntegration: false
    }
  });
  overlayWin.setBounds(display.bounds);
  overlayReady = new Promise((resolve) => {
    let settled = false;
    const done = () => { if (!settled) { settled = true; resolve(); } };
    overlayWin.webContents.once('did-finish-load', done);
    // 窗口在 loadFile 完成前被取消销毁时也要放行，避免 showOverlay 永久挂起
    overlayWin.once('closed', done);
    const guard = setTimeout(done, 3000);
    if (guard.unref) guard.unref();
  });
  overlayWin.loadFile(path.join(__dirname, '..', 'renderer', 'capture.html'));
  overlayWin.on('closed', () => { overlayWin = null; overlayReady = null; });
  return overlayReady;
}

function prewarm() {
  ensureOverlay().catch((e) => logger.warn('[截图] 预加载遮罩失败', e.message));
  // 后台预热 GDI 抓屏助手，让首次截图也不用等 python 启动
  startGrabber().catch(() => {});
}

async function showOverlay(display, t0, overlayPromise) {
  // 透明遮罩窗口已并行重建，这里只等它就绪；不抓屏、不传图，启动即可框选实时桌面
  if (overlayPromise) await overlayPromise;
  else await ensureOverlay();
  if (cancelSeq >= captureSeq || cancelRequested) return false;
  if (!overlayWin || overlayWin.isDestroyed()) throw new Error('截图遮罩不可用');
  overlayWin.setBounds(display.bounds);
  // 等渲染层初始化完成（透明窗口无需解码图片，回执很快）后再显示。
  // 关键：等待期间若被取消（cancelSeq >= seq），必须立刻放弃显示，
  // 否则 1 秒兜底 timer 会在取消后 show 出空壳遮罩。
  const seq = captureSeq;
  let timer = null;
  let openGate = null;
  const ready = new Promise((resolve) => {
    const close = () => {
      ipcMain.removeListener('capture:ready', onReady);
      if (timer) clearTimeout(timer);
      if (overlayGate === openGate) overlayGate = null;
      resolve(cancelSeq >= seq || cancelRequested);
    };
    const onReady = () => close();
    timer = setTimeout(close, 1000); // 渲染层异常时兜底，不卡死截图
    ipcMain.on('capture:ready', onReady);
    openGate = close;
    overlayGate = close;
  });
  // 默认选区用工作区（不含任务栏），但遮罩窗口仍覆盖整屏——
  // workArea 相对 bounds 的偏移/尺寸交给渲染层，任务栏那条留在选区外被压暗。
  const work = display.workArea || display.bounds;
  overlayWin.webContents.send('capture:init', {
    viewW: display.bounds.width,
    viewH: display.bounds.height,
    workX: Math.round(work.x - display.bounds.x),
    workY: Math.round(work.y - display.bounds.y),
    workW: Math.round(work.width),
    workH: Math.round(work.height)
  });
  const canceledWhileWaiting = await ready;
  if (canceledWhileWaiting || cancelSeq >= seq || cancelRequested) return false;
  if (!overlayWin || overlayWin.isDestroyed()) throw new Error('截图遮罩已关闭');
  // 透明窗口 show 后，渲染层在可见状态下提交蒙层画面（rAF 在隐藏态不触发）。
  // 不对透明窗口做 setOpacity 切换——之前该组合在 Windows 上合成异常。
  overlayWin.show();
  overlayWin.focus();
  await new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      ipcMain.removeListener('capture:painted', onPainted);
      resolve();
    };
    const onPainted = () => finish();
    const timer = setTimeout(finish, 500); // 渲染层异常时兜底，不卡死截图
    ipcMain.on('capture:painted', onPainted);
    overlayWin.webContents.send('capture:paint');
  });
  if (cancelSeq >= seq || cancelRequested || !overlayWin || overlayWin.isDestroyed()) return false;
  logger.info('[截图] 进入选区 ' + (Date.now() - t0) + 'ms（实时桌面，无预抓屏）');
  return true;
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
  const t0 = Date.now();
  busy = true;
  cancelRequested = false;
  const seq = ++captureSeq;
  const mode = options.mode || 'rect';
  const delay = Math.max(0, Number(options.delay) || 0);
  try {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.hide();
    const display = screen.getPrimaryDisplay();
    if (delay > 0) {
      const proceed = await showCountdown(display, delay);
      if (!proceed) {
        busy = false;
        return { ok: false, reason: '已取消', canceled: true };
      }
    }
    if (cancelRequested) {
      busy = false;
      return { ok: false, reason: '已取消', canceled: true };
    }
    // 微信式：框选模式不预抓屏，透明遮罩直接框选实时桌面；窗口重建先行，尽量并行。
    const overlayPromise = mode === 'full' ? null : ensureOverlay();

    if (mode === 'full') {
      const image = await grabScreen(display);
      const result = await saveAndCopy(image);
      busy = false;
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('capture:result', result);
      return result;
    }

    const shown = await showOverlay(display, t0, overlayPromise);
    // 取消发生在初始化等待期间：showOverlay 已放弃显示，这里直接收尾，
    // 绝不设置 resolveCapture，否则 busy 会永久卡在 true、后续快捷键全部失效
    if (!shown || cancelSeq >= seq || cancelRequested) {
      if (seq === captureSeq) finish({ ok: false, reason: '已取消', canceled: true });
      return { ok: false, reason: '已取消', canceled: true };
    }
    return await new Promise((resolve) => { resolveCapture = resolve; });
  } catch (e) {
    logger.error('截图失败', e.message);
    closeOverlay();
    closeCountdown();
    busy = false;
    const result = { ok: false, reason: e.message };
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('capture:result', result);
    return result;
  } finally {
    // 只清理本轮的 busy，避免新一轮截图已经开始后被旧轮误清
    if (seq === captureSeq && !resolveCapture) busy = false;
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
    if (!pixels) return finish({ ok: false, reason: '截图数据已丢失' });
    // 微信式：确认这一刻才抓屏。必须先销毁透明窗口，避免把蒙层/选框一起截进去；
    // 留一帧时间给系统完成窗口销毁的合成，再抓屏。
    hideOverlay();
    await new Promise((r) => setTimeout(r, 50));
    let image;
    try {
      image = await grabScreen(screen.getPrimaryDisplay());
    } catch (e) {
      logger.error('[截图] 确认时抓屏失败', e.message);
      return finish({ ok: false, reason: '抓屏失败：' + e.message });
    }
    const imgSize = image.getSize();
    const sx = imgSize.width / (pixels.viewW || imgSize.width);
    const sy = imgSize.height / (pixels.viewH || imgSize.height);
    const rect = {
      x: Math.max(0, Math.round(pixels.x * sx)),
      y: Math.max(0, Math.round(pixels.y * sy)),
      width: Math.max(1, Math.min(Math.round(pixels.width * sx), imgSize.width)),
      height: Math.max(1, Math.min(Math.round(pixels.height * sy), imgSize.height))
    };
    const result = await saveAndCopy(image.crop(rect));
    // 主窗口保持隐藏，不弹通知、不唤起主窗口
    finish(result);
  });

  // 点 × / Esc 的取消走统一入口：放行等待中的 showOverlay，避免空壳遮罩与 busy 卡死
  ipcMain.on('capture:cancel', () => { cancel(); });
}

// 快捷键再次按下时取消进行中的截图（倒计时或框选遮罩）
function cancel() {
  if (!busy) return false;
  cancelRequested = true;
  cancelSeq = captureSeq;
  // 立刻放行正在等待渲染层 ready 的 showOverlay，避免它超时后显示空壳遮罩
  if (overlayGate) { const gate = overlayGate; overlayGate = null; gate(); }
  finish({ ok: false, reason: '已取消', canceled: true });
  return true;
}

module.exports = { register, setMainWindow, startCapture, cancel, prewarm };
