'use strict';

const fs = require('fs');
const path = require('path');
const { app } = require('electron');
const { spawn, spawnSync } = require('child_process');
const logger = require('../logger');
const config = require('../config');

// 原【定时自动发QQ说说方案】：Playwright 浏览器自动化 + QQ 头像快捷登录，
// 支持必应每日配图（临时下载、发完删除）。脚本随客户端一起分发。
function getScriptPath() {
  const candidates = [
    path.join(app.getAppPath(), 'tools', 'qzone_poster.py'),
    path.join(process.resourcesPath || '', 'app', 'tools', 'qzone_poster.py')
  ];
  return candidates.find((p) => {
    try { return fs.existsSync(p); } catch (e) { return false; }
  }) || candidates[0];
}

// 探测可用的 Python 解释器：发说说脚本依赖 playwright，
// 但系统里可能有多个 python（如 3.13 没装、3.12 装了）。逐个候选实测 import playwright。
// 命令字符串可能带引号（Program Files 路径），统一在这里拆分成 exe + prefixArgs。
function splitCommand(cmd) {
  const parts = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m;
  while ((m = re.exec(String(cmd || ''))) !== null) {
    parts.push(m[1] !== undefined ? m[1] : m[2] !== undefined ? m[2] : m[3]);
  }
  return parts;
}

function runProbe(exe, prefixArgs, code, timeout) {
  try {
    const r = spawnSync(exe, [...(prefixArgs || []), '-c', code], {
      windowsHide: true,
      timeout: timeout || 6000
    });
    return r.status === 0;
  } catch (e) {
    return false;
  }
}

function canRunPython(exe, prefixArgs) {
  return runProbe(exe, prefixArgs, 'import sys; print(sys.version_info[0])', 6000);
}

function hasPlaywright(exe, prefixArgs) {
  return runProbe(exe, prefixArgs, 'import playwright; print(1)', 10000);
}

function whereExecutables(name) {
  const found = [];
  try {
    const r = spawnSync('where.exe', [name], { encoding: 'utf8', windowsHide: true, timeout: 6000 });
    if (r.status === 0 && r.stdout) {
      for (const line of r.stdout.split(/\r?\n/)) {
        const p = line.trim();
        if (p && fs.existsSync(p)) found.push(p);
      }
    }
  } catch (e) { /* where.exe 不存在时忽略 */ }
  return found;
}

function listPythonCandidates(preferred) {
  const candidates = [];
  const seen = new Set();
  const push = (cmd) => {
    if (!cmd || seen.has(cmd)) return;
    seen.add(cmd);
    candidates.push(cmd);
  };

  push(preferred);
  push(process.env.PYTHON);
  if (process.env.PYTHONHOME) push(path.join(process.env.PYTHONHOME, 'python.exe'));
  push('python');
  push('python3');
  push('py -3');
  push('py');
  whereExecutables('python').forEach(push);

  const local = process.env.LOCALAPPDATA || (process.env.USERPROFILE ? path.join(process.env.USERPROFILE, 'AppData', 'Local') : '');
  const roots = [];
  if (local) {
    roots.push(path.join(local, 'Programs', 'Python'));
    roots.push(path.join(local, 'Microsoft', 'WindowsApps'));
  }
  for (const key of ['ProgramFiles', 'ProgramFiles(x86)']) {
    if (process.env[key]) roots.push(process.env[key]);
  }

  for (const base of roots) {
    if (/WindowsApps$/i.test(base)) {
      push(path.join(base, 'python.exe'));
      continue;
    }
    try {
      if (!fs.existsSync(base)) continue;
      for (const dir of fs.readdirSync(base).sort().reverse()) {
        if (!/^Python/i.test(dir)) continue;
        push(path.join(base, dir, 'python.exe'));
      }
    } catch (e) { /* ignore */ }
  }
  return candidates;
}

// requirePlaywright=true：只返回已装 playwright 的解释器（发说说/截图抓屏用）。
// requirePlaywright=false：返回任意可执行的 Python（一键安装依赖用，允许装到新解释器里）。
function resolvePython(preferred, requirePlaywright = true) {
  let firstRunnable = '';
  for (const cmd of listPythonCandidates(preferred).slice(0, 30)) {
    const parts = splitCommand(cmd);
    if (!parts.length) continue;
    if (!canRunPython(parts[0], parts.slice(1))) continue;
    if (!firstRunnable) firstRunnable = cmd;
    if (!requirePlaywright) return firstRunnable;
    if (hasPlaywright(parts[0], parts.slice(1))) {
      logger.info(`选用带 playwright 的 Python: ${cmd}`);
      return cmd;
    }
  }
  if (!requirePlaywright) return firstRunnable;
  logger.warn('未找到已安装 playwright 的 Python 解释器');
  return '';
}

function runPythonCode(cmd, code, timeout, extraEnv) {
  const parts = splitCommand(cmd);
  try {
    const r = spawnSync(parts[0], [...parts.slice(1), '-c', code], {
      windowsHide: true,
      timeout: timeout || 10000,
      encoding: 'utf8',
      env: extraEnv ? { ...process.env, ...extraEnv } : process.env
    });
    return {
      ok: r.status === 0,
      stdout: (r.stdout || '').trim(),
      stderr: (r.stderr || '').trim(),
      error: r.error ? r.error.message : ''
    };
  } catch (e) {
    return { ok: false, stdout: '', stderr: e.message, error: e.message };
  }
}

function quoteCommand(cmd) {
  const s = String(cmd || '').trim();
  if (!s) return s;
  if (/^".*"$/.test(s)) return s;
  return /\s/.test(s) && !/^\S+\s+-/.test(s) ? `"${s}"` : s;
}

function playwrightBrowsersRoots() {
  const local = process.env.LOCALAPPDATA || (process.env.USERPROFILE ? path.join(process.env.USERPROFILE, 'AppData', 'Local') : '');
  return [
    process.env.PLAYWRIGHT_BROWSERS_PATH,
    local ? path.join(local, 'ms-playwright') : ''
  ].filter(Boolean);
}

function existingPlaywrightRoot() {
  return playwrightBrowsersRoots().find((p) => {
    try { return fs.existsSync(p); } catch (e) { return false; }
  }) || '';
}

function checkEnvironment(settings) {
  const preferred = settings && settings.sender && settings.sender.command;
  const script = getScriptPath();
  const scriptOk = fs.existsSync(script);
  const candidates = listPythonCandidates(preferred);
  const pythons = [];
  let selected = null;

  for (const cmd of candidates.slice(0, 8)) {
    const version = runPythonCode(cmd, 'import sys; print(sys.version.split()[0])', 6000);
    if (!version.ok) {
      pythons.push({ command: cmd, ok: false, version: '', playwright: false, detail: version.stderr || version.error || '无法执行' });
      continue;
    }
    const pw = runPythonCode(cmd, 'import playwright; print(getattr(playwright, "__version__", "已安装"))', 8000);
    pythons.push({
      command: cmd,
      ok: true,
      version: version.stdout,
      playwright: pw.ok,
      detail: pw.ok ? pw.stdout : '未安装 playwright'
    });
    if (pw.ok && !selected) selected = cmd;
  }

  let browserOk = false;
  let browserDetail = '未找到可用的 Python + playwright';
  if (selected) {
    const root = existingPlaywrightRoot();
    const b = runPythonCode(
      selected,
      'from playwright.sync_api import sync_playwright; p=sync_playwright().start(); print(p.chromium.executable_path); p.stop()',
      15000,
      root ? { PLAYWRIGHT_BROWSERS_PATH: root } : undefined
    );
    let exe = b.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean).pop() || '';
    if (exe && !fs.existsSync(exe)) {
      const rel = exe.split(/[\\/]ms-playwright[\\/]/i)[1];
      if (rel) {
        for (const candidate of playwrightBrowsersRoots()) {
          const alt = path.join(candidate, rel);
          if (fs.existsSync(alt)) { exe = alt; break; }
        }
      }
    }
    browserOk = b.ok && !!exe && fs.existsSync(exe);
    browserDetail = browserOk ? exe : (b.stderr || b.error || b.stdout || '未检测到 Chromium 内核').slice(0, 200);
  }

  const configuredProfile = settings && settings.profileDir;
  const profile = configuredProfile || (fs.existsSync(config.legacyProfileDir) ? config.legacyProfileDir : '');
  const profileOk = !!profile && fs.existsSync(profile);

  const fixes = [];
  if (!selected) {
    fixes.push('安装 Python 3.12（安装时勾选 Add Python to PATH）：https://www.python.org/downloads/');
    fixes.push('安装后重新打开百宝箱，再点「开始自检」。');
  } else {
    if (!pythons.find((p) => p.command === selected && p.playwright)) {
      fixes.push(`${quoteCommand(selected)} -m pip install playwright`);
    }
    if (!browserOk) fixes.push(`${quoteCommand(selected)} -m playwright install chromium`);
  }
  if (!profileOk) fixes.push('首次使用请先点「登录 QQ」，按提示生成浏览器配置目录。');

  const ok = scriptOk && !!selected && browserOk;
  return {
    ok,
    selected,
    script: { ok: scriptOk, detail: script },
    pythons,
    browser: { ok: browserOk, detail: browserDetail },
    profile: { ok: profileOk, detail: profile || '未配置（首次登录会自动创建）' },
    fixes
  };
}

function installDependencies(settings) {
  const preferred = settings && settings.sender && settings.sender.command;
  // 优先用已装 playwright 的解释器；没有就退而求其次找一个能执行的 Python 来装依赖。
  const selected = resolvePython(preferred, true) || resolvePython(preferred, false);
  const root = existingPlaywrightRoot();
  const installEnv = root ? { PLAYWRIGHT_BROWSERS_PATH: root } : undefined;
  const steps = [];
  if (!selected) {
    const msg = '未找到可用的 Python 解释器。请安装 Python 3.12（安装时勾选 Add Python to PATH），然后重新打开百宝箱再试。';
    steps.push({ label: '查找 Python', ok: false, output: msg });
    logger.warn('[依赖安装] ' + msg);
    return { ok: false, selected: '', steps, reason: msg };
  }
  const run = (label, code, timeout) => {
    const r = runPythonCode(selected, code, timeout, installEnv);
    steps.push({ label, ok: r.ok, output: (r.stdout || r.stderr || r.error || '').slice(0, 1200) });
    return r.ok;
  };
  logger.info(`开始安装发说说依赖，解释器=${selected}`);
  const pipOk = run('安装 playwright 包', 'import subprocess,sys; sys.exit(subprocess.call([sys.executable,"-m","pip","install","playwright"]))', 240000);
  const browserOk = pipOk && run('安装 Chromium 内核', 'import subprocess,sys; sys.exit(subprocess.call([sys.executable,"-m","playwright","install","chromium"]))', 420000);
  const ok = pipOk && browserOk;
  logger[ok ? 'info' : 'warn'](`发说说依赖安装${ok ? '完成' : '失败'}`);
  return { ok, selected, steps, reason: ok ? '' : '依赖安装未完成，请按自检结果中的命令手动执行。' };
}

function splitArgs(raw) {
  if (!raw) return [];
  const result = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let match;
  while ((match = re.exec(raw)) !== null) {
    result.push(match[1] !== undefined ? match[1] : match[2] !== undefined ? match[2] : match[3]);
  }
  return result;
}

function buildArgs(settings, mode) {
  const script = getScriptPath();
  let raw = (settings.sender && settings.sender.args) || '{SCRIPT} --post';
  raw = raw.replace(/\{SCRIPT\}/g, JSON.stringify(script));

  // 定时触发沿用原方案的「随机等 1-59 分钟再发」，手动测试则立即发布
  if (mode === 'scheduled' && settings.randomDelay &&
      raw.includes('--post') && !raw.includes('--post-random-delay')) {
    const min = Math.max(0, Number(settings.delayMin) || 1);
    const max = Math.max(min, Number(settings.delayMax) || 59);
    raw = raw.replace('--post', `--post-random-delay --delay-min ${min} --delay-max ${max}`);
  }
  if (!settings.withImage && !raw.includes('--no-image')) raw += ' --no-image';
  return raw;
}

function buildEnv(settings) {
  const logDir = path.join(app.getPath('userData'), 'logs');
  fs.mkdirSync(logDir, { recursive: true });
  const env = {
    ...process.env,
    BUTING_MESSAGE: settings.message || '早睡身体好',
    BUTING_QZONE_LOG: path.join(logDir, 'qzone_poster.log')
  };
  // 浏览器内核目录可能被用户迁到 F 盘，启动环境未带变量时自动补上
  if (!env.PLAYWRIGHT_BROWSERS_PATH) {
    const root = existingPlaywrightRoot();
    if (root) env.PLAYWRIGHT_BROWSERS_PATH = root;
  }
  const profile = settings.profileDir ||
    (fs.existsSync(config.legacyProfileDir) ? config.legacyProfileDir : '');
  if (profile && fs.existsSync(profile)) {
    env.BUTING_QZONE_PROFILE = profile;
    logger.info(`复用浏览器配置目录: ${profile}`);
  }
  return env;
}

function runCommand(settings, args, timeoutMs, label) {
  const sender = settings.sender || {};
  const script = getScriptPath();
  const env = buildEnv(settings);
  // 优先用配置里的解释器，但它若没装 playwright 就自动改用系统里带 playwright 的那个
  const pythonCmd = resolvePython(sender.command);
  if (!pythonCmd) {
    logger.warn(`${label} 未找到已安装 playwright 的 Python`);
    return Promise.resolve({ ok: false, reason: '未找到已安装 playwright 的 Python。请先在「早睡说说 → 环境自检」按提示安装 Python 和依赖。' });
  }
  // shell:true 下带空格的可执行文件路径要加引号，保证命令能正确执行
  const spawnCmd = quoteCommand(pythonCmd);
  logger.info(`${label} command=${pythonCmd} args=${args.join(' ')}`);

  return new Promise((resolve) => {
    let finished = false;
    const finish = (result) => {
      if (finished) return;
      finished = true;
      resolve(result);
    };

    let child;
    try {
      child = spawn(spawnCmd, args, {
        cwd: sender.cwd || path.dirname(script),
        shell: true,
        windowsHide: true,
        env
      });
    } catch (e) {
      finish({ ok: false, reason: e.message });
      return;
    }

    let stdout = '';
    let stderr = '';
    if (child.stdout) child.stdout.on('data', (d) => { stdout += d.toString(); });
    if (child.stderr) child.stderr.on('data', (d) => { stderr += d.toString(); });

    const timer = setTimeout(() => {
      child.kill();
      finish({ ok: false, reason: `执行超时（${Math.round(timeoutMs / 1000)} 秒）`, stdout: stdout.trim(), stderr: stderr.trim() });
    }, timeoutMs);

    child.on('error', (e) => {
      clearTimeout(timer);
      finish({ ok: false, reason: e.message });
    });

    child.on('close', (code) => {
      clearTimeout(timer);
      const ok = code === 0;
      const out = stdout.trim();
      const err = stderr.trim();
      logger[ok ? 'info' : 'warn'](`${label} 退出码 ${code}`, out, err);
      finish({
        ok,
        code,
        stdout: out,
        stderr: err,
        reason: ok ? '' : `退出码 ${code}${err ? '：' + err.slice(0, 200) : out ? '：' + out.slice(0, 200) : ''}`
      });
    });
  });
}

function send(settings, mode = 'manual') {
  const args = splitArgs(buildArgs(settings, mode));
  const maxDelay = Math.max(1, Number(settings.delayMax) || 59);
  const timeoutMs = mode === 'scheduled' ? (maxDelay * 60 + 180) * 1000 : 180000;
  return runCommand(settings, args, timeoutMs, `说说发送器 mode=${mode}`);
}

function login(settings) {
  const args = splitArgs(`${JSON.stringify(getScriptPath())} --login`);
  return runCommand(settings, args, 330000, '登录引导');
}

module.exports = { id: 'qzone', name: '早睡说说', send, login, getScriptPath, checkEnvironment, installDependencies, resolvePython };
