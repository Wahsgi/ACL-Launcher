'use strict';
/*
 * 存档管理：列存档、备份（整目录复制到 backups\saves\<世界>\<时间戳>）、还原、删备份。
 * 不用 zip，直接复制文件夹——MC 存档本来就是文件夹，复制最稳、可随时打开看。
 */
const fs = require('fs');
const path = require('path');

function savesDir(gameDir) { return path.join(gameDir, 'saves'); }
function backupRoot(gameDir) { return path.join(gameDir, 'backups', 'saves'); }
function keepRoot(gameDir) { return path.join(gameDir, 'backups', '_还原前的存档'); }

function safeName(n) {
  const s = String(n || '').trim();
  if (!s || s === '.' || s === '..' || /[\\/]/.test(s)) throw new Error('存档名不合法');
  return s;
}

function dirSize(p) {
  let total = 0;
  const walk = (dir) => {
    let list = [];
    try { list = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of list) {
      const fp = path.join(dir, e.name);
      if (e.isDirectory()) walk(fp);
      else { try { total += fs.statSync(fp).size; } catch {} }
    }
  };
  walk(p);
  return total;
}

function lastWrite(p) {
  let t = 0;
  const walk = (dir) => {
    let list = [];
    try { list = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of list) {
      const fp = path.join(dir, e.name);
      try {
        const st = fs.statSync(fp);
        if (st.mtimeMs > t) t = st.mtimeMs;
        if (e.isDirectory()) walk(fp);
      } catch {}
    }
  };
  walk(p);
  return t;
}

function stampNow() {
  const d = new Date();
  const p2 = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + p2(d.getMonth() + 1) + p2(d.getDate()) + '-' +
    p2(d.getHours()) + p2(d.getMinutes()) + p2(d.getSeconds());
}

function backupsOf(gameDir, world) {
  const dir = path.join(backupRoot(gameDir), safeName(world));
  const out = [];
  try {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!e.isDirectory()) continue;
      const p = path.join(dir, e.name);
      out.push({ stamp: e.name, path: p, sizeMB: +(dirSize(p) / 1048576).toFixed(1), mtime: fs.statSync(p).mtimeMs });
    }
  } catch {}
  return out.sort((a, b) => b.mtime - a.mtime);
}

/** 列出所有存档（含备份数量） */
function list(gameDir) {
  const dir = savesDir(gameDir);
  const out = [];
  try {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!e.isDirectory()) continue;
      const p = path.join(dir, e.name);
      if (!fs.existsSync(path.join(p, 'level.dat'))) continue; // 只算真正的存档
      const bk = backupsOf(gameDir, e.name);
      out.push({
        name: e.name,
        path: p,
        sizeMB: +(dirSize(p) / 1048576).toFixed(1),
        mtime: lastWrite(p),
        backups: bk.length,
        lastBackup: bk[0] ? bk[0].stamp : ''
      });
    }
  } catch {}
  return out.sort((a, b) => b.mtime - a.mtime);
}

function copyDir(src, dest) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.cpSync(src, dest, { recursive: true, force: true });
}

function backup(gameDir, world, keep) {
  const name = safeName(world);
  const src = path.join(savesDir(gameDir), name);
  if (!fs.existsSync(src)) throw new Error('找不到存档：' + name);
  const stamp = stampNow();
  let dest = path.join(backupRoot(gameDir), name, stamp);
  let n = 2;
  while (fs.existsSync(dest)) { dest = path.join(backupRoot(gameDir), name, stamp + '-' + n); n++; }
  copyDir(src, dest);
  const removed = prune(gameDir, name, keep);
  return { ok: true, world: name, stamp: path.basename(dest), path: dest, sizeMB: +(dirSize(dest) / 1048576).toFixed(1), removed };
}

/** 只留最新的 keep 份备份，多的删掉（keep<=0 表示不清理） */
function prune(gameDir, world, keep) {
  const max = Number(keep) || 0;
  if (max <= 0) return 0;
  const list = backupsOf(gameDir, world); // 已按时间倒序
  const extra = list.slice(max);
  for (const b of extra) {
    try { fs.rmSync(b.path, { recursive: true, force: true }); } catch {}
  }
  return extra.length;
}

function restore(gameDir, world, stamp) {
  const name = safeName(world);
  const from = path.join(backupRoot(gameDir), name, safeName(stamp));
  if (!fs.existsSync(from)) throw new Error('找不到这个备份');
  const target = path.join(savesDir(gameDir), name);
  // 先把现在的存档挪到「还原前的存档」，万一还原错了还能找回来
  if (fs.existsSync(target)) {
    const keep = path.join(keepRoot(gameDir), name + '-' + stampNow());
    fs.mkdirSync(path.dirname(keep), { recursive: true });
    fs.renameSync(target, keep);
  }
  copyDir(from, target);
  return { ok: true, world: name, stamp, path: target };
}

function removeBackup(gameDir, world, stamp) {
  const name = safeName(world);
  const p = path.join(backupRoot(gameDir), name, safeName(stamp));
  if (!fs.existsSync(p)) throw new Error('备份不存在');
  fs.rmSync(p, { recursive: true, force: true });
  return { ok: true };
}

function removeWorld(gameDir, world) {
  const name = safeName(world);
  const p = path.join(savesDir(gameDir), name);
  if (!fs.existsSync(p)) throw new Error('存档不存在');
  fs.rmSync(p, { recursive: true, force: true });
  return { ok: true };
}

function openPath(gameDir, world) {
  const name = world ? safeName(world) : '';
  return name ? path.join(savesDir(gameDir), name) : savesDir(gameDir);
}

module.exports = { list, backup, backups: backupsOf, restore, removeBackup, removeWorld, openPath, savesDir, backupRoot, prune };