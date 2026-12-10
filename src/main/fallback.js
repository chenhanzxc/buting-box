'use strict';

// Windows 计划任务兜底：客户端没开时由 QQZoneDailyPost 补发说说。
// 客户端启动时/保存设置时同步任务时间与开关，保证新设备安装后自动具备兜底能力。
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { app } = require('electron');
const config = require('./config');
const logger = require('./logger');
const qzone = require('./modules/qzone');
const { decodeWinOutput } = require('./win-encoding');

const TASK_NAME = 'QQZoneDailyPost';

function isValidTime(value) {
  return /^([01]\d|2[0-3]):[0-5]\d$/.test(value || '');
}

function getWrapperPath() {
  const candidates = [
    path.join(app.getAppPath(), 'tools', 'qzone_fallback.py'),
    path.join(process.resourcesPath || '', 'app', 'tools', 'qzone_fallback.py')
  ];
  return candidates.find((p) => {
    try { return fs.existsSync(p); } catch (e) { return false; }
  }) || candidates[0];
}

function taskExists() {
  if (process.platform !== 'win32') return false;
  const r = spawnSync('schtasks', ['/Query', '/TN', TASK_NAME], { windowsHide: true });
  return r.status === 0;
}

// 读取当前计划任务状态（供设置页展示）
function status() {
  if (process.platform !== 'win32') return { supported: false, exists: false, enabled: false };
  const r = spawnSync('schtasks', ['/Query', '/TN', TASK_NAME, '/FO', 'LIST', '/V'], { windowsHide: true });
  if (r.status !== 0) return { supported: true, exists: false, enabled: false };
  const text = decodeWinOutput(r.stdout || '');
  const enabled = /状态:\s*已启用|Status:\s*Ready/i.test(text);
  const timeMatch = text.match(/开始时间:\s*(\d{2}:\d{2})|Start Time:\s*(\d{2}:\d{2})/i);
  return {
    supported: true,
    exists: true,
    enabled,
    time: timeMatch ? (timeMatch[1] || timeMatch[2]) : ''
  };
}

// 删除任务（保留给禁用场景以外使用，目前仅内部）
function remove() {
  if (!taskExists()) return { ok: true, skipped: true };
  const r = spawnSync('schtasks', ['/Delete', '/TN', TASK_NAME, '/F'], { windowsHide: true });
  return { ok: r.status === 0, output: decodeWinOutput(r.stdout || r.stderr || '').trim() };
}

// 注册或更新兜底任务。settings.enabled=false 时禁用任务但不删除，
// 这样重新开启后无需重建，且任务始终存在便于排查。
function quoteCmd(cmd) {
  const s = String(cmd || '').trim();
  if (!s) return s;
  if (/^".*"$/.test(s)) return s;
  return /\s/.test(s) && !/^\S+\s+-/.test(s) ? `"${s}"` : s;
}

function sync(settings) {
  if (process.platform !== 'win32') return { ok: false, reason: '仅支持 Windows' };

  const wrapper = getWrapperPath();
  if (!fs.existsSync(wrapper)) return { ok: false, reason: '兜底脚本不存在' };

  const time = isValidTime(settings.time) ? settings.time : '23:00';
  const python = qzone.resolvePython(settings && settings.sender && settings.sender.command);
  if (!python) {
    const reason = '未找到已安装 playwright 的 Python，兜底任务暂未注册';
    logger.warn('[兜底任务] ' + reason);
    return { ok: false, reason };
  }
  const tr = `${quoteCmd(python)} "${wrapper}"`;

  const create = spawnSync('schtasks', [
    '/Create', '/F', '/TN', TASK_NAME,
    '/TR', tr, '/SC', 'DAILY', '/ST', time
  ], { windowsHide: true });

  if (create.status !== 0) {
    const msg = decodeWinOutput(create.stderr || create.stdout || '').trim();
    logger.warn(`[兜底任务] 注册失败: ${msg}`);
    return { ok: false, reason: msg };
  }

  if (!settings.enabled) {
    const dis = spawnSync('schtasks', ['/Change', '/TN', TASK_NAME, '/DISABLE'], { windowsHide: true });
    if (dis.status !== 0) {
      const msg = decodeWinOutput(dis.stderr || dis.stdout || '').trim();
      logger.warn(`[兜底任务] 禁用失败: ${msg}`);
      return { ok: false, reason: msg };
    }
    logger.info('[兜底任务] 已注册但禁用（定时发送关闭）');
    return { ok: true, enabled: false, time, python, wrapper };
  }

  // 确保启用（/Create 默认是启用的，但显式调用以覆盖旧的禁用状态）
  spawnSync('schtasks', ['/Change', '/TN', TASK_NAME, '/ENABLE'], { windowsHide: true });
  logger.info(`[兜底任务] 已就绪：每天 ${time}，解释器 ${python}`);
  return { ok: true, enabled: true, time, python, wrapper };
}

module.exports = { TASK_NAME, sync, status, remove, taskExists };
