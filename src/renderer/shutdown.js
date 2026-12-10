'use strict';

// 定时发说说成功后的关机倒计时窗口：无人操作自动关机，只有点「不关机」才取消。
// 倒计时由主进程发 tick 驱动，渲染层只负责显示；真正的关机也在主进程执行，
// 这样即使本窗口被关闭/失焦，关机流程也不会被影响。
(function () {
  var countEl = document.getElementById('count');
  var cancelBtn = document.getElementById('cancel');
  var sourceEl = document.getElementById('source');
  var canceledEl = document.getElementById('canceled');
  var hint = document.querySelector('.hint');

  var api = window.box || {};

  if (api.onTheme) api.onTheme(function (theme) {
    document.documentElement.dataset.theme = theme === 'dark' ? 'dark' : 'light';
  });
  if (api.getTheme) api.getTheme().then(function (t) {
    document.documentElement.dataset.theme = t === 'dark' ? 'dark' : 'light';
  }).catch(function () {});

  if (api.onShutdownTick) {
    api.onShutdownTick(function (data) {
      if (!data) return;
      if (data.source) sourceEl.textContent = '来源：' + data.source;
      var left = Math.max(0, Number(data.left) || 0);
      countEl.textContent = String(left);
    });
  }

  if (api.onShutdownCanceled) {
    api.onShutdownCanceled(function () {
      countEl.style.display = 'none';
      hint.style.display = 'none';
      if (cancelBtn) cancelBtn.style.display = 'none';
      canceledEl.style.display = 'block';
    });
  }

  if (cancelBtn) cancelBtn.addEventListener('click', function () {
    cancelBtn.disabled = true;
    if (api.cancelShutdown) api.cancelShutdown();
  });
})();
