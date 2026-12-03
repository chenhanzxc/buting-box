'use strict';

const $ = (id) => document.getElementById(id);
const shot = $('shot');
const clearShot = $('shot-clear');
const clearWrap = $('clear-wrap');
const sel = $('sel');
let cfg = null;
let start = null;
let rect = null;
let dragging = false;
let activePointerId = null;

const clamp = (v, max) => Math.max(0, Math.min(max, v));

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
  m[0].style.cssText = `left:0;top:0;width:${W}px;height:${r.y}px`;
  m[1].style.cssText = `left:0;top:${r.y + r.h}px;width:${W}px;height:${Math.max(0, H - r.y - r.h)}px`;
  m[2].style.cssText = `left:0;top:${r.y}px;width:${r.x}px;height:${r.h}px`;
  m[3].style.cssText = `left:${r.x + r.w}px;top:${r.y}px;width:${Math.max(0, W - r.x - r.w)}px;height:${r.h}px`;
}

function render() {
  if (!rect) {
    sel.style.display = 'none';
    clearWrap.style.display = 'none';
    setMask(null);
    return;
  }
  const x = rect.w < 0 ? rect.x + rect.w : rect.x;
  const y = rect.h < 0 ? rect.y + rect.h : rect.y;
  const w = Math.abs(rect.w), h = Math.abs(rect.h);
  // 只在选区里显示清晰原图，其余区域保持朦胧模糊
  const W = window.innerWidth, H = window.innerHeight;
  clearWrap.style.display = 'block';
  clearWrap.style.left = x + 'px'; clearWrap.style.top = y + 'px';
  clearWrap.style.width = w + 'px'; clearWrap.style.height = h + 'px';
  clearShot.style.left = -x + 'px'; clearShot.style.top = -y + 'px';
  clearShot.style.width = W + 'px'; clearShot.style.height = H + 'px';
  sel.style.display = 'block';
  sel.style.left = x + 'px'; sel.style.top = y + 'px';
  sel.style.width = w + 'px'; sel.style.height = h + 'px';
  sel.dataset.size = `${w} × ${h}`;
  setMask({ x, y, w, h });
}

window.captureApi.onInit((data) => {
  cfg = data;
  shot.src = data.dataUrl;
  clearShot.src = data.dataUrl;
});

// 禁止浏览器原生图片拖拽：否则左键拖拉会被幽灵图劫持，选区永远只有几个像素
document.addEventListener('dragstart', (e) => e.preventDefault(), true);
window.addEventListener('contextmenu', (e) => e.preventDefault());

window.addEventListener('pointerdown', (e) => {
  if (e.button !== 0 || !cfg) return;
  if (e.target && e.target.closest && e.target.closest('#bar')) return;
  e.preventDefault();
  dragging = true;
  activePointerId = e.pointerId;
  try { document.body.setPointerCapture(e.pointerId); } catch (_) { /* 某些环境不支持指针捕获 */ }
  const x = clamp(e.clientX, window.innerWidth);
  const y = clamp(e.clientY, window.innerHeight);
  start = { x, y };
  rect = { x, y, w: 0, h: 0 };
  render();
});

window.addEventListener('pointermove', (e) => {
  if (!dragging || e.pointerId !== activePointerId) return;
  e.preventDefault();
  rect.w = clamp(e.clientX, window.innerWidth) - start.x;
  rect.h = clamp(e.clientY, window.innerHeight) - start.y;
  render();
});

function finishSelection(e) {
  if (!dragging || (e && e.pointerId !== activePointerId)) return;
  dragging = false;
  try { document.body.releasePointerCapture(activePointerId); } catch (_) { /* 忽略 */ }
  activePointerId = null;
  if (!rect) return;
  const x = rect.w < 0 ? rect.x + rect.w : rect.x;
  const y = rect.h < 0 ? rect.y + rect.h : rect.y;
  const w = Math.abs(rect.w), h = Math.abs(rect.h);
  // 太小视为误操作，保留遮罩让用户重新框选
  if (w < 3 || h < 3) { rect = null; render(); return; }
  window.captureApi.done({
    x, y, width: w, height: h,
    viewW: window.innerWidth, viewH: window.innerHeight
  });
}

// 普通截图工具模式：拖拽框选，松开左键即完成截图（无需点确定，也不用右键）
window.addEventListener('pointerup', finishSelection);
window.addEventListener('pointercancel', () => {
  if (!dragging) return;
  dragging = false; activePointerId = null; rect = null; render();
});

function cancel() { window.captureApi.cancel(); }

$('btn-cancel').addEventListener('click', cancel);
window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') cancel();
});
