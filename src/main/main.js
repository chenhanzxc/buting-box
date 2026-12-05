'use strict';

const path = require('path');
const fs = require('fs');
const { app, BrowserWindow, ipcMain, Tray, Menu, Notification, shell, nativeImage, dialog, globalShortcut, screen } = require('electron');
const config = require('./config');
const store = require('./store');
const logger = require('./logger');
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
// 托盘常驻工具不需要 GPU 加速，也避免部分机器上的 GPU 缓存冲突
app.disableHardwareAcceleration();
app.commandLine.appendSwitch('disable-gpu');
app.commandLine.appendSwitch('disable-gpu-compositing');
app.commandLine.appendSwitch('disable-software-rasterizer');
app.commandLine.appendSwitch('no-sandbox');

const scheduler = new Scheduler(() => runTask(false), (...args) => logger.info('[调度器]', ...args));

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

function broadcastTheme(theme) {
  currentTheme = theme;
  for (const w of [win, calcWin, clipWin, notifWin]) {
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

function createWindow() {
  const startHidden = isAutoStartLaunch();
  win = new BrowserWindow({
    // 2026-12-04：默认尺寸按用户当前调整的窗口大小固定
    width: 1152,
    height: 756,
    // 不小于 880：低于 800 会触发响应式里侧栏缩窄，挤坏左上角的品牌区布局
    minWidth: 880,
    minHeight: 560,
    title: '不停、的百宝箱',
    icon: path.join(__dirname, '..', '..', 'build', 'icon.ico'),
    show: !startHidden,
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  });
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
  const target = Number.isFinite(value) ? Math.max(minH, Math.min(Math.round(value), maxH)) : minH;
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
}

function openCalculator() {
  if (calcWin && !calcWin.isDestroyed()) {
    if (calcWin.isMinimized()) calcWin.restore();
    calcWin.show();
    calcWin.focus();
    return;
  }
  calcWin = new BrowserWindow({
    width: 320,
    height: 560,
    minWidth: 320,
    minHeight: 560,
    title: '计算器',
    resizable: false,
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  });
  // 只移除计算器自己的菜单栏，主窗口的中文菜单栏保持不动
  if (process.platform !== 'darwin') calcWin.removeMenu();
  calcWin.setIcon(getIcon());
  calcWin.loadFile(path.join(__dirname, '..', 'renderer', 'calculator.html'));
  calcWin.webContents.on('did-finish-load', () => {
    if (calcWin && !calcWin.isDestroyed()) calcWin.webContents.send('theme:set', currentTheme);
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
async function pasteToHwnd(hwnd) {
  if (process.platform !== 'win32') return;
  const h = /^-?\d+$/.test(String(hwnd)) ? String(hwnd) : '0';
  logger.info('[剪贴板] 发送粘贴到窗口', h);
  await helperCommand('paste ' + h);
}

async function openClipboardWindow() {
  await rememberClipboardCaller();
  if (clipWin && !clipWin.isDestroyed()) {
    if (clipWin.isMinimized()) clipWin.restore();
    clipWin.setSkipTaskbar(false);
    clipWin.show();
    clipWin.focus();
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
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  });
  // 独立面板不需要主菜单；深色/浅色跟随主窗口主题
  if (process.platform !== 'darwin') clipWin.removeMenu();
  clipWin.setIcon(getIcon());
  clipWin.loadFile(path.join(__dirname, '..', 'renderer', 'clipboard.html'));
  clipWin.webContents.on('did-finish-load', () => {
    if (clipWin && !clipWin.isDestroyed()) clipWin.webContents.send('theme:set', currentTheme);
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
  clipWin.on('minimize', () => { clipWin.setSkipTaskbar(true); notifyClipboardPaused(true); });
  clipWin.on('hide', () => notifyClipboardPaused(true));
  clipWin.on('restore', () => { clipWin.setSkipTaskbar(false); notifyClipboardPaused(false); });
  clipWin.on('show', () => notifyClipboardPaused(false));
  // 用户从面板切回别的输入框时，更新“粘贴目标”窗口
  clipWin.on('blur', () => rememberClipboardCaller());
  clipWin.on('closed', () => { clipWin = null; notifyClipboardPaused(false); });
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

// 点击历史记录：写回剪贴板 → 收起面板 → 焦点还给原窗口 → 直接粘贴
async function pasteClipboardValue(id) {
  const r = await clipboardHistory.writeById(id);
  if (!r.ok) return r;
  if (clipWin && !clipWin.isDestroyed() && clipWin.isVisible()) clipWin.hide();
  await pasteToHwnd(clipboardFocusHwnd);
  return { ok: true, type: r.type };
}

function createTray() {
  tray = new Tray(getIcon());
  tray.setToolTip('不停、的百宝箱');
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

function getSentMarkerPath() {
  return path.join(app.getPath('userData'), 'logs', `sent-${new Date().toLocaleDateString('sv-SE')}.marker`);
}

function markSentToday() {
  try {
    const marker = getSentMarkerPath();
    fs.mkdirSync(path.dirname(marker), { recursive: true });
    fs.writeFileSync(marker, new Date().toLocaleString('zh-CN', { hour12: false }), 'utf8');
  } catch (e) {
    logger.warn('写入发送标记失败:', e.message);
  }
}

async function runTask(manual) {
  const settings = store.load();
  if (!manual && !settings.enabled) {
    logger.info('任务已关闭，跳过本次发送');
    return { ok: false, reason: '任务已关闭' };
  }
  // 定时触发时若兜底任务今天已补发，跳过，避免同一天发两条
  if (!manual && fs.existsSync(getSentMarkerPath())) {
    logger.info('[兜底去重] 今日已由兜底任务发送，跳过客户端定时发送');
    return { ok: true, reason: '今日已发送（兜底任务）', skipped: true };
  }
  logger.info(manual ? '手动触发说说任务' : '定时触发说说任务');
  const result = await qzone.send(settings, manual ? 'manual' : 'scheduled');
  if (result.ok) markSentToday();
  lastResult = { ...result, at: new Date().toLocaleString('zh-CN', { hour12: false }), manual: !!manual };
  if (win) win.webContents.send('task:result', lastResult);
  {
    const title = result.ok ? '说说已发送' : '说说发送失败';
    const body = result.ok ? settings.message : (result.reason || '未知原因');
    pushNotice({ type: 'qzone', title, body, payload: { action: 'go', tab: 'qzone' } });
    if (settings.notifyOnSend) new Notification({ title, body }).show();
  }
  // 手动发送成功：开启关机开关时弹窗询问，不再「测试发送直接跳过关机」
  if (result.ok && manual && settings.shutdownAfterSend) {
    askShutdownAfterManualSend();
  }
  // 定时自动发送成功后关机：失败不关机；给 60 秒缓冲可用 shutdown /a 取消
  if (result.ok && !manual && settings.shutdownAfterSend) {
    scheduleShutdownAfterSend('定时说说发送成功');
  }
  return lastResult;
}

// 手动发送走询问制：发送成功后弹窗确认，避免测试时误关，也满足提前发完就睡
async function askShutdownAfterManualSend() {
  try {
    const { response } = await dialog.showMessageBox({
      type: 'question',
      buttons: ['60 秒后关机', '不关机'],
      defaultId: 0,
      cancelId: 1,
      title: '说说已发送',
      message: '说说发送成功，是否 60 秒后关机？',
      detail: '这段时间内可在运行框输入 shutdown /a 取消关机。'
    });
    if (response === 0) scheduleShutdownAfterSend('手动说说发送成功');
    else logger.info('[关机] 手动发送后选择不关机');
  } catch (e) {
    logger.warn('[关机] 手动发送后询问失败', e.message);
  }
}

function scheduleShutdownAfterSend(source = '定时说说发送成功') {
  const detail = `${source}，60 秒后关机。取消请在运行框输入 shutdown /a`;
  logger.info('[关机] ' + detail);
  pushNotice({ type: 'shutdown', title: '即将关机', body: detail });
  new Notification({
    title: '即将关机',
    body: detail
  }).show();
  try {
    require('child_process').exec(`shutdown /s /t 60 /c "${source}，60秒后自动关机"`, (err) => {
      if (err) logger.warn('[关机] 执行关机命令失败', err.message);
    });
  } catch (e) {
    logger.error('[关机] 执行关机命令异常', e.message);
  }
}

// ---------- 应用内通知中心 ----------
// 统一入口：写通知中心 + 广播给各窗口刷新角标；是否弹系统通知由调用方决定。
function pushNotice(opts) {
  let r = { ok: false };
  try { r = notifications.add(opts); } catch (e) { logger.warn('[通知中心] 写入异常:', e.message); }
  broadcastNotifChanged();
  return r;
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
    return;
  }
  notifWin = new BrowserWindow({
    width: 460,
    height: 640,
    minWidth: 380,
    minHeight: 420,
    title: '消息中心',
    resizable: true,
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  });
  if (process.platform !== 'darwin') notifWin.removeMenu();
  notifWin.setIcon(getIcon());
  notifWin.loadFile(path.join(__dirname, '..', 'renderer', 'notifications.html'));
  notifWin.webContents.on('did-finish-load', () => {
    if (notifWin && !notifWin.isDestroyed()) notifWin.webContents.send('theme:set', currentTheme);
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
  try {
    return JSON.parse(fs.readFileSync(getEnvGuideFile(), 'utf8'));
  } catch (e) {
    return {};
  }
}

function writeEnvGuide(state) {
  try {
    fs.mkdirSync(path.dirname(getEnvGuideFile()), { recursive: true });
    fs.writeFileSync(getEnvGuideFile(), JSON.stringify(state, null, 2), 'utf8');
  } catch (e) {
    logger.warn('写入环境引导状态失败:', e.message);
  }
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
    // 开关变化，或已开启但缺少静默启动参数时，都重写一次注册表项
    if (settings.openAtLogin !== !!enabled || (!!enabled && !hasFlag)) {
      app.setLoginItemSettings({
        openAtLogin: !!enabled,
        args: enabled ? ['--autostart'] : []
      });
      logger.info('[开机自启] 已设为 ' + (enabled ? '开启（后台静默启动）' : '关闭'));
    }
  } catch (e) {
    logger.warn('[开机自启] 设置失败:', e.message);
  }
}

function applySettings(settings) {
  const before = store.load();
  const candidate = { ...before, ...settings, sender: { ...before.sender, ...((settings && settings.sender) || {}) } };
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
  if (saved.settings.enabled) scheduler.reschedule(saved.settings.time);
  else scheduler.stop();
  applyAutoStart(saved.settings.autoStart);
  setupSoftwareWatch(saved.settings.softwareWatch || 'off');
  // 同步 Windows 兜底计划任务：时间/开关跟随客户端设置
  try { fallback.sync(saved.settings); } catch (e) { logger.warn('[兜底任务] 同步失败:', e.message); }
  return { ...saved, shortcuts };
}

app.whenReady().then(() => {
  screenshot.register();
  clipboardHistory.start();
  setAppMenu();
  createWindow();
  createTray();
  const settings = store.load();
  broadcastTheme(resolveTheme(settings));
  startThemeTimer();
  applyShortcuts(settings);
  if (settings.enabled) scheduler.start(settings.time);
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
  if (focusHelper && !focusHelper.killed) {
    try { focusHelper.stdin.write('quit\n'); } catch (e) { /* ignore */ }
    focusHelper.kill();
    focusHelper = null;
  }
});

ipcMain.handle('settings:get', () => store.load());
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
  return { ok: true, settings: saved.settings };
});

ipcMain.on('window:fit-height', (_e, height) => fitMainWindowToSidebar(height));
ipcMain.on('calculator:open', () => openCalculator());
ipcMain.on('clipboard:open', () => openClipboardWindow());
// 消息中心
ipcMain.on('notif:open', () => openNotificationWindow());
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
    const err = await shell.openPath(p);
    return err ? { ok: false, reason: err } : { ok: true };
  } catch (e) {
    return { ok: false, reason: e.message };
  }
});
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
ipcMain.handle('task:run-now', () => runTask(true));
ipcMain.handle('task:login', () => qzone.login(store.load()));
ipcMain.handle('task:last', () => lastResult);
ipcMain.handle('env:check', () => qzone.checkEnvironment(store.load()));
ipcMain.handle('env:install', () => qzone.installDependencies(store.load()));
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
