'use strict';
/*
 * 整合包（.mrpack）：从 Modrinth 下载 zip → 存到用户选的目录 → 可选「导入为版本」
 * 全部用 Node 自带能力（zlib 解 zip、https 下载），不引第三方库，打包后也能跑。
 */
const fs = require('fs');
const path = require('path');
const https = require('https');
const zlib = require('zlib');

const API = 'https://api.modrinth.com/v2';
const UA = 'AI-Launcher/0.5 (local; contact: none)';

async function api(url) {
  const r = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'application/json' } });
  if (!r.ok) throw new Error('Modrinth 返回 HTTP ' + r.status);
  return r.json();
}

/* ---------------- 列表 / 版本 ---------------- */

async function search(opt = {}) {
  const f = [['project_type:modpack']];
  if (opt.gameVersion) f.push(['versions:' + opt.gameVersion]);
  if (opt.loader) f.push(['categories:' + opt.loader]);
  const url = API + '/search?query=' + encodeURIComponent(opt.query || '') +
    '&limit=' + (opt.limit || 20) + '&offset=' + (opt.offset || 0) +
    '&index=' + (opt.query ? 'relevance' : 'downloads') +
    '&facets=' + encodeURIComponent(JSON.stringify(f));
  const j = await api(url);
  return {
    total: j.total_hits,
    hits: (j.hits || []).map(h => ({
      id: h.project_id,
      slug: h.slug,
      title: h.title,
      desc: h.description,
      downloads: h.downloads,
      follows: h.follows,
      icon: h.icon_url,
      categories: h.categories,
      versions: h.versions ? h.versions.slice(-4) : []
    }))
  };
}

/** 一个整合包的所有可下载版本（按发布时间倒序） */
async function versions(projectId) {
  const list = await api(API + '/project/' + projectId + '/version');
  return list.map(v => {
    const file = (v.files || []).find(f => f.primary) || (v.files || [])[0] || {};
    return {
      id: v.id,
      name: v.version_number,
      title: v.name,
      gameVersions: v.game_versions || [],
      loaders: v.loaders || [],
      size: file.size || 0,
      filename: file.filename || '',
      date: v.date_published
    };
  });
}

/* ---------------- 下载：超时 + 多连接分段 + 镜像回落 ---------------- */

// cdn.modrinth.com 在国内单连接常常只有 30~50 KB/s，实测 8 连接能叠加到 200 KB/s 以上，
// 所以整合包这种大文件走分段并发；小文件、不支持 Range 的源自动回落到单连接。
const MIN_SPLIT = 2 * 1024 * 1024;
const MAX_CONNS = 8;
const HEAD_TIMEOUT = 20000;   // 连接 / 等响应头
const IDLE_TIMEOUT = 30000;   // 下载中途多久没数据算卡死

/** 同一个文件的候选下载源：官方 CDN 太慢时换国内镜像再试一遍 */
function mirrorCandidates(url) {
  const out = [url];
  try {
    const u = new URL(url);
    if (/(^|\.)cdn\.modrinth\.com$/i.test(u.hostname)) {
      out.push('https://mod.mcimirror.top' + u.pathname + u.search);
    }
  } catch {}
  return out.filter((u, i, a) => a.indexOf(u) === i);
}

/** 发请求并自动跟随重定向，返回 { req, res } */
function openStream(url, headers, redirects = 0) {
  return new Promise((resolve, reject) => {
    if (redirects > 5) return reject(new Error('重定向过多'));
    let settled = false;
    const req = https.get(url, { headers: Object.assign({ 'User-Agent': UA }, headers || {}) }, res => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        let next = '';
        try { next = new URL(res.headers.location, url).toString(); } catch {}
        settled = true;
        if (!next) return reject(new Error('重定向地址无效'));
        return resolve(openStream(next, headers, redirects + 1));
      }
      settled = true;
      resolve({ req, res });
    });
    req.setTimeout(HEAD_TIMEOUT, () => {
      req.destroy();
      if (!settled) reject(new Error('连接超时：' + Math.round(HEAD_TIMEOUT / 1000) + ' 秒没有响应'));
    });
    req.on('error', e => { if (!settled) reject(e); });
  });
}

/** 探一下文件多大、支不支持分段 */
async function probeRemote(url) {
  const { req, res } = await openStream(url, { Range: 'bytes=0-0' });
  res.on('error', () => {});
  const cr = String(res.headers['content-range'] || '');
  const size = Number(cr.split('/').pop() || res.headers['content-length'] || 0);
  const ranges = res.statusCode === 206;
  try { res.destroy(); } catch {}
  try { req.destroy(); } catch {}
  return { size, ranges };
}

/** 下单独一段，支持段内续传（已经下了一截的段从断点接着要） */
function fetchSegment(src, partPath, start, end, onBytes, ctl) {
  return new Promise((resolve, reject) => {
    let have = 0;
    try { have = fs.statSync(partPath).size; } catch {}
    const want = end - start + 1;
    if (have >= want) return resolve();
    let settled = false;
    const end_ = (fn, v) => { if (!settled) { settled = true; fn(v); } };
    openStream(src, { Range: 'bytes=' + (start + have) + '-' + end }).then(({ req, res }) => {
      if (res.statusCode !== 206 && res.statusCode !== 200) {
        res.resume();
        try { req.destroy(); } catch {}
        return end_(reject, new Error('分段下载失败 HTTP ' + res.statusCode));
      }
      const out = fs.createWriteStream(partPath, { flags: have ? 'a' : 'w' });
      req.setTimeout(IDLE_TIMEOUT, () => {
        req.destroy(); out.destroy();
        end_(reject, new Error('下载卡住：' + Math.round(IDLE_TIMEOUT / 1000) + ' 秒没收到数据'));
      });
      res.on('data', c => {
        onBytes(c.length);
        if (ctl && ctl.canceled) { res.destroy(); out.destroy(); end_(reject, new Error('已取消')); }
      });
      res.on('error', e => { out.destroy(); end_(reject, e); });
      res.pipe(out);
      out.on('error', e => end_(reject, e));
      out.on('finish', () => { try { out.close(); } catch {} end_(resolve); });
    }).catch(e => end_(reject, e));
  });
}

/** 把分段文件按顺序拼成最终文件，拼完删掉分段 */
function joinParts(dest, parts) {
  return new Promise((resolve, reject) => {
    const out = fs.createWriteStream(dest);
    let i = 0;
    const step = () => {
      if (i >= parts.length) { out.end(); return; }
      const rs = fs.createReadStream(parts[i++]);
      rs.on('error', reject);
      rs.on('end', step);
      rs.pipe(out, { end: false });
    };
    out.on('error', reject);
    out.on('finish', () => {
      for (const p of parts) { try { fs.unlinkSync(p); } catch {} }
      resolve();
    });
    step();
  });
}

/**
 * 下载文件主入口：优先多连接分段，失败换镜像；不支持分段就单连接。
 * 取消时段文件留在原处，下次同一文件能接着下。
 */
async function downloadFile(url, dest, onProgress, ctl, conns) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const cands = mirrorCandidates(url);
  let lastErr = null;
  for (let ci = 0; ci < cands.length; ci++) {
    const src = cands[ci];
    let probed;
    try { probed = await probeRemote(src); }
    catch (e) { lastErr = e; continue; }

    const total = probed.size || 0;
    if (!probed.ranges || !total || total < MIN_SPLIT) {
      try { await downloadWithProgress(src, dest, onProgress, ctl); return dest; }
      catch (e) {
        if (ctl && ctl.canceled) throw e;
        lastErr = e; continue;
      }
    }

    const n = Math.max(1, Math.min(conns || MAX_CONNS, Math.ceil(total / 1048576)));
    const chunk = Math.ceil(total / n);
    const parts = [];
    let got = 0;
    for (let i = 0; i < n; i++) {
      const s = i * chunk;
      const e = Math.min(total - 1, s + chunk - 1);
      if (s > e) break;
      const p = dest + '.part.' + i;
      parts.push({ s, e, p });
      try { got += fs.statSync(p).size; } catch {}
    }

    let last = 0;
    const tick = () => {
      const now = Date.now();
      if (now - last < 150) return;
      last = now;
      if (onProgress) onProgress(got, total);
    };
    if (onProgress) onProgress(got, total);

    try {
      await Promise.all(parts.map(p => fetchSegment(src, p.p, p.s, p.e, n => { got += n; tick(); }, ctl)));
      if (ctl && ctl.canceled) throw new Error('已取消');
      await joinParts(dest, parts.map(p => p.p));
      if (onProgress) onProgress(total, total);
      return dest;
    } catch (e) {
      if (ctl && ctl.canceled) throw e;
      lastErr = e;
      if (ci + 1 < cands.length) continue;
      throw e;
    }
  }
  throw lastErr || new Error('下载失败');
}

/** 单连接下载（给下模组文件用；也是分段不可用时的兜底），带卡死超时 */
function downloadWithProgress(url, dest, onProgress, ctl, redirects = 0) {
  return new Promise((resolve, reject) => {
    if (redirects > 4) return reject(new Error('重定向过多'));
    if (ctl && ctl.canceled) return reject(new Error('已取消'));
    const req = https.get(url, { headers: { 'User-Agent': UA } }, res => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        let next = '';
        try { next = new URL(res.headers.location, url).toString(); } catch {}
        if (!next) return reject(new Error('重定向地址无效'));
        return resolve(downloadWithProgress(next, dest, onProgress, ctl, redirects + 1));
      }
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error('下载失败 HTTP ' + res.statusCode));
      }
      const total = Number(res.headers['content-length'] || 0);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      const tmp = dest + '.part';
      const out = fs.createWriteStream(tmp);
      let got = 0;
      res.on('data', chunk => {
        got += chunk.length;
        if (onProgress) onProgress(got, total);
        if (ctl && ctl.canceled) { res.destroy(); out.destroy(); }
      });
      req.setTimeout(IDLE_TIMEOUT, () => {
        res.destroy(); out.destroy();
        reject(new Error('下载卡住：' + Math.round(IDLE_TIMEOUT / 1000) + ' 秒没收到数据'));
      });
      res.pipe(out);
      out.on('finish', () => out.close(() => {
        if (ctl && ctl.canceled) { try { fs.unlinkSync(tmp); } catch {} return reject(new Error('已取消')); }
        try { fs.renameSync(tmp, dest); } catch (e) { return reject(e); }
        resolve(dest);
      }));
      out.on('error', reject);
      res.on('error', reject);
    });
    req.setTimeout(HEAD_TIMEOUT, () => {
      req.destroy();
      reject(new Error('连接超时：' + Math.round(HEAD_TIMEOUT / 1000) + ' 秒没有响应'));
    });
    req.on('error', reject);
  });
}

/** 下载一个整合包版本到 destDir，返回本地 zip 路径 */
async function download(opt) {
  const { projectId, versionId, destDir, onProgress, ctl } = opt;
  const list = await api(API + '/project/' + projectId + '/version');
  const v = versionId ? list.find(x => x.id === versionId) : list[0];
  if (!v) throw new Error('这个整合包没有可下载的版本');
  const file = (v.files || []).find(f => f.primary) || (v.files || [])[0];
  if (!file) throw new Error('这个版本没有文件');
  fs.mkdirSync(destDir, { recursive: true });
  const dest = path.join(destDir, file.filename);
  if (fs.existsSync(dest) && fs.statSync(dest).size === file.size) {
    return { path: dest, filename: file.filename, size: file.size, cached: true, version: v.version_number };
  }
  await downloadFile(file.url, dest, onProgress, ctl, opt.connections);
  return { path: dest, filename: file.filename, size: file.size, cached: false, version: v.version_number };
}

/* ---------------- 最小 zip 读取器（store + deflate） ---------------- */

function readEocd(buf) {
  const min = Math.max(0, buf.length - 66000);
  for (let i = buf.length - 22; i >= min; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      return { count: buf.readUInt16LE(i + 10), cdOffset: buf.readUInt32LE(i + 16) };
    }
  }
  throw new Error('不是有效的 zip（找不到中央目录）');
}

function listZip(buf) {
  const { count, cdOffset } = readEocd(buf);
  const out = [];
  let p = cdOffset;
  for (let i = 0; i < count; i++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) break;
    const method = buf.readUInt16LE(p + 10);
    const csize = buf.readUInt32LE(p + 20);
    const usize = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const cmtLen = buf.readUInt16LE(p + 32);
    const lho = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf8', p + 46, p + 46 + nameLen);
    out.push({ name, method, csize, usize, lho });
    p += 46 + nameLen + extraLen + cmtLen;
  }
  return out;
}

function readZipEntry(buf, e) {
  if (buf.readUInt32LE(e.lho) !== 0x04034b50) throw new Error('zip 局部头损坏：' + e.name);
  const nameLen = buf.readUInt16LE(e.lho + 26);
  const extraLen = buf.readUInt16LE(e.lho + 28);
  const start = e.lho + 30 + nameLen + extraLen;
  const raw = buf.subarray(start, start + e.csize);
  if (e.method === 0) return raw;
  if (e.method === 8) return zlib.inflateRawSync(raw);
  throw new Error('不支持的压缩方式 ' + e.method + '：' + e.name);
}

/** 把 zip 里的相对路径安全地拼到 root 下；越界就抛错 */
function safeJoin(root, rel) {
  const clean = String(rel || '').replace(/\\/g, '/');
  if (!clean || clean.endsWith('/')) return null;
  if (clean.includes('\u0000')) throw new Error('整合包里有非法路径：' + rel);
  if (/^[a-zA-Z]:/.test(clean) || clean.startsWith('/')) throw new Error('整合包里有绝对路径：' + rel);
  const full = path.resolve(root, clean);
  const base = path.resolve(root);
  const r = path.relative(base, full);
  // 只要跳出 root（.. 开头或者跑到别的盘），一律拒绝
  if (!r || r.startsWith('..') || path.isAbsolute(r)) throw new Error('整合包里有非法路径：' + rel);
  return full;
}

/** 解压到目录，onEach 可用于报进度；只解 prefix 下的条目 */
function extractZip(buf, destDir, prefix, onEach) {
  const entries = listZip(buf).filter(e => !e.name.endsWith('/'));
  const picked = prefix ? entries.filter(e => e.name.startsWith(prefix)) : entries;
  let n = 0;
  for (const e of picked) {
    const rel = prefix ? e.name.slice(prefix.length) : e.name;
    if (!rel) continue;
    const dest = safeJoin(destDir, rel);
    if (!dest) continue;
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, readZipEntry(buf, e));
    n++;
    if (onEach) onEach(n, picked.length, rel);
  }
  return n;
}

/** 只读整合包里的 modrinth.index.json */
function readIndex(zipPath) {
  const buf = fs.readFileSync(zipPath);
  const e = listZip(buf).find(x => x.name === 'modrinth.index.json');
  if (!e) throw new Error('这不是 .mrpack 整合包（缺 modrinth.index.json）');
  return JSON.parse(readZipEntry(buf, e).toString('utf8'));
}

/* ---------------- 导入为版本 ---------------- */

function safeId(name) {
  return String(name).replace(/[\\/:*?"<>|]/g, '').replace(/\s+/g, '-').slice(0, 48) || 'modpack';
}

function uniqueId(gameDir, base) {
  let id = base;
  let n = 2;
  while (fs.existsSync(path.join(gameDir, 'versions', id))) { id = base + '-' + n; n++; }
  return id;
}

/** 从 index 的 dependencies 推断需要什么加载器 */
function depsOf(index) {
  const d = index.dependencies || {};
  const mc = d.minecraft || '';
  if (d['fabric-loader']) return { mc, loader: 'fabric', loaderVer: d['fabric-loader'] };
  if (d.neoforge) return { mc, loader: 'neoforge', loaderVer: d.neoforge };
  if (d.forge) return { mc, loader: 'forge', loaderVer: d.forge };
  if (d['quilt-loader']) return { mc, loader: 'quilt', loaderVer: d['quilt-loader'] };
  return { mc, loader: 'vanilla', loaderVer: '' };
}

/**
 * 导入：解 overrides + 按 index 并发下模组，生成一个可启动的版本。
 * 不碰任何已装版本，只新建 versions/<新id>/。
 */
async function importPack(opt) {
  const { gameDir, zipPath, baseId, onProgress, ctl } = opt;
  const index = readIndex(zipPath);
  const dep = depsOf(index);
  const buf = fs.readFileSync(zipPath);

  const name = index.name || path.basename(zipPath, path.extname(zipPath));
  const id = uniqueId(gameDir, safeId(name + (index.versionId ? '-' + index.versionId : '')));
  const vdir = path.join(gameDir, 'versions', id);
  fs.mkdirSync(vdir, { recursive: true });

  const files = (index.files || []).filter(f => {
    if (f.env && f.env.client === 'unsupported') return false;
    return true;
  });

  const total = files.length;
  let done = 0;
  const fail = [];
  const report = phase => onProgress && onProgress({ phase, done, total, id, name });

  // 1) 写版本 json（继承一个已装的基础版本）
  const base = baseId || '';
  const vjson = {
    id,
    inheritsFrom: base || dep.mc || '1.20.1',
    type: 'release',
    time: new Date().toISOString(),
    releaseTime: new Date().toISOString(),
    'ai-pack': {
      name,
      packVersion: index.versionId || '',
      formatVersion: index.formatVersion || 1,
      needs: dep,
      source: path.basename(zipPath)
    }
  };
  fs.writeFileSync(path.join(vdir, id + '.json'), JSON.stringify(vjson, null, 2));
  fs.writeFileSync(path.join(vdir, 'ai-pack.json'), JSON.stringify({
    name, versionId: index.versionId, needs: dep, importedAt: Date.now()
  }, null, 2));

  // 2) 解 overrides（通常是最耗时的部分，先做，方便中途取消）
  report('overrides');
  const ovCount = extractZip(buf, vdir, 'overrides/', (n, all) => {
    onProgress && onProgress({ phase: 'overrides', done: n, total: all, id, name });
  });
  // client-overrides 优先覆盖
  try {
    extractZip(buf, vdir, 'client-overrides/', (n, all) => {
      onProgress && onProgress({ phase: 'overrides', done: n, total: all, id, name });
    });
  } catch {}

  // 3) 下模组：并发 3，别把 CPU/带宽打满
  report('files');
  const queue = files.slice();
  const workers = [];
  const CONC = 3;

  async function worker() {
    while (queue.length) {
      if (ctl && ctl.canceled) return;
      const f = queue.shift();
      const dest = safeJoin(vdir, f.path);
      if (!dest) { done++; report('files'); continue; }
      try {
        if (!fs.existsSync(dest)) {
          const url = (f.downloads || [])[0];
          if (!url) throw new Error('没有下载地址');
          // 小模组走单连接，大文件自动分段；都带卡死超时和镜像回落
          await downloadFile(url, dest, null, ctl, 4);
        }
      } catch (e) {
        fail.push({ path: f.path, error: e.message });
      }
      done++;
      report('files');
    }
  }

  for (let i = 0; i < CONC; i++) workers.push(worker());
  await Promise.all(workers);

  if (ctl && ctl.canceled) {
    return { ok: false, canceled: true, id, name, done, total, fail, overrides: ovCount };
  }
  return { ok: true, id, name, done, total, fail, overrides: ovCount, needs: dep, base: vjson.inheritsFrom };
}

/** 找本地已下载的整合包（.mrpack / .zip） */
function listLocal(dir) {
  const out = [];
  try {
    for (const f of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!f.isFile() || !/\.(mrpack|zip)$/i.test(f.name)) continue;
      const p = path.join(dir, f.name);
      const st = fs.statSync(p);
      let name = f.name, mc = '', loader = '';
      try {
        const idx = readIndex(p);
        name = idx.name || name;
        const d = depsOf(idx);
        mc = d.mc; loader = d.loader;
      } catch {}
      out.push({
        file: f.name, path: p, name, mc, loader,
        sizeMB: +(st.size / 1048576).toFixed(1), mtime: st.mtimeMs
      });
    }
  } catch {}
  return out.sort((a, b) => b.mtime - a.mtime);
}

module.exports = {
  search, versions, download, readIndex, importPack, listLocal, depsOf,
  downloadWithProgress, downloadFile, listZip, readZipEntry, extractZip, safeJoin
};