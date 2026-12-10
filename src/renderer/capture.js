'use strict';

const $ = (id) => document.getElementById(id);
const sel = $('sel');
const reviewBar = $('review-bar');
const bottomBar = $('bar');
let cfg = null;
let start = null;
let rect = null;
let reviewRect = null;
let dragging = false;
let pointerMoved = false;
let activePointerId = null;
// 双击检测：两次「单击」间隔 <330ms 且落点接近，视为双击直接完成截图
let lastClickAt = 0;
let lastClickX = -1;
let lastClickY = -1;
// 右键取消：按下时只标记并吞掉事件，等右键序列走完再销毁遮罩。
// 若在按下瞬间就 destroy 窗口，右键后续事件会落到下面的桌面程序上。
let rightCancelPending = false;
let rightPointerId = null;
let rightCancelTimer = null;

const clamp = (v, max) => Math.max(0, Math.min(max, v));

// 默认全屏选区 = 工作区（不含任务栏）；遮罩窗口仍覆盖整屏，任务栏那条留在选区外被压暗
function fullRect() {
  const c = cfg || {};
  return {
    x: c.workX || 0,
    y: c.workY || 0,
    w: c.workW || window.innerWidth,
    h: c.workH || window.innerHeight
  };
}

// 把内部选区（w/h 可能为负）规范化为发给主进程的像素矩形
function normRect(r) {
  if (!r) return null;
  const x = r.w < 0 ? r.x + r.w : r.x;
  const y = r.h < 0 ? r.y + r.h : r.y;
  return {
    x, y,
    width: Math.abs(r.w),
    height: Math.abs(r.h),
    viewW: window.innerWidth,
    viewH: window.innerHeight
  };
}

function setMask(r) {
  const W = window.innerWidth, H = window.innerHeight;
  const m = $('mask').children;
  if (!r) {
    m[0].style.cssText = `left:0;top:0;width:${W}px;height:${H}px`;
    m[1].style.cssText = `left:0;top:0;width:0;height:0`;
    m[2].style.cssText = `left:0;top:0;width:0;height:0`;
    m[3].style.cssText = `left:0;top:0;width:0;height:0`;
    return;
  }
  // 兼容 normRect 的 width/height 与内部选区的 w/h 两种字段
  const x = r.x, y = r.y;
  const w = (r.w !== undefined ? r.w : r.width);
  const h = (r.h !== undefined ? r.h : r.height);
  m[0].style.cssText = `left:0;top:0;width:${W}px;height:${y}px`;
  m[1].style.cssText = `left:0;top:${y + h}px;width:${W}px;height:${Math.max(0, H - y - h)}px`;
  m[2].style.cssText = `left:0;top:${y}px;width:${x}px;height:${h}px`;
  m[3].style.cssText = `left:${x + w}px;top:${y}px;width:${Math.max(0, W - x - w)}px;height:${h}px`;
}

function render() {
  if (!rect) {
    sel.style.display = 'none';
    setMask(null);
    return;
  }
  const n = normRect(rect);
  // 选区内显示的是启动瞬间冻结的背景图（#bg），框选期间画面不再变化
  sel.style.display = 'block';
  sel.style.left = n.x + 'px'; sel.style.top = n.y + 'px';
  sel.style.width = n.width + 'px'; sel.style.height = n.height + 'px';
  sel.dataset.size = `${n.width} × ${n.height}`;
  setMask(n);
}

function positionReviewBar(r) {
  const w = reviewBar.offsetWidth || 190;
  const h = reviewBar.offsetHeight || 44;
  const gap = 10;
  // 微信式：工具条贴着选区右下角，不遮挡选区中心内容
  let left = r.x + r.width - w;
  let top = r.y + r.height + gap;
  // 选区贴底时把工具条压到屏幕右下角内侧，仍保持右对齐
  if (top + h > window.innerHeight - 8) top = Math.max(8, window.innerHeight - h - 10);
  left = Math.max(8, Math.min(left, window.innerWidth - w - 8));
  reviewBar.style.left = Math.round(left) + 'px';
  reviewBar.style.top = Math.round(top) + 'px';
}

// 隐藏所有工具条：默认全屏态与拖拽过程中都不显示工具条
function hideBars() {
  reviewRect = null;
  reviewBar.style.display = 'none';
  bottomBar.style.display = 'none';
}

function showReview(r) {
  reviewRect = r;
  bottomBar.style.display = 'none';
  reviewBar.style.display = 'flex';
  positionReviewBar(r);
}

// 直接完成截图（双击 / Enter）：用当前选区，不等工具条确认
function directDone() {
  if (!rect) return;
  const n = normRect(rect);
  if (!n || n.width < 1 || n.height < 1) return;
  reviewRect = null;
  reviewBar.style.display = 'none';
  bottomBar.style.display = 'none';
  window.captureApi.done(n);
}

function confirmCapture() {
  const r = reviewRect || normRect(rect);
  if (!r) return;
  reviewRect = null;
  reviewBar.style.display = 'none';
  bottomBar.style.display = 'none';
  window.captureApi.done(r);
}

// 微信式：启动默认整屏（工作区，不含任务栏）即选区，紫框贴四边，但默认不显示工具条；
// 单击一下才出工具条，拖拽则直接重新框选，双击直接完成。
function selectFullScreen() {
  rect = fullRect();
  hideBars();
  render();
}

window.captureApi.onInit((data) => {
  cfg = data || {};
  // 启动瞬间抓到的静态帧；没有则退回实时桌面（预抓屏异常兜底）
  const bg = $('bg');
  if (bg) bg.style.backgroundImage = cfg.bg ? `url(${cfg.bg})` : '';
  dragging = false;
  pointerMoved = false;
  activePointerId = null;
  start = null;
  lastClickAt = 0;
  selectFullScreen();
  // 隐藏窗口里 rAF 不触发，直接回执初始化完成即可
  window.captureApi.ready();
});
// 主进程 show() 窗口后请求一次可见状态下的重绘：隐藏窗口里 rAF 不触发，
// 直接 ready 只能保证 DOM 更新、不保证画面已提交到屏幕，必须等窗口可见后再画一帧。
window.captureApi.onPaint(() => {
  if (!cfg) { window.captureApi.painted(); return; }
  requestAnimationFrame(() => {
    render();
    requestAnimationFrame(() => window.captureApi.painted());
  });
});
window.captureApi.onReset(() => {
  cfg = null;
  dragging = false;
  pointerMoved = false;
  activePointerId = null;
  start = null;
  rect = null;
  hideBars();
  render();
});

// 禁止浏览器原生图片拖拽：否则左键拖拉会被幽灵图劫持，选区永远只有几个像素
document.addEventListener('dragstart', (e) => e.preventDefault(), true);
window.addEventListener('contextmenu', (e) => {
  e.preventDefault();
  e.stopPropagation();
  // 关键：这里不取消。contextmenu 在 Windows 上通常随右键按下触发，
  // 此刻销毁窗口会让右键抬起/菜单事件落到下面的桌面程序。
});

window.addEventListener('pointerdown', (e) => {
  // 右键取消：任意位置按下即标记（包括工具条上），与 Esc 一样最终取消截图。
  // 但必须等右键事件序列被遮罩吃掉后再销毁窗口，不能在这里直接 cancel。
  if (e.button === 2) {
    e.preventDefault();
    e.stopPropagation();
    if (dragging) {
      dragging = false;
      try { document.body.releasePointerCapture(activePointerId); } catch (_) { /* 忽略 */ }
      activePointerId = null;
    }
    if (rightCancelPending) return;
    rightCancelPending = true;
    rightPointerId = e.pointerId;
    // 捕获右键指针，保证即使移出窗口也能收到 pointerup，再完成取消
    try { document.body.setPointerCapture(e.pointerId); } catch (_) { /* 忽略 */ }
    // 兜底：个别环境不派发右键 pointerup 时也要取消，避免遮罩卡住
    rightCancelTimer = setTimeout(flushRightCancel, 1500);
    return;
  }
  if (e.button !== 0 || !cfg) return;
  if (e.target && e.target.closest && e.target.closest('#bar, #review-bar')) return;
  e.preventDefault();
  // 关键：按下时不清空选区（否则单击会被当成误操作恢复全屏，工具条无从显示）。
  // 只在真正拖拽（pointermove 超过阈值）时才用 start 重建选区。
  hideBars();
  dragging = true;
  pointerMoved = false;
  activePointerId = e.pointerId;
  try { document.body.setPointerCapture(e.pointerId); } catch (_) { /* 某些环境不支持指针捕获 */ }
  start = { x: clamp(e.clientX, window.innerWidth), y: clamp(e.clientY, window.innerHeight) };
});

window.addEventListener('pointermove', (e) => {
  if (!dragging || e.pointerId !== activePointerId) return;
  e.preventDefault();
  const x = clamp(e.clientX, window.innerWidth);
  const y = clamp(e.clientY, window.innerHeight);
  if (Math.abs(x - start.x) >= 3 || Math.abs(y - start.y) >= 3) pointerMoved = true;
  if (!pointerMoved) return;
  rect = { x: start.x, y: start.y, w: x - start.x, h: y - start.y };
  render();
});

function finishSelection(e) {
  if (!dragging || (e && e.pointerId !== activePointerId)) return;
  dragging = false;
  try { document.body.releasePointerCapture(activePointerId); } catch (_) { /* 忽略 */ }
  activePointerId = null;

  if (pointerMoved) {
    // 手动框选：完成即出工具条（手动框选一直有工具条）
    lastClickAt = 0;
    const n = normRect(rect);
    if (!n || n.width < 3 || n.height < 3) { selectFullScreen(); return; }
    showReview(n);
    return;
  }

  // 单击（无有效拖拽）：双击则直接完成，否则显示工具条（基于当前选区）
  const px = e ? e.clientX : start.x;
  const py = e ? e.clientY : start.y;
  const now = Date.now();
  const isDouble = lastClickAt > 0 && (now - lastClickAt) < 330
    && Math.abs(px - lastClickX) < 12 && Math.abs(py - lastClickY) < 12;
  if (isDouble) {
    lastClickAt = 0;
    directDone();
    return;
  }
  lastClickAt = now;
  lastClickX = px;
  lastClickY = py;
  showReview(normRect(rect));
}

// 右键抬起了：这次右键已被遮罩完整接收，下面程序收不到，现在才真正取消
window.addEventListener('pointerup', (e) => {
  if (rightCancelPending && e.button === 2 && e.pointerId === rightPointerId) flushRightCancel();
});
window.addEventListener('pointerup', finishSelection);
window.addEventListener('pointercancel', (e) => {
  if (rightCancelPending && e.pointerId === rightPointerId) { flushRightCancel(); return; }
  if (!dragging) return;
  dragging = false; activePointerId = null; pointerMoved = false; selectFullScreen();
});

function flushRightCancel() {
  if (!rightCancelPending) return;
  rightCancelPending = false;
  if (rightCancelTimer) { clearTimeout(rightCancelTimer); rightCancelTimer = null; }
  if (rightPointerId !== null) {
    try { document.body.releasePointerCapture(rightPointerId); } catch (_) { /* 忽略 */ }
    rightPointerId = null;
  }
  cancel();
}

function cancel() {
  // Esc / 工具条取消时一并清掉右键待处理状态，避免残留定时器再次触发
  rightCancelPending = false;
  if (rightCancelTimer) { clearTimeout(rightCancelTimer); rightCancelTimer = null; }
  rightPointerId = null;
  window.captureApi.cancel();
}

$('btn-cancel').addEventListener('click', cancel);
$('btn-no').addEventListener('click', cancel);
$('btn-ok').addEventListener('click', confirmCapture);
$('btn-redo').addEventListener('click', () => selectFullScreen());
window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') cancel();
  else if (e.key === 'Enter' && !(e.target && e.target.tagName === 'BUTTON')) {
    // Enter 无条件完成：默认全屏态没有工具条也能直接保存当前选区
    e.preventDefault();
    directDone();
  }
});
