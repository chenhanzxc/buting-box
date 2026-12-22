'use strict';

// 开机自动登录微信 / QQ：
// 启动时检测一次两个应用的窗口状态，微信未登录时点一下「登录」按钮，
// QQ 只检测登录态（未登录发通知提醒），登录好的窗口模拟点 × 收进系统托盘。
// 底层用 Windows 自带的 PowerShell + Win32 API（tools/win_auto_login.ps1），
// 不依赖 Python，新设备开箱即用。

const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');

const SCRIPT = path.join(__dirname, '..', '..', 'tools', 'win_auto_login.ps1');

function log(logger, ...args) {
  if (logger && typeof logger.info === 'function') logger.info('[自动登录]', ...args);
}

function findPowerShell() {
  const candidates = [
    'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
    'powershell.exe'
  ];
  for (const p of candidates) {
    try {
      if (p !== 'powershell.exe' && !fs.existsSync(p)) continue;
      return p;
    } catch (e) { /* ignore */ }
  }
  return 'powershell.exe';
}

function runScript(args, timeoutMs = 20000) {
  return new Promise((resolve) => {
    const ps = findPowerShell();
    let child;
    try {
      child = spawn(ps, [
        '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
        '-File', SCRIPT, ...args
      ], { windowsHide: true });
    } catch (e) {
      resolve({ ok: false, error: e.message });
      return;
    }
    let out = '';
    let err = '';
    let done = false;
    const finish = (result) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      try { child.kill(); } catch (e) { /* ignore */ }
      finish({ ok: false, error: '执行超时' });
    }, timeoutMs);
    child.stdout.on('data', (d) => { out += d.toString(); });
    child.stderr.on('data', (d) => { err += d.toString(); });
    child.on('error', (e) => finish({ ok: false, error: e.message }));
    child.on('close', () => {
      try {
        const text = out.trim().split('\n').slice(-1)[0];
        const result = JSON.parse(text);
        finish(result);
      } catch (e) {
        finish({ ok: false, error: err.trim() || e.message });
      }
    });
  });
}

/**
 * 执行一次检测 + 登录 + 收进托盘（模拟点 ×）。
 * @param {object} opts { logger, notify(opts), dryRun }
 * @returns {Promise<object>} { ok, weixin, qq, detail }
 */
async function runOnce(opts = {}) {
  const scan = await runScript(['scan']);
  log(opts.logger, '扫描结果:', JSON.stringify(scan));
  if (!scan || !scan.ok) {
    return { ok: false, error: (scan && scan.error) || '扫描失败' };
  }

  const apps = scan.apps || {};
  const result = { ok: true, weixin: {}, qq: {} };

  // 微信：未登录 → 点一下登录按钮 → 等 6 秒复查 → 登录好了模拟点 × 收进托盘
  const wx = apps.weixin || {};
  if (!wx.process) {
    result.weixin = { state: 'not-running', note: '微信进程未启动' };
    log(opts.logger, '微信进程未启动，跳过');
  } else if (wx.state === 'logged-in') {
    const hwnd = wx.window && wx.window.hwnd;
    if (hwnd && !opts.dryRun) await runScript(['close-to-tray', String(hwnd)]);
    result.weixin = { state: 'logged-in', minimized: !opts.dryRun };
    log(opts.logger, '微信已登录' + (opts.dryRun ? '（试运行，未收起）' : '，已模拟点 × 收进托盘'));
  } else if (wx.state === 'login') {
    const hwnd = wx.window && wx.window.hwnd;
    let clicked = false;
    if (hwnd && !opts.dryRun) {
      const click = await runScript(['login-weixin', String(hwnd)]);
      clicked = !!(click && click.ok);
      log(opts.logger, '点击微信登录按钮:', JSON.stringify(click));
      if (clicked) {
        await new Promise((r) => setTimeout(r, 6000));
        const recheck = await runScript(['scan']);
        const wx2 = recheck && recheck.ok && recheck.apps && recheck.apps.weixin;
        if (wx2 && wx2.state === 'logged-in' && wx2.window && wx2.window.hwnd) {
          await runScript(['close-to-tray', String(wx2.window.hwnd)]);
          result.weixin = { state: 'logged-in', clicked: true, minimized: true };
          log(opts.logger, '微信点击登录后进入主界面，已模拟点 × 收进托盘');
        } else {
          result.weixin = { state: 'login', clicked: true, note: '已点击登录，等待手机确认或尚未进入主界面' };
          log(opts.logger, '微信已点击登录，但仍未进入主界面');
        }
      }
    }
    if (!clicked) {
      result.weixin = { state: 'login', clicked: false, note: '停在登录界面，未能点击登录' };
      notifyUser(opts, {
        type: 'auto-login', title: '微信需要登录',
        body: '检测到微信停在登录界面，请手动点一下「登录」。'
      });
    }
  } else {
    result.weixin = { state: wx.state || 'unknown', note: '状态未知，未处理' };
    log(opts.logger, '微信状态未知:', wx.state);
  }

  // QQ：已登录就模拟点 × 收进托盘；未登录只发通知提醒（不做自动点击）
  const qq = apps.qq || {};
  if (!qq.process) {
    result.qq = { state: 'not-running', note: 'QQ 进程未启动' };
    log(opts.logger, 'QQ 进程未启动，跳过');
  } else if (qq.state === 'logged-in') {
    const hwnd = qq.window && qq.window.hwnd;
    if (hwnd && !opts.dryRun) await runScript(['close-to-tray', String(hwnd)]);
    result.qq = { state: 'logged-in', minimized: !opts.dryRun };
    log(opts.logger, 'QQ 已登录' + (opts.dryRun ? '（试运行，未收起）' : '，已模拟点 × 收进托盘'));
  } else if (qq.state === 'login') {
    result.qq = { state: 'login', note: '停在登录界面，自动登录未成功' };
    notifyUser(opts, {
      type: 'auto-login', title: 'QQ 需要登录',
      body: 'QQ 自动登录没成功，停在登录界面，请手动登录。'
    });
    log(opts.logger, 'QQ 停在登录界面，已发通知');
  } else {
    result.qq = { state: qq.state || 'unknown', note: '状态未知，未处理' };
    log(opts.logger, 'QQ 状态未知:', qq.state);
  }

  return result;
}

function notifyUser(opts, payload) {
  if (opts && typeof opts.notify === 'function') {
    try { opts.notify(payload); } catch (e) { /* ignore */ }
  }
  if (opts && opts.logger && typeof opts.logger.warn === 'function') {
    opts.logger.warn('[自动登录]', payload.title, payload.body);
  }
}

// 开机后持续检测 QQ 是否进了主面板（320x671 竖长条），一旦进主面板就模拟点 × 收进托盘。
// 背景：runOnce 只在开机后扫一次，那一刻 QQ 常停在 800x600 登录窗或 640x424 过渡窗，
// 只能发「需要登录」通知；之后 QQ 进了主面板却没人再收起，窗口就一直开着。
// 只在开机自启路径启动，不重复发通知，QQ 已收起 / 进程退出 / 超时都会停止。
let qqWatchStop = null;

async function watchQQ(opts = {}) {
  // 已有一轮在跑就不重复启动
  if (qqWatchStop) {
    log(opts.logger, 'QQ 持续检测已在运行，跳过');
    return { ok: true, duplicated: true };
  }
  let stopped = false;
  qqWatchStop = () => { stopped = true; };
  const intervalMs = 15000;
  const maxMs = 5 * 60 * 1000;
  const deadline = Date.now() + maxMs;
  let ticks = 0;
  let procGone = false;
  try {
    while (!stopped && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, intervalMs));
      if (stopped) break;
      ticks++;
      // nowait：不做脚本内部 20 秒等待，快速拿当前状态
      const scan = await runScript(['scan', 'nowait']);
      if (!scan || !scan.ok) {
        log(opts.logger, 'QQ 持续检测第 ' + ticks + ' 次扫描失败，继续');
        continue;
      }
      const qq = (scan.apps || {}).qq || {};
      if (!qq.process) {
        log(opts.logger, 'QQ 持续检测：QQ 进程未运行，停止');
        procGone = true;
        break;
      }
      if (qq.state === 'logged-in' && qq.window && qq.window.hwnd) {
        const hwnd = qq.window.hwnd;
        if (!opts.dryRun) await runScript(['close-to-tray', String(hwnd)]);
        log(opts.logger, 'QQ 持续检测第 ' + ticks + ' 次：已进主面板，' + (opts.dryRun ? '（试运行，未收起）' : '已模拟点 × 收进托盘'));
        return { ok: true, minimized: !opts.dryRun, ticks };
      }
      // 只有「停在登录窗」才继续等；其他状态（unknown 过渡窗）也继续，等主面板出现
      log(opts.logger, 'QQ 持续检测第 ' + ticks + ' 次：状态 ' + (qq.state || 'unknown') + '，继续等待');
    }
    const timedOut = !stopped && !procGone;
    if (timedOut) log(opts.logger, 'QQ 持续检测达到 5 分钟上限，停止（QQ 仍未进主面板）');
    return { ok: true, minimized: false, ticks, stopped: stopped || procGone, timeout: timedOut };
  } finally {
    qqWatchStop = null;
  }
}

function stopWatchQQ() {
  if (qqWatchStop) {
    qqWatchStop();
    qqWatchStop = null;
  }
}

module.exports = { runOnce, watchQQ, stopWatchQQ };
