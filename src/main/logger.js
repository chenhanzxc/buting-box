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
    console.error('写日志失败', e);
  }
  if (level === 'INFO' || level === 'ERROR') console.log(line);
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
