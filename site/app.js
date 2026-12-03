'use strict';

(function () {
  const cfg = window.BOX_CONFIG || { owner: 'chenhanzxc', repo: 'buting-box' };
  const base = `https://api.github.com/repos/${cfg.owner}/${cfg.repo}`;
  const releasePage = `https://github.com/${cfg.owner}/${cfg.repo}/releases`;
  const configured = !cfg.owner.startsWith('YOUR_');

  $('repo-link').href = `https://github.com/${cfg.owner}/${cfg.repo}`;
  $('release-btn').href = releasePage;
  $('release-btn').textContent = configured ? '查看全部版本' : 'GitHub Releases';

  function $(id) { return document.getElementById(id); }

  function setDownload(href, label) {
    const btn = $('download-btn');
    btn.href = href;
    btn.textContent = label;
  }

  function renderReleases(list) {
    const box = $('release-list');
    if (!list.length) {
      box.innerHTML = '<p class="muted">还没有发布版本。打一个 v* 标签并推送即可自动生成安装包和版本记录。</p>';
      return;
    }
    box.innerHTML = '';
    list.forEach((r) => {
      const asset = (r.assets || []).find((a) => /\.exe$/i.test(a.name));
      const el = document.createElement('div');
      el.className = 'release';
      const date = r.published_at ? new Date(r.published_at).toLocaleDateString('zh-CN') : '';
      el.innerHTML = `
        <div class="release-head">
          <span class="release-tag">${r.tag_name || '未命名版本'}</span>
          <span class="release-date">${date}</span>
        </div>
        <p class="release-body">${(r.body || '暂无更新说明').replace(/</g, '&lt;')}</p>
        ${asset ? `<a href="${asset.browser_download_url}" target="_blank" rel="noopener">下载 ${asset.name} →</a>` : ''}
      `;
      box.appendChild(el);
    });
  }

  async function fetchJSON(url) {
    const res = await fetch(url, { headers: { Accept: 'application/vnd.github+json' } });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    return res.json();
  }

  async function init() {
    if (!configured) {
      $('download-meta').textContent = '请先在 site/config.js 和 src/main/config.js 中填写 GitHub 用户名。';
      setDownload(releasePage, '前往 GitHub Releases');
      renderReleases([]);
      return;
    }
    try {
      const latest = await fetchJSON(`${base}/releases/latest`);
      const asset = (latest.assets || []).find((a) => /\.exe$/i.test(a.name));
      setDownload(asset ? asset.browser_download_url : releasePage, '下载 Windows 安装包');
      $('download-meta').textContent = asset
        ? `最新版本 ${latest.tag_name || ''} · ${(asset.size / 1024 / 1024).toFixed(1)} MB`
        : `最新版本 ${latest.tag_name || ''}`;
      const releases = await fetchJSON(`${base}/releases?per_page=5`);
      renderReleases(releases);
    } catch (e) {
      $('download-meta').textContent = '暂时读不到版本信息，可前往 GitHub Releases 下载。';
      setDownload(releasePage, '前往 GitHub Releases');
      renderReleases([]);
    }
  }

  init();
})();
