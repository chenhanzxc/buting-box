'use strict';

(function () {
  const $ = (id) => document.getElementById(id);
  const ICONS = {
    qzone: '✎',        // 发说说失败
    qqbot: '✆',        // QQ 机器人推送失败
    software: '◫',     // 新装软件检测
    tools: '▤',        // 工具清单自动导出
    'auto-login': '⊞', // 微信/QQ 需登录
    env: '⚙',          // 发说说环境未就绪
    update: '⟳',       // 发现新版本
    shutdown: '⏻',     // 关机（历史遗留）
    info: 'ℹ'
  };

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  function fmtTime(ts) {
    const d = new Date(ts);
    if (isNaN(d.getTime())) return '';
    return d.toLocaleString('zh-CN', { hour12: false, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
  }

  async function render() {
    let r;
    try { r = await window.box.notifList(); } catch (e) { r = null; }
    const items = (r && r.items) || [];
    const count = $('count');
    count.textContent = r && r.unread ? `未读 ${r.unread}` : '';
    $('mark-all').disabled = !(r && r.unread);

    const list = $('list');
    if (!items.length) {
      list.innerHTML = '<div class="empty">暂无消息<br>应用通知会集中显示在这里</div>';
      return;
    }
    list.innerHTML = items.map((it) => {
      const ico = ICONS[it.type] || ICONS.info;
      return `<div class="item ${it.read ? '' : 'unread'}" data-id="${esc(it.id)}" data-payload='${esc(JSON.stringify(it.payload || {}))}'>
        <div class="row1"><span class="ico">${ico}</span><span class="title">${esc(it.title)}</span>${it.read ? '' : '<span class="dot"></span>'}</div>
        <div class="body">${esc(it.body)}</div>
        <div class="foot"><span class="time">${fmtTime(it.at)}</span><span class="spacer"></span>${it.read ? '' : '<button class="readbtn" data-read="1">标记已读</button>'}</div>
      </div>`;
    }).join('');
  }

  // 点击条目：如果可跳转则执行动作并标记已读；否则仅标记已读
  $('list').addEventListener('click', async (e) => {
    const item = e.target.closest('.item');
    if (!item) return;
    const id = item.dataset.id;
    let payload = {};
    try { payload = JSON.parse(item.dataset.payload || '{}'); } catch (err) { payload = {}; }
    const readBtn = e.target.closest('.readbtn');
    // 手动点「标记已读」不触发跳转
    // 兜底：立即测试是纯信息通知，旧数据可能残留 action，点开只标已读、绝不拉起主窗
    const titleEl = item.querySelector('.title');
    const title = titleEl ? titleEl.textContent : '';
    const isTestNotice = title.indexOf('立即测试') === 0;
    if (!readBtn && !isTestNotice && payload && payload.action) {
      try { window.box.notifAction(payload); } catch (err) { /* ignore */ }
    }
    try { await window.box.notifMarkRead(id); } catch (err) { /* ignore */ }
    await render();
  });

  $('mark-all').addEventListener('click', async () => {
    try { await window.box.notifMarkAllRead(); } catch (e) { /* ignore */ }
    await render();
  });
  $('clear').addEventListener('click', async () => {
    try { await window.box.notifClear(); } catch (e) { /* ignore */ }
    await render();
  });

  window.box.onNotifChanged(() => render());
  window.box.onNotifRefresh(() => render());
  window.box.onTheme((theme) => { document.documentElement.setAttribute('data-theme', theme === 'dark' ? 'dark' : 'light'); });
  if (window.box.getTheme) {
    window.box.getTheme().then((t) => document.documentElement.setAttribute('data-theme', t === 'dark' ? 'dark' : 'light')).catch(() => {});
  }

  render();
})();
