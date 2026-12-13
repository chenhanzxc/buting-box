'use strict';

const fs = require('fs');
const path = require('path');
const { app } = require('electron');

let logFile = null;

function getLogFile() {
  if (!logFile) {
    const dir = path.join(app.getPath('userData'), 'logs');
    fs.mkdirSync(dir, { recursive: true });
    logFile = path.join(dir, 'app.log');
  }
  return logFile;
}

function format(parts) {
  return parts
    .map((p) => {
      if (typeof p === 'string') return p;
      try {
        return JSON.stringify(p);
      } catch (e) {
        return String(p);
      }
    })
    .join(' ');
}

function write(level, ...parts) {
  const line = `[${new Date().toLocaleString('zh-CN', { hour12: false })}] [${level}] ${format(parts)}`;
  try {
    fs.appendFileSync(getLogFile(), line + '\n', 'utf8');
  } catch (e) {
    if (!app.isPackaged) console.error('写日志失败', e);
  }
  // 打包版不往 stdout 写：开机从 PowerShell 控制台拉起时会继承那个控制台句柄，
  // 用户鼠标点窗口触发 QuickEdit「选择」模式会阻塞主进程写日志，导致界面卡死、快捷键失效；
  // 关掉那个控制台还会给挂在上面的进程发 CTRL_CLOSE_EVENT 连带退出。
  // 日志始终落 app.log 文件，开发态（未打包）仍打印到控制台方便调试。
  if (!app.isPackaged && (level === 'INFO' || level === 'ERROR')) console.log(line);
}

function info(...parts) {
  write('INFO', ...parts);
}

function warn(...parts) {
  write('WARN', ...parts);
}

function error(...parts) {
  write('ERROR', ...parts);
}

function read(limit = 120) {
  try {
    const lines = fs.readFileSync(getLogFile(), 'utf8').split('\n').filter(Boolean);
    return lines.slice(-limit).reverse();
  } catch (e) {
    return [`读取日志失败: ${e.message}`];
  }
}

module.exports = { info, warn, error, read, getLogFile };
