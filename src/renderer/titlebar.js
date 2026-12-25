// 主窗口自绘标题栏：拖拽、双击最大化、边缘贴靠、最小化/最大化/关闭按钮与右键菜单。
// 不用 -webkit-app-region: drag：那样 Chromium 会把鼠标事件交给系统，DOM 收不到双击；
// 这里由渲染层接管按下/移动/释放，再通知主进程移动窗口，双击与贴靠都可控。
(function () {
  if (!window.box || typeof window.box.windowGetState !== 'function') return;

  const bar = document.getElementById('titlebar');
  const btnMin = document.getElementById('tb-min');
  const btnMax = document.getElementById('tb-max');
  const btnClose = document.getElementById('tb-close');
  if (!bar) return;

  const MAX_ICON = '<svg viewBox="0 0 12 12" aria-hidden="true"><rect x="1.5" y="1.5" width="9" height="9" fill="none" stroke="currentColor" stroke-width="1.2"/></svg>';
  const RESTORE_ICON = '<svg viewBox="0 0 12 12" aria-hidden="true"><rect x="3.5" y="1" width="7.5" height="7.5" fill="none" stroke="currentColor" stroke-width="1.2"/><path d="M1 3.5V11h7.5" fill="none" stroke="currentColor" stroke-width="1.2"/></svg>';

  function syncMaximized(maximized) {
    if (!btnMax) return;
    btnMax.innerHTML = maximized ? RESTORE_ICON : MAX_ICON;
    btnMax.title = maximized ? '向下还原' : '最大化';
    btnMax.setAttribute('aria-label', btnMax.title);
  }

  window.box.onWindowMaximized(syncMaximized);
  window.box.windowGetState().then((state) => {
    if (state) syncMaximized(!!state.maximized);
  }).catch(() => {});

  btnMin && btnMin.addEventListener('click', (e) => {
    e.stopPropagation();
    window.box.windowMinimize();
  });
  btnMax && btnMax.addEventListener('click', (e) => {
    e.stopPropagation();
    window.box.windowToggleMaximize();
  });
  btnClose && btnClose.addEventListener('click', (e) => {
    e.stopPropagation();
    window.box.windowClose();
  });

  let dragging = false;
  let startX = 0, startY = 0, originX = 0, originY = 0;

  function endDrag() {
    if (!dragging) return;
    dragging = false;
    document.body.style.cursor = '';
    window.removeEventListener('mousemove', onMove);
    window.removeEventListener('mouseup', endDrag);
    window.removeEventListener('blur', endDrag);
    window.box.windowDragEnd();
  }

  function onMove(e) {
    if (!dragging) return;
    const x = originX + (e.screenX - startX);
    const y = originY + (e.screenY - startY);
    window.box.windowSetPosition(x, y);
  }

  bar.addEventListener('mousedown', async (e) => {
    if (e.button !== 0) return;
    if (e.target.closest('.titlebar-actions')) return;
    try {
      const state = await window.box.windowGetState();
      if (!state) return;
      const work = state.workArea;
      let pos = state.position;
      if (state.maximized) {
        // 从最大化状态直接拖动：先还原，再按鼠标水平位置把窗口放回桌面
        window.box.windowToggleMaximize();
        const half = Math.round(state.size[0] / 2);
        const x = Math.max(work.x, Math.min(e.screenX - half, work.x + work.width - state.size[0]));
        pos = [x, work.y];
        window.box.windowSetPosition(pos[0], pos[1]);
      }
      dragging = true;
      startX = e.screenX;
      startY = e.screenY;
      originX = pos[0];
      originY = pos[1];
      document.body.style.cursor = 'move';
      window.addEventListener('mousemove', onMove);
      window.addEventListener('mouseup', endDrag);
      window.addEventListener('blur', endDrag);
    } catch (err) { /* ignore */ }
  });

  bar.addEventListener('dblclick', (e) => {
    if (e.target.closest('.titlebar-actions')) return;
    endDrag();
    window.box.windowToggleMaximize();
  });

  bar.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    window.box.windowMenu();
  });

  // thickFrame:false 去掉了系统 8px 边框，页面边缘 6px 补回拖拽缩放
  const EDGE = 6;
  const MIN_W = 880;
  const MIN_H = 560;
  const CURSORS = {
    n: 'ns-resize', s: 'ns-resize', e: 'ew-resize', w: 'ew-resize',
    ne: 'nesw-resize', sw: 'nesw-resize', nw: 'nwse-resize', se: 'nwse-resize'
  };
  let resizing = false;
  let resizeDir = null;
  let rs = null;

  function edgeAt(e) {
    if (e.target && e.target.closest && e.target.closest('#titlebar')) return null;
    const x = e.clientX, y = e.clientY;
    const w = window.innerWidth, h = window.innerHeight;
    const l = x <= EDGE, r = x >= w - EDGE, t = y <= EDGE, b = y >= h - EDGE;
    if (t && l) return 'nw';
    if (t && r) return 'ne';
    if (b && l) return 'sw';
    if (b && r) return 'se';
    if (t) return 'n';
    if (b) return 's';
    if (l) return 'w';
    if (r) return 'e';
    return null;
  }

  function endResize() {
    if (!resizing) return;
    resizing = false;
    resizeDir = null;
    rs = null;
    document.body.style.cursor = '';
    window.removeEventListener('mousemove', onResizeMove);
    window.removeEventListener('mouseup', endResize);
    window.removeEventListener('blur', endResize);
  }

  function onResizeMove(e) {
    if (!resizing || !rs) return;
    const dx = e.screenX - rs.startX;
    const dy = e.screenY - rs.startY;
    let { x, y, width, height } = rs;
    if (resizeDir.includes('e')) width = Math.max(MIN_W, rs.width + dx);
    if (resizeDir.includes('s')) height = Math.max(MIN_H, rs.height + dy);
    if (resizeDir.includes('w')) {
      const nw = Math.max(MIN_W, rs.width - dx);
      x = rs.x + (rs.width - nw);
      width = nw;
    }
    if (resizeDir.includes('n')) {
      const nh = Math.max(MIN_H, rs.height - dy);
      y = rs.y + (rs.height - nh);
      height = nh;
    }
    window.box.windowResizeBounds({ x, y, width, height });
  }

  document.addEventListener('mousemove', (e) => {
    if (dragging || resizing) return;
    const dir = edgeAt(e);
    document.body.style.cursor = dir ? CURSORS[dir] : '';
  });

  document.addEventListener('mousedown', async (e) => {
    if (e.button !== 0 || dragging || resizing) return;
    const dir = edgeAt(e);
    if (!dir) return;
    try {
      const state = await window.box.windowGetState();
      if (!state || state.maximized) return;
      resizeDir = dir;
      resizing = true;
      rs = {
        startX: e.screenX, startY: e.screenY,
        x: state.position[0], y: state.position[1],
        width: state.size[0], height: state.size[1]
      };
      document.body.style.cursor = CURSORS[dir];
      window.addEventListener('mousemove', onResizeMove);
      window.addEventListener('mouseup', endResize);
      window.addEventListener('blur', endResize);
    } catch (err) { /* ignore */ }
  });
})();
