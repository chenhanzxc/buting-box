'use strict';

const pkg = require('../../package.json');

// 发布仓库：把 owner 改成你的 GitHub 用户名，name 保持仓库名即可。
// 客户端更新检查和下载站都读取这里。
const config = {
  repo: {
    owner: 'chenhanzxc',
    name: 'buting-box'
  },
  version: pkg.version,
  homepage: 'https://chenhanzxc.github.io/buting-box/',
  // 原方案里已登录的浏览器配置目录；存在时自动复用，避免新配置只能扫码登录。
  // 路径属于用户本机信息，不写死在代码里：优先读环境变量，其次由设置页的
  // profileDir 指定；两者都没有时走全新配置（首次需扫码登录一次）。
  legacyProfileDir: process.env.BUTING_QZONE_PROFILE || '',
  defaultSettings: {
    theme: 'light',
    // 主题模式：light=固定浅色 / dark=固定深色 / auto=按时间自动（themeTime 之后为深色）
    themeMode: 'auto',
    themeTime: '19:00',
    enabled: false,
    time: '23:00',
    message: '早睡身体好',
    randomDelay: true,
    delayMin: 1,
    delayMax: 59,
    withImage: true,
    shutdownAfterSend: false,
    profileDir: '',
    captureDir: '',
    captureMode: 'rect',
    captureDelay: 0,
    clipboardShortcut: 'Alt+A',
    calculatorShortcut: 'Alt+D',
    captureShortcut: 'Alt+S',
    mainWindowShortcut: 'CommandOrControl+Alt+Z',
    postShortcut: 'CommandOrControl+Shift+Alt+P',
    sender: {
      command: 'python',
      args: '{SCRIPT} --post',
      cwd: ''
    },
    autoCheckUpdate: true,
    // 开机自动登录微信/QQ：启动时检测一次，微信未登录点一下登录，登录好后最小化
    autoLoginApps: false,
    autoStart: false,
    minimizeToTray: true,
    notifyOnSend: true,
    // 每天 22:30 自动演练发说说流程（不点发表），失败/配图重复时 QQ 通知（默认关）
    selfCheckEnabled: false,
    // QQ 机器人推送发说说结果到自己的单聊（需先握手拿 openid）
    qqBotPush: false,
    qqBotAppId: '',
    qqBotAppSecret: '',
    qqBotOpenid: '',
    // 新装软件检测：off=关闭 / prompt=提示后手动添加 / auto=自动添加到百宝囊
    softwareWatch: 'prompt',
    // 百宝囊导入/导出备份的默认目录（空=用上次目录或系统默认）
    backupDir: '',
    lastBackupDir: '',
    // 百宝囊每 7 天自动导出到安装目录的上次时间
    lastToolExportAt: ''
  }
};

module.exports = config;
