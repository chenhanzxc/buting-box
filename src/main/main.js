'use strict';

const path = require('path');
const fs = require('fs');
const { app, BrowserWindow, ipcMain, Tray, Menu, Notification, shell, nativeImage, dialog, globalShortcut, screen } = require('electron');
const config = require('./config');
const store = require('./store');
const logger = require('./logger');
const { atomicWriteJson, readJsonSafe } = require('./json-store');
const { Scheduler } = require('./scheduler');
const qzone = require('./modules/qzone');
const updater = require('./updater');
const screenshot = require('./screenshot');
const fallback = require('./fallback');
const clipboardHistory = require('./cliphistory');
const tools = require('./tools');
const softwareWatch = require('./software-watch');
const notifications = require('./notifications');
const uninstall = require('./uninstall');
const autoLogin = require('./auto-login');
const qqBot = require('./qq-bot');
const dataBackup = require('./data-backup');

let win = null;
let tray = null;
let calcWin = null;
let clipWin = null;
let notifWin = null;
let clipSnapTimer = null;
let softwareWatchTimer = null;
let softwareWatchBusy = false;
let clipboardFocusHwnd = ''; // 打开剪贴板面板前的窗口句柄，点击记录后要把焦点还给它
let currentTheme = 'light';
let themeTimer = null;
let lastResult = null;
const CLIP_PANEL_WIDTH = 360;
let activeShortcuts = {};
app.isQuitting = false;
// 显示名统一为「不停、百宝箱」后，仍把用户数据固定在原来的 buting-box 目录，
// 避免历史设置、剪贴板、QQ 空间登录态被迁到新目录后读不到。
app.setPath('userData', path.join(app.getPath('appData'), 'buting-box'));
// 托盘常驻工具不需要 GPU 加速，也避免部分机器上的 GPU 缓存冲突
app.disableHardwareAcceleration();
app.commandLine.appendSwitch('disable-gpu');
app.commandLine.appendSwitch('disable-gpu-compositing');
app.commandLine.appendSwitch('disable-software-rasterizer');
app.commandLine.appendSwitch('no-sandbox');

const scheduler = new Scheduler(() => runTask(false), (...args) => logger.info('[调度器]', ...args), nextRunTarget);
// 12-16 每日自检：每天 22:30 演练发说说流程（不点发表），失败/配图重复时 QQ 通知。
// 独立调度器，22:30 与正式发送窗口（23:00+随机）错开；共用 profile 时靠单实例锁串行。
const SELF_CHECK_TIME = '22:30';
const selfCheckScheduler = new Scheduler(() => runSelfCheck(), (...args) => logger.info('[自检调度]', ...args));
let selfCheckBusy = false;

// 早睡说说：启动时先摇出当天精确执行时间，面板据此显示，调度器也按这个时间触发。
const SCHEDULE_KEYS = ['enabled', 'time', 'randomDelay', 'delayMin', 'delayMax'];

function scheduleChanged(before, after) {
  return SCHEDULE_KEYS.some((key) => String(before && before[key]) !== String(after && after[key]));
}

function computeRunTarget(settings, baseDay = new Date()) {
  const time = /^([01]\d|2[0-3]):[0-5]\d$/.test(settings && settings.time) ? settings.time : '23:00';
  const [hour, minute] = time.split(':').map(Number);
  const base = new Date(baseDay);
  base.setHours(hour, minute, 0, 0);
  if (!settings || !settings.randomDelay) return base;
  const min = Math.max(0, Number(settings.delayMin) || 1);
  const max = Math.max(min, Number(settings.delayMax) || 59);
  const minutes = min + Math.floor(Math.random() * (max - min + 1));
  return new Date(base.getTime() + minutes * 60 * 1000);
}

function ensureRunTarget(settings, now = new Date(), force = false) {
  if (!force && settings && settings.nextRunAt) {
    const parsed = new Date(settings.nextRunAt);
    if (!isNaN(parsed.getTime()) && parsed.getTime() > now.getTime()) return parsed;
  }
  let target = computeRunTarget(settings, now);
  if (target.getTime() <= now.getTime()) {
    const tomorrow = new Date(now);
    tomorrow.setDate(tomorrow.getDate() + 1);
    target = computeRunTarget(settings, tomorrow);
  }
  return target;
}

function saveRunTarget(settings, target) {
  return store.save({ ...settings, nextRunAt: target.toISOString() });
}

function nextRunTarget() {
  const settings = store.load();
  if (!settings.enabled) return null;
  const target = ensureRunTarget(settings, new Date(), true);
  saveRunTarget(settings, target);
  return target;
}

// AppSecret 只在主进程内存/磁盘中使用，绝不把明文回传给渲染层。
// 渲染层 secret 输入框本来就不回显（留空表示"不修改"），这里返回占位值即可满足展示需要；
// applySettings 会把该占位值还原成已保存的真实密钥，避免用户保存设置时把密钥覆盖成占位符。
const SECRET_PLACEHOLDER = '（已保存，留空不修改）';

function publicSettings(settings) {
  const out = { ...(settings || {}) };
  if (out.qqBotAppSecret) out.qqBotAppSecret = SECRET_PLACEHOLDER;
  return out;
}

function withRuntimeInfo(settings) {
  return {
    ...publicSettings(settings),
    sentToday: fs.existsSync(getSentMarkerPath()),
    effectiveBackupDir: dataBackup.effectiveBackupDir()
  };
}

// ---------- 主题：固定浅/深 或 按时间自动 ----------
function parseThemeTime(value) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(value || '').trim());
  if (!m) return 19 * 60;
  const h = Math.min(23, parseInt(m[1], 10));
  const min = Math.min(59, parseInt(m[2], 10));
  return h * 60 + min;
}

function resolveTheme(settings) {
  const mode = settings && settings.themeMode;
  if (mode === 'light' || mode === 'dark') return mode;
  if (mode === 'auto') {
    const now = new Date();
    const cur = now.getHours() * 60 + now.getMinutes();
    return cur >= parseThemeTime(settings.themeTime) ? 'dark' : 'light';
  }
  // 老配置没有 themeMode：沿用原 theme 字段
  return settings && settings.theme === 'dark' ? 'dark' : 'light';
}

// 主窗口去掉系统边框，标题栏由渲染层自绘（与侧栏/内容区无缝同色）。
// 窗口底色跟 --bg 保持一致，避免冷启动或主题切换瞬间露出异色底。
function windowBgFor(theme) {
  return theme === 'dark' ? '#17181d' : '#f4f5f8';
}

function applyWindowBackground(theme) {
  if (!win || win.isDestroyed()) return;
  try { win.setBackgroundColor(windowBgFor(theme)); } catch (e) { /* ignore */ }
}

function broadcastTheme(theme) {
  currentTheme = theme;
  applyWindowBackground(theme);
  for (const w of [win, calcWin, clipWin, notifWin, shutdownWin]) {
    if (w && !w.isDestroyed()) w.webContents.send('theme:set', theme);
  }
}

// 每分钟核对一次自动模式是否跨过切换点；系统休眠唤醒后也能在 1 分钟内纠正
function startThemeTimer() {
  if (themeTimer) clearInterval(themeTimer);
  themeTimer = setInterval(() => {
    if (app.isQuitting) return;
    const next = resolveTheme(store.load());
    if (next !== currentTheme) broadcastTheme(next);
  }, 60 * 1000);
  themeTimer.unref && themeTimer.unref();
}

function getIcon() {
  const iconPath = path.join(__dirname, '..', '..', 'build', 'tray.ico');
  const icon = nativeImage.createFromPath(iconPath);
  if (!icon.isEmpty()) return icon;
  return nativeImage.createFromDataURL(
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAOElEQVR42mP8z8Dwn4GBgYGJgYGB8YOBgYGBEQYGBgYGRgYGBkYGBgYFRgYGBgYGBgYGBgYGBgYGBAAAAnwUBgQvWQtwAAAAASUVORK5CYII='
  );
}

// 把界面里录制的快捷键（如 Ctrl+Shift+K）规范化为 Electron accelerator
function normalizeShortcut(value) {
  if (typeof value !== 'string') return '';
  const parts = value.split('+').map((s) => s.trim()).filter(Boolean);
  if (!parts.length) return '';
  const out = [];
  for (const p of parts) {
    const k = p.toLowerCase();
    if (k === 'ctrl' || k === 'control' || k === 'commandorcontrol') out.push('CommandOrControl');
    else if (k === 'cmd' || k === 'meta' || k === 'super') out.push('Command');
    else if (k === 'alt' || k === 'option') out.push('Alt');
    else if (k === 'shift') out.push('Shift');
    else if (/^f([1-9]|1[0-2])$/.test(k)) out.push(k.toUpperCase());
    else if (/^[a-z]$/.test(k)) out.push(k.toUpperCase());
    else if (/^[0-9]$/.test(k)) out.push(k);
    else return '';
  }
  return out.join('+');
}

// 可配置的全局快捷键。菜单只展示文字，避免菜单 accelerator 与全局快捷键重复触发。
const SHORTCUT_DEFS = [
  { key: 'clipboard', label: '剪贴板面板', setting: 'clipboardShortcut', default: 'Alt+A', run: () => toggleClipboardWindow() },
  { key: 'calculator', label: '计算器', setting: 'calculatorShortcut', default: 'Alt+D', run: () => toggleCalculatorWindow() },
  { key: 'capture', label: '截图工具', setting: 'captureShortcut', default: 'Alt+S', run: () => toggleCaptureShortcut() },
  { key: 'mainWindow', label: '显示 / 隐藏主窗口', setting: 'mainWindowShortcut', default: 'CommandOrControl+Alt+Z', run: () => (win && win.isVisible() ? win.hide() : showWindow()) },
  { key: 'post', label: '立即发送说说', setting: 'postShortcut', default: 'CommandOrControl+Shift+Alt+P', run: () => { runTask(true); } }
];

function desiredShortcut(def, settings) {
  return normalizeShortcut(settings && settings[def.setting]) || def.default;
}

function displayShortcut(acc) {
  return String(acc || '').replace(/CommandOrControl/g, 'Ctrl').replace(/Command/g, 'Win').replace(/\+/g, ' + ');
}

// 统一注册全部快捷键；失败时恢复该功能的原快捷键，结果按 key 返回给界面
function applyShortcuts(settings) {
  const previous = { ...activeShortcuts };
  for (const def of SHORTCUT_DEFS) {
    const acc = previous[def.key];
    if (acc) { try { globalShortcut.unregister(acc); } catch (e) { /* ignore */ } }
    delete activeShortcuts[def.key];
  }
  const results = {};
  const used = new Map();
  for (const def of SHORTCUT_DEFS) {
    const acc = desiredShortcut(def, settings);
    if (used.has(acc)) {
      results[def.key] = { ok: false, accelerator: acc, reason: '与「' + used.get(acc) + '」重复' };
      continue;
    }
    used.set(acc, def.label);
    let ok = false;
    try { ok = globalShortcut.register(acc, def.run); } catch (e) { /* ignore */ }
    if (ok) {
      activeShortcuts[def.key] = acc;
      results[def.key] = { ok: true, accelerator: acc };
      if (previous[def.key] !== acc) logger.info('[快捷键] ' + def.label + '：' + acc);
      continue;
    }
    const old = previous[def.key];
    let restored = false;
    if (old) { try { restored = globalShortcut.register(old, def.run); } catch (e) { /* ignore */ } }
    if (restored) activeShortcuts[def.key] = old;
    results[def.key] = { ok: false, accelerator: acc, reason: '被其他软件占用或不受支持' };
    logger.warn('[快捷键] ' + def.label + ' 注册失败：' + acc + (restored ? '，已恢复 ' + old : ''));
  }
  return results;
}

// ---------- 截图：快捷键直接按主窗口保存的延迟启动 ----------
function captureOptions() {
  const s = store.load() || {};
  const delay = Math.min(60, Math.max(0, Number(s.captureDelay) || 0));
  return { delay, mode: s.captureMode === 'full' ? 'full' : 'rect' };
}

function runCapture(options) {
  screenshot.startCapture(options).catch((e) => logger.warn('[截图] 启动失败:', e.message));
}

// 快捷键 / 菜单统一入口：不再弹延迟选择面板，直接按截图页保存的延迟与模式截图
function triggerCaptureShortcut() {
  const opts = captureOptions();
  logger.info('[截图] 直接开始：' + opts.mode + '，延迟 ' + opts.delay + ' 秒');
  runCapture(opts);
}

// 截图快捷键只负责启动，不负责取消：取消统一走框选工具条的 × 或 Esc。
// 之前做「再按一次取消」需要防键盘自动重复的闸门，既拖慢启动又会误吞主动按键；
// 去掉 toggle 后无需任何闸门——截图进行中 startCapture 的 busy 检查会挡住重复触发，
// 用户短按即启动，按住不放也只是被 busy 挡掉，不会误取消。
function toggleCaptureShortcut() {
  triggerCaptureShortcut();
}

// 录制时临时停用全部快捷键，避免按到已有组合键时误触发功能
function setShortcutRecording(value) {
  if (!!value) {
    for (const def of SHORTCUT_DEFS) {
      const acc = activeShortcuts[def.key];
      if (acc) { try { globalShortcut.unregister(acc); } catch (e) { /* ignore */ } }
      delete activeShortcuts[def.key];
    }
    logger.info('[快捷键] 录制中，已临时停用全部快捷键');
  } else {
    applyShortcuts(store.load());
  }
}

// 截图期间临时停用本应用自己的全局快捷键，结束/取消后自动恢复
screenshot.setCaptureHooks({
  onSuspend: (suspended) => {
    if (suspended) {
      for (const def of SHORTCUT_DEFS) {
        const acc = activeShortcuts[def.key];
        if (acc) { try { globalShortcut.unregister(acc); } catch (e) { /* ignore */ } }
        delete activeShortcuts[def.key];
      }
      logger.info('[截图] 截图期间已临时停用本应用快捷键');
    } else {
      applyShortcuts(store.load());
      logger.info('[截图] 截图结束，已恢复本应用快捷键');
    }
  }
});

function setAppMenu() {
  // 顶部「文件/编辑/视图/窗口/帮助」菜单栏在本应用里没有实际作用：
  // 所有入口（显示隐藏、计算器、截图、剪贴板、发送、检查更新、退出）都在系统托盘菜单，
  // 编辑/全选等快捷键由 Chromium 原生处理。移除后界面更干净。
  Menu.setApplicationMenu(null);
}

// 开机自启时带 --autostart 参数：窗口在后台创建，不弹出来，只在托盘待命
function isAutoStartLaunch() {
  return process.argv.includes('--autostart');
}

// 窗口 hide 久了再 show，后台节流 + GPU 全禁会回收合成帧缓冲，直接显示会停在空白帧（白屏）。
// 三层递进：① invalidate + 渲染进程真实改样式产出新帧；② 70ms 补帧并强制合成器出一帧位图；
// ③ 若渲染进程 500ms 内无回执，说明页面未响应重绘，尺寸抖动强制 DWM 重建，仍无果则重载。
const repaintStates = new WeakMap();
function repaintWindow(win) {
  if (!win || win.isDestroyed()) return;
  const state = repaintStates.get(win) || { ok: false, lastAt: 0, timer: null, fallbackTimer: null };
  const now = Date.now();
  if (now - state.lastAt < 120) return; // show 事件与 showWindow() 会连着触发，避免重复重绘
  state.lastAt = now;
  state.ok = false;
  clearTimeout(state.timer);
  clearTimeout(state.fallbackTimer);
  repaintStates.set(win, state);

  const wc = win.webContents;
  try { wc.invalidate(); } catch (e) { /* ignore */ }
  try { wc.send('window:repaint'); } catch (e) { /* ignore */ }

  state.timer = setTimeout(() => {
    if (!win || win.isDestroyed()) return;
    try {
      wc.invalidate();
      // capturePage 会强制合成器产出并拷贝一帧，兜底 DWM 仍持着旧空白缓冲的情况
      const p = wc.capturePage();
      if (p && typeof p.catch === 'function') p.catch(() => {});
    } catch (e) { /* ignore */ }
  }, 70);

  state.fallbackTimer = setTimeout(() => {
    if (!win || win.isDestroyed() || state.ok) return;
    logger.warn('[重绘] 窗口未返回重绘回执，尝试尺寸抖动强制刷新');
    try {
      const [width, height] = win.getContentSize();
      win.setContentSize(width + 1, height);
      setTimeout(() => {
        if (!win || win.isDestroyed()) return;
        try { win.setContentSize(width, height); } catch (e) { /* ignore */ }
        setTimeout(() => {
          if (!win || win.isDestroyed() || state.ok) return;
          logger.warn('[重绘] 尺寸抖动后仍无回执，重载页面恢复显示');
          try { wc.reload(); } catch (e) { /* ignore */ }
        }, 300);
      }, 80);
    } catch (e) { /* ignore */ }
  }, 500);
}

ipcMain.on('window:repainted', (event) => {
  const target = BrowserWindow.fromWebContents(event.sender);
  if (!target) return;
  const state = repaintStates.get(target);
  if (state) state.ok = true;
});

function createWindow() {
  const startHidden = isAutoStartLaunch();
  const bg = windowBgFor(resolveTheme(store.load()));
  win = new BrowserWindow({
    // 2026-12-04：默认尺寸按用户当前调整的窗口大小固定
    width: 1152,
    height: 756,
    // 不小于 880：低于 800 会触发响应式里侧栏缩窄，挤坏左上角的品牌区布局
    minWidth: 880,
    minHeight: 560,
    title: '不停、百宝箱',
    icon: path.join(__dirname, '..', '..', 'build', 'icon.ico'),
    // 隐藏原生标题栏且关闭 thickFrame：Windows 默认会给带厚边框的窗口画 1px DWM 边框，
    // 浅色系统主题下就是那圈突兀白边，backgroundColor / setAccentColor 都改不了它；
    // 关掉厚边框后由页面自绘 32px 标题栏，边缘拖拽缩放由 titlebar.js 补回。
    titleBarStyle: 'hidden',
    thickFrame: false,
    backgroundColor: bg,
    show: !startHidden,
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false
    }
  });
  // 隐藏 Windows 系统窗口按钮（标题栏完全由页面自绘，避免两套按钮重叠）
  try { if (typeof win.setWindowButtonVisibility === 'function') win.setWindowButtonVisibility(false); } catch (e) { /* ignore */ }
  // 冷启动 HWND 刚建好时补一次底色与边框色，避免首帧露出系统默认白底/白边
  for (const delay of [300, 1200]) {
    setTimeout(() => {
      applyWindowBackground(resolveTheme(store.load()));
      try { if (typeof win.setWindowButtonVisibility === 'function') win.setWindowButtonVisibility(false); } catch (e) { /* ignore */ }
    }, delay);
  }
  win.on('maximize', () => { if (win && !win.isDestroyed()) win.webContents.send('window:maximized', true); });
  win.on('unmaximize', () => { if (win && !win.isDestroyed()) win.webContents.send('window:maximized', false); });
  win.on('show', () => repaintWindow(win));
  if (startHidden) logger.info('[开机自启] 窗口已在后台启动，最小化到托盘');
  win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  screenshot.setMainWindow(win);
  win.on('close', (e) => {
    if (store.load().minimizeToTray && !app.isQuitting) {
      e.preventDefault();
      win.hide();
      logger.info('窗口已隐藏到托盘');
    }
  });
  win.on('closed', () => { win = null; });
}

// 主窗口高度只跟随左侧菜单自然高度；右侧内容由渲染层独立滚动。
// 主进程仍按当前屏幕可用高度限幅，避免菜单底部按钮被顶出屏幕。
function fitMainWindowToSidebar(sidebarHeight) {
  if (!win || win.isDestroyed()) return;
  const display = screen.getDisplayMatching(win.getBounds()) || screen.getPrimaryDisplay();
  const work = display.workArea;
  const minH = 560;
  const [width, current] = win.getContentSize();
  const chromeH = Math.max(0, win.getBounds().height - current); // 标题栏等外框高度
  const maxH = Math.max(minH, work.height - chromeH - 4);
  const value = Number(sidebarHeight);
  // 页面内自绘标题栏占 32px，窗口内容高度要把这部分算进去
  const target = Number.isFinite(value) ? Math.max(minH, Math.min(Math.round(value) + 32, maxH)) : minH;
  if (Math.abs(current - target) < 2) return;
  win.setContentSize(width, target);
  const bounds = win.getBounds();
  if (bounds.y + bounds.height > work.y + work.height) {
    win.setPosition(bounds.x, Math.max(work.y, work.y + work.height - bounds.height - 8));
  }
}

function showWindow() {
  if (!win) {
    createWindow();
  }
  if (!win) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
  repaintWindow(win);
}

function openCalculator() {
  if (calcWin && !calcWin.isDestroyed()) {
    if (calcWin.isMinimized()) calcWin.restore();
    calcWin.show();
    calcWin.focus();
    repaintWindow(calcWin);
    return;
  }
  calcWin = new BrowserWindow({
    width: 320,
    height: 560,
    minWidth: 320,
    minHeight: 560,
    title: '计算器',
    resizable: false,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false
    }
  });
  // 只移除计算器自己的菜单栏，主窗口的中文菜单栏保持不动
  if (process.platform !== 'darwin') calcWin.removeMenu();
  calcWin.setIcon(getIcon());
  calcWin.on('show', () => repaintWindow(calcWin));
  calcWin.loadFile(path.join(__dirname, '..', 'renderer', 'calculator.html'));
  calcWin.webContents.on('did-finish-load', () => {
    if (calcWin && !calcWin.isDestroyed()) calcWin.webContents.send('theme:set', currentTheme);
  });
  // 页面真正可绘制时才显示，消除冷启动白底
  calcWin.once('ready-to-show', () => {
    if (calcWin && !calcWin.isDestroyed()) calcWin.show();
  });
  calcWin.on('closed', () => {
    calcWin = null;
  });
}

// 再按一次计算器快捷键关闭窗口；最小化时先恢复
function toggleCalculatorWindow() {
  if (calcWin && !calcWin.isDestroyed() && calcWin.isVisible() && !calcWin.isMinimized()) {
    calcWin.close();
    logger.info('[快捷键] 计算器窗口已关闭');
    return;
  }
  openCalculator();
}

function clipPanelBounds() {
  const area = screen.getPrimaryDisplay().workArea;
  return {
    x: area.x + area.width - CLIP_PANEL_WIDTH,
    y: area.y,
    width: CLIP_PANEL_WIDTH,
    height: area.height
  };
}

function notifyClipboardPaused(paused) {
  if (clipWin && !clipWin.isDestroyed()) clipWin.webContents.send('clipboard:pause', !!paused);
}

// 主进程抓到新剪贴板条目后，立即通知面板刷新（面板轮询仅作兜底）
function notifyClipboardChanged() {
  if (clipWin && !clipWin.isDestroyed()) clipWin.webContents.send('clipboard:changed');
}

function hwndToString(handle) {
  if (!handle || !handle.length) return '';
  try {
    return handle.length === 8 ? handle.readBigUInt64LE().toString() : handle.readUInt32LE(0).toString();
  } catch (e) {
    return '';
  }
}

// 常驻 PowerShell 助手：只在启动时编译一次 Add-Type，之后取焦点/发按键都是毫秒级
let focusHelper = null;
let focusBuffer = '';
let focusPending = [];

function ensureFocusHelper() {
  if (focusHelper && !focusHelper.killed) return focusHelper;
  const { spawn } = require('child_process');
  const script = path.join(__dirname, '..', '..', 'tools', 'win_focus_helper.ps1');
  focusHelper = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script], {
    stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true
  });
  focusHelper.stdout.on('data', (buf) => {
    focusBuffer += buf.toString();
    let idx;
    while ((idx = focusBuffer.indexOf('\n')) >= 0) {
      const line = focusBuffer.slice(0, idx).trim();
      focusBuffer = focusBuffer.slice(idx + 1);
      const resolve = focusPending.shift();
      if (resolve) resolve(line);
    }
  });
  focusHelper.on('exit', () => {
    focusHelper = null;
    focusPending.splice(0).forEach((resolve) => resolve(''));
  });
  return focusHelper;
}

function helperCommand(cmd, timeoutMs = 2500) {
  if (process.platform !== 'win32') return Promise.resolve('');
  return new Promise((resolve) => {
    const child = ensureFocusHelper();
    if (!child) { resolve(''); return; }
    const timer = setTimeout(() => {
      const i = focusPending.indexOf(wrapped);
      if (i >= 0) focusPending.splice(i, 1);
      resolve('');
    }, timeoutMs);
    const wrapped = (line) => { clearTimeout(timer); resolve(line); };
    focusPending.push(wrapped);
    child.stdin.write(cmd + '\n');
  });
}

// 打开剪贴板面板之前调用，记住用户原本在哪个输入框
async function getForegroundHwnd() {
  return helperCommand('focus');
}

async function rememberClipboardCaller() {
  const hwnd = await getForegroundHwnd();
  if (!hwnd) return;
  const panelHwnd = clipWin && !clipWin.isDestroyed() ? hwndToString(clipWin.getNativeWindowHandle()) : '';
  if (hwnd !== panelHwnd) {
    clipboardFocusHwnd = hwnd;
    logger.info('[剪贴板] 记录粘贴目标窗口', hwnd, '面板', panelHwnd || '-');
  }
}

// 把焦点还给原窗口并发送 Ctrl+V，模拟 Win10 剪贴板历史“点一下就粘贴”
// 注意：普通权限客户端无法向高权限窗口（管理员微信/QQ/WorkBuddy）注入模拟按键（UIPI），
// 这类窗口由 pasteClipboardValue 先检测到并在面板提示手动 Ctrl+V；不提权、无 1-2 秒助手延迟。
async function pasteToHwnd(hwnd) {
  if (process.platform !== 'win32') return;
  const h = /^-?\d+$/.test(String(hwnd)) ? String(hwnd) : '0';
  logger.info('[剪贴板] 发送粘贴到窗口', h);
  await helperCommand('paste ' + h);
}

// 面板显示时不激活窗口：当前输入框保持焦点，可以像 Win10 剪贴板那样继续打字。
// 代价是面板内的键盘事件收不到，所以面板可见期间临时占用全局 Esc 来关闭（hide 后立即注销，不常驻干扰其他软件）。
function registerClipboardEsc() {
  try {
    if (!globalShortcut.isRegistered('Escape')) {
      globalShortcut.register('Escape', () => {
        if (clipWin && !clipWin.isDestroyed() && clipWin.isVisible()) hideClipboardWindow();
      });
    }
  } catch (e) { /* 注册失败时仍可用 Alt+A 或面板 × 关闭 */ }
}
function unregisterClipboardEsc() {
  try { globalShortcut.unregister('Escape'); } catch (e) { /* ignore */ }
}

async function openClipboardWindow() {
  await rememberClipboardCaller();
  if (clipWin && !clipWin.isDestroyed()) {
    if (clipWin.isMinimized()) clipWin.restore();
    clipWin.setSkipTaskbar(true);
    clipWin.setAlwaysOnTop(true, 'floating');
    clipWin.showInactive();
    repaintWindow(clipWin);
    return;
  }
  const bounds = clipPanelBounds();
  clipWin = new BrowserWindow({
    ...bounds,
    minWidth: CLIP_PANEL_WIDTH,
    maxWidth: CLIP_PANEL_WIDTH,
    title: '剪贴板历史',
    frame: false,
    hasShadow: true,
    resizable: false,
    show: false,
    skipTaskbar: true,
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false
    }
  });
  // 独立面板不需要主菜单；深色/浅色跟随主窗口主题
  if (process.platform !== 'darwin') clipWin.removeMenu();
  clipWin.setIcon(getIcon());
  // 普通置顶：盖住普通窗口，但不压住截图遮罩/关机倒计时（screen-saver 层）
  clipWin.setAlwaysOnTop(true, 'floating');
  clipWin.loadFile(path.join(__dirname, '..', 'renderer', 'clipboard.html'));
  clipWin.webContents.on('did-finish-load', () => {
    if (clipWin && !clipWin.isDestroyed()) {
      clipWin.webContents.send('theme:set', currentTheme);
      clipWin.showInactive();
      repaintWindow(clipWin);
    }
  });
  // 始终吸附在屏幕右侧竖条，拖动后自动归位
  clipWin.on('moved', () => {
    if (!clipWin || clipWin.isDestroyed() || clipWin.isMinimized() || clipSnapTimer) return;
    const target = clipPanelBounds();
    if (Math.abs(clipWin.getBounds().x - target.x) <= 2) return;
    clipSnapTimer = setTimeout(() => { clipSnapTimer = null; }, 120);
    clipWin.setPosition(target.x, target.y);
  });
  // 最小化 / 隐藏后暂停面板刷新，后台不空转
  clipWin.on('minimize', () => { clipWin.setSkipTaskbar(true); unregisterClipboardEsc(); notifyClipboardPaused(true); });
  clipWin.on('hide', () => { unregisterClipboardEsc(); notifyClipboardPaused(true); });
  clipWin.on('restore', () => { clipWin.setSkipTaskbar(true); registerClipboardEsc(); notifyClipboardPaused(false); repaintWindow(clipWin); });
  clipWin.on('show', () => { registerClipboardEsc(); notifyClipboardPaused(false); repaintWindow(clipWin); });
  // 用户从面板切回别的输入框时，更新“粘贴目标”窗口
  clipWin.on('blur', () => rememberClipboardCaller());
  clipWin.on('closed', () => { unregisterClipboardEsc(); clipWin = null; notifyClipboardPaused(false); });
}

// 全局快捷键：面板已打开时再按一次就收起；最小化 / 隐藏时按则恢复。
// 用 hide 而非 close 保留窗口实例，下次唤起直接 show，避免重建窗口+重载页面+重拉历史的冷启动。
function toggleClipboardWindow() {
  if (clipWin && !clipWin.isDestroyed() && clipWin.isVisible() && !clipWin.isMinimized()) {
    clipWin.hide();
    return;
  }
  openClipboardWindow();
}

// 面板内关闭按钮 / Esc 也只隐藏，不销毁窗口，保持下次唤起为热启动
function hideClipboardWindow() {
  if (clipWin && !clipWin.isDestroyed()) clipWin.hide();
}

// 目标窗口权限比客户端高时 UIPI 会拦掉模拟按键，发了也贴不进去。
// 这里只做检测：elevated → 交给面板提示用户手动 Ctrl+V，不发无效按键。
// 查询失败返回 unknown/same，一律走原来的粘贴路径，避免误判导致功能倒退。
async function targetWindowIsElevated(hwnd) {
  if (process.platform !== 'win32') return false;
  const h = /^-?\d+$/.test(String(hwnd)) ? String(hwnd) : '0';
  if (h === '0') return false;
  try {
    const cmp = String(await helperCommand('cmp ' + h, 1200)).trim();
    logger.info('[剪贴板] 目标窗口权限比较', h, cmp || 'unknown');
    return cmp === 'elevated';
  } catch (e) {
    return false;
  }
}

// 写入剪贴板后的统一收尾：elevated 检测 → 收起面板 → 焦点还给原窗口 → 直接粘贴。
// 历史记录与常用语共用，保证两者的粘贴行为完全一致。
async function finishPaste(r) {
  if (!r.ok) return r;

  const elevated = await targetWindowIsElevated(clipboardFocusHwnd);
  if (elevated) {
    // 面板先留着，让渲染层的 toast 看得见；随后自动收起，用户去目标窗口按 Ctrl+V。
    setTimeout(() => {
      if (clipWin && !clipWin.isDestroyed() && clipWin.isVisible()) clipWin.hide();
    }, 3400);
    return { ok: true, type: r.type, elevated: true };
  }

  if (clipWin && !clipWin.isDestroyed() && clipWin.isVisible()) clipWin.hide();
  // hide() 后焦点回到原输入框是异步的，立刻读前台窗口可能还是面板。
  // 留一帧时间让 Windows 完成焦点切换，否则助手会误判目标窗口、多此一举地
  // SetForegroundWindow，反而把 Chromium 输入框里的光标焦点重置掉。
  await new Promise((resolve) => setTimeout(resolve, 120));
  await pasteToHwnd(clipboardFocusHwnd);
  return { ok: true, type: r.type };
}

// 点击历史记录：写回剪贴板 → 统一收尾（含直接粘贴）
async function pasteClipboardValue(id) {
  return finishPaste(await clipboardHistory.writeById(id));
}

// 点击常用语：写回剪贴板 + 次数 +1 → 统一收尾（含直接粘贴）
async function pastePhraseValue(id) {
  return finishPaste(await clipboardHistory.writePhraseById(id));
}

function createTray() {
  tray = new Tray(getIcon());
  tray.setToolTip('不停、百宝箱');
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: '显示 / 隐藏主窗口', click: () => (win && win.isVisible() ? win.hide() : showWindow()) },
    { label: '计算器', click: () => toggleCalculatorWindow() },
    { label: '剪贴板历史…', click: () => openClipboardWindow() },
    { label: '延迟截图…', click: () => { showWindow(); win.webContents.send('nav:go', 'capture'); } },
    { label: '立即发送一次说说', click: () => runTask(true) },
    { label: '检查更新', click: () => checkUpdateAndNotify(false) },
    { type: 'separator' },
    { label: '退出', click: () => { app.isQuitting = true; app.quit(); } }
  ]));
  tray.on('double-click', showWindow);
}

// 12-23 修复：marker 归属「任务触发当天」而非「完成当天」。
// 12-21 23:59 触发、12-22 00:00:01 成功后旧逻辑按完成时刻写下
// sent-2026-12-22.marker，占掉 12-22 名额，导致第二天 23:51 被去重静默跳过。
function getSentMarkerPath(targetDate) {
  const day = targetDate || new Date().toLocaleDateString('sv-SE');
  return path.join(app.getPath('userData'), 'logs', `sent-${day}.marker`);
}

function markSentToday(targetDate) {
  try {
    const marker = getSentMarkerPath(targetDate);
    fs.mkdirSync(path.dirname(marker), { recursive: true });
    fs.writeFileSync(marker, new Date().toLocaleString('zh-CN', { hour12: false }), 'utf8');
  } catch (e) {
    logger.warn('写入发送标记失败:', e.message);
  }
}

// 12-25：明确失败后自动补发一次（20 分钟后），避免一次偶发崩溃就整天漏发。
// 只补「退出码 1 且未确认发表」；待确认(2)、需扫码的登录态失效、手动触发一律不补，
// 防止重复发说说或反复弹无效失败通知。补发沿用原触发日，跨零点也不会占次日名额。
const RETRY_DELAY_MS = 20 * 60 * 1000;
let retryTimer = null;
let retryTargetDate = '';
const retriedDates = new Set();

function clearRetryTimer() {
  if (retryTimer) {
    clearTimeout(retryTimer);
    retryTimer = null;
  }
  retryTargetDate = '';
}

function scheduleRetry(targetDate) {
  if (retryTimer || retriedDates.has(targetDate)) return false;
  const deadline = new Date(`${targetDate}T00:30:00`);
  deadline.setDate(deadline.getDate() + 1);
  const fireAt = Date.now() + RETRY_DELAY_MS;
  if (fireAt > deadline.getTime()) {
    logger.info('[失败补发] 已过次日 00:30，不再安排补发:', targetDate);
    return false;
  }
  retriedDates.add(targetDate);
  retryTargetDate = targetDate;
  retryTimer = setTimeout(() => {
    const day = retryTargetDate;
    retryTimer = null;
    retryTargetDate = '';
    const s = store.load();
    if (!s.enabled || fs.existsSync(getSentMarkerPath(day))) {
      logger.info('[失败补发] 条件已变化（定时关闭或已有标记），跳过补发:', day);
      return;
    }
    logger.info('[失败补发] 20 分钟后自动补发一次:', day);
    runTask(false, { targetDate: day, isRetry: true });
  }, RETRY_DELAY_MS);
  if (retryTimer.unref) retryTimer.unref();
  logger.info(`[失败补发] 已安排 ${new Date(fireAt).toLocaleString('zh-CN', { hour12: false })} 自动补发一次（归属 ${targetDate}）`);
  return true;
}

// QQ 机器人推送发说说结果：只在开关开启且已完成握手时发送，失败写入通知中心与日志，绝不影响发说说主流程。
async function pushToQQBot(title, body) {
  const s = store.load();
  if (!s.qqBotPush || !s.qqBotOpenid) return;
  const content = `【不停、百宝箱】${title}\n${body}`;
  const r = await qqBot.sendText({
    appId: s.qqBotAppId, appSecret: s.qqBotAppSecret, openid: s.qqBotOpenid, text: content, logger
  });
  if (r.ok) {
    logger.info('[QQ机器人] 已推送到 QQ 单聊');
  } else {
    logger.warn('[QQ机器人] 推送失败:', r.error);
    pushNotice({ type: 'qqbot', title: 'QQ 机器人推送失败', body: r.error });
  }
  return r;
}

// 12-16 每日自检：22:30 自动演练发说说完整流程（不点发表），
// 从 stdout 的 SELFCHECK_* 标记判定「流程是否异常 / 配图是否重复」。
// 只有异常或重复才通知（QQ 机器人 + 消息中心）；一切正常则静默，不打扰。
function parseSelfCheck(stdout = '') {
  const pick = (key) => {
    const m = stdout.match(new RegExp(`^${key}=(.+)$`, 'm'));
    return m ? m[1].trim() : '';
  };
  return {
    key: pick('SELFCHECK_IMAGE_KEY'),
    source: pick('SELFCHECK_IMAGE_SOURCE'),
    duplicate: pick('SELFCHECK_DUPLICATE') === '1',
    hasImage: pick('SELFCHECK_HAS_IMAGE') === '1',
    // 12-22：取到图片文件 ≠ 上传成功；脚本在 attach_image 全部范围失败时打印此标记
    imageAttachFailed: /(^|\r?\n)POST_IMAGE_ATTACH_FAILED=1\s*(\r?\n|$)/.test(stdout)
  };
}

async function runSelfCheck() {
  const settings = store.load();
  if (!settings.selfCheckEnabled) {
    logger.info('[自检] 开关已关闭，跳过');
    return { ok: true, skipped: true };
  }
  // 与正式发送/兜底共用 profile 与单实例锁：正在发说说时跳过本次自检，避免抢锁抢 profile。
  if (selfCheckBusy) {
    logger.warn('[自检] 上一次自检尚未结束，跳过本次');
    return { ok: false, reason: '上一次自检未结束' };
  }
  selfCheckBusy = true;
  const at = new Date().toLocaleString('zh-CN', { hour12: false });
  try {
    logger.info('[自检] 开始每日演练（不点发表）');
    const result = await qzone.test(settings);
    const mark = parseSelfCheck(result && result.stdout);
    const problems = [];
    if (!result || !result.ok) problems.push(`流程失败：${(result && result.reason) || '未知原因'}`);
    if (settings.withImage) {
      if (!mark.hasImage) problems.push('未取到配图（可能图源不可用）');
      else if (mark.duplicate) problems.push(`配图重复：标识 ${mark.key || '(未知)'} 已用过`);
      if (mark.imageAttachFailed) problems.push('配图上传失败，演练中未能给说说附上图片');
    }
    if (problems.length === 0) {
      logger.info(`[自检] 正常（配图标识 ${mark.key || '无'}，来源 ${mark.source || '无'}）`);
      return { ok: true, at, mark };
    }
    const title = '早睡说说自检异常';
    const body = `${at}\n${problems.join('\n')}`;
    logger.warn('[自检] 异常:', body);
    pushNotice({ type: 'qzone', title, body });
    if (settings.qqBotPush) {
      pushToQQBot(title, body).catch((e) => logger.warn('[自检] QQ 通知异常:', e.message));
    }
    return { ok: false, at, mark, problems };
  } finally {
    selfCheckBusy = false;
  }
}

async function runTask(manual, opts = {}) {
  const settings = store.load();
  // 目标日期取「任务触发时刻」，跨零点完成后仍归属触发当天，不占第二天名额
  const targetDate = opts.targetDate || new Date().toLocaleDateString('sv-SE');
  const isRetry = !!opts.isRetry;
  if (!manual && !settings.enabled) {
    logger.info('任务已关闭，跳过本次发送');
    return { ok: false, reason: '任务已关闭' };
  }
  // 定时触发时若今天已有发送标记，跳过，避免同一天发两条
  const markerFile = getSentMarkerPath(targetDate);
  if (!manual && fs.existsSync(markerFile)) {
    let markerAt = '';
    try { markerAt = fs.readFileSync(markerFile, 'utf8').trim(); } catch (e) {}
    // marker 内容为 zh-CN 时间「YYYY/M/D HH:mm:ss」；跨零点完成的内容日期与目标日期相同，
    // 但时间落在凌晨（<6 点），而兜底/手动发送不会在凌晨写入。
    const mt = /^(\d{4})\/(\d{1,2})\/(\d{1,2})\s+(\d{1,2}):/.exec(markerAt);
    const markerDay = mt ? `${mt[1]}-${String(mt[2]).padStart(2, '0')}-${String(mt[3]).padStart(2, '0')}` : '';
    const markerHour = mt ? parseInt(mt[4], 10) : -1;
    const crossMidnight = (markerDay && markerDay < targetDate) || (markerDay === targetDate && markerHour >= 0 && markerHour < 6);
    const source = crossMidnight ? '前一日定时发送跨零点完成' : '当日已有发送标记（兜底/手动/定时）';
    const reason = `今日已发送（${source}：${markerAt || '时间未知'}）`;
    logger.info(`[发送去重] ${reason}，跳过客户端定时发送`);
    // 静默留痕：只记消息中心、不亮未读角标、不弹系统通知，避免「什么都没发生」无从查证
    pushNotice({
      type: 'qzone',
      title: '定时说说已跳过',
      body: `检测到 ${targetDate} 的发送标记（${markerAt || '时间未知'}，来源：${source}），本次未重复发送。`,
      read: true
    });
    return { ok: true, reason, skipped: true };
  }
  logger.info(isRetry ? '失败补发说说任务' : (manual ? '手动触发说说任务' : '定时触发说说任务'));
  const result = await qzone.send(settings, manual ? 'manual' : 'scheduled');
  if (result.ok) {
    markSentToday(targetDate);
    clearRetryTimer();
  }
  lastResult = { ...result, at: new Date().toLocaleString('zh-CN', { hour12: false }), manual: !!manual, retry: isRetry };
  if (win) win.webContents.send('task:result', lastResult);
  // 明确失败（退出码 1）且非登录态失效时，安排 20 分钟后自动补发一次
  const retryScheduled = !manual && !isRetry && !result.ok && !result.pending && !result.loginExpired
    ? scheduleRetry(targetDate)
    : false;
  {
    // 三态：真成功 / 待确认（点了发表但没核实到新说说）/ 明确失败。
    // 待确认绝不能报「已发送」，否则又是一次假成功——必须明确提示去空间核对。
    // 12-22：配图全部范围失败会静默降级纯文字却仍返回退出码 0，必须显式提醒用户，
    // 否则只有翻空间动态才发现没图。不自动重发，避免重复说说。
    const imageDegraded = result.ok && /(^|\r?\n)POST_IMAGE_ATTACH_FAILED=1\s*(\r?\n|$)/.test(result.stdout || '');
    const title = result.ok
      ? (imageDegraded ? '说说已发送（未配图）' : (isRetry ? '说说补发成功' : '说说已发送'))
      : result.pending ? '说说发送待确认' : (isRetry ? '说说补发失败' : '说说发送失败');
    let body = result.ok
      ? (imageDegraded ? `配图上传失败，本次仅发出文字：${settings.message || '早睡身体好'}` : settings.message)
      : (result.reason || '未知原因');
    if (retryScheduled) body += '；将于 20 分钟后自动补发一次';
    if (imageDegraded) logger.warn('[发说说] 配图上传失败，本次仅发文字，已推送提醒');
    // 消息中心只记非成功或配图降级：正常成功用户能从桌面通知/面板「上次结果」看到，不再亮铃铛角标
    if (!result.ok || imageDegraded) pushNotice({ type: 'qzone', title, body, payload: { action: 'go', tab: 'qzone' } });
    if (settings.notifyOnSend) new Notification({ title, body }).show();
    // QQ 机器人推送：只转发发说说结果，失败不影响主流程
    if (settings.qqBotPush) {
      pushToQQBot(title, body).catch((e) => logger.warn('[QQ机器人] 推送异常:', e.message));
    }
  }
  // 只有「真成功」才关机：待确认与明确失败一律不关机。
  // 待确认时空间可能已发出也可能没发出，绝不能自作主张关机，留给用户核实。
  // 只有人为点「不关机」才取消倒计时。手动与定时都走同一套倒计时窗口。
  if (result.ok && settings.shutdownAfterSend) {
    scheduleShutdownAfterSend(manual ? '手动说说发送成功' : '定时说说发送成功');
  }
  return lastResult;
}

// 发完说说后的关机：只弹客户端自己的倒计时窗口，不提前下发 shutdown /t，
// 避免 Windows 弹出蓝色系统关机对话框。倒计时到 0 才执行 shutdown /s /t 0。
let shutdownWin = null;
let shutdownTimer = null;
const SHUTDOWN_SECONDS = 60;

function doShutdownNow(source) {
  try {
    require('child_process').exec(`shutdown /s /t 0 /c "${source}，倒计时结束自动关机"`, (err) => {
      if (err) logger.warn('[关机] 执行关机命令失败', err.message);
    });
  } catch (e) {
    logger.error('[关机] 执行关机命令异常', e.message);
  }
}

function scheduleShutdownAfterSend(source = '定时说说发送成功') {
  const detail = `${source}，${SHUTDOWN_SECONDS} 秒后自动关机；点窗口「不关机」可取消`;
  logger.info('[关机] ' + detail);
  // 先把倒计时窗口开出来：窗口打不开就没有「不关机」入口，此时绝不自动关机。
  if (!openShutdownCountdown(source)) return;
  // 关机倒计时由桌面通知 + 倒计时窗口实时提醒，不再写消息中心（小铃铛只留需要回溯的失败类）
  new Notification({ title: '即将关机', body: detail }).show();
}

function openShutdownCountdown(source) {
  try {
    if (shutdownWin && !shutdownWin.isDestroyed()) shutdownWin.close();
    shutdownWin = new BrowserWindow({
      width: 380, height: 340, resizable: false, minimizable: false, maximizable: false,
      title: '即将关机', alwaysOnTop: true,
      webPreferences: {
        preload: path.join(__dirname, '..', 'preload.js'),
        contextIsolation: true,
        nodeIntegration: false
      }
    });
    shutdownWin.setIcon(getIcon());
    if (process.platform !== 'darwin') shutdownWin.removeMenu();
    shutdownWin.loadFile(path.join(__dirname, '..', 'renderer', 'shutdown.html'));
    shutdownWin.webContents.on('did-finish-load', () => {
      if (shutdownWin && !shutdownWin.isDestroyed()) {
        shutdownWin.webContents.send('theme:set', currentTheme);
        shutdownWin.webContents.send('shutdown:tick', { left: SHUTDOWN_SECONDS, source });
      }
    });
    // 点窗口右上角 × 与点「不关机」等价：都走取消流程，不再出现
    // 「窗口关了但倒计时照跑、用户失去取消入口」的情况。
    shutdownWin.on('close', () => {
      if (shutdownTimer) cancelShutdown();
    });
    shutdownWin.on('closed', () => { shutdownWin = null; });
  } catch (e) {
    // 窗口开不出来就没有「不关机」入口，此时绝不自动关机，只留一条异常提醒。
    logger.warn('[关机] 倒计时窗口打开失败，本次不自动关机', e.message);
    shutdownWin = null;
    new Notification({ title: '已取消自动关机', body: '倒计时窗口打开失败，为避免无法取消，本次不自动关机。' }).show();
    return false;
  }

  if (shutdownTimer) clearInterval(shutdownTimer);
  let left = SHUTDOWN_SECONDS;
  shutdownTimer = setInterval(() => {
    left = Math.max(0, left - 1);
    if (shutdownWin && !shutdownWin.isDestroyed()) {
      shutdownWin.webContents.send('shutdown:tick', { left, source });
    }
    if (left <= 0 && shutdownTimer) {
      clearInterval(shutdownTimer);
      shutdownTimer = null;
      doShutdownNow(source);
    }
  }, 1000);
  return true;
}

function cancelShutdown() {
  if (shutdownTimer) { clearInterval(shutdownTimer); shutdownTimer = null; }
  if (shutdownWin && !shutdownWin.isDestroyed()) {
    shutdownWin.webContents.send('shutdown:canceled');
    shutdownWin.close();
  }
  shutdownWin = null;
  logger.info('[关机] 已取消倒计时，不执行关机');
}

// ---------- 应用内通知中心 ----------
// 统一入口：写通知中心 + 广播给各窗口刷新角标；是否弹系统通知由调用方决定。
function pushNotice(opts) {
  let r = { ok: false };
  try { r = notifications.add(opts); } catch (e) { logger.warn('[通知中心] 写入异常:', e.message); }
  broadcastNotifChanged();
  return r;
}

// 开机自动登录微信/QQ：启动时检测一次，只在开关打开时执行。
// QQ 那一刻若还没进主面板（停在登录窗/过渡窗），runOnce 只发通知；这里补一轮持续检测，
// 每 15 秒扫一次、最多 5 分钟，QQ 一进主面板就点 × 收进托盘，避免窗口一直开着。
function runAutoLoginOnce() {
  return autoLogin.runOnce({
    logger,
    notify: (opts) => pushNotice(opts)
  }).then((result) => {
    const qq = result && result.qq;
    if (qq && qq.state !== 'logged-in') {
      logger.info('[自动登录] QQ 未进主面板（' + qq.state + '），启动持续检测');
      autoLogin.watchQQ({ logger }).catch((e) => logger.warn('[自动登录] QQ 持续检测异常:', e.message));
    }
    return result;
  }).catch((e) => logger.warn('[自动登录] 执行异常:', e.message));
}

// 百宝囊：启动后和每隔几小时检查一次，距上次导出满 7 天就写安装目录。
function checkToolAutoExport() {
  try {
    const r = tools.autoExportIfDue();
    if (r && r.ok && !r.skipped) {
      pushNotice({
        type: 'tools',
        title: '工具清单已自动导出',
        body: `已导出到安装目录：${r.file}`
      });
    }
  } catch (e) {
    logger.warn('[百宝囊] 自动导出检查失败', e.message);
  }
}

// 广播通知变化：主窗口铃铛角标 + 消息窗口列表
function broadcastNotifChanged() {
  const unread = (() => { try { return notifications.unreadCount(); } catch (e) { return 0; } })();
  for (const w of [win, notifWin]) {
    if (w && !w.isDestroyed()) w.webContents.send('notif:changed', unread);
  }
}

function openNotificationWindow() {
  if (notifWin && !notifWin.isDestroyed()) {
    if (notifWin.isMinimized()) notifWin.restore();
    notifWin.show();
    notifWin.focus();
    notifWin.webContents.send('notif:refresh');
    repaintWindow(notifWin);
    return;
  }
  notifWin = new BrowserWindow({
    width: 460,
    height: 640,
    minWidth: 380,
    minHeight: 420,
    title: '消息中心',
    resizable: true,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false
    }
  });
  if (process.platform !== 'darwin') notifWin.removeMenu();
  notifWin.setIcon(getIcon());
  notifWin.on('show', () => repaintWindow(notifWin));
  notifWin.loadFile(path.join(__dirname, '..', 'renderer', 'notifications.html'));
  notifWin.webContents.on('did-finish-load', () => {
    if (notifWin && !notifWin.isDestroyed()) notifWin.webContents.send('theme:set', currentTheme);
  });
  notifWin.once('ready-to-show', () => {
    if (notifWin && !notifWin.isDestroyed()) notifWin.show();
  });
  notifWin.on('closed', () => { notifWin = null; });
}

// ---------- 新装软件检测（百宝囊） ----------
// 定时扫描本机已安装软件，对比快照发现新增；按设置选择提示或自动收录。
// manual=true 手动扫描：走系统通知 + 直接显示待确认列表；
// patrol=true 7天巡检：只写消息中心（未读角标+1），不弹窗、不打断用户。
async function checkNewSoftware(manual, patrol) {
  if (softwareWatchBusy) return { ok: false, reason: '正在检测中' };
  softwareWatchBusy = true;
  try {
    const mode = store.load().softwareWatch || 'off';
    if (mode === 'off' && !manual && !patrol) return { ok: true, skipped: true, reason: '功能已关闭' };
    const result = softwareWatch.detect();
    if (!result.ok) return result;
    if (result.firstRun) {
      logger.info('[新装软件] 首次扫描建立基线，共 ' + result.software.length + ' 个软件');
      notifications.setLastSoftwareCheckAt(Date.now());
      return { ok: true, firstRun: true, count: result.software.length, isNew: [] };
    }
    const fresh = result.isNew || [];
    notifications.setLastSoftwareCheckAt(Date.now());
    if (!fresh.length) {
      if (manual) return { ok: true, isNew: [], count: 0, reason: '没有检测到新安装的软件' };
      return { ok: true, isNew: [] };
    }
    logger.info('[新装软件] 检测到新增 ' + fresh.length + ' 个:', fresh.map((s) => s.name).join('、'));
    const names = fresh.map((s) => s.name);

    // 7天巡检：只发内部通知（消息中心 +1），点击通知跳百宝囊待确认列表
    if (patrol && !manual) {
      pushNotice({
        type: 'software',
        title: '检测到新安装的软件',
        body: `${names.slice(0, 3).join('、')}${names.length > 3 ? ' 等' : ''}，点击添加到百宝囊`,
        payload: { action: 'software', software: fresh }
      });
      return { ok: true, isNew: fresh, noticed: true };
    }

    if (mode === 'auto') {
      const items = tools.list();
      // 已卸载记录不算现存软件，重装后按新安装重新收录
      const existing = new Set(items.filter((t) => !t.uninstalled).map((t) => softwareWatch.normalizeKey(t.name)));
      let added = 0;
      for (const s of fresh) {
        const key = softwareWatch.normalizeKey(s.name);
        if (existing.has(key)) continue;
        const tool = await softwareWatch.toTool(s);
        const stale = items.filter((x) => x.uninstalled && softwareWatch.normalizeKey(x.name) === key);
        const base = items.filter((x) => !stale.includes(x));
        const saved = tools.saveAll([...base, tool]); // 逐条读最新，避免并发覆盖
        if (saved.ok) {
          added++;
          items.length = 0; items.push(...base, tool);
          existing.add(key);
        }
      }
      if (win && !win.isDestroyed()) win.webContents.send('tools:changed');
      const body = added ? `新增 ${added} 个软件：${names.slice(0, 3).join('、')}${names.length > 3 ? ' 等' : ''}` : '没有需要新增的软件';
      pushNotice({ type: 'software', title: '已自动收录到百宝囊', body, read: true, payload: { action: 'go', tab: 'tools' } });
      new Notification({ title: '已自动收录到百宝囊', body }).show();
      return { ok: true, isNew: fresh, added };
    }

    // prompt 手动扫描：写消息中心（已读，因为马上展示待确认列表）+ 系统通知 + 直接显示列表
    pushNotice({
      type: 'software',
      title: '检测到新安装的软件',
      body: `${names.slice(0, 3).join('、')}${names.length > 3 ? ' 等' : ''}，已显示在百宝囊`,
      read: true,
      payload: { action: 'software', software: fresh }
    });
    const note = new Notification({
      title: '检测到新安装的软件',
      body: `${names.slice(0, 3).join('、')}${names.length > 3 ? ' 等' : ''}，是否添加到百宝囊？`
    });
    note.on('click', () => {
      showWindow();
      if (win && !win.isDestroyed()) {
        win.webContents.send('nav:go', 'tools');
        win.webContents.send('software:add', fresh);
      }
    });
    note.show();
    if (manual && win && !win.isDestroyed()) {
      win.webContents.send('software:add', fresh);
    }
    return { ok: true, isNew: fresh };
  } catch (e) {
    logger.warn('[新装软件] 检测失败:', e.message);
    return { ok: false, error: e.message };
  } finally {
    softwareWatchBusy = false;
  }
}

// 7 天巡检调度：不常驻每 5 分钟轮询。
// 上次检测距今超过 7 天（或从未检测）→ 启动后立即检测；否则等到 7 天到期再检测。
const SEVEN_DAYS = 7 * 24 * 60 * 60 * 1000;
function runPatrolCheck() {
  checkNewSoftware(false, true).catch((e) => logger.warn('[新装软件] 巡检异常:', e.message));
  softwareWatchTimer = setTimeout(runPatrolCheck, SEVEN_DAYS);
}
function setupSoftwareWatch(mode) {
  if (softwareWatchTimer) { clearTimeout(softwareWatchTimer); softwareWatchTimer = null; }
  if (mode === 'off') return;
  const last = notifications.getLastSoftwareCheckAt();
  const elapsed = last ? Date.now() - last : SEVEN_DAYS + 1; // 从未检测：立即检测
  const delay = elapsed >= SEVEN_DAYS ? 20000 : Math.max(SEVEN_DAYS - elapsed, 1000);
  logger.info('[新装软件] 7天巡检已排程，' + Math.round(delay / 60000) + ' 分钟后执行');
  softwareWatchTimer = setTimeout(runPatrolCheck, delay);
}

// 新机首次启动引导：异步自检发说说环境，缺依赖时弹一次通知，点通知跳到设置页
function getEnvGuideFile() {
  return path.join(app.getPath('userData'), 'env-guide.json');
}

function readEnvGuide() {
  return readJsonSafe(getEnvGuideFile(), {}, { label: '环境引导' });
}

function writeEnvGuide(state) {
  atomicWriteJson(getEnvGuideFile(), state);
}

async function startupEnvGuide() {
  try {
    const env = qzone.checkEnvironment(store.load());
    const missing = [];
    if (!env.script || !env.script.ok) missing.push('发说说脚本');
    if (!env.selected) missing.push('Python');
    if (!env.browser || !env.browser.ok) missing.push('Chromium 内核');
    if (!env.profile || !env.profile.ok) missing.push('QQ 登录态');
    if (missing.length === 0) {
      logger.info('[启动自检] 发说说环境完整，无需引导');
      return;
    }
    const today = new Date().toLocaleDateString('sv-SE');
    const state = readEnvGuide();
    if (state.lastDate === today) {
      logger.info('[启动自检] 今日已提示过，跳过重复引导');
      return;
    }
    logger.info('[启动自检] 环境不完整:', missing.join('、'));
    pushNotice({
      type: 'env',
      title: '发说说环境未就绪',
      body: `缺少：${missing.join('、')}。点击前往设置页自检并安装。`,
      payload: { action: 'go', tab: 'settings', envFocus: true }
    });
    const note = new Notification({
      title: '发说说环境未就绪',
      body: `缺少：${missing.join('、')}。点击前往设置页自检并安装。`
    });
    note.on('click', () => {
      if (win && !win.isDestroyed()) {
        if (win.isMinimized()) win.restore();
        win.show();
        win.focus();
        win.webContents.send('nav:go', 'settings');
        win.webContents.send('env:focus');
      }
    });
    note.show();
    writeEnvGuide({ ...state, lastDate: today, missing });
  } catch (e) {
    logger.warn('[启动自检] 检测失败:', e.message);
  }
}

async function checkUpdateAndNotify(silent) {
  const result = await updater.check();
  if (win) win.webContents.send('update:result', result);
  if (result.ok && result.hasUpdate) {
    const title = '发现新版本';
    const body = `${result.latest} 已发布，点击下载站查看`;
    pushNotice({ type: 'update', title, body, dedupe: true, payload: { action: 'update' } });
    if (!silent) new Notification({ title, body }).show();
  }
  return result;
}

// 开机自启：仅在打包后的正式客户端生效，开发模式只记录不设置
function applyAutoStart(enabled) {
  if (!app.isPackaged) {
    logger.info('[开机自启] 开发模式跳过，设置值=' + !!enabled);
    return;
  }
  try {
    const settings = app.getLoginItemSettings();
    const args = Array.isArray(settings.args) ? settings.args : [];
    const hasFlag = args.includes('--autostart');
    const changed = settings.openAtLogin !== !!enabled || (!!enabled && !hasFlag);
    // 开启时每次都重写一次：客户端搬到新目录后，注册表里的启动路径也要跟着校正。
    if (changed || !!enabled) {
      app.setLoginItemSettings({
        openAtLogin: !!enabled,
        args: enabled ? ['--autostart'] : []
      });
      logger.info(changed
        ? '[开机自启] 已设为 ' + (enabled ? '开启（后台静默启动）' : '关闭')
        : '[开机自启] 已校正启动路径');
    }
  } catch (e) {
    logger.warn('[开机自启] 设置失败:', e.message);
  }
}

function applySettings(settings) {
  const before = store.load();
  // 渲染层拿到的是脱敏占位符（界面 secret 框不回显）。若原样传回，说明用户没改密钥，
  // 用已保存的真实值还原，避免把密钥覆盖成占位符导致推送失效。
  const incoming = { ...(settings || {}) };
  if (incoming.qqBotAppSecret === SECRET_PLACEHOLDER) incoming.qqBotAppSecret = before.qqBotAppSecret || '';
  const candidate = { ...before, ...incoming, sender: { ...before.sender, ...((incoming && incoming.sender) || {}) } };
  // 调度相关项变化时重新生成今天的精确执行时间；只改文案等不重新摇号
  if (scheduleChanged(before, candidate)) candidate.nextRunAt = '';
  candidate.nextRunAt = candidate.enabled ? ensureRunTarget(candidate).toISOString() : '';
  const shortcuts = applyShortcuts(candidate);
  // 注册失败的快捷键不写入设置，避免界面显示与实际生效值不一致
  const effective = { ...candidate };
  let failed = false;
  for (const def of SHORTCUT_DEFS) {
    if (!shortcuts[def.key] || shortcuts[def.key].ok) continue;
    effective[def.setting] = before[def.setting] || def.default;
    failed = true;
  }
  const saved = store.save(effective);
  if (!saved.ok) { applyShortcuts(before); return saved; }
  if (failed) applyShortcuts(saved.settings);
  setAppMenu();
  broadcastTheme(resolveTheme(saved.settings));
  if (saved.settings.enabled && saved.settings.nextRunAt) scheduler.start(new Date(saved.settings.nextRunAt));
  else scheduler.stop();
  if (saved.settings.selfCheckEnabled) selfCheckScheduler.start(SELF_CHECK_TIME);
  else selfCheckScheduler.stop();
  applyAutoStart(saved.settings.autoStart);
  setupSoftwareWatch(saved.settings.softwareWatch || 'off');
  // 同步 Windows 兜底计划任务：时间/开关跟随客户端设置
  try { fallback.sync(saved.settings); } catch (e) { logger.warn('[兜底任务] 同步失败:', e.message); }
  // saved.settings 含明文 AppSecret，展开时也一并脱敏，避免渲染层从 result.settings 读到明文
  return { ok: saved.ok, error: saved.error, shortcuts, settings: withRuntimeInfo(saved.settings) };
}

app.whenReady().then(() => {
  screenshot.register();
  clipboardHistory.setOnChanged(notifyClipboardChanged);
  clipboardHistory.start();
  setAppMenu();
  createWindow();
  createTray();
  let settings = store.load();
  // 启动时确保今天有精确执行时间；若已过期则生成明天的时间
  if (settings.enabled) {
    const target = ensureRunTarget(settings);
    const saved = saveRunTarget(settings, target);
    if (saved.ok) settings = saved.settings;
  }
  broadcastTheme(resolveTheme(settings));
  startThemeTimer();
  applyShortcuts(settings);
  if (settings.enabled && settings.nextRunAt) scheduler.start(new Date(settings.nextRunAt));
  if (settings.selfCheckEnabled) selfCheckScheduler.start(SELF_CHECK_TIME);
  applyAutoStart(settings.autoStart);
  setupSoftwareWatch(settings.softwareWatch || 'off');
  // 新设备安装后首次启动即注册兜底任务，之后每次启动同步最新设置
  try { fallback.sync(settings); } catch (e) { logger.warn('[兜底任务] 启动同步失败:', e.message); }
  // 百宝囊每 7 天自动导出一次（启动检查一次，运行中每 6 小时复查一次）
  setTimeout(checkToolAutoExport, 2000);
  setInterval(checkToolAutoExport, 6 * 60 * 60 * 1000);
  logger.info(`百宝箱启动，版本 ${config.version}`);
  // 预创建截图遮罩窗口，首次点击截图时直接进入选区，不再等待页面加载
  setTimeout(() => screenshot.prewarm(), 1200);
  // 预热剪贴板焦点助手：提前编译 Add-Type，避免空闲后首次唤起通信变慢
  setTimeout(() => { try { ensureFocusHelper(); } catch (e) { /* ignore */ } }, 800);
  if (settings.autoCheckUpdate) setTimeout(() => checkUpdateAndNotify(true), 3000);
  // 自检会跑多个 Python 子进程，延后执行避免拖慢窗口显示
  setTimeout(() => startupEnvGuide(), 6000);
  // 自动登录微信/QQ：只在开机自启（带 --autostart）时检测一次。
  // 手动双击打开百宝箱不再检测、不把微信/QQ 收进托盘，避免每次开软件都动它们的窗口。
  // 想临时检测一次仍可用设置页的「手动运行一次」按钮（auto-login:run）。
  if (settings.autoLoginApps && isAutoStartLaunch()) setTimeout(() => runAutoLoginOnce(), 8000);
  // 消息中心：仅当「上次关闭后产生了新通知且仍未读」时弹窗；陈年未读只在角标显示
  setTimeout(() => {
    try {
      const snap = notifications.takeBootSnapshot();
      broadcastNotifChanged();
      if (snap.hasNewUnread) openNotificationWindow();
    } catch (e) { logger.warn('[通知中心] 启动检查失败:', e.message); }
  }, 2500);
});

app.on('will-quit', () => {
  try { globalShortcut.unregisterAll(); } catch (e) { /* ignore */ }
  try { autoLogin.stopWatchQQ(); } catch (e) { /* ignore */ }
  if (focusHelper && !focusHelper.killed) {
    try { focusHelper.stdin.write('quit\n'); } catch (e) { /* ignore */ }
    focusHelper.kill();
    focusHelper = null;
  }
});

ipcMain.handle('settings:get', () => withRuntimeInfo(store.load()));
ipcMain.handle('settings:save', (_e, settings) => applySettings(settings));

// 截图页改动延迟、模式时轻量保存，不触发整套设置流程
ipcMain.handle('capture:save-options', (_e, payload) => {
  const before = store.load() || {};
  const next = { ...before };
  if (payload && (payload.mode === 'rect' || payload.mode === 'full')) next.captureMode = payload.mode;
  if (payload && payload.delay !== undefined) {
    const n = Number(payload.delay);
    if (Number.isFinite(n)) next.captureDelay = Math.min(60, Math.max(0, Math.round(n)));
  }
  const saved = store.save(next);
  if (!saved.ok) return { ok: false, error: saved.error || '保存失败' };
  if (win && !win.isDestroyed()) win.webContents.send('capture:options', captureOptions());
  return { ok: true, settings: publicSettings(saved.settings) };
});

ipcMain.on('window:fit-height', (_e, height) => fitMainWindowToSidebar(height));

// 主窗口自绘标题栏：拖拽、双击最大化、按钮、系统菜单与边缘贴靠
ipcMain.handle('window:get-state', () => {
  if (!win || win.isDestroyed()) return null;
  const display = screen.getDisplayMatching(win.getBounds()) || screen.getPrimaryDisplay();
  return {
    maximized: win.isMaximized(),
    position: win.getPosition(),
    size: win.getSize(),
    workArea: display.workArea
  };
});
ipcMain.on('window:set-position', (_e, x, y) => {
  if (!win || win.isDestroyed() || win.isMaximized()) return;
  try { win.setPosition(Math.round(x), Math.round(y)); } catch (e) { /* ignore */ }
});
// thickFrame:false 下系统不再提供边缘缩放，由渲染层 6px 热区通过此通道补回
ipcMain.on('window:resize-bounds', (_e, bounds) => {
  if (!win || win.isDestroyed() || win.isMaximized() || !bounds) return;
  const [minW, minH] = win.getMinimumSize();
  const width = Math.max(minW, Math.round(bounds.width));
  const height = Math.max(minH, Math.round(bounds.height));
  const x = Math.round(bounds.x);
  const y = Math.round(bounds.y);
  try { win.setBounds({ x, y, width, height }); } catch (e) { /* ignore */ }
});
ipcMain.on('window:drag-end', () => {
  if (!win || win.isDestroyed() || win.isMaximized()) return;
  const display = screen.getDisplayMatching(win.getBounds()) || screen.getPrimaryDisplay();
  const work = display.workArea;
  const b = win.getBounds();
  // 顶部贴靠最大化
  if (b.y <= work.y + 4) { win.maximize(); return; }
  // 左右半屏贴靠
  if (b.x <= work.x + 4) {
    win.setBounds({ x: work.x, y: work.y, width: Math.floor(work.width / 2), height: work.height });
  } else if (b.x + b.width >= work.x + work.width - 4) {
    const half = Math.floor(work.width / 2);
    win.setBounds({ x: work.x + half, y: work.y, width: work.width - half, height: work.height });
  }
});
ipcMain.on('window:toggle-maximize', () => {
  if (!win || win.isDestroyed()) return;
  if (win.isMaximized()) win.unmaximize(); else win.maximize();
});
ipcMain.on('window:minimize', () => {
  if (win && !win.isDestroyed()) win.minimize();
});
ipcMain.on('window:close', () => {
  if (win && !win.isDestroyed()) win.close();
});
ipcMain.on('window:menu', () => {
  if (!win || win.isDestroyed()) return;
  const maximized = win.isMaximized();
  Menu.buildFromTemplate([
    { label: maximized ? '还原' : '最大化', click: () => win.isMaximized() ? win.unmaximize() : win.maximize() },
    { label: '最小化', click: () => win.minimize() },
    { type: 'separator' },
    { label: '关闭', click: () => win.close() }
  ]).popup({ window: win });
});

ipcMain.on('calculator:open', () => openCalculator());
ipcMain.on('clipboard:open', () => openClipboardWindow());
// 消息中心
ipcMain.on('notif:open', () => openNotificationWindow());
ipcMain.on('shutdown:cancel', () => cancelShutdown());
ipcMain.handle('notif:list', () => notifications.list());
ipcMain.handle('notif:unread', () => ({ ok: true, unread: notifications.unreadCount() }));
ipcMain.handle('notif:mark-read', (_e, id) => {
  const r = notifications.markRead(id);
  broadcastNotifChanged();
  return r;
});
ipcMain.handle('notif:mark-all-read', () => {
  const r = notifications.markAllRead();
  broadcastNotifChanged();
  return r;
});
ipcMain.handle('notif:clear', () => {
  const r = notifications.clear();
  broadcastNotifChanged();
  return r;
});
// 消息点击动作：跳转页面 / 跳百宝囊待确认 / 打开下载站
ipcMain.on('notif:action', (_e, payload) => {
  if (!payload) return;
  if (payload.action === 'software' && Array.isArray(payload.software)) {
    showWindow();
    if (win && !win.isDestroyed()) {
      win.webContents.send('nav:go', 'tools');
      win.webContents.send('software:add', payload.software);
    }
    if (notifWin && !notifWin.isDestroyed()) notifWin.hide();
  } else if (payload.action === 'go' && payload.tab) {
    showWindow();
    if (win && !win.isDestroyed()) {
      win.webContents.send('nav:go', payload.tab);
      if (payload.envFocus) win.webContents.send('env:focus');
    }
  } else if (payload.action === 'update') {
    shell.openExternal(config.homepage);
  }
});
ipcMain.handle('clipboard:paste', (_e, id) => pasteClipboardValue(id));
ipcMain.handle('phrase:paste', (_e, id) => pastePhraseValue(id));
ipcMain.on('shortcuts:recording', (_e, value) => setShortcutRecording(value));
ipcMain.on('clipboard:minimize', () => {
  if (!clipWin || clipWin.isDestroyed()) return;
  // 收起即隐藏（保留窗口实例，热启动）；minimize 会进任务栏/系统托盘，体验更差
  clipWin.hide();
});
ipcMain.on('clipboard:hide', () => hideClipboardWindow());
ipcMain.handle('shell:open-path', async (_e, p) => {
  if (typeof p !== 'string' || !p) return { ok: false, reason: '路径为空' };
  try {
    if (!fs.existsSync(p)) return { ok: false, reason: '原文件已不存在或已被移动' };
    const err = await shell.openPath(p);
    return err ? { ok: false, reason: describeShellError(err) } : { ok: true };
  } catch (e) {
    return { ok: false, reason: describeShellError(e.message) };
  }
});
// 在资源管理器里打开并选中该文件/文件夹（不启动应用本身）
function describeShellError(err) {
  const s = String(err || '');
  if (/does not exist|no such file|not found/i.test(s)) return '原文件已不存在或已被移动';
  if (/denied|access/i.test(s)) return '没有权限访问该路径';
  if (/empty/i.test(s)) return '路径为空';
  return '无法打开：' + s;
}
ipcMain.handle('shell:reveal-in-folder', async (_e, p) => {
  if (typeof p !== 'string' || !p) return { ok: false, reason: '路径为空' };
  try {
    if (!fs.existsSync(p)) return { ok: false, reason: '原文件已不存在或已被移动' };
    const err = await shell.showItemInFolder(p);
    return err ? { ok: false, reason: describeShellError(err) } : { ok: true };
  } catch (e) {
    return { ok: false, reason: describeShellError(e.message) };
  }
});
// 数据与备份：备份 / 恢复 / 排查包 / 打开数据文件夹
ipcMain.handle('data:folder', () => dataBackup.dataFolderPath());
ipcMain.handle('data:open-folder', () => dataBackup.openDataFolder());
ipcMain.handle('data:backup', () => dataBackup.createBackup());
ipcMain.handle('data:restore', () => dataBackup.restoreBackup());
ipcMain.handle('data:diagnostic', () => dataBackup.exportDiagnostic());
// 打开路径所在的文件夹（只进目录，不启动文件本身）：从路径里剥出目录部分再打开
ipcMain.handle('shell:open-containing-folder', async (_e, p) => {
  if (typeof p !== 'string' || !p) return { ok: false, reason: '路径为空' };
  try {
    const folder = path.dirname(p);
    const err = await shell.openPath(folder);
    return err ? { ok: false, reason: err } : { ok: true, folder };
  } catch (e) {
    return { ok: false, reason: e.message };
  }
});

// 工具清单：所有数据只读写本机 userData/tools.json，不经过任何网络
ipcMain.handle('tools:list', () => tools.list());
ipcMain.handle('tools:save', (_e, items) => tools.saveAll(items));
ipcMain.handle('tools:pick-file', (_e, kind) => tools.pickFile(kind));
// 只选一个目录（设置页备份目录用），不取图标、不解析快捷方式
ipcMain.handle('tools:pick-directory', async () => {
  const r = await dialog.showOpenDialog({ title: '选择备份目录', properties: ['openDirectory'] });
  if (r.canceled || !r.filePaths || !r.filePaths.length) return { ok: false, canceled: true };
  return { ok: true, path: r.filePaths[0] };
});
ipcMain.handle('tools:open', (_e, target) => tools.open(target));
ipcMain.handle('tools:export', (_e, items) => tools.exportFile(items));
ipcMain.handle('tools:import', () => tools.importFile());
// 卸载：查官方卸载器 → 调用 → 扫描残留 → 勾选清理（文件走回收站）
ipcMain.handle('tools:uninstall-find', (_e, tool) => uninstall.findInstaller(tool));
ipcMain.handle('tools:uninstall-run', (event, payload) => {
  const entry = payload && payload.entry ? payload.entry : payload;
  const tool = payload && payload.tool;
  const r = uninstall.runUninstall(entry);
  // 软件管家式：主程序文件消失即判定卸载完成，随后自动扫描残留
  if (r.ok && tool) {
    uninstall.monitorUninstalled(tool, () => {
      const items = tools.list();
      const idx = items.findIndex((t) => t.id === tool.id);
      if (idx < 0 || items[idx].uninstalled) return;
      let residue = [];
      try { residue = uninstall.scanResidue(items[idx], entry) || []; }
      catch (e) { logger.warn('[卸载] 自动扫描残留失败:', e.message); }
      // 无残留：直接把记录从百宝囊移除
      if (!residue.length) {
        const saved = tools.saveAll(items.filter((t) => t.id !== tool.id));
        if (saved.ok && !event.sender.isDestroyed()) {
          event.sender.send('tools:uninstalled', { id: tool.id, removed: true });
        }
        return;
      }
      // 有残留：保留记录，标记已卸载并暂存清单，等用户在列表里点「清理残留」
      items[idx] = { ...items[idx], uninstalled: true, uninstalledAt: Date.now(), residue };
      const saved = tools.saveAll(items);
      if (saved.ok && !event.sender.isDestroyed()) {
        event.sender.send('tools:uninstalled', { id: tool.id, residueCount: residue.length });
      }
    });
  }
  return r;
});
ipcMain.handle('tools:uninstall-residue', (_e, payload) => uninstall.scanResidue(payload && payload.tool, payload && payload.entry));
ipcMain.handle('tools:residue-clean', (_e, items) => uninstall.cleanResidue(items));
// 新装软件检测：手动扫描 + 将检测到的软件（含图标）批量加入百宝囊
ipcMain.handle('software:check', () => checkNewSoftware(true));
// 忽略检测到的软件：写入忽略列表，之后永不提示
ipcMain.handle('software:ignore', (_e, names) => softwareWatch.ignore(names));
// 打开检测到的软件所在文件夹
ipcMain.handle('software:open-folder', async (_e, s) => {
  const r = softwareWatch.folderOf(s);
  if (!r.ok) return r;
  try {
    const err = await shell.openPath(r.folder);
    return err ? { ok: false, reason: err } : { ok: true, folder: r.folder };
  } catch (e) {
    return { ok: false, reason: e.message };
  }
});
ipcMain.handle('software:add-tools', async (_e, list) => {
  if (!Array.isArray(list) || !list.length) return { ok: false, error: '没有可添加的软件' };
  const items = tools.list();
  // 已卸载记录不算现存软件：重装后能作为新安装再次加入，并替换掉旧的已卸载记录
  const existing = new Set(items.filter((t) => !t.uninstalled).map((t) => softwareWatch.normalizeKey(t.name)));
  let added = 0;
  for (const s of list) {
    if (!s || !s.name) continue;
    const key = softwareWatch.normalizeKey(s.name);
    if (existing.has(key)) continue;
    const tool = await softwareWatch.toTool(s);
    const stale = items.filter((x) => x.uninstalled && softwareWatch.normalizeKey(x.name) === key);
    const base = items.filter((x) => !stale.includes(x));
    const saved = tools.saveAll([...base, tool]);
    if (saved.ok) {
      added++;
      items.length = 0; items.push(...base, tool);
      existing.add(key);
    }
  }
  if (win && !win.isDestroyed()) win.webContents.send('tools:changed');
  return { ok: true, added, items };
});
ipcMain.handle('theme:get', () => currentTheme);
// 渲染层手动切换主题时，落库后由应用设置流程统一 broadcastTheme；这里只做即时广播
ipcMain.on('theme:changed', (_e, theme) => {
  broadcastTheme(theme === 'dark' ? 'dark' : 'light');
});
ipcMain.handle('auto-login:run', () => runAutoLoginOnce());

// QQ 机器人：握手拿 openid / 发测试消息。AppSecret 只在内存中使用，不回传给渲染层。
let qqBotHandshakeCancel = null;
ipcMain.handle('qqbot:handshake', async (_e, payload) => {
  const s = store.load();
  const appId = (payload && payload.appId) || s.qqBotAppId;
  // 占位符只用于展示，绝不能当真实密钥去请求 token
  const payloadSecret = (payload && payload.appSecret) || '';
  const appSecret = (payloadSecret && payloadSecret !== SECRET_PLACEHOLDER) ? payloadSecret : s.qqBotAppSecret;
  if (!appId || !appSecret) return { ok: false, error: '请先填写 AppID 和 AppSecret 并保存设置' };
  const r = await qqBot.handshake({
    appId, appSecret, logger,
    onProgress: (text) => { if (win && !win.isDestroyed()) win.webContents.send('qqbot:progress', text); }
  });
  qqBotHandshakeCancel = r.cancel || null;
  if (r.ok) {
    // 把界面上同时填写的开关状态一并落库，避免用户没点「保存设置」导致推送没真正开启
    const pushWanted = payload && typeof payload.qqBotPush === 'boolean' ? payload.qqBotPush : s.qqBotPush;
    const saved = store.save({
      ...s, qqBotPush: pushWanted,
      qqBotAppId: String(appId), qqBotAppSecret: String(appSecret), qqBotOpenid: r.openid
    });
    if (!saved.ok) return { ok: false, error: 'OpenID 已获取，但保存失败：' + saved.error };
    logger.info('[QQ机器人] 握手成功，OpenID 已保存');
  }
  return { ok: !!r.ok, error: r.error, openid: r.ok ? r.openid : undefined };
});
ipcMain.handle('qqbot:handshake-cancel', () => {
  if (qqBotHandshakeCancel) { try { qqBotHandshakeCancel(); } catch (e) { /* ignore */ } qqBotHandshakeCancel = null; }
  return { ok: true };
});
ipcMain.handle('qqbot:test', async () => {
  const s = store.load();
  if (!s.qqBotPush) return { ok: false, error: '请先开启「发说说结果推送到 QQ」并保存设置' };
  return qqBot.sendText({
    appId: s.qqBotAppId, appSecret: s.qqBotAppSecret, openid: s.qqBotOpenid,
    text: '【不停、百宝箱】测试消息\n如果你收到这条，说明 QQ 机器人推送已配置成功。', logger
  });
});
ipcMain.handle('qqbot:clear', () => {
  const s = store.load();
  const saved = store.save({ ...s, qqBotOpenid: '', qqBotAppSecret: '' });
  return saved.ok ? { ok: true } : { ok: false, error: saved.error };
});
ipcMain.handle('task:run-now', () => runTask(true));
ipcMain.handle('task:login', () => qzone.login(store.load()));
ipcMain.handle('task:test', async () => {
  const result = await qzone.test(store.load());
  // 12-15：立即测试的结果也写进消息中心（不弹桌面通知、不推 QQ 机器人——
  // 那是正式发送结果用的）。测试完关掉面板也能在铃铛里看到流程是否正常。
  const title = result && result.ok ? '立即测试完成：流程正常' : '立即测试未通过';
  const detail = (result && (result.reason || result.stdout || result.stderr) || '无输出').trim();
  const body = detail.length > 200 ? detail.slice(0, 200) + '…' : detail;
  // 纯信息通知：不带 action，点开只标记已读，不跳转、不拉起主窗盖住用户。
  pushNotice({ type: 'qzone', title, body });
  return result;
});
ipcMain.handle('task:last', () => lastResult);
ipcMain.handle('env:check', () => qzone.checkEnvironment(store.load()));
ipcMain.handle('env:install', () => qzone.installDependencies(store.load(), (progress) => {
  if (win && !win.isDestroyed()) win.webContents.send('env:install-progress', progress);
}));
ipcMain.handle('fallback:status', () => fallback.status());
ipcMain.handle('fallback:repair', () => fallback.sync(store.load()));
ipcMain.handle('update:check', () => checkUpdateAndNotify(false));
ipcMain.handle('logs:get', () => logger.read());
ipcMain.handle('app:version', () => config.version);
ipcMain.handle('app:homepage', () => config.homepage);
ipcMain.handle('app:open-external', async (_e, url) => {
  if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) return { ok: false, reason: '非法链接' };
  await shell.openExternal(url);
  return { ok: true };
});
