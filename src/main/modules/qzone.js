'use strict';

const fs = require('fs');
const path = require('path');
const https = require('https');
const os = require('os');
const { app } = require('electron');
const { spawn, spawnSync } = require('child_process');
const logger = require('../logger');
const config = require('../config');

const PYTHON_VERSION = '3.12.10';
const PYTHON_ZIP_URLS = [
  'https://www.python.org/ftp/python/3.12.10/python-3.12.10-embed-amd64.zip',
  'https://mirrors.huaweicloud.com/python/3.12.10/python-3.12.10-embed-amd64.zip',
  'https://cdn.npmmirror.com/binaries/python/3.12.10/python-3.12.10-embed-amd64.zip'
];
const GET_PIP_URLS = [
  'https://bootstrap.pypa.io/get-pip.py',
  'https://mirrors.aliyun.com/pypi/get-pip.py'
];
const PIP_INDEX_URL = 'https://pypi.tuna.tsinghua.edu.cn/simple';
const PLAYWRIGHT_MIRROR = 'https://npmmirror.com/mirrors/playwright';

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

// 应用私有运行时目录：优先 F 盘（不占 C 盘），没有 F 盘时用 LOCALAPPDATA。
// 不写 PATH、不要管理员权限，卸载/清理时也只动这个目录。
function runtimeBase() {
  const custom = String(process.env.BUTINGBOX_RUNTIME_DIR || '').trim();
  if (custom) {
    try { fs.mkdirSync(custom, { recursive: true }); return custom; } catch (e) { /* 继续回退 */ }
  }
  try {
    const f = 'F:' + path.sep;
    if (fs.existsSync(f) && (process.platform !== 'win32' || /^[A-Za-z]:/.test(f))) {
      const dir = path.join(f, 'buting-box-runtime');
      fs.mkdirSync(dir, { recursive: true });
      return dir;
    }
  } catch (e) { /* F 盘不可写时回退 */ }
  const local = process.env.LOCALAPPDATA || (process.env.USERPROFILE ? path.join(process.env.USERPROFILE, 'AppData', 'Local') : os.tmpdir());
  const dir = path.join(local, 'ButingBox', 'runtime');
  try { fs.mkdirSync(dir, { recursive: true }); } catch (e) { /* 忽略 */ }
  return dir;
}

function runtimePythonExe() {
  return path.join(runtimeBase(), 'Python312', 'python.exe');
}

function runtimeBrowsersPath() {
  return path.join(runtimeBase(), 'ms-playwright');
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
  push(runtimePythonExe());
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
      env: { ...process.env, PYTHONIOENCODING: 'utf-8', ...(extraEnv || {}) }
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
    runtimeBrowsersPath(),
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

  // 与实际发送一致的 profile 解析优先级：用户指定 > 旧方案遗留 > userData/qzone-profile。
  // 之前漏了最后一项，导致首次登录创建的默认目录被自检误判为「QQ 登录态缺失」。
  const configuredProfile = settings && settings.profileDir;
  let profile = configuredProfile || '';
  if (!profile && config.legacyProfileDir && fs.existsSync(config.legacyProfileDir)) {
    profile = config.legacyProfileDir;
  }
  if (!profile) {
    const defaultProfile = path.join(app.getPath('userData'), 'qzone-profile');
    if (fs.existsSync(defaultProfile)) profile = defaultProfile;
  }
  const profileOk = !!profile && fs.existsSync(profile);

  const fixes = [];
  if (!selected) {
    fixes.push('点下方「一键安装依赖」自动下载便携 Python 到应用私有目录（不改 PATH、无需管理员）；也可自行安装 Python 3.12：https://www.python.org/downloads/');
    fixes.push('安装完成后重新打开百宝箱，再点「开始自检」。');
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

// ---------- 应用私有 Python 运行时：自动下载便携版，不写 PATH、不要管理员权限 ----------
function downloadToFile(url, dest, onProgress) {
  return new Promise((resolve, reject) => {
    const request = (target, redirects) => {
      if (redirects > 5) return reject(new Error('下载重定向次数过多'));
      const req = https.get(target, { headers: { 'User-Agent': 'ButingBox/0.2.0' } }, (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          res.resume();
          return request(new URL(res.headers.location, target).href, redirects + 1);
        }
        if (res.statusCode !== 200) {
          res.resume();
          return reject(new Error('HTTP ' + res.statusCode));
        }
        const total = Number(res.headers['content-length']) || 0;
        let got = 0;
        let lastPercent = -1;
        const tmp = dest + '.part';
        const out = fs.createWriteStream(tmp);
        let settled = false;
        const fail = (e) => {
          if (settled) return;
          settled = true;
          try { out.destroy(); } catch (_) { /* ignore */ }
          try { fs.unlinkSync(tmp); } catch (_) { /* ignore */ }
          reject(e);
        };
        res.on('data', (chunk) => {
          got += chunk.length;
          const pct = total ? Math.min(100, Math.round(got * 100 / total)) : 0;
          if (pct !== lastPercent) {
            lastPercent = pct;
            if (onProgress) onProgress(pct, got, total);
          }
        });
        res.on('error', fail);
        out.on('error', fail);
        out.on('finish', () => {
          if (settled) return;
          out.close(() => {
            if (settled) return;
            settled = true;
            try {
              fs.renameSync(tmp, dest);
              resolve();
            } catch (e) { reject(e); }
          });
        });
        res.pipe(out);
      });
      req.on('error', reject);
      req.setTimeout(120000, () => req.destroy(new Error('下载超时')));
    };
    request(url, 0);
  });
}

async function downloadFirst(urls, dest, label, onProgress) {
  let last = null;
  for (const url of urls) {
    try {
      logger.info(`[依赖安装] 下载${label}：${url}`);
      await downloadToFile(url, dest, onProgress);
      return url;
    } catch (e) {
      last = e;
      logger.warn(`[依赖安装] ${label}下载失败（${url}）：${e.message}`);
    }
  }
  throw last || new Error(label + '下载失败');
}

function extractZip(zip, dir) {
  const q = (s) => String(s).replace(/'/g, "''");
  const script = `$ErrorActionPreference='Stop'; Expand-Archive -LiteralPath '${q(zip)}' -DestinationPath '${q(dir)}' -Force`;
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    windowsHide: true, timeout: 180000, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024
  });
  if (r.status !== 0) throw new Error((r.stderr || r.stdout || '解压失败').trim().slice(0, 400));
}

function enableSitePackages(dir) {
  for (const name of fs.readdirSync(dir)) {
    if (!/^python\d+\._pth$/i.test(name)) continue;
    const file = path.join(dir, name);
    let text = fs.readFileSync(file, 'utf8');
    if (/^\s*import\s+site\s*$/mi.test(text)) continue;
    text = text.replace(/^#\s*import\s+site\s*$/mi, 'import site');
    if (!/^\s*import\s+site\s*$/mi.test(text)) text += '\r\nimport site\r\n';
    fs.writeFileSync(file, text);
  }
}

function runPythonArgsAsync(exe, args, extraEnv, onOutput, timeout) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(exe, args, {
        windowsHide: true,
        env: { ...process.env, ...(extraEnv || {}) }
      });
    } catch (e) {
      return resolve({ ok: false, output: e.message });
    }
    let output = '';
    let settled = false;
    const push = (buf) => {
      const text = String(buf || '');
      output = (output + text).slice(-8000);
      if (onOutput) onOutput(text.slice(-400));
    };
    child.stdout.on('data', push);
    child.stderr.on('data', push);
    child.on('error', (e) => {
      if (settled) return;
      settled = true;
      resolve({ ok: false, output: (output + '\n' + e.message).slice(-8000) });
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      resolve({ ok: code === 0, output: output || ('退出码 ' + code) });
    });
    const timer = setTimeout(() => {
      if (!settled && child && !child.killed) {
        try { child.kill(); } catch (e) { /* ignore */ }
      }
    }, timeout || 300000);
    if (timer.unref) timer.unref();
  });
}

async function ensurePortablePython(onProgress) {
  const base = runtimeBase();
  const dir = path.join(base, 'Python312');
  const exe = path.join(dir, 'python.exe');
  if (canRunPython(exe, [])) return { ok: true, command: exe };
  fs.mkdirSync(base, { recursive: true });
  const zip = path.join(base, `python-${PYTHON_VERSION}-embed-amd64.zip`);
  await downloadFirst(PYTHON_ZIP_URLS, zip, '便携 Python', (percent) => {
    onProgress('下载便携 Python', Math.round(percent * 0.45), `已下载 ${percent}%`);
  });
  onProgress('解压便携 Python', 46, '正在解压到应用私有目录…');
  extractZip(zip, dir);
  enableSitePackages(dir);
  if (!canRunPython(exe, [])) throw new Error('便携 Python 解压后无法运行');
  const getPip = path.join(base, 'get-pip.py');
  await downloadFirst(GET_PIP_URLS, getPip, 'pip 引导程序', (percent) => {
    onProgress('安装 pip', 50 + Math.round(percent * 0.1), `pip 引导程序已下载 ${percent}%`);
  });
  const pipBoot = await runPythonArgsAsync(exe, [getPip, '--no-warn-script-location', '--disable-pip-version-check', '--index-url', PIP_INDEX_URL], {}, (text) => {
    onProgress('安装 pip', 58, text);
  }, 300000);
  if (!pipBoot.ok) throw new Error('pip 引导失败：' + pipBoot.output.slice(-300));
  onProgress('便携 Python 就绪', 60, exe);
  return { ok: true, command: exe };
}

async function installDependencies(settings, onProgress = () => {}) {
  const preferred = settings && settings.sender && settings.sender.command;
  let lastSendPhase = '';
  let lastSendAt = 0;
  const send = (phase, percent, detail) => {
    const now = Date.now();
    // 子进程输出很碎，按阶段限流到 ~4fps，避免刷屏 IPC
    if (phase === lastSendPhase && now - lastSendAt < 250 && percent !== 100) return;
    lastSendPhase = phase;
    lastSendAt = now;
    try { onProgress({ phase, percent: Math.max(0, Math.min(100, Number(percent) || 0)), detail: String(detail || '').slice(-400) }); } catch (e) { /* ignore */ }
  };
  const steps = [];
  const addStep = (label, ok, output) => {
    const text = String(output || '').slice(0, 1200);
    steps.push({ label, ok, output: text });
    send(label, undefined, text);
  };

  // 优先用已有 Python；本机完全没有时才自动下载便携版。
  let selected = resolvePython(preferred, true) || resolvePython(preferred, false);
  if (!selected) {
    try {
      send('准备 Python 运行时', 1, '本机没有可用 Python，正在下载便携版（约 11 MB）…');
      const installed = await ensurePortablePython(send);
      selected = installed.command;
      addStep('安装便携 Python', true, selected);
    } catch (e) {
      const msg = '未找到可用的 Python 解释器，且自动下载便携版失败：' + e.message;
      addStep('安装便携 Python', false, msg);
      logger.warn('[依赖安装] ' + msg);
      return { ok: false, selected: '', steps, reason: msg };
    }
  } else {
    addStep('查找 Python', true, selected);
  }

  const root = existingPlaywrightRoot() || runtimeBrowsersPath();
  const installEnv = { PLAYWRIGHT_BROWSERS_PATH: root };
  logger.info(`开始安装发说说依赖，解释器=${selected}，浏览器目录=${root}`);

  send('安装 playwright 包', 60, '正在安装 playwright…');
  let r = await runPythonArgsAsync(selected, ['-m', 'pip', 'install', '--disable-pip-version-check', '--index-url', PIP_INDEX_URL, 'playwright'], installEnv, (text) => {
    send('安装 playwright 包', 66, text);
  }, 300000);
  if (!r.ok) {
    r = await runPythonArgsAsync(selected, ['-m', 'pip', 'install', '--disable-pip-version-check', 'playwright'], installEnv, (text) => {
      send('安装 playwright 包', 66, text);
    }, 300000);
  }
  addStep('安装 playwright 包', r.ok, r.output);
  if (!r.ok) return { ok: false, selected, steps, reason: 'playwright 包安装失败，请查看结果中的具体错误。' };

  send('安装 Chromium 内核', 80, '正在下载 Chromium 内核，可能需要几分钟…');
  r = await runPythonArgsAsync(selected, ['-m', 'playwright', 'install', 'chromium'], { ...installEnv, PLAYWRIGHT_DOWNLOAD_HOST: PLAYWRIGHT_MIRROR }, (text) => {
    send('安装 Chromium 内核', 90, text);
  }, 600000);
  if (!r.ok) {
    r = await runPythonArgsAsync(selected, ['-m', 'playwright', 'install', 'chromium'], installEnv, (text) => {
      send('安装 Chromium 内核', 90, text);
    }, 600000);
  }
  addStep('安装 Chromium 内核', r.ok, r.output);
  if (!r.ok) return { ok: false, selected, steps, reason: 'Chromium 内核下载失败，请检查网络后重试。' };

  // 记住实际可用的解释器，后续发说说/截图/兜底任务都直接用它。
  try {
    const store = require('../store');
    const s = store.load();
    store.save({ ...s, sender: { ...(s.sender || {}), command: selected } });
  } catch (e) {
    logger.warn('[依赖安装] 保存解释器设置失败：' + e.message);
  }

  const ok = true;
  logger[ok ? 'info' : 'warn'](`发说说依赖安装${ok ? '完成' : '失败'}`);
  send('安装完成', 100, '全部完成，请再点「开始自检」确认。');
  return { ok, selected, steps, reason: '' };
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

  // 正常定时已由主进程预生成精确执行时间，到点直接发；仅在显式 scheduled-random 模式下临时随机等待。
  if (mode === 'scheduled-random' && settings.randomDelay &&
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
    // Windows 下 Python 默认按 GBK 输出中文，Electron 按 UTF-8 读会变乱码，
    // 这里强制子进程用 UTF-8，保证报错和成功提示能正常显示。
    PYTHONIOENCODING: 'utf-8',
    BUTING_MESSAGE: settings.message || '早睡身体好',
    BUTING_QZONE_LOG: path.join(logDir, 'qzone_poster.log')
  };
  // 浏览器内核目录可能被用户迁到 F 盘，启动环境未带变量时自动补上
  if (!env.PLAYWRIGHT_BROWSERS_PATH) {
    const root = existingPlaywrightRoot();
    if (root) env.PLAYWRIGHT_BROWSERS_PATH = root;
  }
  // 登录态必须放在「覆盖安装不会清空」的位置。
  // 以前没指定 profileDir 时 Python 会把配置目录建在脚本同目录（= 程序目录内），
  // 覆盖安装一清空就没了，扫码登录过的机器下次又要重扫。
  // 优先级：用户手动指定 > 旧方案遗留目录 > 应用用户数据目录下的稳定目录。
  let profile = settings.profileDir && fs.existsSync(settings.profileDir) ? settings.profileDir : '';
  if (!profile && config.legacyProfileDir && fs.existsSync(config.legacyProfileDir)) {
    profile = config.legacyProfileDir;
  }
  if (!profile) {
    profile = path.join(app.getPath('userData'), 'qzone-profile');
    try { fs.mkdirSync(profile, { recursive: true }); } catch (e) {
      logger.warn('[登录态] 创建配置目录失败', e.message);
    }
    // 旧版本把登录态存在程序目录 tools 下，覆盖安装会清空。
    // 若新目录还是空的而旧目录还在，迁过来，避免用户重复扫码。
    const legacy = path.join(app.getAppPath(), 'tools', 'qzone-bot-profile-g2');
    try {
      if (fs.existsSync(legacy) && fs.readdirSync(profile).length === 0) {
        fs.cpSync(legacy, profile, { recursive: true });
        logger.info('[登录态] 已从旧目录迁移到 ' + profile);
      }
    } catch (e) {
      logger.warn('[登录态] 迁移旧目录失败', e.message);
    }
  }
  env.BUTING_QZONE_PROFILE = profile;
  logger.info(`复用浏览器配置目录: ${profile}`);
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
      // 三态退出码（脚本 qzone_poster.py post()）：0 真成功 / 2 待确认 / 1 明确失败。
      // 待确认 = 点了发表但没在空间核实到新说说：不写 marker、不报成功、不自动关机、不重发。
      const pending = code === 2;
      const out = stdout.trim();
      const err = stderr.trim();
      // 12-25：脚本在明确失败末尾输出结构化标记，供客户端区分「需扫码」与「浏览器意外关闭」
      const hasMarker = (key) => new RegExp(`(^|\\r?\\n)${key}=1\\s*(\\r?\\n|$)`).test(out);
      const loginExpired = hasMarker('QZONE_LOGIN_EXPIRED');
      const browserCrash = hasMarker('POST_BROWSER_CRASH');
      logger[ok ? 'info' : 'warn'](`${label} 退出码 ${code}`, out, err);
      finish({
        ok,
        pending,
        code,
        stdout: out,
        stderr: err,
        loginExpired,
        browserCrash,
        reason: ok ? '' : pending
          ? '已触发发送，但未能在空间核实到新说说，请打开 QQ 空间确认是否发表成功'
          : loginExpired
            ? 'QQ 空间登录态已失效，请在百宝箱 → 早睡说说点「登录一次」，用手机 QQ 扫码授权（只需一次，登录态会保存在本机）'
            : browserCrash
              ? '发说说时浏览器意外关闭，脚本重开重试后仍失败；请稍后重试或检查 QQ 空间登录态'
              : `退出码 ${code}${err ? '：' + err.slice(0, 200) : out ? '：' + out.slice(0, 200) : ''}`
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

// 立即测试：走完整流程（检测登录→定位输入框→填文案→配图），但不点「发表」。
// 用 --dry-run-image 保证和真实发布走同一套代码路径，便于验证流程是否有问题。
function test(settings) {
  const script = getScriptPath();
  let args = `${JSON.stringify(script)} --dry-run-image`;
  if (!settings.withImage) args = `${JSON.stringify(script)} --dry-run`;
  return runCommand(settings, splitArgs(args), 180000, '立即测试');
}

module.exports = { id: 'qzone', name: '早睡说说', send, login, test, getScriptPath, checkEnvironment, installDependencies, resolvePython, ensurePortablePython, runtimePythonExe, runtimeBrowsersPath };
