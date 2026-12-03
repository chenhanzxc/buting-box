'use strict';

const fs = require('fs');
const path = require('path');
const { app } = require('electron');
const { defaultSettings } = require('./config');
const logger = require('./logger');

let cache = null;

function getFile() {
  return path.join(app.getPath('userData'), 'settings.json');
}

function load() {
  if (cache) return cache;
  let saved = {};
  try {
    saved = JSON.parse(fs.readFileSync(getFile(), 'utf8'));
  } catch (e) {
    if (e.code !== 'ENOENT') logger.warn('读取设置失败，使用默认值', e.message);
  }
  cache = {
    ...defaultSettings,
    ...saved,
    sender: { ...defaultSettings.sender, ...(saved.sender || {}) }
  };
  // 旧版本保存过空的发送器配置，升级后回填默认值
  if (!cache.sender.command) cache.sender.command = defaultSettings.sender.command;
  if (!cache.sender.args) cache.sender.args = defaultSettings.sender.args;
  return cache;
}

function save(settings) {
  const next = {
    ...defaultSettings,
    ...settings,
    sender: { ...defaultSettings.sender, ...(settings.sender || {}) }
  };
  try {
    fs.mkdirSync(path.dirname(getFile()), { recursive: true });
    fs.writeFileSync(getFile(), JSON.stringify(next, null, 2), 'utf8');
    cache = next;
    logger.info('设置已保存');
    return { ok: true, settings: cache };
  } catch (e) {
    logger.error('保存设置失败', e.message);
    return { ok: false, error: e.message };
  }
}

module.exports = { load, save };
