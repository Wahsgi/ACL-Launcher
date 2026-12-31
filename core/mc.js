'use strict';
/*
 * 迷你启动器核心：下载 + 启动
 * 只依赖 node 内置模块，可以被 Electron 主进程直接 require，也可以命令行跑。
 */
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');
const { Readable } = require('stream');
const { pipeline } = require('stream/promises');

const MIRROR = 'https://bmclapi2.bangbang93.com';

/* 下载源：mirror = BMCLAPI 国内镜像（默认），official = Mojang 官方源 */
let DL_SOURCE = 'mirror';
function setDownloadSource(src) {
  DL_SOURCE = src === 'official' ? 'official' : 'mirror';
  return DL_SOURCE;
}
function downloadSource() { return DL_SOURCE; }

/* ---------------- 安装任务控制（支持中途取消） ---------------- */
let JOB = null;
function newJob(total) {
  JOB = { cancelled: false, done: 0, total: total || 0, started: Date.now(), controllers: new Set() };
  return JOB;
}
function cancelCurrent() {
  if (!JOB) return false;
  JOB.cancelled = true;
  // 把正在下的连接直接掐掉，不然大文件会一直下到完
  for (const c of Array.from(JOB.controllers)) { try { c.abort(); } catch {} }
  JOB.controllers.clear();
  return true;
}
function endJob() { JOB = null; }
function cancelledError() {
  const e = new Error('已取消安装');
  e.cancelled = true;
  return e;
}
function jobAlive() {
  if (JOB && JOB.cancelled) throw cancelledError();
}
function jobAdd(bytes) {
  if (!JOB) return;
  JOB.done += Math.max(0, bytes || 0);
}
function mb(n) { return (n / 1048576).toFixed(1) + ' MB'; }
function jobStats() {
  if (!JOB) return '';
  const sec = Math.max(0.2, (Date.now() - JOB.started) / 1000);
  const speed = JOB.done / sec;
  const left = JOB.total > JOB.done ? (JOB.total - JOB.done) / Math.max(1024, speed) : 0;
  const parts = [mb(JOB.done) + ' / ' + mb(JOB.total || JOB.done)];
  if (speed > 0) parts.push((speed / 1048576).toFixed(1) + ' MB/s');
  if (left > 0 && speed > 60 * 1024) {
    parts.push('剩 ' + (left > 60 ? Math.round(left / 60) + ' 分' + Math.round(left % 60) + ' 秒' : Math.round(left) + ' 秒'));
  } else if (left > 0) {
    parts.push('网速偏慢，还在下');
  }
  return parts.join(' · ');
}

function mirrored(url) {
  if (!url) return url;
  if (DL_SOURCE === 'official') return url;
  return url
    .replace('https://launchermeta.mojang.com', MIRROR)
    .replace('https://piston-meta.mojang.com', MIRROR)
    .replace('https://launcher.mojang.com', MIRROR)
    .replace('https://resources.download.minecraft.net', MIRROR + '/assets')
    .replace('https://libraries.minecraft.net', MIRROR + '/maven');
}

async function ensureDir(p) {
  await fsp.mkdir(p, { recursive: true });
}

function exists(p) {
  try { fs.accessSync(p); return true; } catch { return false; }
}

async function fetchJson(url, tries = 3) {
  let lastErr;
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(mirrored(url), { headers: { 'user-agent': 'AI-Launcher/0.3' } });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return await r.json();
    } catch (e) {
      lastErr = e;
      await new Promise(r => setTimeout(r, 600 * (i + 1)));
    }
  }
  throw new Error('取 ' + url + ' 失败：' + lastErr.message);
}

/* ---- 用 Node 自带的 http/https 下文件（Electron 自带的 fetch 偶尔会挂着不动） ---- */
const http = require('http');
const https = require('https');
const { Transform } = require('stream');

const UA = 'AI-Launcher/0.3';

/**
 * 打开一个下载连接，自动跟 302 跳转（镜像经常 302 回官方）
 * @returns {Promise<{code:number,res:import('http').IncomingMessage,finalUrl:string}>}
 */
function httpStream(rawUrl, headers, ctl, redirects) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(rawUrl); } catch (e) { return reject(e); }
    const mod = u.protocol === 'https:' ? https : http;
    const req = mod.get(u, { headers, timeout: 20000 }, (res) => {
      const code = res.statusCode || 0;
      if ([301, 302, 303, 307, 308].includes(code) && res.headers.location && (redirects || 0) < 6) {
        res.resume();
        let next;
        try { next = new URL(res.headers.location, u).toString(); } catch (e) { return reject(e); }
        return resolve(httpStream(next, headers, ctl, (redirects || 0) + 1));
      }
      resolve({ code, res, finalUrl: u.toString() });
    });
    req.on('timeout', () => req.destroy(new Error('连接 20 秒没响应')));
    req.on('error', reject);
    const onAbort = () => { try { req.destroy(cancelledError()); } catch {} };
    if (ctl.signal.aborted) onAbort();
    else {
      ctl.signal.addEventListener('abort', onAbort, { once: true });
      req.on('close', () => { try { ctl.signal.removeEventListener('abort', onAbort); } catch {} });
    }
  });
}

/** 把响应的数据写进文件，25 秒没新数据就自己断掉 */
async function saveStream(res, destFile, ctl, onBytes, append) {
  const ws = fs.createWriteStream(destFile, append ? { flags: 'a' } : undefined);
  let lastBytes = 0, lastMove = Date.now();
  const clock = setInterval(() => {
    if (ws.bytesWritten !== lastBytes) { lastBytes = ws.bytesWritten; lastMove = Date.now(); }
    else if (Date.now() - lastMove > 25000) { try { res.destroy(new Error('连接 25 秒没数据')); ws.destroy(); } catch {} }
  }, 1500);
  const counter = new Transform({
    transform(chunk, enc, cb) {
      if (onBytes) { try { onBytes(chunk.length); } catch {} }
      cb(null, chunk);
    }
  });
  try {
    await pipeline(res, counter, ws, { signal: ctl.signal });
  } finally { clearInterval(clock); }
}

/* 单条连接抓一段（用在多段并行下载里） */
async function fetchPart(url, start, end, destFile, ctl, onBytes, append) {
  const r = await httpStream(mirrored(url), { 'user-agent': UA, range: 'bytes=' + start + '-' + end }, ctl);
  if (r.code !== 206) { r.res.resume(); throw new Error('服务器不支持分段下载（HTTP ' + r.code + '）'); }
  await saveStream(r.res, destFile, ctl, onBytes, !!append);
  return fs.statSync(destFile).size;
}

/* 大文件：开几条连接分段拉，再拼起来（实测比单线程快 3 倍以上）
   每段下载到 dest.part0、dest.part1…，中途断了这些文件留着，下次从每段的断点接着要 */
let multiBusy = false;   // 同一时间只让一个大文件开多段，别把连接数顶爆
async function downloadParts(url, dest, size, onBytes) {
  const PARTS = Number(process.env.ACL_DL_PARTS) || 6;
  const chunk = Math.ceil(size / PARTS);
  if (chunk < 512 * 1024) throw new Error('文件不够大，不分段');
  if (multiBusy) throw new Error('已有大文件在分段下载');
  multiBusy = true;
  const ctl = new AbortController();
  if (JOB && JOB.controllers) JOB.controllers.add(ctl);
  const tmpFiles = [];
  for (let i = 0; i < PARTS; i++) tmpFiles.push(dest + '.part' + i);
  const rangeOf = (i) => {
    const start = i * chunk;
    const end = Math.min(size - 1, (i + 1) * chunk - 1);
    return { start, end, need: end - start + 1 };
  };
  let ok = false;
  try {
    jobAlive();
    await Promise.all(tmpFiles.map((tf, i) => {
      const { start, end, need } = rangeOf(i);
      let have = 0;
      try {
        const st = fs.statSync(tf).size;
        if (st <= need) have = st;            // 上次下到这儿了，接着要
        else { try { fs.unlinkSync(tf); } catch {} }   // 比该有的还长，是坏文件，重来
      } catch {}
      if (have === need) return null;         // 这段上次已经下完，不用再要
      return fetchPart(url, start + have, end, tf, ctl, onBytes, have > 0);
    }));
    jobAlive();
    await fsp.writeFile(dest, Buffer.alloc(0));
    for (let i = 0; i < PARTS; i++) {
      const { need } = rangeOf(i);
      let got = 0;
      try { got = fs.statSync(tmpFiles[i]).size; } catch {}
      if (got !== need) throw new Error('第 ' + (i + 1) + ' 段没下完（' + got + '/' + need + '）');
      await fsp.appendFile(dest, await fsp.readFile(tmpFiles[i]));
    }
    const got = fs.statSync(dest).size;
    if (got !== size) {
      try { await fsp.unlink(dest); } catch {}
      throw new Error('分段下载大小不对（' + got + '/' + size + '）');
    }
    ok = true;
    return 'ok';
  } finally {
    // 成功了才清掉分段临时文件；失败就留着，下次接着下
    if (ok) { for (const tf of tmpFiles) { try { await fsp.unlink(tf); } catch {} } }
    if (JOB && JOB.controllers) JOB.controllers.delete(ctl);
    multiBusy = false;
  }
}

async function download(url, dest, opts = {}) {
  const { size, tries = 4, onBytes } = opts;
  jobAlive();
  if (exists(dest)) {
    const st = fs.statSync(dest);
    if (!size || st.size === size) return 'skip';
    // 大小不对 = 上次留下的残文件，删掉重下，不然永远 skip 不掉
    try { await fsp.unlink(dest); } catch {}
  }
  await ensureDir(path.dirname(dest));
  const tmp = dest + '.part';
  let lastErr;
  // 大文件先试多段并行，服务器不支持就自动退回单线程（单线程能续传）
  if (size && size >= 10 * 1048576) {
    try {
      return await downloadParts(url, dest, size, onBytes);
    } catch (e) {
      const userCancel = !!(JOB && JOB.cancelled) || !!e.cancelled;
      if (userCancel) throw cancelledError();
      if (process.env.ACL_DL_DEBUG) console.log('[分段失败] ' + (e && e.message));
    }
  }
  for (let i = 0; i < tries; i++) {
    jobAlive();
    const ctl = new AbortController();
    if (JOB && JOB.controllers) JOB.controllers.add(ctl);
    try {
      // 已经有 .part 就从断的地方接着要（Range），不用从头下
      let have = 0;
      try { have = fs.statSync(tmp).size; } catch {}
      if (size && have > size) { try { await fsp.unlink(tmp); } catch {} have = 0; }
      if (size && have === size && have > 0) { await fsp.rename(tmp, dest); return 'ok'; }

      const headers = { 'user-agent': UA };
      if (have > 0) headers.range = 'bytes=' + have + '-';
      const r = await httpStream(mirrored(url), headers, ctl);

      if (r.code === 206 && have > 0) {
        // 服务器同意续传：接着往后写
        await saveStream(r.res, tmp, ctl, onBytes, true);
      } else if (r.code === 200) {
        // 服务器不认 Range：只能从头来
        if (have > 0) { try { await fsp.unlink(tmp); } catch {} }
        await saveStream(r.res, tmp, ctl, onBytes, false);
      } else {
        r.res.resume();
        throw new Error('HTTP ' + r.code);
      }

      const got = fs.statSync(tmp).size;
      if (size && got !== size) throw new Error('大小不对（' + got + '/' + size + '）');
      await fsp.rename(tmp, dest);
      return 'ok';
    } catch (e) {
      lastErr = e;
      const userCancel = !!(JOB && JOB.cancelled) || !!e.cancelled;
      if (userCancel) throw cancelledError();
      // 注意：故意不删 .part —— 下次点安装还在原地接着下
      // 服务器说“太忙/限流”时多等一会儿，不然重试四次全撞在同一个墙口上
      const busy = /HTTP (429|50\d)/.test(String(e && e.message));
      await new Promise(r => setTimeout(r, (busy ? 3000 : 600) * (i + 1)));
    } finally {
      if (JOB && JOB.controllers) JOB.controllers.delete(ctl);
    }
  }
  const m = String(lastErr && lastErr.message);
  const tip = /HTTP 40[34]/.test(m) ? '（这个文件在服务器上没有了，换个下载源试试）'
            : /HTTP (429|50\d)/.test(m) ? '（下载服务器现在有点忙，过几分钟再点一次就行，已经下好的不会丢）'
            : '';
  throw new Error('下载失败：' + path.basename(dest) + tip + '：' + (lastErr && lastErr.message));
}

async function pool(items, limit, worker) {
  let i = 0, done = 0;
  const errors = [];
  const stopped = () => (JOB && JOB.cancelled) || errors.some(e => e && e.cancelled);
  const runners = new Array(Math.min(limit, items.length)).fill(0).map(async () => {
    while (i < items.length) {
      if (stopped()) { errors.push(cancelledError()); break; }   // 取消后不再开新任务
      const item = items[i++];
      try { await worker(item); } catch (e) { errors.push(e); if (e && e.cancelled) break; }
      done++;
    }
  });
  await Promise.all(runners);
  const ce = errors.find(e => e && e.cancelled);
  if (ce) throw ce;
  if (errors.length) throw errors[0];
  return done;
}

/* ---------------- 版本规则判断 ---------------- */
function rulesOk(rules) {
  if (!rules || !rules.length) return true;
  let allow = false;
  for (const r of rules) {
    const a = r.action || 'allow';
    let match = true;
    if (r.os) {
      if (r.os.name && r.os.name !== 'windows') match = false;
      if (r.os.arch && r.os.arch !== 'x86' && r.os.arch !== os.arch()) match = false;
      if (r.os.version) { try { if (!new RegExp(r.os.version).test(os.release())) match = false; } catch {} }
    }
    if (r.features) {
      // 默认不支持 any 特性（quick play / custom resolution 等）
      match = match && Object.keys(r.features).every(k => r.features[k] === false);
    }
    if (match) allow = a === 'allow';
  }
  return allow;
}

function libPath(lib) {
  if (lib.downloads && lib.downloads.artifact && lib.downloads.artifact.path) {
    return lib.downloads.artifact.path;
  }
  const [group, artifact, version] = (lib.name || '').split(':');
  return group.replace(/\./g, '/') + '/' + artifact + '/' + version + '/' + artifact + '-' + version + '.jar';
}

function libUrl(lib) {
  if (lib.downloads && lib.downloads.artifact && lib.downloads.artifact.url) {
    return lib.downloads.artifact.url;
  }
  if (lib.url) return lib.url.replace(/\/+$/, '') + '/' + libPath(lib);
  const [group, artifact, version] = (lib.name || '').split(':');
  return 'https://libraries.minecraft.net/' + group.replace(/\./g, '/') + '/' +
    artifact + '/' + version + '/' + artifact + '-' + version + '.jar';
}

/* 版本继承（Fabric/Forge 这类加载器版本 inheritsFrom 原版） */
function readVersionJson(gameDir, id) {
  const p = path.join(gameDir, 'versions', id, id + '.json');
  if (!exists(p)) throw new Error('缺少版本 json：' + id);
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}

function resolveVersion(gameDir, id) {
  const child = readVersionJson(gameDir, id);
  if (!child.inheritsFrom) return { json: child, base: id };
  const parent = resolveVersion(gameDir, child.inheritsFrom);
  const pj = parent.json;
  const seen = new Set();
  const libs = [];
  for (const l of [...(child.libraries || []), ...(pj.libraries || [])]) {
    const key = l.name || libPath(l);
    if (seen.has(key)) continue;
    seen.add(key);
    libs.push(l);
  }
  const merged = Object.assign({}, pj, child);
  merged.libraries = libs;
  const mergedJvm = [...((child.arguments && child.arguments.jvm) || [])];
  for (const item of ((pj.arguments && pj.arguments.jvm) || [])) mergedJvm.push(item);
  merged.arguments = {
    game: [...((child.arguments && child.arguments.game) || []), ...((pj.arguments && pj.arguments.game) || [])],
    jvm: mergedJvm
  };
  if (!child.assetIndex && pj.assetIndex) merged.assetIndex = pj.assetIndex;
  if (!(child.downloads && child.downloads.client) && pj.downloads) merged.downloads = pj.downloads;
  merged.mainClass = child.mainClass || pj.mainClass;
  if (!child.javaVersion && pj.javaVersion) merged.javaVersion = pj.javaVersion;
  merged.id = id;
  return { json: merged, base: parent.base };
}

/**
 * 这个版本启动前缺什么本体：顺着 inheritsFrom 往上爬，
 * 中间哪一层的 json / jar 不在，就把那一层的名字返回回去。
 */
function missingBaseOf(gameDir, id) {
  const miss = [];
  let cur = String(id || '');
  const seen = new Set();
  for (let i = 0; i < 6; i++) {
    const vdir = path.join(gameDir, 'versions', cur);
    const jp = path.join(vdir, cur + '.json');
    if (!exists(jp)) { if (i > 0) miss.push(cur); break; }
    let j = null;
    try { j = JSON.parse(fs.readFileSync(jp, 'utf8')); } catch { break; }
    if (!j.inheritsFrom) {
      // 最底层的原版：一般要有客户端 jar（极少数版本 json 里没写 downloads.client，那种不算缺）
      const needJar = !!(j.downloads && j.downloads.client);
      if (needJar && !exists(path.join(vdir, cur + '.jar'))) miss.push(cur);
      break;
    }
    const base = j.inheritsFrom;
    if (seen.has(base)) break;
    seen.add(base);
    const bp = path.join(gameDir, 'versions', base, base + '.json');
    if (!exists(bp)) { miss.push(base); break; }
    cur = base;
  }
  return miss;
}

/* ---------------- 安装 ---------------- */
async function findVersionMeta(gameDir, manifestPath, id) {
  if (manifestPath && exists(manifestPath)) {
    const m = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    const v = m.versions.find(x => x.id === id);
    if (v) return v;
  }
  const m = await fetchJson('https://piston-meta.mojang.com/mc/game/version_manifest_v2.json');
  const v = m.versions.find(x => x.id === id);
  if (!v) throw new Error('清单里没有这个版本：' + id);
  return v;
}

/**
 * 安装一个版本
 * @param {{gameDir:string, manifestPath:string, id:string, onProgress?:Function}} opts
 */
async function install(opts) {
  const { gameDir, manifestPath, id } = opts;
  const emitRaw = opts.onProgress || (() => {});
  const emit = (p) => {
    const pct = (JOB && JOB.total) ? Math.min(97, 2 + Math.round(94 * JOB.done / JOB.total)) : p.percent;
    emitRaw(Object.assign({}, p, { percent: pct, detail: jobStats() }));
  };
  const vdir = path.join(gameDir, 'versions', id);
  const libDir = path.join(gameDir, 'libraries');
  const assetDir = path.join(gameDir, 'assets');
  await ensureDir(vdir);
  // 装的过程中留个标记：没删掉就说明这版本还没装完，版本列表里先不显示，下次继续装
  const markPath = path.join(vdir, '.installing');
  try { await fsp.writeFile(markPath, String(Date.now())); } catch {}

  emit({ phase: 'meta', text: '读取版本信息', percent: 1 });
  const meta = await findVersionMeta(gameDir, manifestPath, id);
  const json = await fetchJson(meta.url);
  const vjson = path.join(vdir, id + '.json');
  await fsp.writeFile(vjson, JSON.stringify(json, null, 2));

  const preTotal =
    ((json.downloads && json.downloads.client && json.downloads.client.size) || 0) +
    (json.libraries || []).reduce((s, l) => s + ((l.downloads && l.downloads.artifact && l.downloads.artifact.size) || 0), 0) +
    ((json.assetIndex && json.assetIndex.size) || 0);
  newJob(preTotal);

  // 1) 客户端 jar
  let jarPath = null;
  if (json.downloads && json.downloads.client) {
    jarPath = path.join(vdir, id + '.jar');
    emit({ phase: 'client', text: '下载客户端 ' + mb(json.downloads.client.size || 0), percent: 5 });
    let lastTick = 0;
    const rc = await download(json.downloads.client.url, jarPath, {
      size: json.downloads.client.size,
      onBytes: (n) => {
        jobAdd(n);
        const now = Date.now();
        if (now - lastTick > 600) {
          lastTick = now;
          emit({ phase: 'client', text: '下载客户端 ' + mb(JOB.done) + ' / ' + mb(JOB.total) });
        }
      }
    });
    if (rc === 'skip') jobAdd(json.downloads.client.size || 0);
  }

  // 2) 依赖库
  const libs = (json.libraries || []).filter(l => rulesOk(l.rules));
  const nativeJars = [];
  const classpath = [];
  for (const lib of libs) {
    if (lib.downloads && lib.downloads.artifact) {
      const p = path.join(libDir, libPath(lib));
      classpath.push(p);
    }
    if (lib.natives && lib.natives.windows && lib.downloads && lib.downloads.classifiers) {
      const cls = lib.downloads.classifiers[lib.natives.windows];
      if (cls) nativeJars.push({ url: cls.url, path: path.join(libDir, cls.path || libPath(lib)), size: cls.size });
    }
  }
  let n = 0;
  emit({ phase: 'libs', text: '下载依赖库 0/' + classpath.length, percent: 10 });
  await pool(classpath, 8, async (p) => {
    jobAlive();
    const lib = libs.find(l => path.join(libDir, libPath(l)) === p);
    if (!lib) return;
    const sz = lib.downloads && lib.downloads.artifact ? lib.downloads.artifact.size : 0;
    await download(libUrl(lib), p, { size: sz });
    jobAdd(sz);
    n++;
    if (n % 8 === 0 || n === classpath.length) {
      emit({ phase: 'libs', text: '下载依赖库 ' + n + '/' + classpath.length, percent: 10 + Math.round(25 * n / Math.max(1, classpath.length)) });
    }
  });

  // 原生库解压
  const nativesDir = path.join(vdir, id + '-natives');
  await ensureDir(nativesDir);
  for (const nj of nativeJars) {
    await download(nj.url, nj.path, { size: nj.size });
  }
  if (nativeJars.length) {
    emit({ phase: 'natives', text: '解压原生库', percent: 36 });
    await extractNatives(nativeJars.map(j => j.path), nativesDir);
  }

  // 3) 资源文件
  if (json.assetIndex) {
    const idxPath = path.join(assetDir, 'indexes', json.assetIndex.id + '.json');
    await download(json.assetIndex.url, idxPath, { size: json.assetIndex.size });
    const idx = JSON.parse(await fsp.readFile(idxPath, 'utf8'));
    const objects = Object.values(idx.objects || {});
    if (JOB && JOB.total) JOB.total += objects.reduce((s, o) => s + (o.size || 0), 0);
    let done = 0;
    emit({ phase: 'assets', text: '下载资源 0/' + objects.length, percent: 38 });
    await pool(objects, 24, async (o) => {
      jobAlive();
      const sub = o.hash.slice(0, 2);
      const dest = path.join(assetDir, 'objects', sub, o.hash);
      await download('https://resources.download.minecraft.net/' + sub + '/' + o.hash, dest, { size: o.size });
      jobAdd(o.size);
      done++;
      if (done % 50 === 0 || done === objects.length) {
        emit({ phase: 'assets', text: '下载资源 ' + done + '/' + objects.length, percent: 38 + Math.round(60 * done / Math.max(1, objects.length)) });
      }
    });
  }

  // 4) 记录安装信息
  const info = {
    id, installedAt: Date.now(),
    type: meta.type, releaseTime: meta.releaseTime,
    javaVersion: json.javaVersion ? json.javaVersion.majorVersion : 8,
    mainClass: json.mainClass, jar: jarPath ? path.basename(jarPath) : null
  };
  await fsp.writeFile(path.join(vdir, 'launcher-profile.json'), JSON.stringify(info, null, 2));
  try { await fsp.unlink(markPath); } catch {}
  emit({ phase: 'done', text: '安装完成', percent: 100 });
  return info;
}

/** 给已装好的原版版本挂一个 Fabric 加载器（不重下原版资源） */
async function installFabric(opts) {
  const { gameDir, mcVersion } = opts;
  const emitRaw = opts.onProgress || (() => {});
  const emit = (p) => {
    const pct = (JOB && JOB.total) ? Math.min(97, 3 + Math.round(94 * JOB.done / JOB.total)) : p.percent;
    emitRaw(Object.assign({}, p, { percent: pct, detail: jobStats() }));
  };
  newJob(1);
  const parentJar = path.join(gameDir, 'versions', mcVersion, mcVersion + '.jar');
  if (!exists(parentJar)) throw new Error('本机 ' + mcVersion + ' 还没装完整（原版文件缺），先回版本库把它装完，再回来加加载器');

  emit({ phase: 'meta', text: '查 Fabric 加载器版本', percent: 5 });
  let lv = opts.loaderVersion;
  if (!lv) {
    const list = await fetchJson('https://meta.fabricmc.net/v2/versions/loader/' + mcVersion);
    const stable = list.find(x => x.loader && x.loader.stable) || list[0];
    lv = stable.loader.version;
  }
  const profile = await fetchJson('https://meta.fabricmc.net/v2/versions/loader/' + mcVersion + '/' + lv + '/profile/json');
  const id = profile.id || ('fabric-loader-' + lv + '-' + mcVersion);
  const vdir = path.join(gameDir, 'versions', id);
  await ensureDir(vdir);
  await fsp.writeFile(path.join(vdir, id + '.json'), JSON.stringify(profile, null, 2));

  const libs = (profile.libraries || []).filter(rulesOk);
  if (JOB) JOB.total = libs.reduce((s, l) => s + 1, 0);
  let n = 0;
  emit({ phase: 'libs', text: '下载 Fabric 依赖 0/' + libs.length, percent: 25 });
  await pool(libs, 8, async (lib) => {
    jobAlive();
    const dest = path.join(gameDir, 'libraries', libPath(lib));
    await download(libUrl(lib), dest);
    jobAdd(1);
    n++;
    emit({ phase: 'libs', text: '下载 Fabric 依赖 ' + n + '/' + libs.length, percent: 25 + Math.round(65 * n / Math.max(1, libs.length)) });
  });

  let javaVersion = 17;
  try {
    const pprof = JSON.parse(fs.readFileSync(path.join(gameDir, 'versions', mcVersion, 'launcher-profile.json'), 'utf8'));
    if (pprof.javaVersion) javaVersion = pprof.javaVersion;
  } catch {}

  const info = {
    id, installedAt: Date.now(), type: 'release', loader: 'fabric', loaderVersion: lv,
    inheritsFrom: mcVersion, javaVersion, mainClass: profile.mainClass
  };
  await fsp.writeFile(path.join(vdir, 'launcher-profile.json'), JSON.stringify(info, null, 2));
  emit({ phase: 'done', text: 'Fabric ' + lv + ' 装好了', percent: 100 });
  return info;
}

/** 给原版版本装 Quilt（跟 Fabric 一个路子，拿 profile json 再补齐依赖） */
async function installQuilt(opts) {
  const { gameDir, mcVersion } = opts;
  const emitRaw = opts.onProgress || (() => {});
  const emit = (p) => {
    const pct = (JOB && JOB.total) ? Math.min(97, 3 + Math.round(94 * JOB.done / JOB.total)) : p.percent;
    emitRaw(Object.assign({}, p, { percent: pct, detail: jobStats() }));
  };
  newJob(1);
  const parentJar = path.join(gameDir, 'versions', mcVersion, mcVersion + '.jar');
  if (!exists(parentJar)) throw new Error('本机 ' + mcVersion + ' 还没装完整（原版文件缺），先回版本库把它装完，再回来加加载器');

  emit({ phase: 'meta', text: '查 Quilt 加载器版本', percent: 5 });
  const isBeta = v => /beta|alpha|rc/i.test(String(v || ''));
  let lv = opts.loaderVersion;
  if (!lv) {
    const list = await fetchJson('https://meta.quiltmc.org/v3/versions/loader/' + mcVersion);
    const stable = (list || []).find(x => x.loader && !isBeta(x.loader.version)) || (list || [])[0];
    if (!stable) throw new Error('Quilt 还没有能用在 ' + mcVersion + ' 上的版本');
    lv = stable.loader.version;
  }
  let profile;
  try {
    profile = await fetchJson('https://meta.quiltmc.org/v3/versions/loader/' + mcVersion + '/' + lv + '/profile/json');
  } catch (e) {
    throw new Error('拿不到 Quilt ' + lv + ' 的启动配置（多半是这个版本还没适配 ' + mcVersion + '）');
  }
  const id = 'quilt-loader-' + lv + '-' + mcVersion;
  const vdir = path.join(gameDir, 'versions', id);
  await ensureDir(vdir);
  await fsp.writeFile(path.join(vdir, id + '.json'), JSON.stringify(profile, null, 2));

  const libs = (profile.libraries || []).filter(rulesOk);
  if (JOB) JOB.total = libs.reduce((s2, l) => s2 + 1, 0);
  let n = 0;
  emit({ phase: 'libs', text: '下载 Quilt 依赖 0/' + libs.length, percent: 25 });
  await pool(libs, 8, async (lib) => {
    jobAlive();
    const dest = path.join(gameDir, 'libraries', libPath(lib));
    await download(libUrl(lib), dest);
    jobAdd(1);
    n++;
    emit({ phase: 'libs', text: '下载 Quilt 依赖 ' + n + '/' + libs.length, percent: 25 + Math.round(65 * n / Math.max(1, libs.length)) });
  });

  let javaVersion = 17;
  try {
    const pprof = JSON.parse(fs.readFileSync(path.join(gameDir, 'versions', mcVersion, 'launcher-profile.json'), 'utf8'));
    if (pprof.javaVersion) javaVersion = pprof.javaVersion;
  } catch {}

  const info = {
    id, installedAt: Date.now(), type: 'release', loader: 'quilt', loaderVersion: lv,
    inheritsFrom: mcVersion, javaVersion, mainClass: profile.mainClass
  };
  await fsp.writeFile(path.join(vdir, 'launcher-profile.json'), JSON.stringify(info, null, 2));
  emit({ phase: 'done', text: 'Quilt ' + lv + ' 装好了', percent: 100 });
  return info;
}

/* 有些 maven 站（maven.neoforged.net / maven.minecraftforge.net）国内连不上，
   官方安装器自己去下会一个库超时一次，最后整个安装失败。
   办法：先照着安装器里的清单，把要用的库从 BMCLAPI 镜像下齐，安装器看到文件在就直接跑补丁 */
function libPathFromName(nm) {
  const m = String(nm || '').match(/^([^:@]+):([^:@]+):([^:@]+)(?::([^:@]+))?(?:@(.+))?$/);
  if (!m) return '';
  const g = m[1], a = m[2], v = m[3], cls = m[4] || '', ext = m[5] || 'jar';
  return g.replace(/\./g, '/') + '/' + a + '/' + v + '/' + a + '-' + v + (cls ? '-' + cls : '') + '.' + ext;
}
async function prefetchInstallerLibs(jarPath, gameDir, emit) {
  const { execFile } = require('child_process');
  const tmp = path.join(gameDir, '.cache', 'installer-unzip');
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
  fs.mkdirSync(tmp, { recursive: true });
  const q = (x) => "'" + String(x).replace(/'/g, "''") + "'";
  await new Promise((resolve) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      'Add-Type -AssemblyName System.IO.Compression.FileSystem; ' +
      '[System.IO.Compression.ZipFile]::ExtractToDirectory(' + q(jarPath) + ', ' + q(tmp) + ')'
    ], { windowsHide: true }, () => resolve());
  });
  if (!exists(path.join(tmp, 'install_profile.json')) && !exists(path.join(tmp, 'version.json'))) {
    emit({ phase: 'install', text: '安装器解不开清单，直接往下跑', percent: 25 });
  }
  const want = new Set();
  const addJson = (f) => {
    try {
      const j = JSON.parse(fs.readFileSync(f, 'utf8'));
      for (const l of (j.libraries || [])) {
        const p = l && l.downloads && l.downloads.artifact && l.downloads.artifact.path;
        if (p) want.add(p);
        else if (l && l.name) { const q2 = libPathFromName(l.name); if (q2) want.add(q2); }
      }
      for (const pr of (j.processors || [])) for (const c of (pr.classpath || [])) { const q2 = libPathFromName(c); if (q2) want.add(q2); }
    } catch (e) {}
  };
  addJson(path.join(tmp, 'install_profile.json'));
  addJson(path.join(tmp, 'version.json'));
  const list = Array.from(want);
  let done = 0;
  for (const p of list) {
    done++;
    const dest = path.join(gameDir, 'libraries', p);
    try { if (exists(dest) && fs.statSync(dest).size > 0) continue; } catch {}
    try { fs.mkdirSync(path.dirname(dest), { recursive: true }); } catch {}
    if (list.length > 3) emit({ phase: 'install', text: '先从镜像补安装器要的库（' + done + '/' + list.length + '）', percent: 24 + Math.min(6, Math.round(6 * done / list.length)) });
    try { await download('https://bmclapi2.bangbang93.com/maven/' + p, dest); } catch (e) {}
  }
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
}

/** 只探一下地址有没有真文件（HEAD，退一步 Range 0-0），返回字节数，0 = 没有 */
async function remoteSize(url) {
  try {
    const r = await fetch(url, { method: 'HEAD', redirect: 'follow', headers: { 'user-agent': UA } });
    const n = Number(r.headers.get('content-length') || 0);
    if (r.ok && n > 0) return n;
  } catch (e) {}
  try {
    const r = await fetch(url, { headers: { 'user-agent': UA, range: 'bytes=0-0' }, redirect: 'follow' });
    if (r.ok || r.status === 206) {
      const cr = String(r.headers.get('content-range') || '');
      const n = Number(cr.split('/').pop() || r.headers.get('content-length') || 0);
      if (n > 0) return n;
    }
  } catch (e) {}
  return 0;
}

/** 给原版版本装 Forge（跑官方 installer，最稳） */
async function installForge(opts) {
  const { gameDir, mcVersion } = opts;
  const javaPath = opts.javaPath;
  const emit = opts.onProgress || (() => {});
  if (!javaPath || !exists(javaPath)) throw new Error('装 Forge 需要 Java，没找到可用的 Java');
  const parentJar = path.join(gameDir, 'versions', mcVersion, mcVersion + '.jar');
  if (!exists(parentJar)) throw new Error('本机 ' + mcVersion + ' 还没装完整（原版文件缺），先回版本库把它装完，再回来加加载器');

  emit({ phase: 'meta', text: '查 Forge 版本', percent: 4 });
  const metaUrls = [
    'https://bmclapi2.bangbang93.com/maven/net/minecraftforge/forge/maven-metadata.xml',
    'https://maven.minecraftforge.net/net/minecraftforge/forge/maven-metadata.xml'
  ];
  let r0 = null;
  for (const u of metaUrls) {
    try { const rr = await fetch(u, { headers: { 'user-agent': 'AI-Launcher/0.5' } }); if (rr.ok) { r0 = rr; break; } } catch (e) {}
  }
  if (!r0) throw new Error('拿不到 Forge 版本清单（镜像都没连上）');
  const xml = await r0.text();
  const all = [...xml.matchAll(/<version>([^<]+)<\/version>/g)].map(m => m[1])
    .filter(v => v.startsWith(mcVersion + '-'))
    .map(v => ({ full: v, fv: v.slice(mcVersion.length + 1) }))
    .filter(v => !/beta|alpha/i.test(v.fv));
  if (!all.length) throw new Error('Forge 没有适配 ' + mcVersion + ' 的正式版');
  // 页面上选了具体版本就装那个，选不到就明说，别偷偷装成最新的
  const wantLoad = opts.loaderVersion ? String(opts.loaderVersion).trim() : '';
  const normWant = wantLoad.replace(/^forge-/, '').replace(new RegExp('^' + mcVersion.replace(/\./g, '\\.') + '-'), '');
  let pick = normWant
    ? (all.find(x => x.full === wantLoad || x.fv === normWant || x.full === mcVersion + '-' + normWant) || null)
    : null;
  // BMCLAPI 的 maven-metadata 常常比 /forge/minecraft 列表慢一两个版本
  // （列表里已经有 47.4.30，清单却只到 47.4.29），这时直接探安装器，能下就装，别把用户挡回去
  if (normWant && !pick) {
    const guess = { full: mcVersion + '-' + normWant, fv: normWant };
    const probeUrl = 'https://bmclapi2.bangbang93.com/maven/net/minecraftforge/forge/' + guess.full + '/forge-' + guess.full + '-installer.jar';
    emit({ phase: 'meta', text: '清单里没有 ' + normWant + '，先探一下安装器', percent: 6 });
    const n = await remoteSize(probeUrl);
    if (n > 0) { emit({ phase: 'meta', text: '安装器能下（' + mb(n) + '），按 ' + normWant + ' 装', percent: 8 }); pick = guess; }
  }
  if (normWant && !pick) throw new Error('这个加载器版本（' + normWant + '）连安装器都下不到，回上一层换一个');
  if (!pick) pick = all[all.length - 1];
  const full = pick.full;

  const jarName = 'forge-' + full + '-installer.jar';
  const jarPath = path.join(gameDir, '.cache', jarName);
  const url = 'https://bmclapi2.bangbang93.com/maven/net/minecraftforge/forge/' + full + '/' + jarName;
  emit({ phase: 'client', text: '下载 Forge 安装器 ' + full, percent: 12 });
  await download(url, jarPath);

  const expectId = mcVersion + '-forge-' + pick.fv;
  // Forge 安装器要求游戏目录里有 launcher_profiles.json，没有就现造一个
  const lp = path.join(gameDir, 'launcher_profiles.json');
  if (!exists(lp)) {
    await fsp.writeFile(lp, JSON.stringify({ profiles: {}, settings: {}, version: 3, selectedProfile: '' }, null, 2));
  }
  await prefetchInstallerLibs(jarPath, gameDir, emit);
  emit({ phase: 'install', text: '正在跑 Forge 安装器（要下一堆库，慢慢来）', percent: 30 });
  const { execFile } = require('child_process');
  await new Promise((resolve, reject) => {
    const child = execFile(javaPath, ['-jar', jarPath, '--installClient', gameDir], { cwd: gameDir, maxBuffer: 1024 * 1024 * 32 }, (err, stdout, stderr) => {
      if (err) return reject(new Error('Forge 安装器失败：' + String(stderr || err.message).slice(-400)));
      resolve();
    });
    if (child.stdout) child.stdout.on('data', d => {
      const t = String(d).trim().split('\n').pop() || '';
      if (t) emit({ phase: 'install', text: t.slice(0, 90), percent: 60 });
    });
  });

  // 找装出来的版本目录
  let outId = expectId;
  const vdirs = fs.readdirSync(path.join(gameDir, 'versions')).filter(n => n.startsWith(mcVersion + '-forge'));
  if (!vdirs.includes(outId)) {
    if (!vdirs.length) throw new Error('Forge 安装器跑完了，但没生成版本目录');
    outId = vdirs.sort((a, b) => String(a).localeCompare(String(b), 'en', { numeric: true })).pop();
  }
  let javaVersion = 17;
  try {
    const pprof = JSON.parse(fs.readFileSync(path.join(gameDir, 'versions', mcVersion, 'launcher-profile.json'), 'utf8'));
    if (pprof.javaVersion) javaVersion = pprof.javaVersion;
  } catch {}
  const info = { id: outId, installedAt: Date.now(), type: 'release', loader: 'forge', loaderVersion: pick.fv, inheritsFrom: mcVersion, javaVersion };
  try { fs.writeFileSync(path.join(gameDir, 'versions', outId, 'launcher-profile.json'), JSON.stringify(info, null, 2)); } catch {}
  emit({ phase: 'done', text: 'Forge ' + pick.fv + ' 装好了', percent: 100 });
  return info;
}

/** 给原版版本装 NeoForge（同样跑官方 installer，走 BMCLAPI 镜像） */
async function installNeoForge(opts) {
  const { gameDir, mcVersion } = opts;
  const javaPath = opts.javaPath;
  const emit = opts.onProgress || (() => {});
  if (!javaPath || !exists(javaPath)) throw new Error('装 NeoForge 需要 Java，没找到可用的 Java');
  const parentJar = path.join(gameDir, 'versions', mcVersion, mcVersion + '.jar');
  if (!exists(parentJar)) throw new Error('本机 ' + mcVersion + ' 还没装完整（原版文件缺），先回版本库把它装完，再回来加加载器');

  emit({ phase: 'meta', text: '查 NeoForge 版本', percent: 4 });
  const API = 'https://bmclapi2.bangbang93.com';
  // 老版本（1.20.1 那条线）挂在 net/neoforged/forge 下，新版本在 net/neoforged/neoforge，
  // 以前只认老的，26.x 就被判成「没有正式版」。现在直接问 BMCLAPI 的 neoforge 列表，它把安装包路径都给了
  let list = null;
  try { list = await quickJson(API + '/neoforge/list/' + mcVersion); } catch (e) { list = null; }
  const stripMc = (x) => String(x || '').replace(mcVersion + '-', '').replace(mcVersion + '_', '');
  const all = (Array.isArray(list) ? list : []).map(x => ({
    raw: String((x && x.version) || ''),
    fv: stripMc(String((x && x.version) || '')).replace(/^neoforge-/, ''),
    full: String((x && x.rawVersion) || ''),
    path: String((x && x.installerPath) || '')
  })).filter(x => x.raw && !/beta|alpha/i.test(x.raw));
  if (!all.length) throw new Error('NeoForge 没有适配 ' + mcVersion + ' 的正式版');
  all.sort((a, b) => String(a.raw).localeCompare(String(b.raw), 'en', { numeric: true }));
  // 页面上选了具体版本就装那个，选不到就明说，别偷偷装成最新的
  const wantLoad = opts.loaderVersion ? String(opts.loaderVersion) : '';
  const hit = wantLoad ? all.find(x => x.raw === wantLoad || x.fv === wantLoad || x.full === wantLoad || x.full === 'neoforge-' + wantLoad) : null;
  if (wantLoad && !hit) throw new Error('这个加载器版本（' + wantLoad + '）在清单里没有了，回上一层重新选一个');
  const pick = hit || all[all.length - 1];
  const rawNoNeo = String(pick.full || pick.raw).replace(/^neoforge-/, '');
  const urls = [];
  if (pick.path) urls.push(/^https?:/i.test(pick.path) ? pick.path : API + pick.path);
  urls.push(API + '/maven/net/neoforged/neoforge/' + pick.raw + '/neoforge-' + pick.raw + '-installer.jar');
  urls.push(API + '/maven/net/neoforged/forge/' + rawNoNeo + '/forge-' + rawNoNeo + '-installer.jar');
  const jarPath = path.join(gameDir, '.cache', 'neoforge-' + pick.raw + '-installer.jar');
  emit({ phase: 'client', text: '下载 NeoForge 安装器 ' + pick.fv, percent: 12 });
  let got = false;
  for (const u of urls) {
    try { await download(u, jarPath); got = true; break; } catch (e) { /* 换下一个镜像路径 */ }
  }
  if (!got) throw new Error('NeoForge 安装器下不下来（镜像那边没这个版本的文件），换一个版本试试');

  const lp = path.join(gameDir, 'launcher_profiles.json');
  if (!exists(lp)) {
    await fsp.writeFile(lp, JSON.stringify({ profiles: {}, settings: {}, version: 3, selectedProfile: '' }, null, 2));
  }
  const vsSnap = new Set(fs.readdirSync(path.join(gameDir, 'versions')));
  await prefetchInstallerLibs(jarPath, gameDir, emit);
  emit({ phase: 'install', text: '正在跑 NeoForge 安装器（要下一堆库，慢慢来）', percent: 30 });
  const { execFile } = require('child_process');
  await new Promise((resolve, reject) => {
    const child = execFile(javaPath, ['-jar', jarPath, '--installClient', gameDir], { cwd: gameDir, maxBuffer: 1024 * 1024 * 32 }, (err, stdout, stderr) => {
      if (err) return reject(new Error('NeoForge 安装器失败：' + String(stderr || err.message).slice(-400)));
      resolve();
    });
    if (child.stdout) child.stdout.on('data', d => {
      const t = String(d).trim().split('\n').pop() || '';
      if (t) emit({ phase: 'install', text: t.slice(0, 90), percent: 60 });
    });
  });

  const vsRoot = path.join(gameDir, 'versions');
  let outId = '';
  {
    // 新版 NeoForge 的目录叫 neoforge-26.3.0.119（不是 26.3-neoforge-...），所以别看前缀，只认「新冒出来的」
    const after = fs.readdirSync(vsRoot).filter(n => !vsSnap.has(n) && n !== 'installer-unzip');
    const withJson = after.filter(n => exists(path.join(vsRoot, n, n + '.json')));
    const pool = withJson.length ? withJson : after;
    const best = pool.find(n => n.indexOf(pick.fv) >= 0);
    outId = best || pool[pool.length - 1] || '';
  }
  if (!outId) for (const n of fs.readdirSync(vsRoot)) {
    if (n.indexOf(pick.fv) >= 0 && exists(path.join(vsRoot, n, n + '.json'))) { outId = n; break; }
  }
  if (!outId) throw new Error('NeoForge 安装器跑完了，但没生成版本目录');
  // 只有 1.20.1 那条线沿用了 forge 的构件名（1.20.1-forge-47.1.x），改成 neoforge 更好认；新版保持安装器自己的名字
  // 安装器自己起的名字有两种（neoforge-26.3.0.119 / 1.20.1-forge-47.1.x），统一叫 26.3-neoforge-26.3.0.119，跟 Forge 那边对齐
  const niceId = mcVersion + '-neoforge-' + pick.fv;
  try {
    if (outId !== niceId) {
      const oldDir = path.join(vsRoot, outId);
      const newDir = path.join(vsRoot, niceId);
      if (!fs.existsSync(newDir)) {
        const oldJson = path.join(oldDir, outId + '.json');
        if (exists(oldJson)) {
          const j = JSON.parse(fs.readFileSync(oldJson, 'utf8'));
          j.id = niceId;
          fs.writeFileSync(oldJson, JSON.stringify(j, null, 2));
          fs.renameSync(oldJson, path.join(oldDir, niceId + '.json'));
        }
        fs.renameSync(oldDir, newDir);
        outId = niceId;
      }
    }
  } catch {}
  // Java 跟着本体走（26.3 要 25），别再写死 17，不然启动器会挑个太老的 Java 让游戏崩
  let javaVersion = 17;
  try {
    const pprof = JSON.parse(fs.readFileSync(path.join(gameDir, 'versions', mcVersion, 'launcher-profile.json'), 'utf8'));
    if (pprof.javaVersion) javaVersion = pprof.javaVersion;
  } catch {}
  const info = { id: outId, installedAt: Date.now(), type: 'release', loader: 'neoforge', loaderVersion: pick.fv, inheritsFrom: mcVersion, javaVersion };
  try { fs.writeFileSync(path.join(gameDir, 'versions', outId, 'launcher-profile.json'), JSON.stringify(info, null, 2)); } catch {}
  emit({ phase: 'done', text: 'NeoForge ' + pick.fv + ' 装好了', percent: 100 });
  return info;
}

async function extractNatives(jars, destDir) {
  const { execFile } = require('child_process');
  const script = jars.map(j => `Expand-Archive -LiteralPath '${j.replace(/'/g, "''")}' -DestinationPath '${destDir.replace(/'/g, "''")}' -Force -ErrorAction SilentlyContinue`).join(';');
  await new Promise((resolve) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true }, () => resolve());
  });
  // 只留动态库
  const files = await fsp.readdir(destDir, { withFileTypes: true });
  for (const f of files) {
    if (f.isFile() && !/\.(dll|so|dylib)$/i.test(f.name)) {
      try { await fsp.unlink(path.join(destDir, f.name)); } catch {}
    }
  }
}

/* ---------------- 启动 ---------------- */
function pickJava(installedJavas, requiredMajor) {
  if (!installedJavas || !installedJavas.length) return null;
  const exact = installedJavas.filter(j => j.major === requiredMajor);
  if (exact.length) return exact[0];
  const newer = installedJavas.filter(j => j.major > requiredMajor).sort((a, b) => a.major - b.major);
  if (newer.length) return newer[0];
  const older = installedJavas.filter(j => j.major < requiredMajor).sort((a, b) => b.major - a.major);
  return older[0] || installedJavas[0];
}

function subst(str, vars) {
  return String(str).replace(/\$\{([^}]+)\}/g, (m, k) => (k in vars ? vars[k] : m));
}

function flattenArgs(list, vars) {
  const out = [];
  for (const item of list || []) {
    if (typeof item === 'string') out.push(subst(item, vars));
    else if (item && rulesOk(item.rules)) {
      const v = item.value;
      if (Array.isArray(v)) v.forEach(x => out.push(subst(x, vars)));
      else if (typeof v === 'string') out.push(subst(v, vars));
    }
  }
  return out;
}

async function buildLaunch(opts) {
  const { gameDir, id, username, uuid, accessToken, userType, memoryMB, javaPath, width, height } = opts;
  const vdir = path.join(gameDir, 'versions', id);
  const resolved = resolveVersion(gameDir, id);
  const json = resolved.json;
  const base = resolved.base;

  const libDir = path.join(gameDir, 'libraries');
  const classpath = [];
  // Forge/NeoForge 这类版本：加载器自己的库走模块路径（-p），不能塞进 -cp，否则会被当成 unnamed module
  const jvmList = (json.arguments && json.arguments.jvm) || [];
  const moduleMode = jvmList.some(x => x === '-p' || x === '--module-path');
  // 模块模式（Forge/NeoForge）也要把加载器自己的库放进 legacyClassPath：
  // BootstrapLauncher 靠它去 ServiceLoader 找 fmlloader 的实现，缺了就直接 No value present
  let cpLibs = json.libraries || [];
  for (const lib of cpLibs) {
    if (!rulesOk(lib.rules)) continue;
    if (lib.downloads && lib.downloads.artifact && lib.downloads.artifact.path) {
      classpath.push(path.join(libDir, lib.downloads.artifact.path));
    } else if (lib.name) {
      classpath.push(path.join(libDir, libPath(lib)));
    }
  }
  const jar = path.join(gameDir, 'versions', base, base + '.jar');
  if (exists(jar)) classpath.push(jar);

  const nativesDir = path.join(gameDir, 'versions', base, base + '-natives');
  const assetIndex = json.assetIndex ? json.assetIndex.id : (json.assets || 'legacy');

  const vars = {
    auth_player_name: username,
    version_name: id,
    game_directory: gameDir,
    assets_root: path.join(gameDir, 'assets'),
    assets_index_name: assetIndex,
    auth_uuid: uuid,
    auth_access_token: accessToken,
    auth_session: accessToken,
    user_type: userType || 'legacy',
    version_type: json.type || 'release',
    user_properties: '{}',
    natives_directory: nativesDir,
    launcher_name: 'AI-Launcher',
    launcher_version: '0.3',
    classpath: classpath.join(';'),
    library_directory: path.join(gameDir, 'libraries'),
    classpath_separator: ';',
    version_name_id: id,
    resolution_width: String(width || 1280),
    resolution_height: String(height || 720)
  };

  const jvmArgs = [];
  jvmArgs.push('-Xmx' + (memoryMB || 4096) + 'm', '-Xms1024m');
  jvmArgs.push('-Djava.library.path=' + nativesDir);
  jvmArgs.push('-Dminecraft.launcher.brand=' + vars.launcher_name, '-Dminecraft.launcher.version=' + vars.launcher_version);
  jvmArgs.push('-Dfile.encoding=UTF-8');

  if (json.arguments && json.arguments.jvm) {
    if (moduleMode) {
      jvmArgs.push('-DlegacyClassPath=' + vars.classpath, '-DlegacyClassPath.separator=;');
      try {
        const cpFile = path.join(gameDir, '.cache', id + '-classpath.txt');
        await ensureDir(path.dirname(cpFile));
        await fsp.writeFile(cpFile, classpath.join('\n'));
        jvmArgs.push('-DlegacyClassPath.file=' + cpFile);
      } catch {}
    }
    let flat = flattenArgs(json.arguments.jvm, vars);
    if (moduleMode) {
      // 模块模式下绝不能有 -cp：否则 Forge 的加载器库会落到 unnamed module，
      // 触发 InaccessibleObjectException，同时让 BootstrapLauncher 找不到 fml 的入口
      const keep = [];
      for (let i = 0; i < flat.length; i++) {
        if (flat[i] === '-cp' || flat[i] === '-classpath') { i++; continue; }
        // ignoreList 里 ${version_name}.jar 在 Forge 版本上指不到真正的客户端 jar，
        // 不补的话原版 jar 会被当成独立模块，和 FML 的 minecraft 模块撞包
        if (flat[i].startsWith('-DignoreList=') && !flat[i].includes(base + '.jar')) {
          keep.push(flat[i] + ',' + base + '.jar');
          continue;
        }
        keep.push(flat[i]);
      }
      flat = keep;
    }
    jvmArgs.push(...flat);
  } else {
    jvmArgs.push('-Djava.library.path=' + nativesDir, '-cp', vars.classpath);
  }

  let gameArgs = [];
  if (json.arguments && json.arguments.game) {
    gameArgs = flattenArgs(json.arguments.game, vars);
  } else if (json.minecraftArguments) {
    gameArgs = json.minecraftArguments.split(' ').map(a => subst(a, vars));
  }
  if (!gameArgs.includes('--width')) gameArgs.push('--width', vars.resolution_width, '--height', vars.resolution_height);

  // 外置登录（authlib-injector）等额外 JVM 参数
  if (Array.isArray(opts.jvmExtra) && opts.jvmExtra.length) {
    jvmArgs.push(...opts.jvmExtra);
  }

  return { javaPath, args: [...jvmArgs, json.mainClass, ...gameArgs], mainClass: json.mainClass };
}

/** 版本隔离：把 gameDir/mods 做成指向 versions/<id>/mods 的目录联接，游戏只看到这个版本的模组 */
function syncModsLink(gameDir, id) {
  if (process.platform !== 'win32') return;
  const { execFileSync } = require('child_process');
  const target = path.join(gameDir, 'versions', id, 'mods');
  const link = path.join(gameDir, 'mods');
  try { fs.mkdirSync(target, { recursive: true }); } catch { return; }
  let st = null;
  try { st = fs.lstatSync(link); } catch {}
  if (st) {
    if (st.isSymbolicLink()) {
      try { execFileSync('cmd', ['/c', 'rmdir', link], { windowsHide: true }); } catch { return; }
    } else if (st.isDirectory()) {
      // 老的公共 mods 目录：内容搬到这个版本自己的目录，再换成联接
      try {
        for (const f of fs.readdirSync(link)) {
          const src = path.join(link, f);
          if (fs.statSync(src).isFile()) {
            const dest = path.join(target, f);
            if (!fs.existsSync(dest)) fs.renameSync(src, dest);
          }
        }
        execFileSync('cmd', ['/c', 'rmdir', link], { windowsHide: true });
      } catch { return; }
    } else { return; }
  }
  try { execFileSync('cmd', ['/c', 'mklink', '/J', link, target], { windowsHide: true }); } catch {}
}

async function launch(opts) {
  const { javaPath } = opts;
  if (!javaPath || !exists(javaPath)) throw new Error('找不到 Java：' + javaPath);
  syncModsLink(opts.gameDir, opts.id);
  const { args } = await buildLaunch(opts);
  const logPath = path.join(opts.gameDir, 'logs', 'launcher-' + Date.now() + '.log');
  await ensureDir(path.dirname(logPath));
  const out = fs.createWriteStream(logPath, { flags: 'a' });
  const child = spawn(javaPath, args, {
    cwd: opts.gameDir,
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: false
  });
  const startedAt = Date.now();
  if (typeof opts.onExit === 'function') {
    child.on('exit', (code, signal) => {
      try { opts.onExit({ code, signal, log: logPath, elapsed: Date.now() - startedAt, pid: child.pid, id: opts.id }); } catch {}
    });
  }
  child.stdout.pipe(out);
  child.stderr.pipe(out);
  child.unref();
  return { pid: child.pid, log: logPath, args };
}

function jobRunning() { return !!(JOB && !JOB.cancelled); }
/* 轻量取 JSON：用 Node 自己的 https，8 秒不放就断，专门给“顺手查一下”的清单用
   （不用全局 fetch，避免 Electron 网络层抽风把界面一起挂住） */
function quickJson(rawUrl, depth) {
  depth = depth || 0;
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(rawUrl); } catch (e) { return reject(e); }
    const mod = u.protocol === 'https:' ? https : http;
    const req = mod.get(u, { headers: { 'user-agent': UA }, timeout: 8000 }, (res) => {
      const code = res.statusCode || 0;
      if ([301, 302, 303, 307, 308].includes(code) && res.headers.location && depth < 4) {
        res.resume();
        return resolve(quickJson(new URL(res.headers.location, u).toString(), depth + 1));
      }
      let s = '';
      res.setEncoding('utf8');
      res.on('data', d => { s += d; });
      res.on('end', () => {
        if (code < 200 || code >= 300) return reject(new Error('HTTP ' + code));
        try { resolve(JSON.parse(s)); } catch (e) { reject(new Error('返回的数据看不懂')); }
      });
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
  });
}

/* 查某个游戏版本能用哪些加载器、各自有哪些加载器版本（版本详情页的选择框用） */
async function listLoaders(mcVersion) {
  const out = { fabric: [], quilt: [], forge: [], neoforge: [], errors: {} };
  const run = async (key, fn) => {
    let timer = null;
    try {
      // 查版本清单是“顺手查一下”，不能把界面卡死：单家最多等 9 秒
      const val = await Promise.race([
        fn(),
        new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('timeout')), 9000); })
      ]);
      out[key] = val;
    } catch (e) {
      out.errors[key] = /timeout/.test(String(e && e.message)) ? '网络太慢，没查出来' : String((e && e.message) || e).slice(0, 100);
    } finally {
      if (timer) clearTimeout(timer);
    }
  };
  const mc = String(mcVersion || '');
  await Promise.all([
    run('fabric', async () => {
      const j = await quickJson('https://meta.fabricmc.net/v2/versions/loader/' + mc);
      return (j || []).filter(x => x && x.loader).slice(0, 120).map(x => ({ v: x.loader.version, beta: !x.loader.stable }))
        .sort((a, b) => (a.beta ? 1 : 0) - (b.beta ? 1 : 0)).slice(0, 60);
    }),
    run('quilt', async () => {
      const j = await quickJson('https://meta.quiltmc.org/v3/versions/loader/' + mc);
      return (j || []).filter(x => x && x.loader).slice(0, 120).map(x => ({ v: x.loader.version, beta: /beta|alpha|rc/i.test(x.loader.version) }))
        .sort((a, b) => (a.beta ? 1 : 0) - (b.beta ? 1 : 0)).slice(0, 60);
    }),
    run('forge', async () => {
      const j = await quickJson('https://bmclapi2.bangbang93.com/forge/minecraft/' + mc);
      return (j || []).map(x => String((x && x.version) || '')).filter(v => v && !/beta|alpha/i.test(v))
        .reverse().slice(0, 60).map(v => ({ v, full: mc + '-' + v }));
    }),
    run('neoforge', async () => {
      const j = await quickJson('https://bmclapi2.bangbang93.com/neoforge/list/' + mc);
      const strip = v => String(v || '').replace(mc + '-', '').replace(mc + '_', '');
      return (j || []).map(x => ({ v: strip(x && x.version), full: String((x && x.rawVersion) || ''), raw: String((x && x.version) || '') }))
        .filter(x => x.v && !/beta|alpha/i.test(x.v)).reverse().slice(0, 60);
    })
  ]);
  return out;
}

module.exports = { jobRunning, endJob, install, installFabric, installQuilt, installForge, installNeoForge, listLoaders, launch, buildLaunch, pickJava, mirrored, fetchJson, download, exists, resolveVersion, missingBaseOf, cancelCurrent, syncModsLink, setDownloadSource, downloadSource };