'use strict';
/**
 * 触控方案（Touch Layout）
 * - 方案存 userData/touch-profiles.json
 * - 应用到某个游戏版本：写 <版本>/acl-touch/profile.json + 改 options.txt 按键绑定
 * 设计思路对齐 FCL：左侧方案列表、右侧画布拖拽、按钮 = 动作 + 绑定
 */
const fs = require('fs');
const path = require('path');

const PROFILE_FILE = 'touch-profiles.json';

function profilesPath(dataDir) {
  return path.join(dataDir, PROFILE_FILE);
}

function load(dataDir) {
  try {
    const j = JSON.parse(fs.readFileSync(profilesPath(dataDir), 'utf8'));
    const profiles = Array.isArray(j.profiles) ? j.profiles : [];
    return { profiles, activeId: j.activeId || (profiles[0] ? profiles[0].id : null) };
  } catch (e) {
    return { profiles: [], activeId: null };
  }
}

function save(dataDir, data) {
  const profiles = Array.isArray(data && data.profiles) ? data.profiles : [];
  const out = { profiles, activeId: (data && data.activeId) || (profiles[0] ? profiles[0].id : null) };
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(profilesPath(dataDir), JSON.stringify(out, null, 2), 'utf8');
  return out;
}

function newId(prefix) {
  return String(prefix || 'p') + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
}

/* ---------- 按键 ---------- */
const KEY_ALIAS = {
  space: 'key.keyboard.space',
  shift: 'key.keyboard.left.shift',
  ctrl: 'key.keyboard.left.control',
  alt: 'key.keyboard.left.alt',
  esc: 'key.keyboard.escape',
  escape: 'key.keyboard.escape',
  enter: 'key.keyboard.enter',
  tab: 'key.keyboard.tab',
  backspace: 'key.keyboard.backspace',
  up: 'key.keyboard.up',
  down: 'key.keyboard.down',
  left: 'key.keyboard.left',
  right: 'key.keyboard.right',
  '/': 'key.keyboard.slash'
};

function toKeyCode(k) {
  if (!k) return '';
  let s = String(k).trim();
  if (!s) return '';
  if (/^key\.keyboard\./i.test(s)) return s.toLowerCase();
  if (/^key\.mouse\./i.test(s)) return s.toLowerCase();
  // 直接写 mouse.left / mouse.right / mouse.middle
  if (/^mouse\./i.test(s)) return 'key.' + s.toLowerCase();
  const lk = s.toLowerCase();
  if (KEY_ALIAS[lk]) return KEY_ALIAS[lk];
  if (/^[a-z0-9]$/.test(lk)) return 'key.keyboard.' + lk;
  if (/^f([1-9]|1[0-2])$/.test(lk)) return 'key.keyboard.' + lk;
  return 'key.keyboard.' + lk;
}

/* 鼠标类动作：没绑键盘键时，默认还是鼠标本身 */
const MOUSE_DEFAULT = {
  attack: 'key.mouse.left',
  use: 'key.mouse.right',
  pickItem: 'key.mouse.middle'
};

/* 动作 -> minecraft options.txt 里的绑定行 */
const ACTION_OPTION = {
  forward: 'key_key.forward',
  back: 'key_key.back',
  left: 'key_key.left',
  right: 'key_key.right',
  jump: 'key_key.jump',
  sneak: 'key_key.sneak',
  sprint: 'key_key.sprint',
  attack: 'key_key.attack',
  use: 'key_key.use',
  inventory: 'key_key.inventory',
  drop: 'key_key.drop',
  chat: 'key_key.chat',
  command: 'key_key.command',
  playerlist: 'key_key.playerlist',
  pickItem: 'key_key.pickItem',
  swapOffhand: 'key_key.swapOffhand',
  perspective: 'key_key.togglePerspective'
};

/* options.txt 读写：只在需要时改对应行，其他行原样保留 */
function readOptions(file) {
  try {
    const raw = fs.readFileSync(file, 'utf8');
    if (!raw) return { lines: [], eol: '\r\n', exists: true };
    const eol = raw.indexOf('\r\n') >= 0 ? '\r\n' : '\n';
    const lines = raw.split(/\r?\n/);
    // 去掉尾部空行，避免追加新键时中间多出空行
    while (lines.length && lines[lines.length - 1] === '') lines.pop();
    return { lines, eol, exists: true };
  } catch (e) {
    return { lines: [], eol: '\r\n', exists: false };
  }
}

function applyBindings(optionsFile, buttons) {
  const info = readOptions(optionsFile);
  const lines = info.lines;
  const changed = [];
  const skipped = [];
  const wanted = new Map();
  (buttons || []).forEach((b) => {
    if (!b || !b.action) return;
    const opt = ACTION_OPTION[b.action];
    if (!opt) return;
    // 没填键：攻击/使用/中键这些退回鼠标本身（key.mouse.left 这种也认）
    const code = toKeyCode(b.key) || MOUSE_DEFAULT[b.action] || '';
    if (!code) { skipped.push(b.label || b.action); return; }
    wanted.set(opt, code);
  });
  if (!wanted.size) return { changed, skipped, existed: info.exists, verified: false, unverified: [] };

  wanted.forEach((code, opt) => {
    const idx = lines.findIndex((l) => l.startsWith(opt + ':'));
    const next = opt + ':' + code;
    if (idx >= 0) {
      if (lines[idx] !== next) {
        changed.push({ key: opt, from: lines[idx].split(':').slice(1).join(':'), to: code });
        lines[idx] = next;
      }
    } else {
      lines.push(next);
      changed.push({ key: opt, from: '', to: code });
    }
  });
  try {
    fs.mkdirSync(path.dirname(optionsFile), { recursive: true });
    fs.writeFileSync(optionsFile, lines.join(info.eol) + info.eol, 'utf8');
  } catch (e) {
    return { changed, skipped, existed: info.exists, error: String(e.message || e), verified: false, unverified: [] };
  }
  // 写完立刻读回来核对，避免"提示成功其实没写进去"
  const back = readOptions(optionsFile);
  const unverified = [];
  wanted.forEach((code, opt) => {
    if (!back.lines.some((l) => l === opt + ':' + code)) unverified.push(opt);
  });
  return { changed, skipped, existed: info.exists, verified: unverified.length === 0, unverified };
}

/**
 * 应用方案到版本
 * @param {string} gameDir  .minecraft 根
 * @param {{version:string, profile:object}} opt
 */
function apply(gameDir, opt) {
  const version = String((opt && opt.version) || '').trim();
  const profile = (opt && opt.profile) || null;
  if (!version) return { ok: false, error: '请先选择一个游戏版本' };
  if (!profile || !Array.isArray(profile.buttons)) return { ok: false, error: '方案是空的' };

  const vdir = path.join(gameDir, 'versions', version);
  if (!fs.existsSync(vdir)) return { ok: false, error: '这个版本不存在：' + version };

  const outDir = path.join(vdir, 'acl-touch');
  fs.mkdirSync(outDir, { recursive: true });
  const payload = {
    schema: 1,
    id: profile.id || newId('p'),
    name: profile.name || '未命名方案',
    version,
    updated: new Date().toISOString(),
    buttons: profile.buttons.map((b) => ({
      id: b.id,
      label: b.label || '',
      action: b.action || '',
      type: b.type || 'tap',
      key: toKeyCode(b.key),
      x: Number(b.x) || 0,
      y: Number(b.y) || 0,
      w: Number(b.w) || 9,
      h: Number(b.h) || 9,
      opacity: Number(b.opacity) || 0.65,
      sens: Number(b.sens) || 1,
      shape: b.shape || 'round'
    }))
  };
  fs.writeFileSync(path.join(outDir, 'profile.json'), JSON.stringify(payload, null, 2), 'utf8');

  // 第一次改这个版本的按键前，留一份原版 options.txt，随时能换回去
  const optFile = path.join(vdir, 'options.txt');
  const bakFile = optFile + '.acl-bak';
  let backedUp = false;
  if (fs.existsSync(optFile) && !fs.existsSync(bakFile)) {
    try { fs.copyFileSync(optFile, bakFile); backedUp = true; } catch (e) {}
  }

  const bind = applyBindings(optFile, profile.buttons);
  return {
    ok: true,
    version,
    gameDir,
    file: optFile,
    profilePath: path.join(outDir, 'profile.json'),
    backupPath: backedUp ? bakFile : (fs.existsSync(bakFile) ? bakFile : ''),
    changed: bind.changed || [],
    changedCount: (bind.changed || []).length,
    skipped: bind.skipped || [],
    optionsExists: !!bind.existed,
    verified: !!bind.verified,
    unverified: bind.unverified || []
  };
}

module.exports = { load, save, apply, newId, toKeyCode, ACTION_OPTION };
