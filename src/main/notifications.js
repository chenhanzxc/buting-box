'use strict';

// 应用内通知中心：统一收录应用发出的通知，持久化未读状态与上次软件检测时间。
// 纯本机存储，不联网。文件：userData/notifications.json

const path = require('path');
const { app } = require('electron');
const logger = require('./logger');
const { atomicWriteJson, readJsonSafe } = require('./json-store');

const MAX_ITEMS = 300; // 最多保留最近 300 条，避免无限增长
const STORE_VERSION = 1;

function storeFile() {
  return path.join(app.getPath('userData'), 'notifications.json');
}

function empty() {
  return { items: [], lastSoftwareCheckAt: 0, bootBaselineAt: 0, version: STORE_VERSION };
}

// 一次性迁移：历史版本给「立即测试」这类纯信息通知误带了跳转 payload，
// 点开会拉起主窗盖住用户。纳入 version 钩子后存量数据只清理一次。
function migrate(data) {
  for (const item of data.items || []) {
    if (item && typeof item.title === 'string' && item.title.indexOf('立即测试') === 0 && item.payload && item.payload.action) {
      item.payload = null;
    }
  }
  return data;
}

function read() {
  const raw = readJsonSafe(storeFile(), empty(), {
    version: STORE_VERSION,
    label: '[通知中心]',
    migrate
  });
  return {
    items: Array.isArray(raw.items) ? raw.items : [],
    lastSoftwareCheckAt: Number(raw.lastSoftwareCheckAt) || 0,
    bootBaselineAt: Number(raw.bootBaselineAt) || 0
  };
}

function write(data) {
  const items = Array.isArray(data.items) ? data.items.slice(-MAX_ITEMS) : [];
  return atomicWriteJson(storeFile(), {
    items,
    lastSoftwareCheckAt: Number(data.lastSoftwareCheckAt) || 0,
    bootBaselineAt: Number(data.bootBaselineAt) || 0,
    version: STORE_VERSION
  });
}

// 新增一条通知。opts: { type, title, body, payload, read, dedupe }
// dedupe=true 时若已存在相同 type+title+body 的通知则跳过（用于"发现新版本"这类重复检查）
// 返回 { ok, id, unread, skipped }
function add(opts) {
  const data = read();
  if (opts.dedupe) {
    const dup = data.items.find((i) => i.type === opts.type && i.title === String(opts.title || '') && i.body === String(opts.body || ''));
    if (dup) return { ok: true, skipped: true, id: dup.id, unread: data.items.filter((i) => !i.read).length };
  }
  const item = {
    id: 'n_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
    type: String(opts.type || 'info'),
    title: String(opts.title || ''),
    body: String(opts.body || ''),
    payload: opts.payload || null,
    read: !!opts.read,
    at: Date.now()
  };
  data.items.push(item);
  write(data);
  return { ok: true, id: item.id, unread: unreadCount(), item };
}

function list() {
  const data = read();
  // 12-15 迁移：历史版本给「立即测试」这类纯信息通知误带了跳转 payload，
  // 点开会拉起主窗盖住用户。这里把遗留 action 清掉，点开只标记已读。
  let migrated = false;
  for (const item of data.items) {
    if (item && typeof item.title === 'string' && item.title.indexOf('立即测试') === 0 && item.payload && item.payload.action) {
      item.payload = null;
      migrated = true;
    }
  }
  if (migrated) write(data);
  // 新的在前
  return { ok: true, items: data.items.slice().reverse(), unread: data.items.filter((i) => !i.read).length };
}

function unreadCount() {
  return read().items.filter((i) => !i.read).length;
}

function markRead(id) {
  const data = read();
  let changed = false;
  for (const item of data.items) {
    if (item.id === id && !item.read) { item.read = true; changed = true; }
  }
  if (changed) write(data);
  return { ok: true, unread: data.items.filter((i) => !i.read).length };
}

function markAllRead() {
  const data = read();
  for (const item of data.items) item.read = true;
  write(data);
  return { ok: true, unread: 0 };
}

function clear() {
  const data = read();
  data.items = [];
  write(data);
  return { ok: true };
}

// 上次软件检测时间（7 天巡检用）
function getLastSoftwareCheckAt() { return read().lastSoftwareCheckAt; }
function setLastSoftwareCheckAt(ts) {
  const data = read();
  data.lastSoftwareCheckAt = Number(ts) || Date.now();
  write(data);
}

// 启动基线：记录本次启动时刻，用于判断「上次关闭后是否产生新通知」
// 返回启动前是否存在晚于上次基线的未读通知
function takeBootSnapshot() {
  const data = read();
  const baseline = Number(data.bootBaselineAt) || 0;
  const hasNewUnread = data.items.some((i) => !i.read && i.at > baseline);
  data.bootBaselineAt = Date.now();
  write(data);
  return { hasNewUnread, unread: data.items.filter((i) => !i.read).length };
}

module.exports = {
  add, list, unreadCount, markRead, markAllRead, clear,
  getLastSoftwareCheckAt, setLastSoftwareCheckAt, takeBootSnapshot
};
