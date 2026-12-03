'use strict';

const $ = (id) => document.getElementById(id);
let settings = null;
let currentTheme = 'light';
let captureMode = 'rect';
let captureDelay = 0;
let captureDefaultDir = '';

function updateCaptureDirUI() {
  const configured = (settings && settings.captureDir) || '';
  const dir = configured || captureDefaultDir;
  $('capture-dir').value = dir || '';
  $('capture-dir').placeholder = configured ? '' : '使用默认：图片 / 百宝箱截图';
  const sysDrive = (captureDefaultDir.match(/^[a-zA-Z]:/) || [''])[0].toLowerCase();
  const dirDrive = (dir.match(/^[a-zA-Z]:/) || [''])[0].toLowerCase();
  $('capture-dir-warning').hidden = !(sysDrive && dirDrive === sysDrive);
}

function applyTheme(theme) {
  currentTheme = theme === 'dark' ? 'dark' : 'light';
  document.documentElement.dataset.theme = currentTheme;
  document.querySelectorAll('#theme-switch button').forEach((b) => {
    b.classList.toggle('active', b.dataset.theme === currentTheme);
  });
  const dark = currentTheme === 'dark';
  $('theme-icon').textContent = dark ? '☀' : '☾';
  $('theme-text').textContent = dark ? '浅色模式' : '深色模式';
  if (window.box && window.box.notifyTheme) window.box.notifyTheme(currentTheme);
}

function toast(message) {
  const el = $('toast');
  el.textContent = message;
  el.classList.add('show');
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => el.classList.remove('show'), 2600);
}

function fillForms(s) {
  $('q-enabled').checked = !!s.enabled;
  $('q-time').value = s.time || '23:00';
  $('q-message').value = s.message || '';
  $('q-random').checked = !!s.randomDelay;
  $('q-delay-min').value = s.delayMin !== undefined ? s.delayMin : 1;
  $('q-delay-max').value = s.delayMax !== undefined ? s.delayMax : 59;
  $('q-image').checked = s.withImage !== false;
  $('q-command').value = (s.sender && s.sender.command) || '';
  $('q-args').value = (s.sender && s.sender.args) || '';
  $('q-profile').value = s.profileDir || '';
  $('q-cwd').value = (s.sender && s.sender.cwd) || '';
  $('s-autostart').checked = !!s.autoStart;
  $('s-update').checked = !!s.autoCheckUpdate;
  $('s-tray').checked = !!s.minimizeToTray;
  $('s-notify').checked = !!s.notifyOnSend;

  $('ov-time').textContent = s.time || '--:--';
  $('ov-message').textContent = s.message || '--';
  $('ov-state').textContent = s.enabled ? '已启用' : '已暂停';
  $('status-pill').textContent = s.enabled ? '定时任务已启用' : '定时任务已暂停';
  $('status-pill').classList.toggle('on', !!s.enabled);
  $('hero-state').textContent = s.enabled ? '运行中' : '已暂停';
  $('hero-time').textContent = s.time || '--:--';
  $('hero-message').textContent = s.message || '--';
  $('hero-dot').classList.toggle('on', !!s.enabled);
  $('ov-hero').classList.toggle('on', !!s.enabled);
}

function gatherQzone() {
  return {
    ...settings,
    enabled: $('q-enabled').checked,
    time: $('q-time').value,
    message: $('q-message').value,
    randomDelay: $('q-random').checked,
    delayMin: Number($('q-delay-min').value) || 0,
    delayMax: Number($('q-delay-max').value) || 0,
    withImage: $('q-image').checked,
    profileDir: $('q-profile').value.trim(),
    sender: {
      command: $('q-command').value.trim(),
      args: $('q-args').value.trim(),
      cwd: $('q-cwd').value.trim()
    }
  };
}

function gatherSettings() {
  return {
    ...settings,
    theme: currentTheme,
    autoStart: $('s-autostart').checked,
    autoCheckUpdate: $('s-update').checked,
    minimizeToTray: $('s-tray').checked,
    notifyOnSend: $('s-notify').checked
  };
}

function formatResult(r) {
  if (!r) return '还没有执行记录。';
  const lines = [
    `时间：${r.at || '-'}`,
    `方式：${r.manual ? '手动' : '定时'}`,
    `结果：${r.ok ? '成功' : '失败'}`
  ];
  if (r.reason) lines.push(`原因：${r.reason}`);
  if (r.stdout) lines.push(`输出：\n${r.stdout}`);
  if (r.stderr) lines.push(`错误输出：\n${r.stderr}`);
  return lines.join('\n');
}

async function save(next, label) {
  const result = await window.box.saveSettings(next);
  if (!result.ok) {
    toast('保存失败：' + result.error);
    return;
  }
  settings = result.settings;
  fillForms(settings);
  updateCaptureDirUI();
  toast(label + '已保存');
}

async function runNow() {
  toast('正在执行...');
  const result = await window.box.runNow();
  $('last-result').textContent = formatResult(result);
  toast(result && result.ok ? '发送成功' : '发送失败，请看结果');
}

async function checkUpdate() {
  $('ov-update').textContent = '检查中...';
  const result = await window.box.checkUpdate();
  if (!result.ok) {
    $('ov-update').textContent = '检查失败';
    toast('检查失败：' + result.reason);
    return;
  }
  if (result.hasUpdate) {
    $('ov-update').textContent = `有新版本 ${result.latest}`;
    toast('发现新版本 ' + result.latest);
  } else {
    $('ov-update').textContent = '已是最新版本';
    toast('已是最新版本');
  }
}

function formatEnvResult(r) {
  if (!r) return '自检失败：没有返回结果。';
  const lines = [
    `总体：${r.ok ? '通过，发说说环境已就绪' : '缺少依赖，请按下方建议处理'}`,
    `脚本：${r.script && r.script.ok ? '正常' : '缺失'} — ${r.script ? r.script.detail : '-'}`,
    `推荐解释器：${r.selected || '未找到'}`,
  ];
  if (r.pythons && r.pythons.length) {
    lines.push('Python 候选：');
    r.pythons.forEach((p) => {
      const suffix = p.ok ? `Python ${p.version || '?'} · ${p.playwright ? 'playwright 已安装' : p.detail}` : p.detail;
      lines.push(`  ${p.ok ? '√' : '×'} ${p.command} — ${suffix}`);
    });
  }
  lines.push(`Chromium：${r.browser && r.browser.ok ? '已安装' : '未检测到'} — ${r.browser ? r.browser.detail : '-'}`);
  lines.push(`浏览器配置：${r.profile && r.profile.ok ? '已存在' : '未创建'} — ${r.profile ? r.profile.detail : '-'}`);
  if (r.fixes && r.fixes.length) {
    lines.push('建议：');
    r.fixes.forEach((f, i) => lines.push(`  ${i + 1}. ${f}`));
  }
  return lines.join('\n');
}

async function runEnvCheck() {
  const box = $('env-result');
  box.style.display = 'block';
  box.textContent = '正在自检，请稍候...';
  toast('环境自检中...');
  const r = await window.box.checkEnv();
  box.textContent = formatEnvResult(r);
  toast(r && r.ok ? '环境自检通过' : '环境有缺失，请看自检结果');
}

async function installEnvDeps() {
  if (!confirm('将联网安装 playwright 和 Chromium 内核，可能需要几分钟。确定继续吗？')) return;
  const box = $('env-result');
  box.style.display = 'block';
  box.textContent = '正在安装依赖，请稍候...';
  toast('正在安装依赖...');
  const r = await window.box.installEnvDeps();
  const lines = [];
  if (r && r.steps) {
    r.steps.forEach((s) => lines.push(`${s.label}：${s.ok ? '成功' : '失败'}${s.output ? '\n' + s.output : ''}`));
  }
  lines.push(r && r.ok ? '全部完成，请再点「开始自检」确认。' : (r && r.reason ? r.reason : '安装失败，请按自检结果中的命令手动执行。'));
  box.textContent = lines.join('\n\n');
  toast(r && r.ok ? '依赖安装完成' : '依赖安装失败，请看结果');
}

async function showFallbackStatus(repair) {
  const box = $('fallback-result');
  box.style.display = 'block';
  if (repair) {
    box.textContent = '正在重建兜底任务...';
    const r = await window.box.repairFallback();
    if (!r || !r.ok) {
      box.textContent = '重建失败：' + ((r && r.reason) || '未知原因');
      toast('兜底任务重建失败');
      return;
    }
    box.textContent = `已重建：每天 ${r.time}，${r.enabled ? '已启用' : '已禁用（定时发送关闭）'}。`;
    toast('兜底任务已重建');
    return;
  }
  const s = await window.box.getFallbackStatus();
  if (!s || !s.supported) {
    box.textContent = '当前系统不支持 Windows 计划任务兜底。';
  } else if (!s.exists) {
    box.textContent = '兜底任务尚未创建。点「重建任务」创建；或保存一次设置后会自动创建。';
  } else {
    box.textContent = `任务：QQZoneDailyPost\n状态：${s.enabled ? '已启用' : '已禁用'}\n触发时间：每天 ${s.time || '未读取到'}\n客户端没在运行时由它补发，客户端运行时自动跳过。`;
  }
}

async function refreshLogs() {
  const lines = await window.box.getLogs();
  $('log-output').textContent = lines.join('\n') || '暂无日志';
}

async function init() {
  settings = await window.box.getSettings();
  captureDefaultDir = await window.box.getDefaultCaptureDir();
  updateCaptureDirUI();
  applyTheme(settings.theme || 'light');
  fillForms(settings);
  $('ov-version').textContent = 'v' + (await window.box.getVersion());
  refreshLogs();

  const last = await window.box.getLastResult();
  if (last) $('last-result').textContent = formatResult(last);

  const goTab = (name) => {
    if (name === 'calculator') { window.box.openCalculator(); return; }
    const btn = document.querySelector(`.nav[data-tab="${name}"]`);
    if (!btn) return;
    document.querySelectorAll('.nav').forEach((b) => b.classList.remove('active'));
    document.querySelectorAll('.tab').forEach((t) => t.classList.remove('active'));
    btn.classList.add('active');
    $('tab-' + name).classList.add('active');
  };
  document.querySelectorAll('.nav').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (btn.id === 'nav-calculator') { window.box.openCalculator(); return; }
      goTab(btn.dataset.tab);
    });
  });
  window.box.onNavigate((tab) => goTab(tab));
  window.box.onEnvFocus(() => {
    goTab('settings');
    const card = $('env-result');
    if (card) card.scrollIntoView({ behavior: 'smooth', block: 'center' });
    runEnvCheck();
  });
  document.querySelectorAll('[data-go]').forEach((btn) => {
    btn.addEventListener('click', () => document.querySelector(`.nav[data-tab="${btn.dataset.go}"]`).click());
  });

  $('save-qzone').addEventListener('click', () => save(gatherQzone(), '说说设置'));
  $('save-settings').addEventListener('click', () => save(gatherSettings(), '偏好设置'));

  document.querySelectorAll('#theme-switch button').forEach((btn) => {
    btn.addEventListener('click', async () => {
      applyTheme(btn.dataset.theme);
      await save(gatherSettings(), '外观主题');
    });
  });
  $('theme-toggle-side').addEventListener('click', async () => {
    applyTheme(currentTheme === 'light' ? 'dark' : 'light');
    await save(gatherSettings(), '外观主题');
  });
  $('run-now').addEventListener('click', runNow);
  $('login-qzone').addEventListener('click', async () => {
    toast('正在打开登录窗口，请按提示完成授权...');
    const result = await window.box.login();
    $('last-result').textContent = formatResult(result);
    toast(result && result.ok ? '登录成功，登录态已保存' : '登录未完成，请看结果');
  });
  $('test-qzone').addEventListener('click', async () => {
    await save(gatherQzone(), '说说设置');
    await runNow();
  });
  $('check-update').addEventListener('click', checkUpdate);
  $('check-update-side').addEventListener('click', checkUpdate);
  $('env-check').addEventListener('click', runEnvCheck);
  $('env-install').addEventListener('click', installEnvDeps);
  $('fallback-status-btn').addEventListener('click', () => showFallbackStatus(false));
  $('fallback-repair').addEventListener('click', () => showFallbackStatus(true));
  $('refresh-logs').addEventListener('click', refreshLogs);

  // 截图工具
  document.querySelectorAll('#capture-mode button').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('#capture-mode button').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      captureMode = btn.dataset.mode;
    });
  });
  document.querySelectorAll('#capture-delay button').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('#capture-delay button').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      captureDelay = Number(btn.dataset.delay) || 0;
    });
  });
  $('capture-dir-pick').addEventListener('click', async () => {
    const dir = await window.box.pickCaptureDir();
    if (!dir) return;
    await save({ ...settings, captureDir: dir }, '截图保存位置');
  });
  $('capture-dir-reset').addEventListener('click', async () => {
    await save({ ...settings, captureDir: '' }, '截图保存位置');
  });
  $('capture-start').addEventListener('click', async () => {
    const box = $('capture-result');
    box.style.display = 'block';
    box.textContent = captureDelay > 0 ? `${captureDelay} 秒后开始截图，请准备好要截取的画面...` : '正在截图...';
    toast(captureDelay > 0 ? `${captureDelay} 秒延迟截图已启动` : '截图已启动');
    const result = await window.box.startCapture({ mode: captureMode, delay: captureDelay });
    if (!result || !result.ok) {
      box.textContent = result && result.reason ? `截图未完成：${result.reason}` : '截图未完成';
      return;
    }
    const copied = result.copied ? '已复制到剪贴板，可直接粘贴。' : '剪贴板不可用，图片已保存到文件。';
    box.textContent = `已保存：${result.file}\n尺寸：${result.width} × ${result.height}\n${copied}`;
    toast(result.copied ? '截图完成，已复制到剪贴板' : '截图完成，已保存到文件');
  });
  window.box.onCaptureResult((r) => {
    if (r && r.ok) toast(r.copied ? '截图完成，已复制到剪贴板' : '截图完成，已保存到文件');
  });
  $('open-site').addEventListener('click', async () => {
    const homepage = await window.box.getHomepage();
    window.box.openExternal(homepage);
  });

  window.box.onTaskResult((r) => { $('last-result').textContent = formatResult(r); });
  window.box.onUpdateResult((r) => {
    if (!r || !r.ok) return;
    $('ov-update').textContent = r.hasUpdate ? `有新版本 ${r.latest}` : '已是最新版本';
  });
}

init().catch((e) => toast('初始化失败：' + e.message));
