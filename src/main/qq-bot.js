'use strict';

// QQ 官方机器人（q.qq.com）推送：把百宝箱的发说说结果主动推送到自己的 QQ 单聊。
// 走官方 OpenAPI + WebSocket 长连接，不需要 QQ 客户端登录、不需要公网 IP。
//
// 关键约束（平台规则，代码无法绕过）：
//   1. 收件人标识是 user_openid（不是 QQ 号）。用户先给机器人发一条单聊消息，
//      我们从 C2C_MESSAGE_CREATE 事件里拿到 openid 并保存，之后才能主动推送。
//   2. 用户必须在 QQ 客户端允许该机器人发送主动消息，否则推送会被平台拒绝（40054013）。
//   3. access_token 有效期 7200 秒，这里提前 5 分钟刷新。
//
// 鉴权：POST https://bots.qq.com/app/getAppAccessToken  {appId, clientSecret}
// 网关：GET https://api.bot.qq.com/gateway  -> {url: wss://...}
// 事件：C2C_MESSAGE_CREATE 的 d.author.user_openid
// 发送：POST /v2/users/{openid}/messages  {msg_type:0, content}  Header: Authorization: QQBot <token>

const TOKEN_URL = 'https://bots.qq.com/app/getAppAccessToken';
const GATEWAY_URL = 'https://api.bot.qq.com/gateway';
const INTENTS = 1 << 25; // GROUP_AND_C2C_EVENT，覆盖 C2C_MESSAGE_CREATE

let cached = { appId: '', secret: '', token: '', expiresAt: 0 };

function log(logger, ...args) {
  if (logger && typeof logger.info === 'function') logger.info('[QQ机器人]', ...args);
}

// AppSecret 只在内存里用于换 token，绝不打印到日志。
async function fetchToken(appId, secret, logger) {
  const now = Date.now();
  if (cached.appId === appId && cached.secret === secret && cached.token && now < cached.expiresAt) {
    return { ok: true, token: cached.token };
  }
  let resp;
  try {
    resp = await fetch(TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ appId: String(appId), clientSecret: String(secret) })
    });
  } catch (e) {
    return { ok: false, error: '无法连接 QQ 开放平台：' + e.message };
  }
  let data = null;
  try { data = await resp.json(); } catch (e) { /* ignore */ }
  if (!resp.ok || !data || !data.access_token) {
    const msg = (data && (data.message || data.error_description)) || ('HTTP ' + resp.status);
    return { ok: false, error: '获取 access_token 失败：' + msg };
  }
  const ttl = Number(data.expires_in) || 7200;
  cached = {
    appId: String(appId),
    secret: String(secret),
    token: data.access_token,
    expiresAt: now + Math.max(60, ttl - 300) * 1000
  };
  log(logger, 'access_token 已刷新，有效期约', ttl, '秒');
  return { ok: true, token: data.access_token };
}

function describeError(code, fallback) {
  const map = {
    40034100: '主动消息超过频控限制，请稍后再试',
    40034105: '无主动消息权限，请在 QQ 机器人设置里开启主动消息',
    40054004: '无好友关系，请先把机器人加为好友并给它发一条消息',
    40054013: '用户拒收消息，请在 QQ 设置里允许该机器人发送主动消息',
    40054016: '机器人已下线，请检查开放平台机器人状态',
    40054007: '消息长度超限',
    40034006: '消息内容违规'
  };
  return map[code] || fallback || ('平台错误 ' + code);
}

// 主动推送一条纯文本单聊消息。openid 必须已通过 handshake 拿到。
async function sendText(opts = {}) {
  const { appId, appSecret, openid, text, logger } = opts;
  if (!appId || !appSecret) return { ok: false, error: '未填写 AppID / AppSecret' };
  if (!openid) return { ok: false, error: '尚未获取 QQ OpenID，请先点「获取我的 QQ」握手' };
  const t = await fetchToken(appId, appSecret, logger);
  if (!t.ok) return t;
  let resp;
  try {
    resp = await fetch(`https://api.bot.qq.com/v2/users/${encodeURIComponent(openid)}/messages`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `QQBot ${t.token}`
      },
      body: JSON.stringify({ msg_type: 0, content: String(text || '').slice(0, 1000) })
    });
  } catch (e) {
    return { ok: false, error: '发送消息失败：' + e.message };
  }
  let data = null;
  try { data = await resp.json(); } catch (e) { /* ignore */ }
  if (!resp.ok || (data && data.code)) {
    const code = data && data.code;
    return { ok: false, error: describeError(code, (data && data.message) || ('HTTP ' + resp.status)), code };
  }
  return { ok: true, id: data && data.id };
}

// 握手：监听 WebSocket，等用户给机器人发一条单聊消息，拿到 user_openid。
// onProgress(text) 用于把状态回显到界面；cancel() 可提前中止。
async function handshake(opts = {}) {
  const { appId, appSecret, timeoutMs = 180000, onProgress = () => {}, logger } = opts;
  const state = { canceled: false, ws: null, timer: null, heartbeat: null };
  const cancel = () => {
    state.canceled = true;
    if (state.timer) clearTimeout(state.timer);
    if (state.heartbeat) clearInterval(state.heartbeat);
    try { if (state.ws) state.ws.close(); } catch (e) { /* ignore */ }
  };

  const t = await fetchToken(appId, appSecret, logger);
  if (!t.ok) return { ok: false, error: t.error, cancel };

  let gw;
  try {
    const r = await fetch(GATEWAY_URL, { headers: { Authorization: `QQBot ${t.token}` } });
    let d = null;
    try { d = await r.json(); } catch (e) { /* ignore */ }
    if (!r.ok || !d || !d.url) throw new Error((d && d.message) || ('HTTP ' + r.status));
    gw = d;
  } catch (e) {
    return { ok: false, error: '获取 WebSocket 网关失败：' + e.message, cancel };
  }

  return new Promise((resolve) => {
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (state.timer) clearTimeout(state.timer);
      if (state.heartbeat) clearInterval(state.heartbeat);
      try { if (state.ws) state.ws.close(); } catch (e) { /* ignore */ }
      resolve({ ...result, cancel });
    };
    state.timer = setTimeout(() => {
      finish({ ok: false, error: '等待超时：请在 QQ 里给机器人发一条消息（3 分钟内）' });
    }, timeoutMs);

    let ws;
    try {
      ws = new WebSocket(gw.url);
      state.ws = ws;
    } catch (e) {
      finish({ ok: false, error: '连接网关失败：' + e.message });
      return;
    }

    ws.onopen = () => {
      onProgress('已连接 QQ 网关，正在鉴权…');
      ws.send(JSON.stringify({
        op: 2,
        d: {
          token: `QQBot ${t.token}`,
          intents: INTENTS,
          shard: [0, 1],
          properties: { $os: 'windows', $browser: 'buting-box', $device: 'buting-box' }
        }
      }));
    };

    ws.onmessage = (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch (e) { return; }
      if (msg.op === 10) {
        const interval = (msg.d && msg.d.heartbeat_interval) || 45000;
        state.heartbeat = setInterval(() => {
          if (ws.readyState === 1) ws.send(JSON.stringify({ op: 1, d: null }));
        }, Math.max(10000, interval - 5000));
        onProgress('鉴权中，请现在在 QQ 里给机器人发一条任意消息…');
        return;
      }
      if (msg.op === 0 && msg.t === 'C2C_MESSAGE_CREATE') {
        const openid = msg.d && msg.d.author && msg.d.author.user_openid;
        if (openid) {
          onProgress('已获取你的 QQ OpenID');
          finish({ ok: true, openid, eventId: msg.id });
        }
        return;
      }
      if (msg.op === 9) {
        finish({ ok: false, error: '鉴权失败：请检查 AppID / AppSecret 是否正确、机器人是否已开通单聊' });
      }
    };

    ws.onerror = () => {
      // 具体原因通常随后由 onclose 给出；不要在这里直接结束，避免误报。
      onProgress('网关连接异常，正在重试判断…');
    };

    ws.onclose = (ev) => {
      if (settled || state.canceled) return;
      finish({ ok: false, error: `网关连接断开（${ev && ev.code ? ev.code : '未知'}），请稍后重试` });
    };
  });
}

module.exports = { sendText, handshake, fetchToken };
