'use strict';

const fs = require('fs');
const path = require('path');
const { app } = require('electron');
const { defaultSettings } = require('./config');
const logger = require('./logger');
const { atomicWriteJson, readJsonSafe } = require('./json-store');

const SETTINGS_VERSION = 1;

let cache = null;

function getFile() {
  return path.join(app.getPath('userData'), 'settings.json');
}

// 一次性迁移：把历史版本的存量数据补齐到当前结构。只在文件 version < 目标时执行。
function migrateSettings(data, fromVersion) {
  // v0 -> v1：早期版本保存过空的发送器配置，补齐后由 load 的默认值合并兜底。
  if (!data.sender || typeof data.sender !== 'object') data.sender = {};
  if (!data.sender.command) data.sender.command = defaultSettings.sender.command;
  if (!data.sender.args) data.sender.args = defaultSettings.sender.args;
  return data;
}

function load() {
  if (cache) return cache;
  const saved = readJsonSafe(getFile(), {}, {
    version: SETTINGS_VERSION,
    label: '设置',
    migrate: migrateSettings
  });
  cache = {
    ...defaultSettings,
    ...saved,
    sender: { ...defaultSettings.sender, ...(saved.sender || {}) }
  };
  // 兜底：即便文件已带 version，也确保 sender 关键字段完整（防止外部误改文件）。
  if (!cache.sender.command) cache.sender.command = defaultSettings.sender.command;
  if (!cache.sender.args) cache.sender.args = defaultSettings.sender.args;
  return cache;
}

function save(settings) {
  const next = {
    ...defaultSettings,
    ...settings,
    sender: { ...defaultSettings.sender, ...(settings.sender || {}) },
    version: SETTINGS_VERSION
  };
  try {
    if (!atomicWriteJson(getFile(), next)) throw new Error('原子写入失败');
    cache = next;
    logger.info('设置已保存');
    return { ok: true, settings: cache };
  } catch (e) {
    logger.error('保存设置失败', e.message);
    return { ok: false, error: e.message };
  }
}

module.exports = { load, save };
