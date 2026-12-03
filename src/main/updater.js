'use strict';

const https = require('https');
const config = require('./config');
const logger = require('./logger');

function getJSON(url, redirects = 0) {
  return new Promise((resolve, reject) => {
    if (redirects > 4) return reject(new Error('重定向次数过多'));
    const req = https.get(
      url,
      {
        headers: {
          'User-Agent': 'buting-box-updater',
          Accept: 'application/vnd.github+json'
        }
      },
      (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          res.resume();
          return getJSON(res.headers.location, redirects + 1).then(resolve, reject);
        }
        if (res.statusCode !== 200) {
          res.resume();
          return reject(new Error(`HTTP ${res.statusCode}`));
        }
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => { body += chunk; });
        res.on('end', () => {
          try {
            resolve(JSON.parse(body));
          } catch (e) {
            reject(new Error('响应不是合法 JSON'));
          }
        });
      }
    );
    req.on('error', reject);
    req.setTimeout(10000, () => req.destroy(new Error('请求超时')));
  });
}

function compare(a, b) {
  const pa = String(a || '').replace(/^v/, '').split('.').map((n) => parseInt(n, 10) || 0);
  const pb = String(b || '').replace(/^v/, '').split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] || 0;
    const y = pb[i] || 0;
    if (x !== y) return x > y ? 1 : -1;
  }
  return 0;
}

async function check(currentVersion = config.version) {
  const { owner, name } = config.repo;
  if (!owner || owner.startsWith('YOUR_')) {
    return { ok: false, reason: '尚未配置 GitHub 仓库：请在 src/main/config.js 中填写 owner。' };
  }
  try {
    const release = await getJSON(`https://api.github.com/repos/${owner}/${name}/releases/latest`);
    const latest = String(release.tag_name || '').replace(/^v/, '');
    const asset = (release.assets || []).find((a) => /\.exe$/i.test(a.name));
    return {
      ok: true,
      current: currentVersion,
      latest,
      hasUpdate: compare(latest, currentVersion) > 0,
      page: release.html_url,
      download: asset ? asset.browser_download_url : release.html_url,
      notes: release.body || ''
    };
  } catch (e) {
    logger.warn('检查更新失败', e.message);
    return { ok: false, reason: e.message };
  }
}

module.exports = { check };
