'use strict';

const path = require('path');
const fs = require('fs');
const { app, BrowserWindow, ipcMain, Tray, Menu, Notification, shell, nativeImage, dialog } = require('electron');
const config = require('./config');
const store = require('./store');
const logger = require('./logger');
const { Scheduler } = require('./scheduler');
const qzone = require('./modules/qzone');
const updater = require('./updater');
const screenshot = require('./screenshot');
const fallback = require('./fallback');

let win = null;
let tray = null;
let calcWin = null;
let currentTheme = 'light';
let lastResult = null;
app.isQuitting = false;
// 托盘常驻工具不需要 GPU 加速，也避免部分机器上的 GPU 缓存冲突
app.disableHardwareAcceleration();
app.commandLine.appendSwitch('disable-gpu');
app.commandLine.appendSwitch('disable-gpu-compositing');
app.commandLine.appendSwitch('disable-software-rasterizer');
app.commandLine.appendSwitch('no-sandbox');

const scheduler = new Scheduler(() => runTask(false), (...args) => logger.info('[调度器]', ...args));

function getIcon() {
  const iconPath = path.join(__dirname, '..', '..', 'build', 'tray.ico');
  const icon = nativeImage.createFromPath(iconPath);
  if (!icon.isEmpty()) return icon;
  return nativeImage.createFromDataURL(
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAOElEQVR42mP8z8Dwn4GBgYGJgYGB8YOBgYGBEQYGBgYGRgYGBkYGBgYFRgYGBgYGBgYGBgYGBgYGBAAAAnwUBgQvWQtwAAAAASUVORK5CYII='
  );
}

function setAppMenu() {
  const template = [
    {
      label: '文件',
      submenu: [
        { label: '显示 / 隐藏主窗口', accelerator: 'CmdOrCtrl+H', click: () => (win && win.isVisible() ? win.hide() : showWindow()) },
        { label: '计算器', click: () => openCalculator() },
        { label: '立即发送一次说说', click: () => runTask(true) },
        { label: '检查更新', click: () => checkUpdateAndNotify(false) },
        { type: 'separator' },
        { label: '退出', accelerator: 'CmdOrCtrl+Q', click: () => { app.isQuitting = true; app.quit(); } }
      ]
    },
    {
      label: '编辑',
      submenu: [
        { label: '撤销', role: 'undo' },
        { label: '重做', role: 'redo' },
        { type: 'separator' },
        { label: '剪切', role: 'cut' },
        { label: '复制', role: 'copy' },
        { label: '粘贴', role: 'paste' },
        { label: '全选', role: 'selectAll' }
      ]
    },
    {
      label: '视图',
      submenu: [
        { label: '重新加载', role: 'reload' },
        { label: '强制重新加载', role: 'forceReload' },
        { label: '切换开发者工具', role: 'toggleDevTools' },
        { type: 'separator' },
        { label: '实际大小', role: 'resetZoom' },
        { label: '放大', role: 'zoomIn' },
        { label: '缩小', role: 'zoomOut' },
        { type: 'separator' },
        { label: '全屏', role: 'togglefullscreen' }
      ]
    },
    {
      label: '窗口',
      submenu: [
        { label: '最小化', role: 'minimize' },
        { label: '关闭', role: 'close' }
      ]
    },
    {
      label: '帮助',
      submenu: [
        { label: '访问下载站', click: () => shell.openExternal(config.homepage) },
        { type: 'separator' },
        {
          label: '关于',
          click: () => dialog.showMessageBox(win, {
            type: 'info',
            title: '关于',
            message: '不停、的百宝箱',
            detail: `版本 ${config.version}\n个人工具箱`,
            buttons: ['确定']
          })
        }
      ]
    }
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// 开机自启时带 --autostart 参数：窗口在后台创建，不弹出来，只在托盘待命
function isAutoStartLaunch() {
  return process.argv.includes('--autostart');
}

function createWindow() {
  const startHidden = isAutoStartLaunch();
  win = new BrowserWindow({
    width: 960,
    height: 680,
    minWidth: 760,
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

function createTray() {
  tray = new Tray(getIcon());
  tray.setToolTip('不停、的百宝箱');
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: '显示 / 隐藏主窗口', click: () => (win && win.isVisible() ? win.hide() : showWindow()) },
    { label: '计算器', click: () => openCalculator() },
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
  if (settings.notifyOnSend) {
    new Notification({
      title: result.ok ? '说说已发送' : '说说发送失败',
      body: result.ok ? settings.message : (result.reason || '未知原因')
    }).show();
  }
  return lastResult;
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
    const note = new Notification({
      title: '发说说环境未就绪',
      body: `缺少：${missing.join('、')}。点击前往设置页自检并安装。`,
      silent: true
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
  if (result.ok && result.hasUpdate && !silent) {
    new Notification({
      title: '发现新版本',
      body: `${result.latest} 已发布，点击下载站查看`
    }).show();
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
  const saved = store.save(settings);
  if (!saved.ok) return saved;
  currentTheme = saved.settings.theme === 'dark' ? 'dark' : 'light';
  if (calcWin && !calcWin.isDestroyed()) calcWin.webContents.send('theme:set', currentTheme);
  if (saved.settings.enabled) scheduler.reschedule(saved.settings.time);
  else scheduler.stop();
  applyAutoStart(saved.settings.autoStart);
  // 同步 Windows 兜底计划任务：时间/开关跟随客户端设置
  try { fallback.sync(saved.settings); } catch (e) { logger.warn('[兜底任务] 同步失败:', e.message); }
  return saved;
}

app.whenReady().then(() => {
  screenshot.register();
  setAppMenu();
  createWindow();
  createTray();
  const settings = store.load();
  currentTheme = settings.theme === 'dark' ? 'dark' : 'light';
  if (settings.enabled) scheduler.start(settings.time);
  applyAutoStart(settings.autoStart);
  // 新设备安装后首次启动即注册兜底任务，之后每次启动同步最新设置
  try { fallback.sync(settings); } catch (e) { logger.warn('[兜底任务] 启动同步失败:', e.message); }
  logger.info(`百宝箱启动，版本 ${config.version}`);
  if (settings.autoCheckUpdate) setTimeout(() => checkUpdateAndNotify(true), 3000);
  // 自检会跑多个 Python 子进程，延后执行避免拖慢窗口显示
  setTimeout(() => startupEnvGuide(), 6000);
});

ipcMain.handle('settings:get', () => store.load());
ipcMain.handle('settings:save', (_e, settings) => applySettings(settings));
ipcMain.on('calculator:open', () => openCalculator());
ipcMain.handle('theme:get', () => currentTheme);
ipcMain.on('theme:changed', (_e, theme) => {
  currentTheme = theme === 'dark' ? 'dark' : 'light';
  if (calcWin && !calcWin.isDestroyed()) calcWin.webContents.send('theme:set', currentTheme);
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
