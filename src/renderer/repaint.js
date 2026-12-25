// 窗口 hide 很久再 show 时，Chromium（GPU 全禁 + 软件合成）可能停在空白合成帧。
// 主进程只发 invalidate 不一定能唤醒 Blink 出帧；这里由渲染进程真实改一次样式，
// 强制触发 layout + paint，并在完成后回执主进程（主进程据此判断是否需要更重的兜底）。
(function () {
  if (!window.box || typeof window.box.onRepaint !== 'function') return;

  let busy = false;
  window.box.onRepaint(() => {
    if (busy) return;
    busy = true;
    const root = document.documentElement;
    let done = false;

    const finish = () => {
      if (done) return;
      done = true;
      if (root) root.style.opacity = '';
      busy = false;
      try {
        if (typeof window.box.repainted === 'function') window.box.repainted();
      } catch (e) { /* ignore */ }
    };

    if (root) {
      // 0.99 肉眼不可见，但足以让样式系统判定整页需要重绘
      root.style.opacity = '0.99';
      // 读一次布局，确保样式变更立即生效而不是被合并优化掉
      void root.offsetHeight;
    }
    requestAnimationFrame(() => requestAnimationFrame(finish));
    // rAF 被节流时也要恢复样式并回执，避免页面停在 0.99 或误触发重载
    setTimeout(finish, 150);
  });
})();
