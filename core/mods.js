'use strict';
/* 模组 / 光影 / 资源包：直接对接 Modrinth 开放接口，真下载、真安装 */
const fs = require('fs');
const path = require('path');
const https = require('https');

const API = 'https://api.modrinth.com/v2';
const UA = 'AI-Launcher/0.5 (local; contact: none)';

const FOLDER = {
  mod: 'mods',
  shader: 'shaderpacks',
  resourcepack: 'resourcepacks',
  datapack: 'datapacks',
  modpack: 'modpacks'
};

async function api(url) {
  const r = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'application/json' } });
  if (!r.ok) throw new Error('Modrinth 返回 HTTP ' + r.status);
  return r.json();
}

/** 搜索：type = mod | shader | resourcepack */
async function search(opt = {}) {
  const type = opt.type || 'mod';
  const f = [['project_type:' + type]];
  if (opt.loader && type === 'mod') f.push(['categories:' + opt.loader]);
  if (opt.gameVersion) f.push(['versions:' + opt.gameVersion]);
  // facets 是嵌套数组的 JSON，必须整体 URL 编码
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
      versions: h.versions ? h.versions.slice(-6) : [],
      author: h.author
    }))
  };
}

/** 取某个项目在指定加载器/版本下的可下载文件 */
async function pickFile(projectId, opt = {}) {
  const parts = [];
  if (opt.loader) parts.push('loaders=' + encodeURIComponent(JSON.stringify([opt.loader])));
  if (opt.gameVersion) parts.push('game_versions=' + encodeURIComponent(JSON.stringify([opt.gameVersion])));
  const url = API + '/project/' + projectId + '/version' + (parts.length ? '?' + parts.join('&') : '');
  const list = await api(url);
  if (!list.length) return null;
  const v = list[0];
  const file = (v.files || []).find(f => f.primary) || (v.files || [])[0];
  if (!file) return null;
  return {
    versionName: v.version_number,
    versionId: v.id,
    gameVersions: v.game_versions,
    loaders: v.loaders,
    url: file.url,
    filename: file.filename,
    size: file.size,
    dependencies: (v.dependencies || []).filter(d => d.dependency_type === 'required' && d.project_id)
      .map(d => d.project_id)
  };
}

function downloadTo(url, dest, redirects = 0) {
  return new Promise((resolve, reject) => {
    if (redirects > 4) return reject(new Error('重定向过多'));
    https.get(url, { headers: { 'User-Agent': UA } }, res => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        return resolve(downloadTo(res.headers.location, dest, redirects + 1));
      }
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error('下载失败 HTTP ' + res.statusCode));
      }
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      const tmp = dest + '.part';
      const out = fs.createWriteStream(tmp);
      res.pipe(out);
      out.on('finish', () => out.close(() => {
        try { fs.renameSync(tmp, dest); } catch (e) { return reject(e); }
        resolve(dest);
      }));
      out.on('error', reject);
    }).on('error', reject);
  });
}

/** 目录：模组按版本隔离（versions/<id>/mods），光影/资源包/数据包是全局的（游戏只读根目录） */
function folderFor(gameDir, type, versionId) {
  const sub = FOLDER[type] || 'mods';
  if (type === 'mod' && versionId) return path.join(gameDir, 'versions', String(versionId), sub);
  return path.join(gameDir, sub);
}

/** 安装一个项目（含必需依赖），返回装上的文件名 */
async function install(opt) {
  const { gameDir, projectId, type = 'mod', loader, gameVersion, versionId } = opt;
  const folder = folderFor(gameDir, type, versionId);
  const done = [];

  async function one(pid, depth) {
    if (depth > 2) return;
    const pf = await pickFile(pid, { loader, gameVersion });
    if (!pf) throw new Error('这个项目没有适配『' + (loader || '当前') + ' + ' + (gameVersion || '该版本') + '』的文件');
    const safeName = path.basename(String(pf.filename || '').replace(/\\/g, '/'));
    if (!safeName || safeName === '.' || safeName === '..') throw new Error('这个文件的名字不对，没法装：' + pf.filename);
    const dest = path.join(folder, safeName);
    if (!fs.existsSync(dest)) {
      await downloadTo(pf.url, dest);
      done.push({ file: safeName, size: pf.size, version: pf.versionName });
    }
    for (const d of pf.dependencies) {
      try { await one(d, depth + 1); } catch {}
    }
  }

  await one(projectId, 0);
  return done;
}

function listInstalled(gameDir, type = 'mod', versionId) {
  const folder = folderFor(gameDir, type, versionId);
  const out = [];
  try {
    for (const f of fs.readdirSync(folder, { withFileTypes: true })) {
      if (!f.isFile() || !/\.(jar|zip)$/i.test(f.name)) continue;
      const st = fs.statSync(path.join(folder, f.name));
      out.push({ name: f.name, sizeMB: +(st.size / 1048576).toFixed(2), mtime: st.mtimeMs });
    }
  } catch {}
  return out.sort((a, b) => b.mtime - a.mtime);
}

function remove(gameDir, type, filename, versionId) {
  const folder = folderFor(gameDir, type, versionId);
  const p = path.join(folder, path.basename(filename));
  if (fs.existsSync(p)) fs.unlinkSync(p);
  return true;
}

/** 改 options.txt / optionsshaders.txt 里的某个键，返回是否成功写入 */
function setKeyFile(file, sep, key, value, seedLines) {
  let lines = [];
  try { lines = fs.readFileSync(file, 'utf8').split(/\r?\n/); } catch {}
  if (!lines.length) lines = (seedLines || []).slice();
  const head = key + sep;
  let hit = false;
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].startsWith(head)) { lines[i] = head + value; hit = true; break; }
  }
  if (!hit) lines.push(head + value);
  fs.writeFileSync(file, lines.filter((l, i) => l !== '' || i < lines.length - 1).join('\n'));
  return true;
}

/**
 * 装完直接启用：资源包写进 options.txt 的 resourcePacks，光影写 shaderPack
 * （Iris/OptiFine 认 optionsshaders.txt，老版 OptiFine 认 options.txt，两个都写，多写一份不会坏事）
 */
function enableInOptions(gameDir, type, filename) {
  const name = path.basename(filename);
  try {
    if (type === 'resourcepack') {
      const file = path.join(gameDir, 'options.txt');
      let lines = [];
      try { lines = fs.readFileSync(file, 'utf8').split(/\r?\n/); } catch {}
      if (!lines.length) lines = ['version:3465'];
      const id = 'file/' + name;
      let done = false;
      for (let i = 0; i < lines.length; i++) {
        if (!lines[i].startsWith('resourcePacks:')) continue;
        let arr;
        try { arr = JSON.parse(lines[i].slice('resourcePacks:'.length)); } catch { arr = ['vanilla']; }
        if (!Array.isArray(arr)) arr = ['vanilla'];
        if (!arr.includes(id)) arr.push(id);
        lines[i] = 'resourcePacks:' + JSON.stringify(arr);
        done = true;
        break;
      }
      if (!done) lines.push('resourcePacks:' + JSON.stringify(['vanilla', id]));
      fs.writeFileSync(file, lines.join('\n'));
      return true;
    }
    if (type === 'shader') {
      const pack = name.replace(/\.zip$/i, '');
      setKeyFile(path.join(gameDir, 'optionsshaders.txt'), '=', 'shaderPack', pack, ['#V4']);
      const opt = path.join(gameDir, 'options.txt');
      if (fs.existsSync(opt)) setKeyFile(opt, ':', 'shaderPack', pack, []);
      return true;
    }
  } catch {}
  return false;
}

/** 判断已装版本带的是什么加载器 */
function loaderOf(gameDir, id) {
  const vdir = path.join(gameDir, 'versions', id);
  const name = id.toLowerCase();
  if (name.includes('neoforge')) return 'neoforge';
  if (name.includes('fabric')) return 'fabric';
  if (name.includes('forge')) return 'forge';
  if (name.includes('quilt')) return 'quilt';
  try {
    const json = JSON.parse(fs.readFileSync(path.join(vdir, id + '.json'), 'utf8'));
    const libs = (json.libraries || []).map(l => l.name || '').join(' ');
    if (/net\.neoforged/.test(libs)) return 'neoforge';
    if (/net\.fabricmc/.test(libs)) return 'fabric';
    if (/net\.minecraftforge/.test(libs)) return 'forge';
    if (/org\.quiltmc/.test(libs)) return 'quilt';
    return json.inheritsFrom ? 'modded' : 'vanilla';
  } catch {
    return 'unknown';
  }
}

module.exports = { search, pickFile, install, listInstalled, remove, loaderOf, folderFor, enableInOptions, FOLDER };