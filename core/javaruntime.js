'use strict';
/* 官方 / 国内镜像 Java 运行时下载：只装到 launcher 自己的 runtime 目录，不碰系统环境、不写 C 盘 */
const fs = require('fs');
const path = require('path');
const { listZip, extractZip } = require('./modpack');

const ALL_URL = 'https://launchermeta.mojang.com/v1/products/java-runtime/2ec0cc96c44e5a76b9c8b7c39df7210883d12871/all.json';
const PLATFORM = 'windows-x64';
/* 清华 Adoptium 镜像：国内通常 5–10 MB/s，比 Mojang 直连快一个量级 */
const TUNA = process.env.AI_JAVA_MIRROR || 'https://mirrors.tuna.tsinghua.edu.cn/Adoptium/';

/* 大版本 → 官方组件名（前面的优先级高，取第一个存在的） */
const CANDIDATES = {
  8: ['jre-legacy'],
  16: ['java-runtime-alpha'],
  17: ['java-runtime-gamma', 'java-runtime-beta'],
  21: ['java-runtime-delta', 'java-runtime-gamma-snapshot'],
  25: ['java-runtime-epsilon']
};

const APPROX = { 8: 45, 16: 80, 17: 45, 21: 50, 25: 56 };
const LABEL = { 8: 'Java 8', 16: 'Java 16', 17: 'Java 17', 21: 'Java 21', 25: 'Java 25' };

function meta(major) {
  return { major: major, label: LABEL[major] || ('Java ' + major), approxMB: APPROX[major] || 100 };
}

async function getJson(url, timeoutMs) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeoutMs || 30000);
  try {
    const r = await fetch(url, { signal: ctl.signal });
    if (!r.ok) throw new Error('HTTP ' + r.status + ' ' + url);
    return await r.json();
  } finally { clearTimeout(t); }
}

function cancelErr() {
  const e = new Error('已取消下载');
  e.canceled = true;
  return e;
}

/* ---------------- 一、清华镜像（一个 zip，几秒下完） ---------------- */

function verScore(name) {
  // 从 OpenJDK25U-jre_x64_windows_hotspot_25.0.5.1_2.zip 里抠出版本号，用来挑最新的
  const m = String(name).match(/(\d+u\d+b\d+|\d+\.\d+(?:\.\d+)*(?:_\d+)?)/);
  if (!m) return [0];
  return m[1].split(/[._u b]+/).filter(Boolean).map(Number);
}
function cmpScore(a, b) {
  const n = Math.max(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const x = a[i] || 0, y = b[i] || 0;
    if (x !== y) return x - y;
  }
  return 0;
}

async function mirrorInstall(major, dest, opt) {
  const isCanceled = (opt && opt.isCanceled) || (() => false);
  const onProgress = (opt && opt.onProgress) || (() => {});

  const base = TUNA + major + '/jre/x64/windows/';
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 20000);
  let html = '';
  try {
    const r = await fetch(base, { signal: ctl.signal });
    if (!r.ok) throw new Error('镜像目录 HTTP ' + r.status);
    html = await r.text();
  } finally { clearTimeout(timer); }

  const names = [];
  const re = /href="([^"]+\.zip)"/g;
  let m;
  while ((m = re.exec(html))) {
    if (!/\.zip$/i.test(m[1])) continue;
    names.push(decodeURIComponent(m[1]));
  }
  if (!names.length) throw new Error('镜像目录里没找到 java ' + major + ' 的压缩包');
  names.sort((a, b) => cmpScore(verScore(a), verScore(b)));
  const pick = names[names.length - 1];
  const url = base + encodeURIComponent(pick);

  onProgress({ phase: 'mirror', percent: 0, done: 0, total: 0, detail: '清华镜像 · ' + pick });

  const r = await fetch(url);
  if (!r.ok) throw new Error('镜像下载 HTTP ' + r.status);
  const total = Number(r.headers.get('content-length') || 0) || 0;
  const chunks = [];
  let got = 0;
  if (r.body && typeof r.body[Symbol.asyncIterator] === 'function') {
    for await (const c of r.body) {
      if (isCanceled()) throw cancelErr();
      const b = Buffer.from(c);
      chunks.push(b);
      got += b.length;
      onProgress({
        phase: 'mirror', done: got, total,
        percent: total ? Math.min(99, Math.round(got / total * 100)) : 0,
        detail: '清华镜像 · ' + pick
      });
    }
  } else {
    const b = Buffer.from(await r.arrayBuffer());
    chunks.push(b);
    got = b.length;
  }
  if (isCanceled()) throw cancelErr();

  const zip = Buffer.concat(chunks);
  if (total && zip.length !== total) throw new Error('压缩包不完整（' + zip.length + '/' + total + '）');

  // 解压（zip 里有一层 jdk-xx-jre/ 顶层目录，剥掉）
  const entries = listZip(zip);
  const first = entries.find(e => e.name.indexOf('/') > 0);
  const prefix = first ? first.name.split('/')[0] + '/' : '';
  onProgress({ phase: 'unzip', percent: 0, filesDone: 0, files: 0, detail: '解压中…' });
  let n = 0;
  extractZip(zip, dest, prefix, (i, all, rel) => {
    n = i;
    onProgress({ phase: 'unzip', percent: Math.round(i / all * 100), filesDone: i, files: all, detail: rel });
  });

  const exe = path.join(dest, 'bin', 'java.exe');
  if (!fs.existsSync(exe)) throw new Error('解压完没找到 bin\\java.exe');
  onProgress({ phase: 'done', percent: 100, filesDone: n, files: n, detail: '完成' });
  return { ok: true, path: exe, dir: dest, major, source: 'mirror', component: pick, sizeMB: Math.round(zip.length / 1048576) };
}

/* ---------------- 二、Mojang 官方源（逐文件，慢但最正） ---------------- */

async function loadManifest(major) {
  const all = await getJson(ALL_URL, 30000);
  const plat = all[PLATFORM] || {};
  for (const name of (CANDIDATES[major] || [])) {
    const arr = plat[name];
    if (Array.isArray(arr) && arr[0] && arr[0].manifest) {
      const mf = await getJson(arr[0].manifest.url, 30000);
      return { component: name, manifestUrl: arr[0].manifest.url, files: mf.files || {} };
    }
  }
  throw new Error('Mojang 那边没有 Java ' + major + ' 的官方运行时');
}

async function mojangInstall(major, dest, opt) {
  const isCanceled = (opt && opt.isCanceled) || (() => false);
  const onProgress = (opt && opt.onProgress) || (() => {});
  const { component, files } = await loadManifest(major);

  const list = [];
  let total = 0;
  for (const rel of Object.keys(files)) {
    const f = files[rel];
    if (!f || f.type !== 'file') continue;
    const dl = f.downloads && f.downloads.raw;
    if (!dl || !dl.url) continue;
    list.push({ rel: rel.replace(/\//g, path.sep), url: dl.url, size: dl.size || 0 });
    total += dl.size || 0;
  }
  if (!list.length) throw new Error('运行时清单是空的，稍后再试');

  let done = 0, filesDone = 0, last = 0;
  const report = (force) => {
    const now = Date.now();
    if (!force && now - last < 200) return;
    last = now;
    onProgress({
      phase: 'mojang', component, done, total,
      files: list.length, filesDone,
      percent: total ? Math.min(100, Math.round(done / total * 100)) : 0,
      detail: 'Mojang 官方源 · ' + filesDone + '/' + list.length
    });
  };
  report(true);

  const CONC = 8;
  let idx = 0;
  const failures = [];
  let canceled = false;

  async function grab(it, out) {
    let lastErr = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      if (isCanceled()) throw cancelErr();
      try {
        const r = await fetch(it.url);
        if (!r.ok) throw new Error('HTTP ' + r.status);
        const buf = Buffer.from(await r.arrayBuffer());
        if (it.size && buf.length !== it.size) throw new Error('大小不对 ' + buf.length + '/' + it.size);
        fs.writeFileSync(out, buf);
        return;
      } catch (e) {
        if (e && e.canceled) throw e;
        lastErr = e;
        await new Promise(r => setTimeout(r, 1000 * (attempt + 1)));
      }
    }
    throw lastErr || new Error('下载失败');
  }

  async function worker() {
    while (true) {
      if (canceled) return;
      if (isCanceled()) { canceled = true; return; }
      const i = idx++;
      if (i >= list.length) return;
      const it = list[i];
      const out = path.join(dest, it.rel);
      try {
        if (it.size && fs.existsSync(out) && fs.statSync(out).size === it.size) {
          done += it.size; filesDone++; report(false); continue;
        }
      } catch {}
      fs.mkdirSync(path.dirname(out), { recursive: true });
      try {
        await grab(it, out);
        done += it.size; filesDone++;
        report(false);
      } catch (e) {
        if (e && e.canceled) { canceled = true; return; }
        failures.push(it.rel + ' · ' + ((e && e.message) || e));
      }
    }
  }

  await Promise.all(Array.from({ length: CONC }, () => worker()));
  if (canceled) return { ok: false, canceled: true, error: '已取消下载', sizeMB: Math.round(done / 1048576) };

  const exe = path.join(dest, 'bin', 'java.exe');
  if (!failures.length) {
    if (!fs.existsSync(exe)) return { ok: false, error: '下完了但没找到 bin\\java.exe，可能被杀软拦了' };
    report(true);
    return { ok: true, path: exe, dir: dest, component, major, source: 'mojang', sizeMB: Math.round(done / 1048576) };
  }
  return {
    ok: false, partial: true, sizeMB: Math.round(done / 1048576),
    error: '有 ' + failures.length + ' 个文件没下下来（' + failures.slice(0, 2).join('；') + '）。已经下好的留着，再点一次会接着下。'
  };
}

/* ---------------- 对外：先镜像，失败自动回落官方 ---------------- */

async function install(major, destRoot, opt) {
  opt = opt || {};
  // 这套自动下载只认 Windows 的运行时包；Mac 上别去下 windows-x64，给一句人话让用户自己装
  if (process.platform !== 'win32') {
    return { ok: false, error: 'Mac 版不自动下 Java。去 temurin.adoptium.net 装一个 Java 21 或 25，装完启动器会自动认出来。' };
  }
  const dest = path.join(destRoot, 'java' + major);
  fs.mkdirSync(dest, { recursive: true });
  // 没下完的目录先标记成半成品，检测程序会跳过它，免得用户选到一个缺文件的 Java
  const marker = path.join(dest, '.ai-incomplete');
  try { fs.writeFileSync(marker, new Date().toISOString()); } catch {}

  let mirrorErr = null;
  try {
    const r = await mirrorInstall(major, dest, opt);
    if (r && r.ok) { try { fs.unlinkSync(marker); } catch {} return r; }
  } catch (e) {
    if (e && e.canceled) return { ok: false, canceled: true, error: '已取消下载' };
    mirrorErr = e;
    if (opt.onNotice) opt.onNotice('镜像不可用，改用 Mojang 官方源（' + (e.message || e) + '）');
  }

  const r2 = await mojangInstall(major, dest, opt);
  if (r2 && r2.ok) { try { fs.unlinkSync(marker); } catch {} }
  if (r2 && !r2.ok && !r2.canceled && mirrorErr) r2.error = (r2.error || '') + '（镜像也失败了：' + mirrorErr.message + '）';
  return r2;
}

module.exports = { install, meta, loadManifest, LABEL, APPROX };