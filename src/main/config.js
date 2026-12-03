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
    enabled: false,
    time: '23:00',
    message: '早睡身体好',
    randomDelay: true,
    delayMin: 1,
    delayMax: 59,
    withImage: true,
    profileDir: '',
    captureDir: '',
    sender: {
      command: 'python',
      args: '{SCRIPT} --post',
      cwd: ''
    },
    autoCheckUpdate: true,
    autoStart: false,
    minimizeToTray: true,
    notifyOnSend: true
  }
};

module.exports = config;
