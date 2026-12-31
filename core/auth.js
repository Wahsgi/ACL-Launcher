'use strict';
/* 三种登录：正版（Microsoft）、离线、第三方（LittleSkin / authlib-injector） */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const LS_API = 'https://littleskin.cn/api/yggdrasil';
const MS_AUTHORITY = 'https://login.microsoftonline.com/consumers/oauth2/v2.0';
// 公共客户端 ID：微软已停用老的 00000000-402b... （会报 AADSTS700016）
// 这里用开源的 PrismLauncher 公开注册的那个，可随时在设置里换成自己的 Azure 应用
const DEFAULT_MS_CLIENT = 'c36a9fb6-4f2a-41ff-90bd-ae7cc92031eb';

/** 把微软/Xbox 的一串错误码翻译成人话 */
function msErrorText(err) {
  const m = String((err && (err.message || err)) || '');
  const code = String((err && err.code) || '');
  if (/AADSTS700016/i.test(m)) return '微软不认这个客户端 ID（AADSTS700016），换一个有效的 Azure 应用 ID';
  if (/AADSTS7000215|invalid_client/i.test(m)) return '客户端 ID 或密钥不对（invalid_client）';
  if (/AADSTS50020|AADSTS50034/i.test(m)) return '这个微软账号不存在或未在该目录注册';
  if (/2148916233/.test(m)) return '这个微软账号还没有 Xbox 档案，先打开 xbox.com 登录一次创建档案再来';
  if (/2148916238/.test(m)) return '未成年账号需要家长在 Microsoft 家庭组里同意';
  if (/2148916235/.test(m)) return '这个账号所在地区不支持 Xbox Live';
  if (/2148916227/.test(m)) return '这个账号被 Xbox Live 封禁了';
  if (/401|404/.test(m) && /profile/i.test(m)) return '这个账号没有 Minecraft Java 版（未购买或未迁移）';
  if (code === 'NO_JAVA') return '这个微软账号还没买 Minecraft Java 版，或者 Game Pass 已经到期';
  if (/expired_token|code_expired|bad_verification_code/i.test(m)) return '登录代码过期了，重新点一次登录';
  if (/authorization_declined/i.test(m)) return '你在浏览器里点了拒绝授权';
  if (code === 'authorization_pending') return '还没在浏览器里完成授权';
  return m || '微软登录失败';
}

function uuidFromName(name) {
  const h = crypto.createHash('md5').update('OfflinePlayer:' + name).digest();
  h[6] = (h[6] & 0x0f) | 0x30;
  h[8] = (h[8] & 0x3f) | 0x80;
  const s = h.toString('hex');
  return s.slice(0, 8) + '-' + s.slice(8, 12) + '-' + s.slice(12, 16) + '-' + s.slice(16, 20) + '-' + s.slice(20);
}

function offline(name) {
  const n = String(name || '').trim();
  if (!/^[A-Za-z0-9_]{3,16}$/.test(n)) throw new Error('昵称要 3–16 位字母、数字或下划线');
  return {
    type: 'offline',
    name: n,
    uuid: uuidFromName(n),
    accessToken: '0',
    userType: 'legacy'
  };
}

/* ---------------- Microsoft ---------------- */

async function postForm(url, form) {
  const body = new URLSearchParams(form).toString();
  const r = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body
  });
  const txt = await r.text();
  let json = null;
  try { json = JSON.parse(txt); } catch { json = { raw: txt }; }
  if (!r.ok) {
    const e = new Error(json.error_description || json.error || ('HTTP ' + r.status));
    e.code = json.error;
    e.status = r.status;
    throw e;
  }
  return json;
}

async function postJson(url, obj, headers) {
  const r = await fetch(url, {
    method: 'POST',
    headers: Object.assign({ 'Content-Type': 'application/json', Accept: 'application/json' }, headers || {}),
    body: JSON.stringify(obj)
  });
  const txt = await r.text();
  let json = null;
  try { json = JSON.parse(txt); } catch { json = { raw: txt }; }
  if (!r.ok) {
    const e = new Error(json.errorMessage || json.error_description || json.error || ('HTTP ' + r.status));
    e.body = json;
    e.status = r.status;
    throw e;
  }
  return json;
}

async function msStartDevice(clientId) {
  const cid = clientId || DEFAULT_MS_CLIENT;
  const r = await postForm(MS_AUTHORITY + '/devicecode', {
    client_id: cid,
    scope: 'XboxLive.signin offline_access'
  });
  return {
    deviceCode: r.device_code,
    userCode: r.user_code,
    verifyUri: r.verification_uri,
    expiresIn: r.expires_in,
    interval: r.interval || 5,
    clientId: cid
  };
}

async function msPollToken(clientId, deviceCode) {
  const r = await fetch(MS_AUTHORITY + '/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: clientId || DEFAULT_MS_CLIENT,
      grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
      device_code: deviceCode
    }).toString()
  });
  const json = await r.json();
  if (json.error === 'authorization_pending') return { pending: true };
  if (json.error === 'slow_down') return { pending: true, slow: true };
  if (json.error) {
    const e = new Error(json.error_description || json.error);
    e.code = json.error;
    throw e;
  }
  return { pending: false, token: json };
}

async function msRefresh(clientId, refreshToken) {
  return postForm(MS_AUTHORITY + '/token', {
    client_id: clientId || DEFAULT_MS_CLIENT,
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
    scope: 'XboxLive.signin offline_access'
  });
}

/** 微软 token → Xbox → XSTS → Minecraft 档案 */
async function msToMinecraft(msAccessToken) {
  const xbl = await postJson('https://user.auth.xboxlive.com/user/authenticate', {
    Properties: { AuthMethod: 'RPS', SiteName: 'user.auth.xboxlive.com', RpsTicket: 'd=' + msAccessToken },
    RelyingParty: 'http://auth.xboxlive.com',
    TokenType: 'JWT'
  });
  const xsts = await postJson('https://xsts.auth.xboxlive.com/xsts/authorize', {
    Properties: { SandboxId: 'RETAIL', UserTokens: [xbl.Token] },
    RelyingParty: 'rp://api.minecraftservices.com/',
    TokenType: 'JWT'
  });
  const uhs = xsts.DisplayClaims.xui[0].uhs;
  const mc = await postJson('https://api.minecraftservices.com/authentication/login_with_xbox', {
    identityToken: 'XBL3.0 x=' + uhs + ';' + xsts.Token
  });
  const prof = await fetch('https://api.minecraftservices.com/minecraft/profile', {
    headers: { Authorization: 'Bearer ' + mc.access_token }
  });
  if (!prof.ok) {
    const noJava = prof.status === 404 || prof.status === 401;
    const e = new Error(noJava
      ? '这个微软账号没有 Minecraft Java 版（没买过，或者 Game Pass 到期了）'
      : '读游戏档案失败（HTTP ' + prof.status + '）');
    e.code = noJava ? 'NO_JAVA' : 'NO_PROFILE';
    e.httpStatus = prof.status;
    throw e;
  }
  const p = await prof.json();
  // 查一下游戏许可：没买东西的账号能拿到档案，但进不看正版服
  let owns = true;
  try {
    const ent = await fetch('https://api.minecraftservices.com/entitlements/mcstore', {
      headers: { Authorization: 'Bearer ' + mc.access_token }
    });
    if (ent.ok) {
      const ej = await ent.json();
      owns = !!(ej.items && ej.items.length);
    }
  } catch {}
  return {
    accessToken: mc.access_token,
    uuid: p.id,
    name: p.name,
    owns,
    skins: p.skins || []
  };
}

/* ---------------- LittleSkin (Yggdrasil) ---------------- */

function lsBase(apiRoot) {
  return String(apiRoot || LS_API).replace(/\/+$/, '');
}

async function lsLogin(apiRoot, username, password) {
  const base = lsBase(apiRoot);
  const r = await postJson(base + '/authserver/authenticate', {
    username,
    password,
    agent: { name: 'Minecraft', version: 1 },
    requestUser: false
  });
  return {
    accessToken: r.accessToken,
    clientToken: r.clientToken,
    profiles: (r.availableProfiles || []).map(p => ({ id: p.id, name: p.name })),
    selected: r.selectedProfile ? { id: r.selectedProfile.id, name: r.selectedProfile.name } : null
  };
}

async function lsRefresh(apiRoot, accessToken, clientToken) {
  const base = lsBase(apiRoot);
  return postJson(base + '/authserver/refresh', { accessToken, clientToken });
}

async function lsValidate(apiRoot, accessToken, clientToken) {
  const base = lsBase(apiRoot);
  const r = await fetch(base + '/authserver/validate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ accessToken, clientToken })
  });
  return r.ok;
}

/** 上传 / 切换皮肤：file 为 PNG 的 base64 或本地路径 */
async function lsUploadSkin(apiRoot, accessToken, uuid, pngPath, model) {
  const base = lsBase(apiRoot);
  const buf = fs.readFileSync(pngPath);
  const fd = new FormData();
  fd.append('model', model === 'slim' ? 'slim' : '');
  fd.append('file', new Blob([buf], { type: 'image/png' }), 'skin.png');
  const r = await fetch(base + '/api/user/profile/' + uuid + '/skin', {
    method: 'PUT',
    headers: { Authorization: 'Bearer ' + accessToken },
    body: fd
  });
  const txt = await r.text();
  if (!r.ok) throw new Error('皮肤上传失败：' + txt.slice(0, 200));
  return true;
}

/** 取角色当前皮肤（材质地址 + 模型） */
async function lsProfileSkin(apiRoot, uuid) {
  const base = lsBase(apiRoot);
  try {
    const r = await fetch(base + '/sessionserver/session/minecraft/profile/' + uuid);
    if (!r.ok) return null;
    const j = await r.json();
    const tex = (j.properties || []).find(p => p.name === 'textures');
    if (!tex) return null;
    const data = JSON.parse(Buffer.from(tex.value, 'base64').toString('utf8'));
    const skin = data.textures && data.textures.SKIN;
    if (!skin) return null;
    return { url: skin.url, model: skin.metadata && skin.metadata.model ? skin.metadata.model : 'classic' };
  } catch {
    return null;
  }
}

module.exports = {
  uuidFromName, offline,
  msStartDevice, msPollToken, msRefresh, msToMinecraft, msErrorText,
  lsLogin, lsRefresh, lsValidate, lsUploadSkin, lsProfileSkin,
  LS_API, DEFAULT_MS_CLIENT
};