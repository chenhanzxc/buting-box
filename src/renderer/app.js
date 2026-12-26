'use strict';

const $ = (id) => document.getElementById(id);
// 总览页已移除「最近一次执行」，这些结果仍计算但不再写 DOM（元素不存在时静默跳过）
const setText = (id, text) => { const el = $(id); if (el) el.textContent = text; };
let settings = null;
let currentTheme = 'light';
let themeMode = 'auto';
let themeTime = '19:00';
let captureMode = 'rect';
let captureDelay = 0;
let captureDefaultDir = '';
let fitWindowTimer = null;
let fitWindowObserver = null;

// 主窗口高度只跟随左侧菜单的自然高度；右侧内容永远独立滚动
function fitWindowToSidebar() {
  clearTimeout(fitWindowTimer);
  fitWindowTimer = setTimeout(() => {
    if (!window.box || typeof window.box.fitWindowHeight !== 'function') return;
    const sidebar = document.querySelector('.sidebar');
    if (!sidebar) return;
    // 侧边栏平时撑满窗口，直接读 scrollHeight 会读到当前窗口高度。
    // 临时取消 flex 拉伸，量出菜单内容的自然高度，再恢复。
    const oldAlign = sidebar.style.alignSelf;
    const oldHeight = sidebar.style.height;
    const oldOverflow = sidebar.style.overflowY;
    sidebar.style.alignSelf = 'flex-start';
    sidebar.style.height = 'auto';
    sidebar.style.overflowY = 'visible';
    void sidebar.offsetHeight;
    const height = sidebar.scrollHeight;
    sidebar.style.alignSelf = oldAlign;
    sidebar.style.height = oldHeight;
    sidebar.style.overflowY = oldOverflow;
    void sidebar.offsetHeight;
    window.box.fitWindowHeight(Math.ceil(height) + 4);
  }, 60);
}

// 窗口高度不再自动跟随侧栏变化：
// 手动拖拽调整的高度会被保留，展开/收起子菜单也不会让窗口突然变高。
function watchSidebarHeight() { /* 已停用：避免手动调整高度后被自动收回 */ }

function updateCaptureDelayNote() {
  const el = $('capture-delay-note');
  if (!el) return;
  el.textContent = [0, 3, 5, 10].includes(captureDelay) ? '' : '当前自定义：' + captureDelay + ' 秒';
}

async function persistCaptureOptions() {
  const result = await window.box.saveCaptureOptions({
    mode: captureMode,
    delay: captureDelay
  });
  if (!result || !result.ok) { toast('截图偏好保存失败'); return false; }
  if (result.settings) settings = result.settings;
  updateCaptureDelayNote();
  return true;
}

function updateCaptureDirUI() {
  const configured = (settings && settings.captureDir) || '';
  const dir = configured || captureDefaultDir;
  $('capture-dir').value = dir || '';
  $('capture-dir').placeholder = configured ? '' : '使用默认：图片 / 百宝箱截图';
  const sysDrive = (captureDefaultDir.match(/^[a-zA-Z]:/) || [''])[0].toLowerCase();
  const dirDrive = (dir.match(/^[a-zA-Z]:/) || [''])[0].toLowerCase();
  $('capture-dir-warning').hidden = !(sysDrive && dirDrive === sysDrive);
}

// 时间格式校验，非法值回退到 19:00
function normalizeThemeTime(value) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(value || '').trim());
  if (!m) return '19:00';
  const h = Math.min(23, parseInt(m[1], 10));
  const min = Math.min(59, parseInt(m[2], 10));
  return String(h).padStart(2, '0') + ':' + String(min).padStart(2, '0');
}

// 按模式算出应生效的主题：auto 时到 themeTime 起为深色
function computeTheme(mode, time) {
  if (mode === 'light' || mode === 'dark') return mode;
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(time || '').trim());
  const start = m ? Math.min(23, parseInt(m[1], 10)) * 60 + Math.min(59, parseInt(m[2], 10)) : 19 * 60;
  const now = new Date();
  return now.getHours() * 60 + now.getMinutes() >= start ? 'dark' : 'light';
}

// fromMain=true 表示主题变更由主进程下发（自动切换/其它窗口手动切换），不再反向通知
function applyTheme(theme, fromMain) {
  currentTheme = theme === 'dark' ? 'dark' : 'light';
  document.documentElement.dataset.theme = currentTheme;
  document.querySelectorAll('#theme-switch button').forEach((b) => {
    b.classList.toggle('active', b.dataset.theme === themeMode);
  });
  const timeRow = $('theme-time-row');
  if (timeRow) timeRow.hidden = themeMode !== 'auto';
  const dark = currentTheme === 'dark';
  $('theme-icon').textContent = dark ? '☀' : '☾';
  $('theme-text').textContent = dark ? '浅色模式' : '深色模式';
  $('theme-toggle-side').title = themeMode === 'auto'
    ? '当前跟随时间（' + themeTime + ' 起深色），点击改为固定主题'
    : '当前固定' + (dark ? '深色' : '浅色') + '，点击切换';
  if (!fromMain && window.box && window.box.notifyTheme) window.box.notifyTheme(currentTheme);
}

function toast(message) {
  const el = $('toast');
  el.textContent = message;
  el.classList.add('show');
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => el.classList.remove('show'), 2600);
}

function fmtBytes(n) {
  n = Number(n) || 0;
  if (n < 1024) return n + ' B';
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
  return (n / 1024 / 1024).toFixed(1) + ' MB';
}

async function refreshDataFolderPath() {
  try {
    const r = await window.box.dataFolder();
    const el = $('data-folder-path');
    if (!el) return;
    if (r && r.ok && r.path) { el.textContent = r.path; el.title = r.path; }
    else { el.textContent = '—'; el.title = '—'; }
  } catch (e) { /* 路径展示失败不影响其他设置 */ }
}

function formatRunAt(value) {
  if (!value) return '';
  const d = new Date(value);
  if (isNaN(d.getTime())) return '';
  return d.toLocaleString('zh-CN', { month: 'long', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });
}

function formatClock(value) {
  if (!value) return '';
  const d = new Date(value);
  if (isNaN(d.getTime())) return '';
  return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
}

function updateNextRunHint(s) {
  // 总览「模块 01」卡片：一行同时承载执行时刻 / 今日已发 / 暂停状态
  const ov = $('ov-time');
  if (ov) {
    if (!s.enabled) ov.textContent = '已暂停';
    else if (s.sentToday) ov.textContent = '今日已发';
    else ov.textContent = formatClock(s.nextRunAt) || s.time || '--:--';
  }
  const el = $('q-next-run');
  if (!el) return;
  if (!s.enabled) { el.textContent = '定时任务已暂停'; return; }
  const label = formatRunAt(s.nextRunAt);
  if (s.sentToday) {
    const d = s.nextRunAt ? new Date(s.nextRunAt) : null;
    const stillToday = d && !isNaN(d.getTime()) && d.toDateString() === new Date().toDateString();
    el.textContent = label && !stillToday ? `今日已发送；下次计划：${label} 执行` : '今日已发送；下次计划生成中';
    return;
  }
  el.textContent = label ? `今日计划：${label} 执行（随机延时已预生成）` : '今日计划：正在生成执行时间…';
}

function fillForms(s) {
  $('q-enabled').checked = !!s.enabled;
  $('q-time').value = s.time || '23:00';
  $('q-message').value = s.message || '';
  $('q-random').checked = !!s.randomDelay;
  $('q-delay-min').value = s.delayMin !== undefined ? s.delayMin : 1;
  $('q-delay-max').value = s.delayMax !== undefined ? s.delayMax : 59;
  $('q-image').checked = s.withImage !== false;
  $('q-shutdown').checked = !!s.shutdownAfterSend;
  $('ov-shutdown').checked = !!s.shutdownAfterSend;
  $('q-command').value = (s.sender && s.sender.command) || '';
  $('q-args').value = (s.sender && s.sender.args) || '';
  $('q-profile').value = s.profileDir || '';
  $('q-cwd').value = (s.sender && s.sender.cwd) || '';
  $('s-autostart').checked = !!s.autoStart;
  $('s-update').checked = !!s.autoCheckUpdate;
  $('s-tray').checked = !!s.minimizeToTray;
  $('s-notify').checked = !!s.notifyOnSend;
  if ($('s-selfcheck')) $('s-selfcheck').checked = !!s.selfCheckEnabled;
  $('s-autologin').checked = !!s.autoLoginApps;
  if ($('s-qqbot-push')) {
    $('s-qqbot-push').checked = !!s.qqBotPush;
    $('s-qqbot-appid').value = s.qqBotAppId || '';
    $('s-qqbot-secret').value = ''; // 密钥不回显，留空表示不修改
    $('qqbot-status').textContent = s.qqBotOpenid ? '已绑定（OpenID 已保存）' : '未绑定';
  }
  $('s-backup-dir').value = s.backupDir || '';
  // 占位符显示当前实际生效的目录，留空时按该目录导出/导入，不写回 value，避免保存时固化默认值
  const effBackupDir = String(s.effectiveBackupDir || '').trim();
  if (effBackupDir) {
    $('s-backup-dir').placeholder = `当前：${effBackupDir}`;
    $('s-backup-dir').title = `留空则使用当前目录：${effBackupDir}`;
  }
  themeMode = ['light', 'dark', 'auto'].includes(s.themeMode) ? s.themeMode : (s.theme === 'dark' ? 'dark' : 'light');
  themeTime = normalizeThemeTime(s.themeTime);
  $('s-theme-time').value = themeTime;
  setSoftwareWatch(['off', 'prompt', 'auto'].includes(s.softwareWatch) ? s.softwareWatch : 'prompt');

  captureMode = s.captureMode === 'full' ? 'full' : 'rect';
  captureDelay = Math.min(60, Math.max(0, Number(s.captureDelay) || 0));
  document.querySelectorAll('#capture-mode button').forEach((b) => b.classList.toggle('active', b.dataset.mode === captureMode));
  document.querySelectorAll('#capture-delay button').forEach((b) => b.classList.toggle('active', Number(b.dataset.delay) === captureDelay));
  updateCaptureDelayNote();

  $('ov-message').textContent = s.message || '--';
  $('ov-state').textContent = s.enabled ? '已启用' : '已暂停';
  $('hero-state').textContent = s.enabled ? '运行中' : '已暂停';
  $('hero-time').textContent = s.time || '--:--';
  $('hero-message').textContent = s.message || '--';
  $('hero-dot').classList.toggle('on', !!s.enabled);
  $('ov-hero').classList.toggle('on', !!s.enabled);
  updateNextRunHint(s);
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
    shutdownAfterSend: $('q-shutdown').checked,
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
    themeMode,
    themeTime,
    autoStart: $('s-autostart').checked,
    autoCheckUpdate: $('s-update').checked,
    minimizeToTray: $('s-tray').checked,
    notifyOnSend: $('s-notify').checked,
    selfCheckEnabled: $('s-selfcheck') ? $('s-selfcheck').checked : !!settings.selfCheckEnabled,
    autoLoginApps: $('s-autologin').checked,
    qqBotPush: $('s-qqbot-push') ? $('s-qqbot-push').checked : !!settings.qqBotPush,
    qqBotAppId: $('s-qqbot-appid') ? $('s-qqbot-appid').value.trim() : settings.qqBotAppId,
    // AppSecret 界面不回显；留空表示保留已保存的密钥
    qqBotAppSecret: ($('s-qqbot-secret') && $('s-qqbot-secret').value.trim())
      ? $('s-qqbot-secret').value.trim() : (settings.qqBotAppSecret || ''),
    softwareWatch: getSoftwareWatch(),
    backupDir: $('s-backup-dir').value.trim()
  };
}

// 新装软件检测：分段按钮（与主题切换同一套视觉）
function setSoftwareWatch(value) {
  document.querySelectorAll('#s-software-watch button').forEach((b) => {
    b.classList.toggle('active', b.dataset.value === value);
  });
}
function getSoftwareWatch() {
  const active = document.querySelector('#s-software-watch button.active');
  return active ? active.dataset.value : 'prompt';
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
// 表格里工具名/用途最多显示 10 个字，超出用省略号；完整内容放 title
function clipText(s, max) {
  const arr = Array.from(String(s || ''));
  return arr.length > max ? arr.slice(0, max).join('') + '…' : arr.join('');
}

function formatClipTime(ts) {
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleString('zh-CN', { hour12: false, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

async function renderClipHistory() {
  const data = await window.box.clipboardList();
  $('clip-enabled').checked = data.enabled !== false;
  $('clip-list').innerHTML = data.items.length
    ? data.items.slice(0, 8).map((it, i) => {
        const label = it.type === 'image'
          ? '🖼 图片' + (it.width ? ' ' + it.width + '×' + it.height : '')
          : it.type === 'files'
            ? '📄 ' + (it.files || []).map((f) => f.name).join('、')
            : (it.text || '');
        return `<div class="clip-item">
          <div class="clip-body"><span class="clip-text">${escapeHtml(label)}</span><span class="clip-time">${escapeHtml(formatClipTime(it.at))}</span></div>
          <div class="clip-actions"><button class="ghost" data-history-remove="${i}">删除</button></div>
        </div>`;
      }).join('')
    : '<p class="empty">暂无历史记录。</p>';
}

const SHORTCUT_ITEMS = [
  { key: 'clipboard', setting: 'clipboardShortcut', label: '剪贴板面板', desc: '打开 / 关闭右侧剪贴板竖条（再按一次关闭）', icon: '▤', default: 'CommandOrControl+Shift+V' },
  { key: 'calculator', setting: 'calculatorShortcut', label: '计算器', desc: '打开计算器窗口（再按一次关闭）', icon: '⊞', default: 'CommandOrControl+Alt+C' },
  { key: 'capture', setting: 'captureShortcut', label: '截图工具', desc: '按主窗口保存的延迟直接截图（取消请点截图工具条 × 或按 Esc）', icon: '✂', default: 'CommandOrControl+Alt+S' },
  { key: 'mainWindow', setting: 'mainWindowShortcut', label: '显示 / 隐藏主窗口', desc: '在主窗口和托盘后台间切换', icon: '◈', default: 'CommandOrControl+Alt+H' },
  { key: 'post', setting: 'postShortcut', label: '立即发送说说', desc: '手动触发一次 QQ 空间说说', icon: '◐', default: 'CommandOrControl+Shift+Alt+P' }
];
let recordingShortcutKey = null;

function displayShortcut(acc) {
  return String(acc || '')
    .replace(/CommandOrControl/gi, 'Ctrl')
    .replace(/Command/gi, 'Win')
    .replace(/\+/g, ' + ');
}

// 把浏览器键盘事件转成 Electron accelerator，例如 Ctrl+Alt+C
function shortcutFromEvent(e) {
  const key = e.key;
  if (['Control', 'Shift', 'Alt', 'Meta'].includes(key)) return '';
  if (key === 'Escape') return null; // 取消录制
  let main = '';
  if (/^[a-z]$/i.test(key)) main = key.toUpperCase();
  else if (/^[0-9]$/.test(key)) main = key;
  else if (/^F([1-9]|1[0-2])$/i.test(key)) main = key.toUpperCase();
  else {
    const named = {
      ' ': 'Space', 'Enter': 'Return', 'Tab': 'Tab', 'Backspace': 'Backspace',
      'Delete': 'Delete', 'Insert': 'Insert', 'Home': 'Home', 'End': 'End',
      'PageUp': 'PageUp', 'PageDown': 'PageDown',
      'ArrowUp': 'Up', 'ArrowDown': 'Down', 'ArrowLeft': 'Left', 'ArrowRight': 'Right'
    };
    main = named[key] || '';
  }
  if (!main) return '';
  const parts = [];
  if (e.ctrlKey) parts.push('CommandOrControl');
  if (e.altKey) parts.push('Alt');
  if (e.shiftKey) parts.push('Shift');
  if (e.metaKey) parts.push('Command');
  if (!parts.length) return ''; // 必须带修饰键，避免抢普通输入
  return parts.join('+') + '+' + main;
}

function renderShortcuts() {
  const box = $('shortcut-list');
  if (!box) return;
  box.innerHTML = SHORTCUT_ITEMS.map((d) => {
    const acc = (settings && settings[d.setting]) || d.default;
    const recording = recordingShortcutKey === d.key;
    return '<div class="shortcut-item' + (recording ? ' recording' : '') + '" data-key="' + d.key + '">' +
      '<div class="shortcut-info"><span class="shortcut-ico">' + d.icon + '</span><div>' +
      '<strong>' + escapeHtml(d.label) + '</strong><small>' + escapeHtml(d.desc) + '</small></div></div>' +
      '<input type="text" class="shortcut-input" value="' + escapeHtml(displayShortcut(acc)) + '" readonly>' +
      '<button class="' + (recording ? 'primary' : 'ghost') + '" data-act="record">' + (recording ? '请按组合键…' : '录制') + '</button>' +
      '<button class="ghost" data-act="reset">恢复默认</button></div>';
  }).join('');
}

async function applyShortcut(key, accelerator) {
  const def = SHORTCUT_ITEMS.find((x) => x.key === key);
  if (!def) return false;
  const wanted = String(accelerator || '').toUpperCase();
  const dup = SHORTCUT_ITEMS.find((x) => x.key !== key && String((settings && settings[x.setting]) || x.default).toUpperCase() === wanted);
  if (dup) { toast('该组合键已分配给「' + dup.label + '」'); return false; }
  const next = { ...settings, [def.setting]: accelerator };
  const result = await window.box.saveSettings(next);
  if (!result || !result.ok) { toast('保存失败：' + ((result && result.error) || '未知原因')); return false; }
  settings = result.settings;
  renderShortcuts();
  const r = result.shortcuts && result.shortcuts[key];
  if (r && !r.ok) { toast('快捷键未生效：' + (r.reason || '被占用')); return false; }
  toast('快捷键已设置为 ' + displayShortcut(accelerator));
  return true;
}

function stopShortcutRecording() {
  recordingShortcutKey = null;
  window.box.setShortcutRecording(false);
  renderShortcuts();
}

function bindShortcutEvents() {
  const box = $('shortcut-list');
  if (!box) return;
  box.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-act]');
    if (!btn) return;
    const row = btn.closest('.shortcut-item');
    const key = row && row.dataset.key;
    const def = SHORTCUT_ITEMS.find((x) => x.key === key);
    if (!def) return;
    if (btn.dataset.act === 'record') {
      if (recordingShortcutKey === key) { stopShortcutRecording(); return; }
      recordingShortcutKey = key;
      window.box.setShortcutRecording(true);
      renderShortcuts();
      toast('请按下组合键，按 Esc 取消');
    } else if (btn.dataset.act === 'reset') {
      await applyShortcut(key, def.default);
    }
  });
  document.addEventListener('keydown', async (e) => {
    if (!recordingShortcutKey) return;
    e.preventDefault();
    e.stopPropagation();
    // 单独按下修饰键只是组合键的一部分，继续等待真正按键
    if (['Control', 'Shift', 'Alt', 'Meta'].includes(e.key)) return;
    const key = recordingShortcutKey;
    if (e.key === 'Escape') { stopShortcutRecording(); toast('已取消录制'); return; }
    const acc = shortcutFromEvent(e);
    if (!acc) { toast('请使用带 Ctrl / Alt / Shift 的组合键'); return; }
    recordingShortcutKey = null;
    renderShortcuts();
    await applyShortcut(key, acc);
    window.box.setShortcutRecording(false);
  }, true);
  renderShortcuts();
}

function bindClipboardEvents() {
  $('clip-open').addEventListener('click', () => window.box.openClipboardWindow());
  $('clip-enabled').addEventListener('change', async (e) => {
    await window.box.clipboardSetEnabled(e.target.checked);
    toast(e.target.checked ? '已开始记录剪贴板' : '已暂停记录剪贴板');
  });
  $('clip-clear').addEventListener('click', async () => {
    if (!confirm('确定清空全部剪贴板历史吗？此操作不可恢复。')) return;
    await window.box.clipboardClear();
    await renderClipHistory();
    toast('历史已清空');
  });
  document.getElementById('tab-clipboard').addEventListener('click', async (e) => {
    const rmHistory = e.target.closest('[data-history-remove]');
    if (rmHistory) {
      await window.box.clipboardRemove(Number(rmHistory.dataset.historyRemove));
      await renderClipHistory();
      toast('记录已删除');
    }
  });
}

// ---------- 工具清单：本机工具软件备忘录，数据只存 userData/tools.json ----------
let toolsData = [];
let editingToolId = null;
let currentToolDraftKey = 'tool-draft:new';
const TOOL_PAGE_SIZE = 10;
let toolPage = 1;
let toolTotalFiltered = 0;
let toolSortField = localStorage.getItem('tool-sort-field') === 'uses' ? 'uses' : 'added';
let toolSortDesc = localStorage.getItem('tool-sort-desc') !== 'asc';
let uninstallCtx = null; // { tool, entry, residue }
const TOOL_DRAFT_FIELDS = ['name', 'category', 'purpose', 'path', 'tags', 'note', 'icon'];

function toolDraftKey(id) {
  return id ? `tool-draft:${id}` : 'tool-draft:new';
}

function readToolDraft(key) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : null;
  } catch (e) {
    return null;
  }
}

function collectToolForm() {
  const data = {};
  TOOL_DRAFT_FIELDS.forEach((field) => {
    data[field] = $('tf-' + field).value;
  });
  return data;
}

function hasToolDraft(data) {
  return !!data && TOOL_DRAFT_FIELDS.some((field) => String(data[field] || '').trim());
}

function writeToolDraft() {
  try {
    localStorage.setItem(currentToolDraftKey, JSON.stringify(collectToolForm()));
  } catch (e) { /* 草稿写入失败不影响主流程 */ }
}

function clearToolDraft(key) {
  try { localStorage.removeItem(key); } catch (e) { /* 忽略 */ }
}

function applyToolForm(data) {
  TOOL_DRAFT_FIELDS.forEach((field) => {
    let value = data && data[field];
    if (field === 'tags' && Array.isArray(value)) value = value.join(', ');
    $('tf-' + field).value = value || '';
  });
  updateToolIconPreview($('tf-icon').value);
}

function updateToolIconPreview(icon) {
  const img = $('tf-icon-preview');
  if (!img) return;
  if (typeof icon === 'string' && icon.startsWith('data:image/')) {
    img.src = icon;
    img.hidden = false;
  } else {
    img.removeAttribute('src');
    img.hidden = true;
  }
}

function toolIconHtml(t) {
  const icon = String(t.icon || '');
  if (icon.startsWith('data:image/')) return `<img class="tool-icon" src="${escapeHtml(icon)}" alt="">`;
  const initial = String(t.name || '?').trim().charAt(0).toUpperCase() || '?';
  return `<span class="tool-icon fallback">${escapeHtml(initial)}</span>`;
}

function updateToolSortUI() {
  document.querySelectorAll('#tool-sort-field button').forEach((b) => {
    b.classList.toggle('active', b.dataset.sort === toolSortField);
  });
  const dir = $('tool-sort-dir');
  if (dir) {
    dir.textContent = toolSortDesc ? '↓ 倒序' : '↑ 正序';
    dir.title = toolSortDesc ? '当前倒序，点击切换为正序' : '当前正序，点击切换为倒序';
  }
}

function formatUsedAt(ts) {
  if (!ts) return '从未';
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return '从未';
  return d.toLocaleDateString('zh-CN', { month: '2-digit', day: '2-digit' }) + ' ' +
    d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
}

async function refreshTools() {
  toolsData = await window.box.toolsList();
  const cats = [...new Set(toolsData.map((t) => t.category).filter(Boolean))].sort((a, b) => a.localeCompare(b, 'zh-CN'));
  const sel = $('tool-category');
  const prev = sel.value;
  sel.innerHTML = '<option value="">全部分类</option>' + cats.map((c) => `<option value="${escapeHtml(c)}">${escapeHtml(c)}</option>`).join('');
  sel.value = cats.includes(prev) ? prev : '';

  const kw = $('tool-search').value.trim().toLowerCase();
  const cat = sel.value;
  const shown = toolsData.filter((t) => {
    // 只按用户可见的名称/用途/分类搜索；路径、备注、标签不参与，避免搜 l 命中路径含 l 的软件
    const hay = [t.name, t.purpose, t.category, t.uninstalled ? '已卸载' : ''].join(' ').toLowerCase();
    return (!cat || t.category === cat) && (!kw || hay.includes(kw));
  }).sort((a, b) => {
    const va = toolSortField === 'uses' ? (Number(a.uses) || 0) : (Number(a.addedAt) || 0);
    const vb = toolSortField === 'uses' ? (Number(b.uses) || 0) : (Number(b.addedAt) || 0);
    if (va === vb) return (Number(b.addedAt) || 0) - (Number(a.addedAt) || 0); // 同值时新加的在前
    return toolSortDesc ? vb - va : va - vb;
  });

  toolTotalFiltered = shown.length;
  $('tool-count').textContent = `共 ${toolsData.length} 个工具` + (shown.length !== toolsData.length ? `，当前显示 ${shown.length} 个` : '');
  const totalPages = Math.max(1, Math.ceil(shown.length / TOOL_PAGE_SIZE));
  if (toolPage > totalPages) toolPage = totalPages;
  const start = (toolPage - 1) * TOOL_PAGE_SIZE;
  const pageItems = shown.slice(start, start + TOOL_PAGE_SIZE);

  $('tool-list').innerHTML = pageItems.length ? pageItems.map((t) => `
    <tr data-id="${escapeHtml(t.id)}">
      <td><div class="tt-tool">${toolIconHtml(t)}<strong class="tt-name" data-act="name" title="${escapeHtml(t.name)}（点击打开${t.path && !/^https?:\/\//i.test(t.path) ? '所在文件夹' : '网址'}）">${escapeHtml(clipText(t.name, 10))}</strong></div></td>
      <td>${t.category ? `<span class="badge teal" title="${escapeHtml(t.category)}">${escapeHtml(clipText(t.category, 10))}</span>` : '<span class="tt-muted" title="未分类">—</span>'}</td>
      <td>${t.purpose ? `<span title="${escapeHtml(t.purpose)}">${escapeHtml(clipText(t.purpose, 10))}</span>` : '<span class="tt-muted">未填写</span>'}</td>
      <td><span class="tt-uses" title="${t.usedAt ? `最近使用：${escapeHtml(formatUsedAt(t.usedAt))}` : '从未启动'}">${Number(t.uses) || 0}</span></td>
      <td><div class="tt-actions">
        ${t.uninstalled ? `
        <button class="ghost tiny" disabled title="该软件已卸载">已卸载</button>
        ${(t.residue && t.residue.length) ? `<button class="ghost tiny" data-act="clean-residue" title="清理卸载后残留的文件与注册表项">清理残留</button>` : `<button class="ghost tiny danger" data-act="del">删除</button>`}` : `
        ${t.path ? '<button class="ghost tiny" data-act="open">启动</button>' : ''}
        <button class="ghost tiny" data-act="edit">查看/编辑</button>
        <button class="ghost tiny danger" data-act="uninstall">卸载</button>
        <button class="ghost tiny danger" data-act="del">删除</button>`}
      </div></td>
    </tr>`).join('') : `<tr><td colspan="5"><p class="empty">${toolsData.length ? '没有匹配的工具，换个关键词试试。' : '还没有工具。点「添加工具」记下第一个吧。'}</p></td></tr>`;

  $('tool-pagination').innerHTML = `
    <span class="pg-info">共 ${shown.length} 条 · 第 ${toolPage}/${totalPages} 页 · 每页 ${TOOL_PAGE_SIZE} 条</span>
    <button class="ghost tiny" data-pg="first" ${toolPage <= 1 ? 'disabled' : ''}>首页</button>
    <button class="ghost tiny" data-pg="prev" ${toolPage <= 1 ? 'disabled' : ''}>上一页</button>
    <span class="pg-page">${toolPage} / ${totalPages}</span>
    <button class="ghost tiny" data-pg="next" ${toolPage >= totalPages ? 'disabled' : ''}>下一页</button>
    <button class="ghost tiny" data-pg="last" ${toolPage >= totalPages ? 'disabled' : ''}>末页</button>`;

  // 总览页已移除百宝囊概览卡片，这里不再更新对应 DOM
}

// ---------- 百宝囊：卸载 + 残留清理 ----------
function closeUninstall() {
  $('uninstall-modal').hidden = true;
  uninstallCtx = null;
}

function renderUninstallInfo() {
  if (!uninstallCtx) return;
  const { tool, entry, residue, cleanupOnly } = uninstallCtx;
  const e = entry || {};
  $('uninstall-title').textContent = (cleanupOnly ? '清理残留：' : '卸载：') + tool.name;
  if (cleanupOnly) {
    $('uninstall-body').innerHTML = `
      <div class="uninstall-info">
        <div class="ui-row"><span class="ui-key">工具名称</span><span class="ui-val">${escapeHtml(tool.name)}</span></div>
        <div class="ui-row"><span class="ui-key">当前状态</span><span class="ui-val">已卸载</span></div>
        <div class="ui-row"><span class="ui-key">残留项</span><span class="ui-val">${residue.length} 项</span></div>
      </div>
      <p class="uninstall-hint">检测到软件已卸载，下面是自动扫描到的残留。勾选后清理：文件/快捷方式移到回收站，注册表项直接删除。全部清理成功后，这条记录会自动从百宝囊移除。</p>
      <div id="residue-area">${renderResidueList(residue)}</div>`;
  } else {
    $('uninstall-body').innerHTML = entry ? `
      <div class="uninstall-info">
        <div class="ui-row"><span class="ui-key">卸载方式</span><span class="ui-val">${e.viaFile ? '调用安装目录内的卸载器' : '调用软件自带的官方卸载器'}</span></div>
        <div class="ui-row"><span class="ui-key">软件名称</span><span class="ui-val">${escapeHtml(e.name || tool.name)}</span></div>
        ${e.version ? `<div class="ui-row"><span class="ui-key">版本</span><span class="ui-val">${escapeHtml(e.version)}</span></div>` : ''}
        ${e.publisher ? `<div class="ui-row"><span class="ui-key">发布者</span><span class="ui-val">${escapeHtml(e.publisher)}</span></div>` : ''}
        ${e.location ? `<div class="ui-row"><span class="ui-key">安装目录</span><span class="ui-val">${escapeHtml(e.location)}</span></div>` : ''}
      </div>
      <p class="uninstall-hint">点击「调用官方卸载器」后会启动软件自己的卸载程序，请按它的提示完成卸载。卸载完成后会自动扫描残留：无残留会自动从百宝囊移除记录；有残留可在列表里点「清理残留」。</p>` : `
      <div class="uninstall-info">
        <div class="ui-row"><span class="ui-key">工具名称</span><span class="ui-val">${escapeHtml(tool.name)}</span></div>
        <div class="ui-row"><span class="ui-key">路径</span><span class="ui-val">${escapeHtml(tool.path || '未填写')}</span></div>
      </div>
      <p class="uninstall-hint">这是绿色软件或没有写入官方卸载信息，我不能安全地替你删除文件。你可以打开它所在的文件夹自行卸载。</p>
      <div class="card-actions">
        ${tool.path && !/^https?:\/\//i.test(tool.path) ? '<button class="ghost" data-green="folder">打开所在文件夹</button>' : ''}
      </div>`;
  }
  $('uninstall-start').disabled = !!cleanupOnly || !entry;
  $('uninstall-start').hidden = !!cleanupOnly || !entry;
  $('uninstall-clean').disabled = !residue || !residue.length;
  $('uninstall-clean').hidden = !residue || !residue.length;
}

function renderResidueList(list) {
  if (!list.length) return '<p class="hint">未发现残留，干干净净。</p>';
  return `<div class="residue-list">${list.map((r, i) => `
    <label class="residue-item">
      <input type="checkbox" data-ri="${i}" ${r.selected ? 'checked' : ''}>
      <span class="ri-body"><span class="ri-desc">${escapeHtml(r.desc)}</span><div class="ri-path">${escapeHtml(r.path)}</div></span>
      <span class="residue-tag">${r.kind === 'registry' ? '注册表' : (r.kind === 'folder' ? '文件夹' : '文件')}</span>
    </label>`).join('')}</div>`;
}

async function openUninstall(tool, cleanupOnly = false) {
  if (cleanupOnly) {
    // 已卸载、有残留：直接复用面板，预填扫描时保存的清单，不再找卸载器
    uninstallCtx = { tool, entry: null, residue: Array.isArray(tool.residue) ? tool.residue : [], cleanupOnly: true };
    renderUninstallInfo();
    $('uninstall-status').hidden = true;
    $('uninstall-modal').hidden = false;
    return;
  }
  const r = await window.box.toolsUninstallFind(tool);
  uninstallCtx = { tool, entry: r.ok ? r.entry : null, residue: null, cleanupOnly: false };
  renderUninstallInfo();
  $('uninstall-status').hidden = true;
  $('uninstall-modal').hidden = false;
  if (!r.ok) toast(r.reason || '未找到官方卸载器');
}

async function cleanResidue() {
  if (!uninstallCtx || !uninstallCtx.residue) return;
  const chosen = [];
  const rest = [];
  uninstallCtx.residue.forEach((r, i) => {
    const cb = $('uninstall-body').querySelector(`input[data-ri="${i}"]`);
    (cb ? cb.checked : r.selected !== false ? true : false) ? chosen.push(r) : rest.push(r);
  });
  if (!chosen.length) { toast('请先勾选要清理的残留'); return; }
  const r = await window.box.toolsResidueClean(chosen);
  if (!r.ok) { toast('清理失败：' + (r.error || '未知原因')); return; }
  const failedPaths = new Set((r.failed || []).map((f) => String(f.path || '').toLowerCase()));
  const stillFailed = chosen.filter((it) => failedPaths.has(String(it.path || '').toLowerCase()));
  const leftovers = rest.concat(stillFailed);
  const done = (r.recycled || []).length + (r.registryRemoved || []).length;
  toast(`已清理 ${done} 项${failedPaths.size ? `，失败 ${failedPaths.size} 项` : ''}`);

  if (uninstallCtx.cleanupOnly) {
    const tool = uninstallCtx.tool;
    if (!leftovers.length) {
      // 全部清理成功：从百宝囊自动移除这条记录
      const saved = await window.box.toolsSave(toolsData.filter((x) => x.id !== tool.id));
      if (!saved.ok) { toast('自动移除记录失败：' + (saved.error || '未知原因')); return; }
      toolsData = saved.items;
      clearToolDraft(toolDraftKey(tool.id));
      closeUninstall();
      await refreshTools();
      toast('残留已清理干净，记录已从百宝囊移除');
    } else {
      // 部分失败：保留记录并更新剩余清单，方便下次继续清理
      uninstallCtx.residue = leftovers;
      const updated = toolsData.map((x) => x.id === tool.id ? { ...x, residue: leftovers } : x);
      const saved = await window.box.toolsSave(updated);
      if (saved.ok) { toolsData = saved.items; await refreshTools(); }
      renderUninstallInfo();
      toast(`还有 ${leftovers.length} 项残留待清理，记录已保留`);
    }
    return;
  }
}

function openToolForm(id) {
  editingToolId = id || null;
  currentToolDraftKey = toolDraftKey(editingToolId);
  const t = id ? toolsData.find((x) => x.id === id) : null;
  const draft = readToolDraft(currentToolDraftKey);
  const restored = hasToolDraft(draft);
  $('tool-modal-title').textContent = t ? '查看 / 编辑工具' : '添加工具';
  // 编辑态：顶部只读详情（路径、加入时间、使用次数）默认折叠，点「查看详情」展开
  const wrap = $('tool-detail-wrap');
  const info = $('tool-detail-info');
  if (t) {
    wrap.hidden = false;
    info.hidden = true;
    $('tool-detail-toggle').setAttribute('aria-expanded', 'false');
    info.innerHTML = `
      <div class="tdi-row"><span class="tdi-key">路径 / 网址</span><span class="tdi-val">${t.path ? escapeHtml(t.path) : '未填写'}</span></div>
      <div class="tdi-row"><span class="tdi-key">加入时间</span><span class="tdi-val">${formatUsedAt(t.addedAt)}</span></div>
      <div class="tdi-row"><span class="tdi-key">使用次数</span><span class="tdi-val">${t.uses || 0} 次 · 最近 ${formatUsedAt(t.usedAt)}</span></div>`;
  } else {
    wrap.hidden = true;
    info.hidden = true;
    info.innerHTML = '';
  }
  applyToolForm(restored ? { ...(t || {}), ...draft } : (t || {}));
  $('tool-draft-note').hidden = !restored;
  $('tool-modal').querySelector('.modal-box').classList.remove('detail-open');
  $('tool-modal').hidden = false;
  setTimeout(() => (t ? $('tf-name') : $('tf-pick')).focus(), 0);
}

// 选择文件/文件夹后统一的回填逻辑
function applyPickedTool(r) {
  if (!r) return;
  if (!r.ok) {
    if (!r.canceled) toast('选择失败：' + (r.error || '未知原因'));
    return;
  }
  $('tf-path').value = r.path || '';
  if (r.name) $('tf-name').value = r.name;
  $('tf-icon').value = r.icon || '';
  updateToolIconPreview(r.icon || '');
  writeToolDraft();
  toast('已自动填写路径、名称和图标');
}

function closeToolForm() {
  $('tool-modal').hidden = true;
  editingToolId = null;
}

async function saveToolForm() {
  const data = collectToolForm();
  const name = data.name.trim();
  if (!name) { toast('请填写工具名称'); $('tf-name').focus(); return; }
  const purpose = data.purpose.trim();
  if (!purpose) { toast('请填写用途说明'); $('tf-purpose').focus(); return; }
  const old = editingToolId ? toolsData.find((x) => x.id === editingToolId) : null;
  const icon = String(data.icon || '').startsWith('data:image/') ? data.icon : '';
  const item = {
    id: old ? old.id : ('t_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7)),
    name,
    category: data.category.trim(),
    purpose,
    path: data.path.trim(),
    tags: data.tags.split(/[,，]/).map((s) => s.trim()).filter(Boolean),
    note: data.note.trim(),
    icon,
    addedAt: old ? old.addedAt : Date.now(),
    usedAt: old ? old.usedAt : 0,
    uses: old ? old.uses : 0
  };
  const next = old ? toolsData.map((x) => (x.id === old.id ? item : x)) : [...toolsData, item];
  const r = await window.box.toolsSave(next);
  if (!r.ok) { toast('保存失败：' + r.error); return; }
  clearToolDraft(currentToolDraftKey);
  toolsData = r.items;
  closeToolForm();
  await refreshTools();
  toast(old ? '工具已更新' : '工具已添加');
}

function bindToolEvents() {
  $('tool-add').addEventListener('click', () => openToolForm());
  $('tool-scan').addEventListener('click', async () => {
    const btn = $('tool-scan');
    btn.disabled = true; btn.textContent = '扫描中…';
    try {
      const r = await window.box.softwareCheck();
      if (!r || !r.ok) { toast('扫描失败：' + ((r && r.error) || '未知原因')); return; }
      if (r.firstRun) { toast(`已建立基线，记录 ${r.count} 个现有软件；下次起会提示新装的`); return; }
      const list = r.isNew || [];
      if (!list.length) { toast(r.reason || '没有检测到新安装的软件'); return; }
      if (r.added !== undefined) { await refreshTools(); toast(`已自动收录 ${r.added} 个软件`); return; }
      pendingSoftware = list;
      renderPendingSoftware();
      toast(`检测到 ${list.length} 个新软件，请在上方勾选添加`);
    } catch (e) {
      toast('扫描异常：' + e.message);
    } finally {
      btn.disabled = false; btn.textContent = '扫描新软件';
    }
  });
  $('tool-search').addEventListener('input', () => { toolPage = 1; refreshTools(); });
  $('tool-category').addEventListener('change', () => { toolPage = 1; refreshTools(); });
  $('tool-sort-field').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-sort]');
    if (!btn || btn.dataset.sort === toolSortField) return;
    toolSortField = btn.dataset.sort;
    try { localStorage.setItem('tool-sort-field', toolSortField); } catch (_) { /* ignore */ }
    toolPage = 1;
    updateToolSortUI();
    refreshTools();
  });
  $('tool-sort-dir').addEventListener('click', () => {
    toolSortDesc = !toolSortDesc;
    try { localStorage.setItem('tool-sort-desc', toolSortDesc ? 'desc' : 'asc'); } catch (_) { /* ignore */ }
    updateToolSortUI();
    refreshTools();
  });
  updateToolSortUI();
  $('tool-pagination').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-pg]');
    if (!btn || btn.disabled) return;
    const total = Math.max(1, Math.ceil(toolTotalFiltered / TOOL_PAGE_SIZE));
    const act = btn.dataset.pg;
    if (act === 'first') toolPage = 1;
    else if (act === 'prev') toolPage = Math.max(1, toolPage - 1);
    else if (act === 'next') toolPage = Math.min(total, toolPage + 1);
    else if (act === 'last') toolPage = total;
    refreshTools();
  });
  $('uninstall-close').addEventListener('click', closeUninstall);
  $('uninstall-cancel').addEventListener('click', closeUninstall);
  $('uninstall-start').addEventListener('click', async () => {
    if (!uninstallCtx || !uninstallCtx.entry) return;
    const r = await window.box.toolsUninstallRun({ entry: uninstallCtx.entry, tool: uninstallCtx.tool });
    if (!r.ok) { toast('启动卸载器失败：' + (r.reason || '未知原因')); return; }
    $('uninstall-status').hidden = false;
    toast('官方卸载器已启动，请按提示完成卸载；卸载完成后会自动扫描残留');
  });
  $('uninstall-clean').addEventListener('click', cleanResidue);
  $('uninstall-body').addEventListener('click', async (e) => {
    const btn = e.target.closest('button[data-green]');
    if (!btn || !uninstallCtx) return;
    const t = uninstallCtx.tool;
    if (btn.dataset.green === 'folder') {
      const r = await window.box.openContainingFolder(t.path);
      if (r && !r.ok) toast('打开失败：' + (r.reason || '未知原因'));
    }
  });
  $('tool-modal-close').addEventListener('click', closeToolForm);
  $('tf-cancel').addEventListener('click', closeToolForm);
  $('tf-save').addEventListener('click', saveToolForm);
  $('tool-detail-toggle').addEventListener('click', () => {
    const info = $('tool-detail-info');
    const open = info.hidden;
    info.hidden = !open;
    $('tool-detail-toggle').setAttribute('aria-expanded', String(open));
    // 展开详情后内容变高，才允许弹窗滚动；折叠态保持无滚动条
    $('tool-modal').querySelector('.modal-box').classList.toggle('detail-open', open);
  });
  // 点击遮罩不再关闭弹窗，避免误点到主窗口时丢失正在填写的内容；只保留 ×/取消/Esc 关闭
  $('tool-modal').querySelector('.modal-box').addEventListener('input', (e) => {
    if (e.target.matches('input[type="text"], textarea')) writeToolDraft();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !$('tool-modal').hidden) closeToolForm();
  });

  $('tf-reset-draft').addEventListener('click', () => {
    const editingId = editingToolId;
    clearToolDraft(currentToolDraftKey);
    openToolForm(editingId);
    toast('草稿已清空');
  });

  $('tf-pick').addEventListener('click', async () => {
    applyPickedTool(await window.box.toolsPickFile('file'));
  });
  $('tf-pick-dir').addEventListener('click', async () => {
    applyPickedTool(await window.box.toolsPickFile('directory'));
  });
  $('tool-export').addEventListener('click', async () => {
    const r = await window.box.toolsExport(toolsData);
    if (r && r.ok) toast('已导出到：' + r.file);
    else if (r && !r.canceled) toast('导出失败：' + (r.error || '未知原因'));
  });
  $('tool-import').addEventListener('click', async () => {
    const r = await window.box.toolsImport();
    if (!r || !r.ok) {
      if (r && !r.canceled) toast('导入失败：' + (r.error || '未知原因'));
      return;
    }
    const known = new Set(toolsData.map((t) => t.id));
    const added = r.items.filter((t) => !known.has(t.id));
    if (!added.length) { toast('没有新工具需要导入'); return; }
    const saved = await window.box.toolsSave([...toolsData, ...added]);
    if (!saved.ok) { toast('导入保存失败：' + saved.error); return; }
    toolsData = saved.items;
    await refreshTools();
    toast(`已导入 ${added.length} 个工具`);
  });

  $('tool-list').addEventListener('click', async (e) => {
    const el = e.target.closest('[data-act]');
    if (!el) return;
    const item = el.closest('tr');
    const t = toolsData.find((x) => x.id === (item && item.dataset.id));
    if (!t) return;
    const act = el.dataset.act;
    if (act === 'name') {
      const p = String(t.path || '').trim();
      if (/^https?:\/\//i.test(p)) {
        const r = await window.box.openExternal(p);
        if (r && !r.ok) toast('打开网址失败：' + (r.reason || '未知原因'));
      } else if (p) {
        const r = await window.box.openContainingFolder(p);
        if (r && !r.ok) toast('打开失败：' + (r.reason || '未知原因'));
      } else {
        toast('这个工具没有填写路径或网址');
      }
      return;
    }
    if (act === 'edit') { openToolForm(t.id); return; }
    if (act === 'uninstall') { openUninstall(t); return; }
    if (act === 'clean-residue') { openUninstall(t, true); return; }
    if (act === 'del') {
      if (!confirm(`确定从百宝囊删除「${t.name}」这条记录吗？\n\n只会移除清单里的记录，不会删除电脑上的软件文件。`)) return;
      const r = await window.box.toolsSave(toolsData.filter((x) => x.id !== t.id));
      if (!r.ok) { toast('删除失败：' + r.error); return; }
      clearToolDraft(toolDraftKey(t.id));
      toolsData = r.items;
      await refreshTools();
      toast('已删除');
      return;
    }
    if (act === 'open') {
      const r = await window.box.toolsOpen(t.path);
      if (!r.ok) { toast('打开失败：' + (r.reason || '未知原因')); return; }
      t.uses = (t.uses || 0) + 1;
      t.usedAt = Date.now();
      const saved = await window.box.toolsSave(toolsData);
      if (saved.ok) { toolsData = saved.items; await refreshTools(); }
      toast('已打开 ' + t.name);
    }
  });
}

// ---------- 新装软件：待确认列表（提示模式的落地点） ----------
let pendingSoftware = [];

function renderPendingSoftware() {
  const box = $('software-pending');
  if (!box) return;
  box.hidden = !pendingSoftware.length;
  if (!pendingSoftware.length) return;
  $('software-pending-list').innerHTML = pendingSoftware.map((s, i) => {
    const meta = [s.version && '版本 ' + s.version, s.publisher, s.source === 'startmenu' ? '开始菜单' : '已安装程序'].filter(Boolean).join(' · ');
    return `<div class="sp-item"><button class="ghost tiny sp-folder" data-folder="${i}" title="打开软件所在文件夹">📁 文件夹</button><label><input type="checkbox" class="sp-check" data-i="${i}" checked><span class="sp-name">${escapeHtml(s.name)}</span><span class="sp-meta">${escapeHtml(meta)}</span></label></div>`;
  }).join('');
}

function bindSoftwareEvents() {
  $('software-pending-list').addEventListener('click', async (e) => {
    const btn = e.target.closest('.sp-folder');
    if (!btn) return;
    const s = pendingSoftware[Number(btn.dataset.folder)];
    if (!s) return;
    const r = await window.box.softwareOpenFolder(s);
    if (!r || !r.ok) toast('打开失败：' + ((r && r.reason) || '未知原因'));
  });
  async function ignorePending() {
    const names = pendingSoftware.map((s) => s.name);
    if (names.length) {
      try { await window.box.softwareIgnore(names); } catch (e) { /* 忽略失败也要关面板 */ }
    }
    pendingSoftware = [];
    renderPendingSoftware();
  }
  $('software-pending-close').addEventListener('click', ignorePending);
  $('software-pending-ignore').addEventListener('click', () => { ignorePending(); toast('已忽略，这些软件以后不再提示'); });
  $('software-pending-add').addEventListener('click', async () => {
    const checks = Array.from(document.querySelectorAll('.sp-check')).filter((c) => c.checked);
    const picked = checks.map((c) => pendingSoftware[Number(c.dataset.i)]).filter(Boolean);
    if (!picked.length) { toast('请先勾选要添加的软件'); return; }
    const r = await window.box.softwareAddTools(picked);
    if (!r || !r.ok) { toast('添加失败：' + ((r && r.error) || '未知原因')); return; }
    toolsData = r.items || await window.box.toolsList();
    pendingSoftware = [];
    renderPendingSoftware();
    await refreshTools();
    toast(`已添加 ${r.added} 个软件到百宝囊`);
  });
  $('autologin-run').addEventListener('click', async () => {
    const btn = $('autologin-run');
    const out = $('autologin-result');
    btn.disabled = true; btn.textContent = '检测中…';
    out.style.display = 'block'; out.textContent = '正在检测微信 / QQ…';
    try {
      const r = await window.box.autoLoginRun();
      if (!r || !r.ok) { out.textContent = '检测失败：' + ((r && r.error) || '未知原因'); return; }
      const label = { 'logged-in': '已登录', login: '停在登录界面', 'not-running': '未启动', unknown: '状态未知' };
      const wx = r.weixin || {};
      const qq = r.qq || {};
      out.textContent = `微信：${label[wx.state] || wx.state || '未知'}${wx.minimized ? '（已收进托盘）' : ''}${wx.note ? ' · ' + wx.note : ''}\nQQ：${label[qq.state] || qq.state || '未知'}${qq.minimized ? '（已收进托盘）' : ''}${qq.note ? ' · ' + qq.note : ''}`;
      toast('微信 / QQ 检测完成');
    } catch (e) {
      out.textContent = '检测异常：' + e.message;
    } finally {
      btn.disabled = false; btn.textContent = '立即检测并登录';
    }
  });
  // QQ 机器人：握手拿 OpenID
  if (window.box.onQQBotProgress) {
    window.box.onQQBotProgress((text) => {
      const out = $('qqbot-result');
      if (out) { out.style.display = 'block'; out.textContent = text; }
    });
  }
  $('qqbot-handshake').addEventListener('click', async () => {
    const btn = $('qqbot-handshake');
    const out = $('qqbot-result');
    btn.disabled = true; btn.textContent = '等待中…';
    out.style.display = 'block';
    out.textContent = '正在连接 QQ 网关…请在 QQ 里给机器人发一条任意消息（3 分钟内）。';
    try {
      const payload = {
        appId: $('s-qqbot-appid').value.trim(),
        appSecret: $('s-qqbot-secret').value.trim() || '',
        qqBotPush: $('s-qqbot-push').checked
      };
      const r = await window.box.qqBotHandshake(payload);
      if (r && r.ok) {
        out.textContent = '绑定成功！已获取你的 QQ OpenID，之后发说说结果会自动推送到你的 QQ 单聊。';
        $('qqbot-status').textContent = '已绑定（OpenID 已保存）';
        $('s-qqbot-secret').value = '';
        toast('QQ 机器人已绑定');
      } else {
        out.textContent = '绑定失败：' + ((r && r.error) || '未知原因');
      }
    } catch (e) {
      out.textContent = '绑定异常：' + e.message;
    } finally {
      btn.disabled = false; btn.textContent = '获取我的 QQ';
    }
  });
  $('qqbot-test').addEventListener('click', async () => {
    const out = $('qqbot-result');
    out.style.display = 'block'; out.textContent = '正在发送测试消息…';
    try {
      const r = await window.box.qqBotTest();
      out.textContent = (r && r.ok)
        ? '测试消息已发送，请到 QQ 查收。'
        : '发送失败：' + ((r && r.error) || '未知原因');
    } catch (e) {
      out.textContent = '发送异常：' + e.message;
    }
  });
  $('qqbot-clear').addEventListener('click', async () => {
    const out = $('qqbot-result');
    try {
      await window.box.qqBotClear();
      $('qqbot-status').textContent = '未绑定';
      out.style.display = 'block'; out.textContent = '已清除 QQ 绑定和 AppSecret，请重新填写并握手。';
      toast('已清除 QQ 机器人绑定');
    } catch (e) {
      out.style.display = 'block'; out.textContent = '清除失败：' + e.message;
    }
  });
  $('software-scan').addEventListener('click', async () => {
    const btn = $('software-scan');
    const out = $('software-result');
    btn.disabled = true; btn.textContent = '扫描中…';
    out.style.display = 'block'; out.textContent = '正在扫描本机已安装软件…';
    try {
      const r = await window.box.softwareCheck();
      if (!r || !r.ok) { out.textContent = '扫描失败：' + ((r && r.error) || '未知原因'); return; }
      if (r.firstRun) { out.textContent = `首次扫描已建立基线，记录 ${r.count} 个现有软件。下次起检测到新安装软件会提示你。`; return; }
      const list = r.isNew || [];
      if (!list.length) { out.textContent = r.reason || '没有检测到新安装的软件。'; return; }
      out.textContent = `检测到 ${list.length} 个新软件：${list.map((s) => s.name).join('、')}${r.added !== undefined ? `（已自动收录 ${r.added} 个）` : '。已切换到百宝囊页，可勾选添加。'}`;
      if (r.added === undefined) {
        pendingSoftware = list;
        renderPendingSoftware();
        goTab('tools');
      } else {
        refreshTools();
      }
    } catch (e) {
      out.textContent = '扫描异常：' + e.message;
    } finally {
      btn.disabled = false; btn.textContent = '立即扫描';
    }
  });
  // 通知点击后：显示待确认列表
  window.box.onSoftwareAdd((list) => {
    if (!Array.isArray(list) || !list.length) return;
    pendingSoftware = list;
    renderPendingSoftware();
    goTab('tools');
  });
  window.box.onToolsChanged(() => refreshTools());
  window.box.onUninstalled((payload) => {
    refreshTools();
    if (payload && payload.removed) toast('检测到软件已卸载且无残留，记录已自动从百宝囊移除');
    else if (payload && payload.residueCount) toast(`检测到软件已卸载，扫描到 ${payload.residueCount} 项残留，可在列表点「清理残留」`);
    else toast('检测到软件已卸载，记录已更新');
  });
}

// 消息中心铃铛：点击打开消息窗口，角标显示未读数
function bindNotificationEvents() {
  const bell = $('notif-bell');
  const badge = $('notif-badge');
  const updateBadge = (unread) => {
    if (!badge) return;
    const n = Number(unread) || 0;
    badge.textContent = n > 99 ? '99+' : String(n);
    badge.hidden = n === 0;
  };
  if (bell) bell.addEventListener('click', () => window.box.openNotifications());
  window.box.onNotifChanged(updateBadge);
  // 初始化时拉一次未读数
  if (window.box.notifUnread) {
    window.box.notifUnread().then((r) => { if (r && r.ok) updateBadge(r.unread); }).catch(() => {});
  }
}

function formatResult(r) {
  if (!r) return '还没有执行记录。';
  const resultLabel = r.ok ? '成功' : r.pending ? '待确认（请到空间核对）' : '失败';
  const lines = [
    `时间：${r.at || '-'}`,
    `方式：${r.manual ? '手动' : '定时'}`,
    `结果：${resultLabel}`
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
  renderShortcuts();
  toast(label + '已保存');
}

async function runNow() {
  toast('正在执行...');
  const result = await window.box.runNow();
  setText('last-result', formatResult(result));
  toast(result && result.ok ? '发送成功' : result && result.pending ? '待确认，请到空间核对' : '发送失败，请看结果');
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

let envInstalling = false;

async function installEnvDeps() {
  if (!confirm('将联网安装依赖。本机没有 Python 时会自动下载便携版到应用私有目录（不会写入系统 PATH、不需要管理员权限），然后安装 playwright 和 Chromium，可能需要几分钟。确定继续吗？')) return;
  const box = $('env-result');
  box.style.display = 'block';
  box.textContent = '正在安装依赖，请稍候...';
  toast('正在安装依赖...');
  envInstalling = true;
  let r;
  try {
    r = await window.box.installEnvDeps();
  } finally {
    envInstalling = false;
  }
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
  themeMode = ['light', 'dark', 'auto'].includes(settings.themeMode) ? settings.themeMode : (settings.theme === 'dark' ? 'dark' : 'light');
  themeTime = normalizeThemeTime(settings.themeTime);
  // 以主进程给的当前主题为准，保证与定时切换同步
  const bootTheme = await window.box.getTheme();
  applyTheme(bootTheme || computeTheme(themeMode, themeTime), true);
  fillForms(settings);
  const appVersion = 'v' + (await window.box.getVersion());
  setText('version', appVersion);
  $('ov-version').textContent = appVersion;
  refreshLogs();

  const last = await window.box.getLastResult();
  if (last) setText('last-result', formatResult(last));

  const goTab = (name) => {
    if (name === 'calculator') { window.box.openCalculator(); return; }
    const btn = document.querySelector(`.nav[data-tab="${name}"]`);
    if (!btn) return;
    // 导航到百宝箱子页时自动展开父菜单（工具清单已独立为「百宝囊」，不在此列）
    if (['capture', 'clipboard'].includes(name)) {
      const gb = $('nav-group-tools');
      const gc = $('nav-children-tools');
      if (gb && gc && gc.hidden) {
        gb.setAttribute('aria-expanded', 'true');
        gb.classList.add('open');
        gc.hidden = false;
        try { localStorage.setItem('nav-group-tools-open', '1'); } catch (e) { /* ignore */ }
      }
    }
    document.querySelectorAll('.nav').forEach((b) => b.classList.remove('active'));
    document.querySelectorAll('.tab').forEach((t) => t.classList.remove('active'));
    btn.classList.add('active');
    $('tab-' + name).classList.add('active');
    if (name === 'clipboard') renderClipHistory();
    if (name === 'tools') refreshTools();
    if (name === 'shortcuts') renderShortcuts();
    if (name === 'settings') refreshDataFolderPath();
  };
  // 设置页二级分类：点标签切换子页
  const goSettingsSub = (sub) => {
    document.querySelectorAll('#settings-subnav button').forEach((b) => b.classList.toggle('active', b.dataset.sub === sub));
    document.querySelectorAll('.settings-subpage').forEach((p) => p.classList.toggle('active', p.dataset.subpage === sub));
    if (sub === 'data') refreshDataFolderPath();
  };
  document.querySelectorAll('#settings-subnav button').forEach((b) => {
    b.addEventListener('click', () => goSettingsSub(b.dataset.sub));
  });
  // 供消息中心/环境自检跳转到设置里的具体分类
  window.settingsSub = goSettingsSub;
  // 百宝箱父级菜单：点击展开/收起子菜单（不切换页面，窗口高度不随之变化）
  const groupBtn = $('nav-group-tools');
  const groupChildren = $('nav-children-tools');
  if (groupBtn && groupChildren) {
    groupBtn.addEventListener('click', () => {
      const expanded = groupBtn.getAttribute('aria-expanded') === 'true';
      groupBtn.setAttribute('aria-expanded', expanded ? 'false' : 'true');
      groupBtn.classList.toggle('open', !expanded);
      groupChildren.hidden = expanded;
      try { localStorage.setItem('nav-group-tools-open', expanded ? '' : '1'); } catch (e) { /* ignore */ }
    });
    let groupOpen = false;
    try { groupOpen = localStorage.getItem('nav-group-tools-open') === '1'; } catch (e) { /* ignore */ }
    if (groupOpen) {
      groupBtn.setAttribute('aria-expanded', 'true');
      groupBtn.classList.add('open');
      groupChildren.hidden = false;
    }
  }
  document.querySelectorAll('.nav:not(.nav-group)').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (btn.id === 'nav-calculator') { window.box.openCalculator(); return; }
      goTab(btn.dataset.tab);
    });
  });
  window.box.onNavigate((tab) => goTab(tab));
  window.box.onEnvFocus(() => {
    goTab('settings');
    goSettingsSub('tools');
    const card = $('env-result');
    if (card) card.scrollIntoView({ behavior: 'smooth', block: 'center' });
    runEnvCheck();
  });
  window.box.onEnvInstallProgress((p) => {
    if (!envInstalling) return;
    const box = $('env-result');
    if (!box) return;
    const pct = Number(p && p.percent);
    const head = Number.isFinite(pct) ? `[${pct}%] ` : '';
    box.textContent = head + (p && p.phase ? p.phase : '正在安装…') + (p && p.detail ? '\n' + p.detail : '');
  });
  document.querySelectorAll('[data-go]').forEach((btn) => {
    btn.addEventListener('click', () => document.querySelector(`.nav[data-tab="${btn.dataset.go}"]`).click());
  });

  $('save-qzone').addEventListener('click', () => save(gatherQzone(), '说说设置'));
  $('s-backup-dir-pick').addEventListener('click', async () => {
    const r = await window.box.toolsPickDirectory();
    if (r && r.ok) $('s-backup-dir').value = r.path;
  });
  $('save-settings').addEventListener('click', () => save(gatherSettings(), '偏好设置'));
  $('ov-shutdown').addEventListener('change', async (e) => {
    await save({ ...settings, shutdownAfterSend: e.target.checked }, '关机开关');
  });

  document.querySelectorAll('#theme-switch button').forEach((btn) => {
    btn.addEventListener('click', async () => {
      themeMode = btn.dataset.theme;
      // 用户从输入框改了时间就一并采纳，非法值回退默认
      themeTime = normalizeThemeTime($('s-theme-time').value);
      $('s-theme-time').value = themeTime;
      applyTheme(computeTheme(themeMode, themeTime));
      await save(gatherSettings(), '外观主题');
    });
  });
  $('s-theme-time').addEventListener('change', () => {
    themeTime = normalizeThemeTime($('s-theme-time').value);
    $('s-theme-time').value = themeTime;
    if (themeMode === 'auto') applyTheme(computeTheme(themeMode, themeTime));
  });
  // 主进程跨点自动切换时，把新主题同步到主窗口（不反向通知，避免回环）
  if (window.box && window.box.onTheme) {
    window.box.onTheme((t) => applyTheme(t, true));
  }
  // 新装软件检测分段按钮：仅切换选中态，点「保存设置」后生效（沿用原下拉框行为）
  document.querySelectorAll('#s-software-watch button').forEach((btn) => {
    btn.addEventListener('click', () => setSoftwareWatch(btn.dataset.value));
  });
  $('theme-toggle-side').addEventListener('click', async () => {
    // 侧边栏快切：按当前实际主题取反，切换后固定为手动，不再跟随时间
    themeMode = currentTheme === 'light' ? 'dark' : 'light';
    applyTheme(themeMode);
    await save(gatherSettings(), '外观主题');
  });
  $('run-now').addEventListener('click', runNow);
  $('login-qzone').addEventListener('click', async () => {
    toast('正在打开登录窗口，请按提示完成授权...');
    const result = await window.box.login();
    setText('last-result', formatResult(result));
    toast(result && result.ok ? '登录成功，登录态已保存' : '登录未完成，请看结果');
  });
  $('test-qzone').addEventListener('click', async () => {
    await save(gatherQzone(), '说说设置');
    const btn = $('test-qzone');
    const oldText = btn.textContent;
    btn.disabled = true; btn.textContent = '测试中…';
    try {
      const result = await window.box.testQzone();
      setText('last-result', formatResult(result));
      toast(result && result.ok ? '测试完成：流程正常（未发布）' : '测试未通过，请看结果');
    } finally {
      btn.disabled = false; btn.textContent = oldText;
    }
  });
  $('check-update').addEventListener('click', checkUpdate);
  $('check-update-side').addEventListener('click', checkUpdate);
  $('env-check').addEventListener('click', runEnvCheck);
  $('env-install').addEventListener('click', installEnvDeps);
  $('fallback-status-btn').addEventListener('click', () => showFallbackStatus(false));
  $('fallback-repair').addEventListener('click', () => showFallbackStatus(true));
  $('refresh-logs').addEventListener('click', refreshLogs);

  // 数据与备份
  $('data-open-folder').addEventListener('click', async () => {
    const r = await window.box.dataOpenFolder();
    if (r && !r.ok) toast('打开失败：' + (r.reason || r.error || '未知错误'));
  });
  $('data-backup').addEventListener('click', async () => {
    const btn = $('data-backup');
    btn.disabled = true; btn.textContent = '正在备份…';
    try {
      const r = await window.box.dataBackup();
      if (r && r.canceled) return;
      if (r && r.ok) { setText('data-result', '备份完成：' + r.file + '\n包含 ' + r.count + ' 项数据，大小 ' + fmtBytes(r.size)); toast('备份已保存到文件'); }
      else toast('备份失败：' + ((r && (r.error || r.reason)) || '未知错误'));
    } finally { btn.disabled = false; btn.textContent = '备份到文件'; }
  });
  $('data-restore').addEventListener('click', async () => {
    if (!confirm('从备份恢复会覆盖当前设备上的对应数据，恢复后需要重启客户端。\n\n确定继续吗？')) return;
    const btn = $('data-restore');
    btn.disabled = true; btn.textContent = '正在恢复…';
    try {
      const r = await window.box.dataRestore();
      if (r && r.canceled) return;
      if (r && r.ok) { setText('data-result', '恢复完成：' + r.count + ' 项数据已覆盖。\n当前数据已自动备份到：' + (r.safetyBackup || '—') + '\n请重启客户端后使用。'); toast('恢复完成，请重启客户端'); }
      else toast('恢复失败：' + ((r && (r.error || r.reason)) || '未知错误'));
    } finally { btn.disabled = false; btn.textContent = '选择备份文件'; }
  });
  $('data-diag').addEventListener('click', async () => {
    const btn = $('data-diag');
    btn.disabled = true; btn.textContent = '正在导出…';
    try {
      const r = await window.box.dataDiagnostic();
      if (r && r.canceled) return;
      if (r && r.ok) { setText('data-result', '排查包已导出：' + r.file + '\n大小 ' + fmtBytes(r.size) + '（设置已脱敏，分享前请再检查一遍）'); toast('排查包已导出'); }
      else toast('导出失败：' + ((r && (r.error || r.reason)) || '未知错误'));
    } finally { btn.disabled = false; btn.textContent = '导出'; }
  });

  // 截图工具
  document.querySelectorAll('#capture-mode button').forEach((btn) => {
    btn.addEventListener('click', async () => {
      document.querySelectorAll('#capture-mode button').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      captureMode = btn.dataset.mode;
      await persistCaptureOptions();
    });
  });
  document.querySelectorAll('#capture-delay button').forEach((btn) => {
    btn.addEventListener('click', async () => {
      document.querySelectorAll('#capture-delay button').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      captureDelay = Number(btn.dataset.delay) || 0;
      await persistCaptureOptions();
    });
  });
  window.box.onCaptureOptions((opts) => {
    if (!opts) return;
    captureMode = opts.mode === 'full' ? 'full' : 'rect';
    captureDelay = Math.min(60, Math.max(0, Number(opts.delay) || 0));
    document.querySelectorAll('#capture-mode button').forEach((b) => b.classList.toggle('active', b.dataset.mode === captureMode));
    document.querySelectorAll('#capture-delay button').forEach((b) => b.classList.toggle('active', Number(b.dataset.delay) === captureDelay));
    updateCaptureDelayNote();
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
  });
  const openHomepage = async () => {
    const homepage = await window.box.getHomepage();
    const r = await window.box.openExternal(homepage);
    if (r && !r.ok) toast('打开下载站失败：' + (r.reason || '未知原因'));
  };
  $('open-site').addEventListener('click', openHomepage);
  $('brand-home').addEventListener('click', openHomepage);

  bindClipboardEvents();
  bindShortcutEvents();
  await refreshTools();
  bindToolEvents();
  bindSoftwareEvents();
  bindNotificationEvents();

  window.box.onTaskResult(async (r) => {
    setText('last-result', formatResult(r));
    try {
      settings = await window.box.getSettings();
      updateNextRunHint(settings);
    } catch (e) { /* 刷新计划提示失败不影响结果展示 */ }
  });
  window.box.onUpdateResult((r) => {
    if (!r || !r.ok) return;
    $('ov-update').textContent = r.hasUpdate ? `有新版本 ${r.latest}` : '已是最新版本';
  });

  // 窗口默认尺寸（1152×756）由主进程 createWindow 固定，这里不再 fit，
  // 否则会覆盖用户设定的默认高度。用户手动拖拽后的尺寸也会保留。
}

init().catch((e) => toast('初始化失败：' + e.message));
