const { app, BrowserWindow, ipcMain, shell, dialog } = require('electron');
const path = require('path');
const fs = require('fs');
const mc = require('./core/mc');
const auth = require('./core/auth');
const mods = require('./core/mods');
const modpack = require('./core/modpack');
const savesworld = require('./core/savesworld');
const diagnose = require('./core/diagnose');
const { detectJavas, probe } = require('./core/java');

// macOS 上可执行文件在 xxx.app/Contents/MacOS 里，数据目录要落在 .app 旁边，不能塞进包里
const APP_DIR = app.isPackaged
  ? (process.platform === 'darwin' ? path.resolve(process.execPath, '../../..') : path.dirname(process.execPath))
  : __dirname;

// 便携模式：所有用户数据（账号缓存、日志、WebView 缓存）都放在程序旁边，不写系统盘
const dataDir = path.join(APP_DIR, 'userData');
app.setPath('userData', dataDir);
app.setPath('sessionData', dataDir);

// 游戏文件放在程序旁边的 minecraft 文件夹里
const GAME_DIR = path.join(APP_DIR, 'minecraft');
// 便携 Java：放在程序旁边 runtime 目录（不写系统、不改 PATH）
const RUNTIME_DIR = path.join(APP_DIR, 'runtime');

function javaDirs() {
  const dirs = [];
  try {
    for (const d of fs.readdirSync(RUNTIME_DIR, { withFileTypes: true })) {
      if (d.isDirectory()) dirs.push(path.join(RUNTIME_DIR, d.name));
    }
  } catch {}
  return dirs;
}

/**
 * 这个版本到底要哪个 Java。
 * Forge / NeoForge / 整合包生成的 json 自己常常没有 javaVersion，
 * 必须顺着 inheritsFrom 往上找，否则会退回 Java 8，
 * 然后模块参数 -p 直接把 JVM 顶掉（报 Unrecognized option: -p）。
 */
function javaMajorOf(id, json) {
  let cur = json || {};
  for (let depth = 0; depth < 6; depth++) {
    if (cur.javaVersion && cur.javaVersion.majorVersion) return cur.javaVersion.majorVersion;
    const base = cur.inheritsFrom;
    if (!base) break;
    try {
      cur = JSON.parse(fs.readFileSync(path.join(GAME_DIR, 'versions', base, base + '.json'), 'utf8'));
    } catch { break; }
  }
  // 实在找不到就按版本号兜底
  const s = String(id || '');
  if (/^1\.20\.[5-9]|^1\.2[1-9]/.test(s)) return 21;
  if (/^1\.1[7-9]|^1\.20\.[0-4]/.test(s)) return 17;
  return 8;
}

const AUTH_AGENT = path.join(APP_DIR, 'authlib-injector.jar');
const ACC_FILE = path.join(dataDir, 'accounts.json');

/* ---------------- 启动器设置（真存盘，重启还在） ---------------- */
const SETTINGS_FILE = path.join(dataDir, 'settings.json');
const DEFAULT_SETTINGS = {
  downloadSource: 'mirror',   // mirror = BMCLAPI 国内镜像，official = 官方源
  aiAssistant: true,          // AI 助手入口
  autoDiagnose: true,         // 启动失败自动诊断
  minimizeOnLaunch: true,     // 启动后最小化
  defaultJavaPath: '',        // 全局默认 Java（版本没单独指定时用）
  memoryMB: 6144,             // 默认内存（版本单独设置时以版本为准）
  backupKeep: 10,             // 每个存档最多留几份备份，超了自动删最旧的
  autoEnablePack: true        // 装完光影/资源包自动写进 options.txt 启用
};
let SETTINGS = Object.assign({}, DEFAULT_SETTINGS);

function loadSettings() {
  try {
    const j = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'));
    SETTINGS = Object.assign({}, DEFAULT_SETTINGS, j || {});
  } catch {
    SETTINGS = Object.assign({}, DEFAULT_SETTINGS);
  }
  mc.setDownloadSource(SETTINGS.downloadSource);
  return SETTINGS;
}
function saveSettings(patch) {
  SETTINGS = Object.assign({}, SETTINGS, patch || {});
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(SETTINGS_FILE, JSON.stringify(SETTINGS, null, 2));
  } catch (e) {
    console.log('[settings] 写入失败', e.message);
  }
  mc.setDownloadSource(SETTINGS.downloadSource);
  return SETTINGS;
}
loadSettings();

function readAcc() {
  try {
    const j = JSON.parse(fs.readFileSync(ACC_FILE, 'utf8'));
    return { currentId: j.currentId || null, accounts: j.accounts || [] };
  } catch {
    return { currentId: null, accounts: [] };
  }
}
function writeAcc(d) {
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(ACC_FILE, JSON.stringify(d, null, 2));
}
function pubAcc(a) {
  return {
    id: a.id, type: a.type, name: a.name, uuid: a.uuid,
    apiRoot: a.apiRoot || null, profiles: a.profiles || [],
    profile: a.profile || null, skin: a.skin || null
  };
}

let win = null;

function createWindow() {
  win = new BrowserWindow({
    width: 1320,
    height: 860,
    minWidth: 1040,
    minHeight: 660,
    show: false,
    frame: false,
    backgroundColor: '#f5f7fa',
    title: 'ACL 启动器',
    icon: path.join(__dirname, 'build', 'icon.ico'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  });

  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  lanWatchStart();
  win.once('ready-to-show', () => { win.show(); try { win.focus(); } catch {} });

  // 自检用：模拟真人键盘输入（测输入框到底能不能打字）
  if (process.env.AI_LAUNCHER_TYPE) {
    win.webContents.once('did-finish-load', () => {
      setTimeout(() => {
        try {
          win.focus();
          for (const ch of process.env.AI_LAUNCHER_TYPE) {
            win.webContents.sendInputEvent({ type: 'char', keyCode: ch });
          }
        } catch (e) { console.error('type err', e); }
      }, 4600);
    });
  }

  // 自检用：设置 AI_LAUNCHER_SHOT=图片路径 时，启动后截一张窗口图再退出
  if (process.env.AI_LAUNCHER_SHOT) {
    win.webContents.once('did-finish-load', () => {
      setTimeout(async () => {
        try {
          const dbgPath = process.env.AI_LAUNCHER_SHOT.replace(/\.png$/i, '') + '.json';
          if (process.env.AI_LAUNCHER_VIEW) {
            const v = process.env.AI_LAUNCHER_VIEW;
            const k = v === 'mods' ? 'mod' : (v === 'shaders' ? 'shader' : 'pack');
            win.webContents.executeJavaScript(
              'try{go("' + v + '");' + (['mods', 'shaders', 'packs'].includes(v) ? 'mkSearch("' + k + '",true);' : '') + '}catch(e){}'
            ).catch(err => console.error('view err', err));
            await new Promise(r => setTimeout(r, 4000));
            const dbg = await win.webContents.executeJavaScript(
              '(function(){try{var s=document.getElementById("mkVer_mod");' +
              'return JSON.stringify({inst:(typeof INSTALLED!=="undefined"?INSTALLED:"undef"),' +
              'opts:s?Array.prototype.map.call(s.options,function(o){return o.textContent;}):"nosel",' +
              'val:s?s.value:"nosel",tag:(document.getElementById("mkLoader_mod")||{}).textContent,' +
              'n:(typeof MK!=="undefined"&&MK.mod&&MK.mod.hits)?MK.mod.hits.length:"noMK"});}catch(e){return "INNER:"+e.message;}})()'
            ).catch(e => 'DBGERR ' + e.message);
            try { require('fs').writeFileSync(dbgPath, String(dbg)); } catch (e) {}
          }
          if (process.env.AI_LAUNCHER_EVALJS) {
            try {
              const ret = await win.webContents.executeJavaScript(process.env.AI_LAUNCHER_EVALJS, true);
              console.log('[evaljs]', typeof ret === 'string' ? ret.slice(0, 900) : JSON.stringify(ret));
            } catch (e) { console.error('[evaljs] err', e.message); }
            await new Promise(r => setTimeout(r, 1500));
          }
          if (process.env.AI_LAUNCHER_THEME) {
            win.webContents.executeJavaScript('try{applyTheme(' + (process.env.AI_LAUNCHER_THEME === 'dark') + ');}catch(e){}').catch(() => {});
            await new Promise(r => setTimeout(r, 400));
          }
          const img = await win.webContents.capturePage();
          require('fs').writeFileSync(process.env.AI_LAUNCHER_SHOT, img.toPNG());
        } catch (e) {
          console.error('shot failed', e);
        }
        app.exit(0);
      }, Number(process.env.AI_LAUNCHER_SHOT_DELAY || 1800));
    });
  }

  win.on('maximize', () => win.webContents.send('win:state', { maximized: true }));
  win.on('unmaximize', () => win.webContents.send('win:state', { maximized: false }));

  // 外链走系统浏览器，不在应用里开
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('http')) shell.openExternal(url);
    return { action: 'deny' };
  });
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (win) {
      if (win.isMinimized()) win.restore();
      win.focus();
    }
  });

  app.whenReady().then(() => {
    createWindow();
    registerMouseHotkeys();
    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });
}

ipcMain.on('win:minimize', () => win && win.minimize());
ipcMain.on('win:maximize', () => {
  if (!win) return;
  win.isMaximized() ? win.unmaximize() : win.maximize();
});
ipcMain.on('win:close', () => win && win.close());
ipcMain.on('open:external', (e, url) => {
  if (typeof url === 'string' && /^https?:\/\//i.test(url)) shell.openExternal(url);
});
ipcMain.handle('app:info', () => ({
  version: app.getVersion(),
  electron: process.versions.electron,
  dataDir: app.getPath('userData'),
  gameDir: GAME_DIR
}));

/* ---------------- 设置读写 ---------------- */
ipcMain.handle('app:settings', () => ({ ok: true, settings: SETTINGS }));
ipcMain.handle('app:setSettings', (e, patch) => {
  try { return { ok: true, settings: saveSettings(patch || {}) }; }
  catch (err) { return { ok: false, error: String(err.message || err) }; }
});

/* ---------------- 真实统计（状态条、快捷卡片用） ---------------- */
function countFiles(dir, re) {
  let n = 0;
  try {
    for (const f of fs.readdirSync(dir, { withFileTypes: true })) {
      if (f.isFile() && re.test(f.name)) n++;
    }
  } catch {}
  return n;
}
ipcMain.handle('mc:stats', () => {
  let modsTotal = 0;
  const perVersion = {};
  try {
    for (const d of fs.readdirSync(path.join(GAME_DIR, 'versions'), { withFileTypes: true })) {
      if (!d.isDirectory()) continue;
      const n = countFiles(path.join(GAME_DIR, 'versions', d.name, 'mods'), /\.jar$/i);
      perVersion[d.name] = n;
      modsTotal += n;
    }
  } catch {}
  return {
    ok: true,
    mods: modsTotal,
    perVersion,
    shaders: countFiles(path.join(GAME_DIR, 'shaderpacks'), /\.(zip|jar)$/i),
    packs: countFiles(path.join(GAME_DIR, 'resourcepacks'), /\.zip$/i),
    saves: savesworld.list(GAME_DIR).length,
    versions: Object.keys(perVersion).length,
    totalMemGB: +(require('os').totalmem() / 1073741824).toFixed(0)
  };
});

/* ---------------- 存档管理 ---------------- */
ipcMain.handle('saves:list', () => {
  try { return { ok: true, list: savesworld.list(GAME_DIR), dir: savesworld.savesDir(GAME_DIR) }; }
  catch (err) { return { ok: false, error: String(err.message || err) }; }
});
ipcMain.handle('saves:backups', (e, world) => {
  try { return { ok: true, list: savesworld.backups(GAME_DIR, world) }; }
  catch (err) { return { ok: false, error: String(err.message || err) }; }
});
ipcMain.handle('saves:backup', (e, world) => {
  try { return savesworld.backup(GAME_DIR, world, Number(SETTINGS.backupKeep) || 10); }
  catch (err) { return { ok: false, error: String(err.message || err) }; }
});
ipcMain.handle('saves:restore', (e, opt) => {
  try { return savesworld.restore(GAME_DIR, opt && opt.world, opt && opt.stamp); }
  catch (err) { return { ok: false, error: String(err.message || err) }; }
});
ipcMain.handle('saves:delBackup', (e, opt) => {
  try { return savesworld.removeBackup(GAME_DIR, opt && opt.world, opt && opt.stamp); }
  catch (err) { return { ok: false, error: String(err.message || err) }; }
});
ipcMain.handle('saves:remove', (e, world) => {
  try { return savesworld.removeWorld(GAME_DIR, world); }
  catch (err) { return { ok: false, error: String(err.message || err) }; }
});
ipcMain.handle('saves:open', async (e, world) => {
  try {
    const p = savesworld.openPath(GAME_DIR, world);
    fs.mkdirSync(p, { recursive: true });
    const msg = await shell.openPath(p);
    if (msg) return { ok: false, error: msg };
    return { ok: true, path: p };
  } catch (err) { return { ok: false, error: String(err.message || err) }; }
});

/* ---------------- 崩溃日志分析 ---------------- */
ipcMain.handle('diag:analyze', (e, logPath) => {
  try { return Object.assign({ ok: true }, diagnose.analyze(GAME_DIR, logPath || null)); }
  catch (err) { return { ok: false, error: String(err.message || err) }; }
});

// 全版本清单（932 个：正式版 / 快照 / 远古 / 愚人节）
ipcMain.handle('mc:versions', () => {
  try {
    const file = path.join(__dirname, 'data', 'version_manifest_v2.json');
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    return {
      latest: raw.latest,
      versions: raw.versions.map(v => ({ id: v.id, type: v.type, time: v.releaseTime, url: v.url }))
    };
  } catch (e) {
    return { error: String(e), versions: [] };
  }
});

// 判断一个版本目录是不是“真的装完了”：有版本 json，并且有自己的启动档案
function versionComplete(dir, name) {
  if (fs.existsSync(path.join(dir, name, '.installing'))) return false;   // 正在装 / 上次被取消
  if (!fs.existsSync(path.join(dir, name, name + '.json'))) return false;
  return fs.existsSync(path.join(dir, name, 'launcher-profile.json'))
      || fs.existsSync(path.join(dir, name, 'ai-pack.json'));
}

// 已经装到本地的版本
ipcMain.handle('mc:installed', () => {
  const dir = path.join(GAME_DIR, 'versions');
  try {
    return fs.readdirSync(dir, { withFileTypes: true })
      .filter(d => d.isDirectory())
      .filter(d => versionComplete(dir, d.name))
      .map(d => d.name);
  } catch (e) {
    return [];
  }
});

// 装到一半的版本：有 .installing 标记，或者只有 json 没有启动档案
ipcMain.handle('mc:partial', () => {
  const dir = path.join(GAME_DIR, 'versions');
  const out = [];
  try {
    for (const d of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!d.isDirectory()) continue;
      if (versionComplete(dir, d.name)) continue;
      const p = path.join(dir, d.name);
      const marker = fs.existsSync(path.join(p, '.installing'));
      const jsonPath = path.join(p, d.name + '.json');
      const hasJson = fs.existsSync(jsonPath);
      if (!marker && !hasJson) continue;
      let size = 0;
      try {
        const walk = (q) => { for (const f of fs.readdirSync(q, { withFileTypes: true })) { const fp = path.join(q, f.name); if (f.isDirectory()) walk(fp); else size += fs.statSync(fp).size; } };
        walk(p);
      } catch {}
      // 这个到底是“原版装一半”，还是“加载器/整合包残骸”？
      let kind = 'base';
      let base = '';
      if (hasJson) {
        try {
          const j = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
          if (j.inheritsFrom) { kind = 'loader'; base = j.inheritsFrom; }
        } catch {}
      }
      if (fs.existsSync(path.join(p, 'ai-pack.json'))) kind = 'pack';
      const miss = mc.missingBaseOf(GAME_DIR, d.name);
      out.push({
        id: d.name, sizeMB: Math.round(size / 1048576), canceled: marker,
        kind, base, missingBase: miss[0] || null,
        canResume: kind === 'base'
      });
    }
  } catch {}
  return out;
});

// 已安装版本详情
ipcMain.handle('mc:installedDetail', () => {
  const dir = path.join(GAME_DIR, 'versions');
  const out = [];
  try {
    for (const d of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!d.isDirectory()) continue;
      if (!versionComplete(dir, d.name)) continue;   // 没装完的不算
      const prof = path.join(dir, d.name, 'launcher-profile.json');
      let info = { id: d.name };
      try { info = Object.assign(info, JSON.parse(fs.readFileSync(prof, 'utf8').replace(/^\uFEFF/, ''))); } catch {}
      // 体积
      let size = 0;
      try {
        const walk = (p) => {
          for (const f of fs.readdirSync(p, { withFileTypes: true })) {
            const fp = path.join(p, f.name);
            if (f.isDirectory()) walk(fp);
            else size += fs.statSync(fp).size;
          }
        };
        walk(path.join(dir, d.name));
      } catch {}
      info.sizeMB = Math.round(size / 1048576);
      // 加载器版本目录里只有 json，Java/体积/加载器都从它自己的 json 补
      try {
        const j = JSON.parse(fs.readFileSync(path.join(dir, d.name, d.name + '.json'), 'utf8').replace(/^\uFEFF/, ''));
        if (!info.javaVersion && j.javaVersion) info.javaVersion = j.javaVersion.majorVersion;
        if (!info.javaVersion) {
          // Forge/NeoForge/整合包的 json 常常没写 javaVersion，顺着 inheritsFrom 找
          let cur = j;
          for (let k = 0; k < 5; k++) {
            if (!cur.inheritsFrom) break;
            try { cur = JSON.parse(fs.readFileSync(path.join(dir, cur.inheritsFrom, cur.inheritsFrom + '.json'), 'utf8').replace(/^\uFEFF/, '')); } catch { break; }
            if (cur.javaVersion && cur.javaVersion.majorVersion) { info.javaVersion = cur.javaVersion.majorVersion; break; }
          }
        }
        if (!info.loader) {
          if (/neoforge/i.test(d.name)) info.loader = 'neoforge';
          else if (/forge/i.test(d.name)) info.loader = 'forge';
          else if (/fabric/i.test(d.name)) info.loader = 'fabric';
        }
        // 加载器 / 整合包版本自己目录里只有 json 和库，真正的游戏文件在 inheritsFrom 那个版本里，
        // 所以体积要把基础版本一起算上，不然 Forge 版本会显示成 8 MB
        if (j.inheritsFrom && j.inheritsFrom !== d.name) {
          let bs = 0;
          (function walk2(p) {
            try {
              for (const f of fs.readdirSync(p, { withFileTypes: true })) {
                const fp = path.join(p, f.name);
                if (f.isDirectory()) walk2(fp); else bs += fs.statSync(fp).size;
              }
            } catch {}
          })(path.join(dir, j.inheritsFrom));
          info.sizeMB = (info.sizeMB || 0) + Math.round(bs / 1048576);
        }
      } catch {}
      out.push(info);
    }
  } catch {}
  return out;
});

// 可用的 Java
ipcMain.handle('mc:javas', () => detectJavas(javaDirs()));

// ===== 官方 Java 运行时：缺了就一键下到 runtime 目录（不写 C 盘）=====
const javart = require('./core/javaruntime');
let RUNTIME_CTL = null;

ipcMain.handle('java:meta', () => [8, 17, 21, 25].map(javart.meta));

ipcMain.handle('java:installRuntime', async (event, major) => {
  const m = Number(major);
  if (!m) return { ok: false, error: '要告诉我下哪个版本的 Java' };
  const ctl = { canceled: false };
  RUNTIME_CTL = ctl;
  const sender = event.sender;
  try {
    const r = await javart.install(m, RUNTIME_DIR, {
      isCanceled: () => ctl.canceled,
      onProgress: (p) => {
        try { if (!sender.isDestroyed()) sender.send('java:progress', Object.assign({ major: m }, p)); } catch {}
      },
      onNotice: (text) => {
        try { if (!sender.isDestroyed()) sender.send('java:progress', { major: m, phase: 'notice', detail: text }); } catch {}
      }
    });
    return r;
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  } finally {
    if (RUNTIME_CTL === ctl) RUNTIME_CTL = null;
  }
});

ipcMain.handle('java:cancelRuntime', () => {
  if (RUNTIME_CTL) RUNTIME_CTL.canceled = true;
  return { ok: true, canceled: !!RUNTIME_CTL };
});

// ===== 账号：正版 / 离线 / 第三方 =====
ipcMain.handle('acc:state', () => {
  const d = readAcc();
  return { currentId: d.currentId, accounts: d.accounts.map(pubAcc) };
});

ipcMain.handle('acc:offline', (e, name) => {
  try {
    const a = auth.offline(name);
    const d = readAcc();
    const acc = Object.assign({ id: 'offline:' + a.name, addedAt: Date.now() }, a);
    d.accounts = d.accounts.filter(x => x.id !== acc.id);
    d.accounts.unshift(acc);
    d.currentId = acc.id;
    writeAcc(d);
    return { ok: true, state: { currentId: d.currentId, accounts: d.accounts.map(pubAcc) } };
  } catch (err) {
    return { ok: false, error: String(err.message || err) };
  }
});

ipcMain.handle('acc:ms-start', async (e, opt) => {
  try {
    const r = await auth.msStartDevice(opt && opt.clientId);
    return Object.assign({ ok: true }, r);
  } catch (err) {
    return { ok: false, error: auth.msErrorText(err), raw: String(err.message || err), code: err.code || null };
  }
});

// 只验证客户端 ID 好不好使：申请一次设备码就够，不需要任何账号参与
ipcMain.handle('acc:ms-test', async (e, opt) => {
  try {
    const r = await auth.msStartDevice(opt && opt.clientId);
    return { ok: true, userCode: r.userCode, verifyUri: r.verifyUri, clientId: r.clientId };
  } catch (err) {
    return { ok: false, error: auth.msErrorText(err), raw: String(err.message || err) };
  }
});

ipcMain.handle('acc:ms-poll', async (e, opt) => {
  try {
    const p = await auth.msPollToken(opt.clientId, opt.deviceCode);
    if (p.pending) return { ok: true, pending: true, slow: !!p.slow };
    const mcp = await auth.msToMinecraft(p.token.access_token);
    const d = readAcc();
    const acc = {
      id: 'msa:' + mcp.uuid,
      type: 'msa',
      name: mcp.name,
      uuid: mcp.uuid,
      accessToken: mcp.accessToken,
      refreshToken: p.token.refresh_token,
      clientId: opt.clientId || auth.DEFAULT_MS_CLIENT,
      expiresAt: Date.now() + ((p.token.expires_in || 86400) - 60) * 1000,
      owns: mcp.owns !== false,
      profiles: [{ id: mcp.uuid, name: mcp.name }],
      profile: { id: mcp.uuid, name: mcp.name },
      skin: (mcp.skins && mcp.skins[0]) || null,
      addedAt: Date.now()
    };
    d.accounts = d.accounts.filter(x => x.uuid !== acc.uuid);
    d.accounts.unshift(acc);
    d.currentId = acc.id;
    writeAcc(d);
    return {
      ok: true, pending: false, owns: acc.owns,
      state: { currentId: d.currentId, accounts: d.accounts.map(pubAcc) }
    };
  } catch (err) {
    return { ok: false, error: auth.msErrorText(err), raw: String(err.message || err), code: err.code || null };
  }
});

ipcMain.handle('acc:ls-login', async (e, opt) => {
  try {
    const r = await auth.lsLogin(opt.apiRoot, opt.username, opt.password);
    const d = readAcc();
    const sel = r.selected || (r.profiles[0] || null);
    const acc = {
      id: 'ls:' + (opt.username || '') + ':' + (opt.apiRoot || auth.LS_API),
      type: 'littleskin',
      apiRoot: opt.apiRoot || auth.LS_API,
      name: (sel && sel.name) || opt.username,
      uuid: (sel && sel.id) || '',
      accessToken: r.accessToken,
      clientToken: r.clientToken,
      profiles: r.profiles,
      profile: sel,
      addedAt: Date.now()
    };
    acc.skin = await auth.lsProfileSkin(acc.apiRoot, acc.uuid);
    d.accounts = d.accounts.filter(x => x.id !== acc.id);
    d.accounts.unshift(acc);
    d.currentId = acc.id;
    writeAcc(d);
    return { ok: true, state: { currentId: d.currentId, accounts: d.accounts.map(pubAcc) } };
  } catch (err) {
    return { ok: false, error: String(err.message || err) };
  }
});

ipcMain.handle('acc:ls-select', async (e, opt) => {
  const d = readAcc();
  const a = d.accounts.find(x => x.id === opt.accountId);
  if (!a) return { ok: false, error: '账号不存在' };
  const p = (a.profiles || []).find(x => x.id === opt.uuid);
  if (!p) return { ok: false, error: '角色不存在' };
  a.profile = p;
  a.uuid = p.id;
  a.name = p.name;
  a.skin = await auth.lsProfileSkin(a.apiRoot, a.uuid);
  writeAcc(d);
  return { ok: true, state: { currentId: d.currentId, accounts: d.accounts.map(pubAcc) } };
});

// 选一张本地 PNG 设为该角色皮肤（LittleSkin）
ipcMain.handle('acc:ls-skin', async (e, opt) => {
  const d = readAcc();
  const a = d.accounts.find(x => x.id === opt.accountId);
  if (!a) return { ok: false, error: '账号不存在' };
  let filePath = opt.filePath;
  if (!filePath) {
    const r = await dialog.showOpenDialog(win, {
      title: '选一张 64×64 的皮肤 PNG',
      filters: [{ name: '皮肤', extensions: ['png'] }],
      properties: ['openFile']
    });
    if (r.canceled || !r.filePaths[0]) return { ok: false, canceled: true };
    filePath = r.filePaths[0];
  }
  try {
    await auth.lsUploadSkin(a.apiRoot, a.accessToken, a.uuid, filePath, opt.model);
    a.skin = await auth.lsProfileSkin(a.apiRoot, a.uuid);
    writeAcc(d);
    return { ok: true, state: { currentId: d.currentId, accounts: d.accounts.map(pubAcc) } };
  } catch (err) {
    return { ok: false, error: String(err.message || err) };
  }
});

ipcMain.handle('acc:switch', (e, id) => {
  const d = readAcc();
  if (!d.accounts.some(x => x.id === id)) return { ok: false, error: '账号不存在' };
  d.currentId = id;
  writeAcc(d);
  return { ok: true, state: { currentId: d.currentId, accounts: d.accounts.map(pubAcc) } };
});

ipcMain.handle('acc:logout', (e, id) => {
  const d = readAcc();
  d.accounts = d.accounts.filter(x => x.id !== id);
  if (d.currentId === id) d.currentId = d.accounts[0] ? d.accounts[0].id : null;
  writeAcc(d);
  return { ok: true, state: { currentId: d.currentId, accounts: d.accounts.map(pubAcc) } };
});

// ===== 模组 / 光影 / 资源包（Modrinth 真下载） =====
ipcMain.handle('mods:search', async (e, opt) => {
  try {
    const r = await mods.search(opt || {});
    return { ok: true, total: r.total, hits: r.hits };
  } catch (err) {
    return { ok: false, error: String(err.message || err) };
  }
});

ipcMain.handle('mods:install', async (event, opt) => {
  try {
    const got = await mods.install({
      gameDir: GAME_DIR,
      projectId: opt.projectId,
      type: opt.type || 'mod',
      loader: opt.loader,
      gameVersion: opt.gameVersion,
      versionId: opt.versionId
    });
    // 光影 / 资源包装完直接启用，不用再进游戏点一遍
    let enabled = [];
    if (SETTINGS.autoEnablePack !== false && (opt.type === 'shader' || opt.type === 'resourcepack')) {
      for (const f of got) {
        try { if (mods.enableInOptions(GAME_DIR, opt.type, f.file)) enabled.push(f.file); } catch {}
      }
    }
    return { ok: true, files: got, enabled };
  } catch (err) {
    return { ok: false, error: String(err.message || err) };
  }
});

ipcMain.handle('mods:installed', (e, opt) => {
  return mods.listInstalled(GAME_DIR, (opt && opt.type) || 'mod', opt && opt.versionId);
});

ipcMain.handle('mods:remove', (e, opt) => {
  try {
    mods.remove(GAME_DIR, opt.type || 'mod', opt.filename, opt.versionId);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: String(err.message || err) };
  }
});

ipcMain.handle('mods:loader', (e, id) => mods.loaderOf(GAME_DIR, id));

// 从一段日志里挑出 e4mc 真正分配到的域名（别把 natives/broker 这些自家域名当成联机地址）
function e4Find(txt) {
  const t = String(txt || '');
  const assign = [];
  const re1 = /Domain assigned:\s*([a-z0-9][a-z0-9.-]*\.e4mc\.link)/gi;
  let mm;
  while ((mm = re1.exec(t))) assign.push(mm[1]);
  if (assign.length) return assign[assign.length - 1].toLowerCase();
  const bad = /^(natives|broker|test|www|api|cdn)\./i;
  const re2 = /[a-z0-9][a-z0-9.-]*\.e4mc\.link/gi;
  let last = '';
  while ((mm = re2.exec(t))) { if (!bad.test(mm[0])) last = mm[0]; }
  return last.toLowerCase();
}

// 实时盯日志：开了局域网、e4mc 分到域名，就主动推给界面（不用玩家自己点）
let lanTimer = null, lanLast = "";
function lanWatchStart() {
  if (lanTimer) return;
  const p = path.join(GAME_DIR, "logs", "latest.log");
  let pos = -1, ino = 0;   // -1 = 还没初始化：启动时先跳过旧日志，只认新的
  lanTimer = setInterval(() => {
    try {
      if (!fs.existsSync(p)) return;
      const st = fs.statSync(p);
      if (pos < 0) { ino = st.ino; pos = st.size; return; }   // 第一次只记住位置，不读历史
      if (st.ino !== ino || st.size < pos) { ino = st.ino; pos = 0; }
      if (st.size === pos) return;
      const fd = fs.openSync(p, "r");
      const len = st.size - pos;
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, pos);
      fs.closeSync(fd);
      pos = st.size;
      const txt = buf.toString("utf8");
      const addr = e4Find(txt);
      if (!addr) return;
      if (addr === lanLast) return;
      lanLast = addr;
      if (win && !win.isDestroyed()) win.webContents.send("lan:addr", addr);
    } catch (e) {}
  }, 1500);
}

// 从最新日志里把 e4mc 给的公网地址找出来（开了局域网之后日志里会有 xxx.e4mc.link）
ipcMain.handle('mc:lanAddr', async () => {
  const p = path.join(GAME_DIR, 'logs', 'latest.log');
  if (!fs.existsSync(p)) return { ok: false, error: '还没有日志，先进一次游戏再说' };
  try {
    const txt = fs.readFileSync(p, 'utf8').split(/\r?\n/).slice(-6000).join('\n');
    const addr = e4Find(txt);
    if (!addr) return { ok: false, error: '日志里没找到 e4mc 地址：确认装好了 e4mc，并且游戏里点过「对局域网开放」' };
    return { ok: true, addr };
  } catch (err) {
    return { ok: false, error: String(err.message || err) };
  }
});

/* ---------------- 整合包 ---------------- */
const PACK_DIR = path.join(GAME_DIR, 'modpacks');
let packCtl = null;

ipcMain.handle('pack:defaultDir', () => PACK_DIR);

ipcMain.handle('pack:search', async (e, opt) => {
  try { return { ok: true, data: await modpack.search(opt || {}) }; }
  catch (err) { return { ok: false, error: String(err.message || err) }; }
});

ipcMain.handle('pack:versions', async (e, opt) => {
  try { return { ok: true, data: await modpack.versions(opt.projectId) }; }
  catch (err) { return { ok: false, error: String(err.message || err) }; }
});

ipcMain.handle('pack:pickDir', async (e, opt) => {
  const r = await dialog.showOpenDialog(win, {
    title: '选一个文件夹放整合包',
    defaultPath: (opt && opt.defaultPath) || PACK_DIR,
    properties: ['openDirectory', 'createDirectory']
  });
  if (r.canceled || !r.filePaths[0]) return { ok: false, canceled: true };
  return { ok: true, dir: r.filePaths[0] };
});

ipcMain.handle('pack:download', async (e, opt) => {
  packCtl = { canceled: false };
  const send = p => { try { win.webContents.send('pack:progress', p); } catch {} };
  try {
    // 先告诉界面“已经开始了”，否则解析版本/握手那几秒看起来像没反应
    send({ phase: 'connecting', done: 0, total: 0, name: opt.title || '', pct: 0 });
    fs.mkdirSync(opt.destDir, { recursive: true });
    let lastT = Date.now(), lastB = 0, speed = 0;
    const r = await modpack.download({
      projectId: opt.projectId, versionId: opt.versionId, destDir: opt.destDir,
      ctl: packCtl, connections: opt.connections,
      onProgress: (got, total) => {
        const now = Date.now(), dt = (now - lastT) / 1000;
        if (dt >= 0.5) { speed = Math.round((got - lastB) / 1024 / dt); lastT = now; lastB = got; }
        send({
          phase: 'download', done: got, total, speed,
          pct: total ? Math.round(got / total * 100) : 0, name: opt.title || ''
        });
      }
    });
    send({ phase: 'download', done: 1, total: 1, pct: 100, name: opt.title || '' });
    return { ok: true, path: r.path, filename: r.filename, sizeMB: +(r.size / 1048576).toFixed(1), cached: r.cached, version: r.version, destDir: opt.destDir };
  } catch (err) {
    const canceled = packCtl && packCtl.canceled;
    return { ok: false, canceled, error: String(err.message || err) };
  } finally { packCtl = null; }
});

ipcMain.handle('pack:cancel', () => {
  if (packCtl) packCtl.canceled = true;
  return { ok: true };
});

ipcMain.handle('pack:listLocal', (e, opt) => {
  const dir = (opt && opt.dir) || PACK_DIR;
  return { ok: true, dir, list: modpack.listLocal(dir) };
});

ipcMain.handle('pack:pickZip', async (e, opt) => {
  const r = await dialog.showOpenDialog(win, {
    title: '选一个整合包文件',
    defaultPath: (opt && opt.dir) || PACK_DIR,
    filters: [{ name: '整合包', extensions: ['mrpack', 'zip'] }],
    properties: ['openFile']
  });
  if (r.canceled || !r.filePaths[0]) return { ok: false, canceled: true };
  return { ok: true, path: r.filePaths[0] };
});

ipcMain.handle('pack:index', (e, opt) => {
  try {
    const idx = modpack.readIndex(opt.path);
    return { ok: true, index: { name: idx.name, versionId: idx.versionId, deps: modpack.depsOf(idx), files: (idx.files || []).length } };
  } catch (err) { return { ok: false, error: String(err.message || err) }; }
});

ipcMain.handle('pack:import', async (e, opt) => {
  packCtl = { canceled: false };
  const send = p => { try { win.webContents.send('pack:progress', p); } catch {} };
  try {
    const r = await modpack.importPack({
      gameDir: GAME_DIR, zipPath: opt.path, baseId: opt.baseId, ctl: packCtl,
      onProgress: p => send(p)
    });
    return Object.assign({ ok: true }, r);
  } catch (err) {
    const canceled = packCtl && packCtl.canceled;
    return { ok: false, canceled, error: String(err.message || err) };
  } finally { packCtl = null; }
});

ipcMain.handle('pack:remove', (e, opt) => {
  try { fs.unlinkSync(opt.path); return { ok: true }; }
  catch (err) { return { ok: false, error: String(err.message || err) }; }
});

// 某个游戏版本能用哪些加载器、各自有哪些版本（版本详情页的选择框用）
ipcMain.handle('mc:loaderList', async (e, opt) => {
  try {
    const r = await mc.listLoaders(String((opt && opt.mcVersion) || ''));
    return Object.assign({ ok: true }, r);
  } catch (err) {
    return { ok: false, error: String(err.message || err), fabric: [], quilt: [], forge: [], neoforge: [], errors: {} };
  }
});

ipcMain.handle('mc:installFabric', async (event, opt) => {
  try {
  if (mc.jobRunning()) return { ok: false, error: '已经有一个安装在进行，先等它装完，或者点底部的取消' };

    const info = await mc.installFabric({
      gameDir: GAME_DIR,
      mcVersion: opt.mcVersion,
      loaderVersion: opt.loaderVersion,
      onProgress: p => { try { event.sender.send('mc:progress', Object.assign({ id: opt.mcVersion + ' + Fabric' }, p)); } catch {} }
    });
    return { ok: true, info };
  } catch (err) {
    const canceled = !!(err && (err.cancelled || /已取消/.test(String(err.message || ''))));
    return { ok: false, canceled, error: String(err.message || err) };
  } finally { try { mc.endJob(); } catch {} }
});

ipcMain.handle('mc:installQuilt', async (event, opt) => {
  try {
    if (mc.jobRunning()) return { ok: false, error: '已经有一个安装在跑，先等它装完，或者点底部的取消' };
    const info = await mc.installQuilt({
      gameDir: GAME_DIR,
      mcVersion: opt.mcVersion,
      loaderVersion: opt.loaderVersion,
      onProgress: p => { try { event.sender.send('mc:progress', Object.assign({ id: opt.mcVersion + ' + Quilt' }, p)); } catch {} }
    });
    return { ok: true, info };
  } catch (err) {
    const canceled = !!(err && (err.cancelled || /已取消/.test(String(err.message || ''))));
    return { ok: false, canceled, error: String(err.message || err) };
  } finally { try { mc.endJob(); } catch {} }
});

ipcMain.handle('mc:installForge', async (event, opt) => {
  try {
  if (mc.jobRunning()) return { ok: false, error: '已经有一个安装在进行，先等它装完，或者点底部的取消' };

    const javas = detectJavas(javaDirs());
    let need = 17;
    try {
      const pprof = JSON.parse(fs.readFileSync(path.join(GAME_DIR, 'versions', opt.mcVersion, 'launcher-profile.json'), 'utf8'));
      if (pprof.javaVersion) need = pprof.javaVersion;
    } catch {}
    const java = mc.pickJava(javas, need);
    if (!java) return { ok: false, error: '没找到可用的 Java' };
    const info = await mc.installForge({
      gameDir: GAME_DIR, mcVersion: opt.mcVersion, javaPath: java.path,
      loaderVersion: opt.loaderVersion,
      onProgress: p => { try { event.sender.send('mc:progress', Object.assign({ id: opt.mcVersion + ' + Forge' }, p)); } catch {} }
    });
    return { ok: true, info };
  } catch (err) {
    const canceled = !!(err && (err.cancelled || /已取消/.test(String(err.message || ''))));
    return { ok: false, canceled, error: String(err.message || err) };
  } finally { try { mc.endJob(); } catch {} }
});

ipcMain.handle('mc:installNeoForge', async (event, opt) => {
  try {
  if (mc.jobRunning()) return { ok: false, error: '已经有一个安装在进行，先等它装完，或者点底部的取消' };

    const javas = detectJavas(javaDirs());
    let need = 17;
    try {
      const pprof = JSON.parse(fs.readFileSync(path.join(GAME_DIR, 'versions', opt.mcVersion, 'launcher-profile.json'), 'utf8'));
      if (pprof.javaVersion) need = pprof.javaVersion;
    } catch {}
    const java = mc.pickJava(javas, need);
    if (!java) return { ok: false, error: '没找到可用的 Java' };
    const info = await mc.installNeoForge({
      gameDir: GAME_DIR, mcVersion: opt.mcVersion, javaPath: java.path,
      loaderVersion: opt.loaderVersion,
      onProgress: p => { try { event.sender.send('mc:progress', Object.assign({ id: opt.mcVersion + ' + NeoForge' }, p)); } catch {} }
    });
    return { ok: true, info };
  } catch (err) {
    const canceled = !!(err && (err.cancelled || /已取消/.test(String(err.message || ''))));
    return { ok: false, canceled, error: String(err.message || err) };
  } finally { try { mc.endJob(); } catch {} }
});

// 打开游戏目录（用资源管理器）
ipcMain.handle('app:openGameDir', async () => {
  try { await shell.openPath(GAME_DIR); return { ok: true }; }
  catch (err) { return { ok: false, error: String(err.message || err) }; }
});

// 启动时自检：目录能不能写、磁盘够不够。异机上最常见的一开就崩都是这几条
ipcMain.handle('app:envCheck', () => {
  const out = { ok: true, problems: [], gameDir: GAME_DIR, appDir: APP_DIR, freeGB: null };
  try {
    fs.mkdirSync(GAME_DIR, { recursive: true });
    const t = path.join(GAME_DIR, '.write-test');
    fs.writeFileSync(t, 'ok');
    fs.unlinkSync(t);
  } catch (e) {
    out.ok = false;
    out.problems.push({
      code: 'readonly',
      text: '游戏目录写不进去（可能在 C 盘 Program Files，或者被杀毒软件拦了）。把整个启动器文件夹挪到 D 盘再打开。',
      detail: String((e && e.message) || e)
    });
  }
  try {
    if (fs.statfsSync) {
      const st = fs.statfsSync(GAME_DIR || APP_DIR);
      out.freeGB = +((st.bavail * st.bsize) / 1073741824).toFixed(1);
      if (out.freeGB < 2) {
        out.ok = false;
        out.problems.push({ code: 'space', text: '这个盘只剩 ' + out.freeGB + ' GB。装一个游戏版本至少要 1 GB，先清点东西再装。' });
      }
    }
  } catch {}
  if (GAME_DIR.length > 150) {
    out.ok = false;
    out.problems.push({ code: 'longpath', text: '文件夹路径太长了（' + GAME_DIR.length + ' 个字），有些文件会写不进去。把启动器挪到更浅的目录，比如 D:\\ACL。' });
  }
  return out;
});

ipcMain.handle('app:openPath', async (e, p) => {
  try {
    const msg = await shell.openPath(String(p || ''));
    if (msg) return { ok: false, error: msg };
    return { ok: true };
  } catch (err) { return { ok: false, error: String(err.message || err) }; }
});

// 重命名版本（目录 + json 里的 id 一起改）
function validVerName(s){
  s = String(s || '');
  if (!s || s === '.' || s === '..') return false;
  if (s.length > 40) return false;
  if (/[\\/:*?"<>|]/.test(s)) return false;
  if (/[\u0000-\u001f]/.test(s)) return false;
  if (/^[. ]/.test(s)) return false;           // 开头也不能是点或空格
  if (/[. ]$/.test(s)) return false;           // Windows 不允许结尾是点或空格
  return true;
}

ipcMain.handle('mc:renameVersion', async (e, opt) => {
  try {
    const from = String(opt.from || ''), to = String(opt.to || '').trim();
    if (!validVerName(to)) return { ok: false, error: '名字不能带 \\ / : * ? " < > | 这些符号，最多 40 个字（中文也行）' };
    const vsRoot = path.join(GAME_DIR, 'versions');
    const oldDir = path.join(vsRoot, from);
    const newDir = path.join(vsRoot, to);
    if (!fs.existsSync(oldDir)) return { ok: false, error: '找不到这个版本' };
    if (from !== to && fs.existsSync(newDir)) return { ok: false, error: '已经有同名版本了' };

    // 1) 先把整个目录改名（改名失败就整体不动，不会留半截）
    if (from !== to) fs.renameSync(oldDir, newDir);

    // 2) 目录里的东西跟着对齐：版本 json、jar、natives 文件夹、launcher-profile
    const dir = newDir;
    const files = fs.readdirSync(dir);
    // 版本 json：有的版本 json 文件名和目录名不一致（老数据/以前改坏过），这里一起修好
    let jsonName = files.filter(f => /[.]json$/i.test(f) && f !== 'launcher-profile.json' && f !== 'ai-pack.json');
    let srcJson = jsonName.indexOf(to + '.json') >= 0 ? path.join(dir, to + '.json')
                : (jsonName.length ? path.join(dir, jsonName[0]) : '');
    if (srcJson) {
      try {
        const j = JSON.parse(fs.readFileSync(srcJson, 'utf8'));
        j.id = to;
        fs.writeFileSync(srcJson, JSON.stringify(j, null, 2));
      } catch (e) {}
      if (path.basename(srcJson) !== to + '.json') {
        try { fs.renameSync(srcJson, path.join(dir, to + '.json')); } catch (e) {}
      }
    }
    // jar 和 natives 目录名
    const oldJar = path.join(dir, from + '.jar');
    if (from !== to && fs.existsSync(oldJar)) { try { fs.renameSync(oldJar, path.join(dir, to + '.jar')); } catch (e) {} }
    const oldNat = path.join(dir, from + '-natives');
    if (from !== to && fs.existsSync(oldNat)) { try { fs.renameSync(oldNat, path.join(dir, to + '-natives')); } catch (e) {} }

    // 3) 启动档案里的 id：不改的话列表还显示老名字、启动也会找不到目录
    const prof = path.join(dir, 'launcher-profile.json');
    if (fs.existsSync(prof)) {
      try { const p = JSON.parse(fs.readFileSync(prof, 'utf8')); p.id = to; fs.writeFileSync(prof, JSON.stringify(p, null, 2)); } catch (e) {}
    }
    // 版本隔离的 mods 联接是绝对路径，目录改名后必须重指一次
    try { mc.syncModsLink(GAME_DIR, to); } catch {}
    return { ok: true, id: to };
  } catch (err) {
    return { ok: false, error: String(err.message || err) };
  }
});

// 安装（带进度）
ipcMain.handle('mc:cancel', () => mc.cancelCurrent());

// 删除一个已安装版本（只删 versions/<id>，不动 libraries 和 assets）
ipcMain.handle('mc:removeVersion', async (e, id) => {
  try {
    if (!validVerName(String(id))) return { ok: false, error: '版本名不合法' };
    const dir = path.join(GAME_DIR, 'versions', id);
    if (!fs.existsSync(dir)) return { ok: false, error: '这个版本不存在' };
    fs.rmSync(dir, { recursive: true, force: true });
    return { ok: true };
  } catch (err) {
    return { ok: false, error: String(err.message || err) };
  }
});

ipcMain.handle('mc:install', async (event, id) => {
  try {
  if (mc.jobRunning()) return { ok: false, error: '已经有一个安装在进行，先等它装完，或者点底部的取消' };

    const info = await mc.install({
      gameDir: GAME_DIR,
      manifestPath: path.join(__dirname, 'data', 'version_manifest_v2.json'),
      id,
      onProgress: (p) => {
        if (!event.sender.isDestroyed()) event.sender.send('mc:progress', Object.assign({ id }, p));
      }
    });
    return { ok: true, info };
  } catch (e) {
    const cancelled = !!(e && (e.cancelled || /已取消/.test(String(e.message || ''))));
    return { ok: false, canceled: cancelled, error: cancelled ? '已取消安装' : String(e.message || e) };
  } finally { try { mc.endJob(); } catch {} }
});

// 启动
ipcMain.handle('mc:launch', async (event, opt) => {
  try {
    const javas = detectJavas(javaDirs());
    const vjson = path.join(GAME_DIR, 'versions', opt.id, opt.id + '.json');
    if (!fs.existsSync(vjson)) return { ok: false, error: '这个版本还没装：' + opt.id };
    // 缺本体（比如 fabric 版本还挂着 26.4，但 26.4 本身没装）：先说清楚缺哪个，别让游戏吐一堆英文
    const missBase = mc.missingBaseOf(GAME_DIR, opt.id);
    if (missBase.length) {
      const b = missBase[0];
      const isLoaderVer = (function () {
        try { const j = JSON.parse(fs.readFileSync(vjson, 'utf8')); return !!j.inheritsFrom; } catch { return false; }
      })();
      return {
        ok: false, missingBase: b,
        error: isLoaderVer
          ? '这个版本是在 ' + b + ' 上面加的加载器，但 ' + b + ' 本体还没装完整（缺 ' + b + '.jar 或版本文件）。回「版本库」把 ' + b + ' 装一遍，再启动这个版本。'
          : '这个版本缺本体文件（' + b + '），装不完整。回「版本库」重新装一次 ' + b + ' 就好，已经下好的文件会接着用，不会从头下。'
      };
    }
    const json = JSON.parse(fs.readFileSync(vjson, 'utf8'));
    const need = javaMajorOf(opt.id, json);
    // 手动指定的 Java 也要探一下实际大版本，不然没法判断兼不兼容
    const wantJava = opt.javaPath || SETTINGS.defaultJavaPath || '';
    const java = wantJava ? (probe(wantJava) || { path: wantJava, version: '自定义', major: 0 })
                          : mc.pickJava(javas, need);
    if (!java) return { ok: false, error: '没找到可用的 Java（这个版本需要 Java ' + need + '）' };
    // 兜底：模块化版本（Forge/NeoForge/新版原版）用 Java 8 一定起不来，直接说清楚
    if (java.major && java.major < 9 && need >= 9) {
      return {
        ok: false,
        error: '这个版本需要 Java ' + need + ' 以上，但只找到 Java ' + java.major +
          '。请先装一个 Java ' + need + '（或把 Java ' + need + ' 放进 runtime 目录）再启动。'
      };
    }

    // 老版本（≤1.16.5）只认 Java 8，别拿 Java 17 硬顶，会直接崩
    if (java.major && need < 9 && java.major > 8) {
      return {
        ok: false,
        error: '这个版本（' + opt.id + '）只能跑在 Java 8 上，但现在挑到的是 Java ' + java.major +
          '。请把 Java 8 放进 runtime 目录，或在「版本独立设置 → Java 运行环境」里手动指定 Java 8。'
      };
    }

    // 取当前账号
    const d = readAcc();
    const acc = d.accounts.find(a => a.id === d.currentId) || null;
    let username = opt.username || 'Player';
    let uuid = opt.uuid || '00000000000000000000000000000001';
    let accessToken = '0';
    let userType = 'legacy';
    const jvmExtra = [];

    if (acc) {
      username = acc.name || username;
      uuid = (acc.uuid || uuid).replace(/-/g, '');
      if (acc.type === 'msa') {
        accessToken = acc.accessToken;
        userType = 'msa';
        // 微软 token 大概 24 小时就过期，快到期就先自动续，免得一进游戏就被踢
        const soon = !acc.expiresAt || acc.expiresAt - Date.now() < 5 * 60 * 1000;
        if (soon && acc.refreshToken) {
          try {
            const t = await auth.msRefresh(acc.clientId, acc.refreshToken);
            const mcp = await auth.msToMinecraft(t.access_token);
            acc.accessToken = mcp.accessToken;
            acc.refreshToken = t.refresh_token || acc.refreshToken;
            acc.expiresAt = Date.now() + ((t.expires_in || 86400) - 60) * 1000;
            writeAcc(d);
            accessToken = mcp.accessToken;
          } catch (e) {
            // 续不上就先用旧的（离线可玩，正版服会提示登录失效）
            console.log('[msa] 续期失败', e.message);
          }
        }
      } else if (acc.type === 'littleskin') {
        // token 过期就先刷新
        let token = acc.accessToken;
        try {
          const ok = await auth.lsValidate(acc.apiRoot, token, acc.clientToken);
          if (!ok) {
            const r = await auth.lsRefresh(acc.apiRoot, token, acc.clientToken);
            token = r.accessToken;
            acc.accessToken = token;
            writeAcc(d);
          }
        } catch {}
        accessToken = token;
        userType = 'mojang';
        if (fs.existsSync(AUTH_AGENT)) {
          jvmExtra.push('-javaagent:' + AUTH_AGENT + '=' + acc.apiRoot);
        } else {
          return { ok: false, error: '缺少 authlib-injector.jar，外置登录无法启动' };
        }
      }
    }

    if (acc && acc.type === 'littleskin') { /* 已在上面处理 */ }
    if (Array.isArray(opt.extraJvm) && opt.extraJvm.length) {
      opt.extraJvm.filter(Boolean).forEach(a => jvmExtra.push(String(a)));
    }

    const r = await mc.launch({
      gameDir: GAME_DIR, id: opt.id, javaPath: java.path,
      username, uuid, accessToken, userType,
      memoryMB: opt.memoryMB || SETTINGS.memoryMB || 4096,
      width: opt.width || 1280, height: opt.height || 720,
      jvmExtra,
      onExit: (info) => {
        // 非 0 退出码跑得很短 = 启动就崩了，读日志给一句人话
        const crashed = info && info.code !== 0 && info.elapsed < 180000;
        if (!crashed) return;
        let diag = null;
        try { diag = diagnose.analyze(GAME_DIR, info.log); } catch (e) { diag = null; }
        try {
          if (win && !win.isDestroyed()) {
            win.webContents.send('mc:crashed', Object.assign({
              id: opt.id, code: info.code, elapsed: info.elapsed, log: info.log,
              autoDiagnose: !!SETTINGS.autoDiagnose
            }, diag || {}));
          }
        } catch {}
      }
    });
    // 启动后最小化：把窗口让开，别挡着游戏
    if (SETTINGS.minimizeOnLaunch && win && !win.isDestroyed()) {
      setTimeout(() => { try { win.minimize(); } catch {} }, 900);
    }
    return { ok: true, pid: r.pid, log: r.log, java: java.path, account: acc ? acc.name : null };
  } catch (e) {
    return { ok: false, error: String(e.message || e) };
  }
});

/* ---------------- 触控方案（FCL 风格布局编辑器） ---------------- */
const touchCore = require('./core/touch');
// 上次同步/选过的游戏目录，重启后还记得
let lastGameDir = '';
try { lastGameDir = String((touchCore.load(dataDir) || {}).gameDir || ''); } catch (e) { lastGameDir = ''; }

ipcMain.handle('touch:list', () => {
  try { return { ok: true, ...touchCore.load(dataDir) }; }
  catch (e) { return { ok: false, error: String(e.message || e) }; }
});

ipcMain.handle('touch:save', (e, data) => {
  try {
    const d = data || {};
    if (typeof d.gameDir === 'string' && d.gameDir.trim() && d.gameDir.trim() !== lastGameDir) {
      lastGameDir = d.gameDir.trim();
    }
    return { ok: true, ...touchCore.save(dataDir, d) };
  }
  catch (err) { return { ok: false, error: String(err.message || err) }; }
});

ipcMain.handle('touch:apply', (e, opt) => {
  try {
    const o = opt || {};
    const gd = (typeof o.gameDir === 'string' && o.gameDir.trim()) ? o.gameDir.trim() : (lastGameDir || GAME_DIR);
    const r = touchCore.apply(gd, o);
    if (r && r.ok) lastGameDir = gd;
    return r;
  } catch (err) { return { ok: false, error: String(err.message || err) }; }
});

// 选一个 .minecraft 目录（可以指向 PCL2 的目录一起用）
ipcMain.handle('touch:pickDir', async () => {
  try {
    const r = await dialog.showOpenDialog(win, {
      title: '选择游戏目录（含 versions 的 .minecraft 文件夹）',
      properties: ['openDirectory'],
      defaultPath: GAME_DIR
    });
    if (r.canceled || !r.filePaths || !r.filePaths[0]) return { ok: false, canceled: true };
    return { ok: true, dir: r.filePaths[0] };
  } catch (e) { return { ok: false, error: String(e.message || e) }; }
});

// 列任意游戏目录里的版本
function listVersions(base) {
  const out = [];
  try {
    for (const d of fs.readdirSync(path.join(base, 'versions'), { withFileTypes: true })) {
      if (!d.isDirectory()) continue;
      if (fs.existsSync(path.join(base, 'versions', d.name, d.name + '.json'))) out.push(d.name);
    }
  } catch (e) {}
  // 最近玩过的排前面（按版本文件夹修改时间）
  return out.sort((a, b) => {
    const t = (n) => { try { return fs.statSync(path.join(base, 'versions', n)).mtimeMs; } catch (e) { return 0; } };
    return t(b) - t(a);
  });
}

function hasVersionsDir(d) {
  try { return !!d && fs.existsSync(path.join(d, 'versions')); } catch (e) { return false; }
}

// 扫各盘根目录下一层，找带 .minecraft 的文件夹（PCL2 / HMCL 常见摆法）
function scanCommonGameDirs() {
  const found = [];
  for (const letter of ['C', 'D', 'E', 'F', 'G']) {
    const root = letter + ':\\';
    let entries = [];
    try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch (e) { continue; }
    for (const d of entries) {
      if (!d.isDirectory()) continue;
      const mc = path.join(root, d.name, '.minecraft');
      try { if (fs.existsSync(mc) && hasVersionsDir(mc)) found.push(mc); } catch (e) {}
    }
  }
  return found;
}

// 列版本：用户指定 > 上次同步的 > 程序自带的 > 常见位置 > 全盘扫
ipcMain.handle('touch:versions', (e, dir) => {
  const asked = (typeof dir === 'string' && dir.trim()) ? dir.trim() : '';
  const cands = [];
  const push = (d) => { const s = String(d || '').trim(); if (s && cands.indexOf(s) < 0) cands.push(s); };
  push(asked);
  push(lastGameDir);
  try { push((touchCore.load(dataDir) || {}).gameDir); } catch (err) {}
  push(GAME_DIR);
  push(path.join(process.env.APPDATA || '', '.minecraft'));
  push('D:\\PCL2\\.minecraft');
  scanCommonGameDirs().forEach(push);

  for (const base of cands) {
    const list = listVersions(base);
    if (list.length) return { ok: true, dir: base, list, auto: base !== asked };
  }
  const fallback = cands.find(hasVersionsDir) || asked || GAME_DIR;
  return { ok: false, dir: fallback, list: [], auto: false, error: '没找到带版本的 .minecraft，点「📁 目录」手动选一个' };
});

/* ---------------- 软鼠标：在光标位置真的点一下 ---------------- */
function mouseHelperPath() {
  const cands = [
    path.join(APP_DIR, 'tools', 'MouseClick.exe'),
    path.join(process.resourcesPath || '', 'tools', 'MouseClick.exe')
  ];
  for (const c of cands) {
    try { if (c && fs.existsSync(c)) return c; } catch {}
  }
  return '';
}

// 跑一次鼠标工具，拿它的退出码当结果（2 = 没找到游戏窗口）
function runMouseHelper(what, target) {
  return new Promise((resolve) => {
    const helper = mouseHelperPath();
    if (!helper) { resolve({ ok: false, error: '缺少 tools/MouseClick.exe，发不了鼠标点击' }); return; }
    let child;
    try {
      const { spawn } = require('child_process');
      child = spawn(helper, target ? [what, target] : [what], { windowsHide: true, stdio: 'ignore' });
    } catch (e) { resolve({ ok: false, error: String(e.message || e) }); return; }
    let done = false;
    const finish = (r) => { if (done) return; done = true; clearTimeout(timer); resolve(r); };
    const timer = setTimeout(() => {
      try { child.kill(); } catch (e) {}
      finish({ ok: false, error: '鼠标工具没反应' });
    }, 3000);
    child.on('exit', (code) => {
      if (code === 0) finish({ ok: true });
      else if (code === 2) finish({ ok: false, noGame: true, error: '没找到 Minecraft 窗口，先把游戏开起来再点' });
      else finish({ ok: false, error: '点击失败（退出码 ' + code + '）' });
    });
    child.on('error', (err) => finish({ ok: false, error: String(err.message || err) }));
  });
}

ipcMain.handle('mouse:input', async (e, opt) => {
  try {
    const o = opt || {};
    const allowed = ['left', 'right', 'middle', 'wheelup', 'wheeldown', 'double'];
    let what = String(o.button || 'left').toLowerCase();
    if (allowed.indexOf(what) < 0) what = 'left';
    const target = o.target === 'game' ? 'game' : '';
    const delay = Math.max(0, Math.min(5000, Number(o.delay) || 0));
    if (delay) await new Promise((r) => setTimeout(r, delay));
    const res = await runMouseHelper(what, target);
    return Object.assign({ button: what, target, delay }, res);
  } catch (err) {
    return { ok: false, error: String(err.message || err) };
  }
});

/* 鼠标热键：游戏开着也能按，不用切回启动器 */
const MOUSE_HOTKEYS = [['F7', 'left'], ['F8', 'right'], ['F9', 'wheelup'], ['F10', 'wheeldown']];

function fireMouse(what) {
  const helper = mouseHelperPath();
  if (!helper) return false;
  try {
    const { spawn } = require('child_process');
    const child = spawn(helper, [what], { windowsHide: true, detached: true, stdio: 'ignore' });
    child.unref();
    return true;
  } catch (e) { return false; }
}

function registerMouseHotkeys() {
  try {
    const { globalShortcut } = require('electron');
    for (const [acc, what] of MOUSE_HOTKEYS) {
      try { globalShortcut.register(acc, () => fireMouse(what)); } catch (e) {}
    }
    // 游戏内触控浮层暂时不对外开（F6 不再占用）
  } catch (e) {}
}

/* ---------------- 游戏内触控浮层（不装模组也能在游戏画面上点按钮） ---------------- */
let overlayWin = null;
let overlayTimer = null;
let overlayHitTimer = null;
let overlayRectKey = '';
let overlayButtons = [];
let overlayHit = false;
let overlayProfileAt = 0;
let overlayLockUntil = 0;

// 读当前激活方案的按钮（用来判断光标有没有压在按钮上）
function refreshOverlayProfile() {
  try {
    const d = touchCore.load(dataDir) || {};
    const list = d.profiles || [];
    const p = list.find((x) => x.id === d.activeId) || list[0];
    overlayButtons = (p && p.buttons ? p.buttons : []).map((b) => ({
      x: Number(b.x) || 0,
      y: Number(b.y) || 0,
      w: Number(b.w) || 9,
      h: Number(b.h) || 9,
      shape: b.shape || 'round'
    }));
  } catch (e) { overlayButtons = []; }
}

// 鼠标只在压到按钮上时才“变实”，其余地方整块穿透给游戏
function overlayPointerTick() {
  if (!overlayWin || overlayWin.isDestroyed() || !overlayWin.isVisible()) return;
  if (Date.now() - overlayProfileAt > 1500) { overlayProfileAt = Date.now(); refreshOverlayProfile(); }
  // 刚往里注过鼠标事件：这段时间整层穿透，别让注入的事件又打回自己身上
  if (Date.now() < overlayLockUntil) {
    if (overlayHit) { overlayHit = false; }
    try { overlayWin.setIgnoreMouseEvents(true, { forward: true }); } catch (e) {}
    return;
  }
  let pt;
  try { pt = require('electron').screen.getCursorScreenPoint(); } catch (e) { return; }
  let b;
  try { b = overlayWin.getBounds(); } catch (e) { return; }
  let on = false;
  if (b.width > 0 && b.height > 0 &&
      pt.x >= b.x && pt.x <= b.x + b.width && pt.y >= b.y && pt.y <= b.y + b.height) {
    const rx = (pt.x - b.x) / b.width;
    const ry = (pt.y - b.y) / b.height;
    for (const btn of overlayButtons) {
      const x0 = btn.x / 100;
      const y0 = btn.y / 100;
      const x1 = x0 + btn.w / 100;
      const y1 = y0 + (btn.h * 16 / 9) / 100;
      if (rx >= x0 && rx <= x1 && ry >= y0 && ry <= y1) { on = true; break; }
    }
  }
  if (on !== overlayHit) {
    overlayHit = on;
    try { overlayWin.setIgnoreMouseEvents(!on, { forward: true }); } catch (e) {}
  }
}

const OVERLAY_ACTION_KEY = {
  forward: 'w', back: 's', left: 'a', right: 'd', jump: 'space',
  sneak: 'shift', sprint: 'ctrl', inventory: 'e', drop: 'q',
  chat: 't', command: '/', playerlist: 'tab', swapOffhand: 'f', perspective: 'f5'
};
const OVERLAY_ACTION_MOUSE = { attack: 'left', use: 'right', pickItem: 'middle' };

// 找游戏窗口的位置和大小
function gameWindowRect() {
  return new Promise((resolve) => {
    const helper = mouseHelperPath();
    if (!helper) return resolve(null);
    let out = '';
    let done = false;
    let child;
    const finish = (r) => { if (done) return; done = true; clearTimeout(tm); resolve(r); };
    try { child = require('child_process').spawn(helper, ['rect'], { windowsHide: true }); }
    catch (e) { return resolve(null); }
    const tm = setTimeout(() => { try { child.kill(); } catch (e) {} finish(null); }, 2500);
    if (child.stdout) child.stdout.on('data', (d) => { out += d.toString(); });
    child.on('exit', () => {
      const p = out.trim().split(/\s+/).map(Number);
      if (p.length === 4 && p[2] > 200 && p[3] > 150) finish({ x: p[0], y: p[1], width: p[2], height: p[3] });
      else finish(null);
    });
    child.on('error', () => finish(null));
  });
}

async function syncOverlayBounds(force) {
  if (!overlayWin || overlayWin.isDestroyed()) return;
  const r = await gameWindowRect();
  if (!r) {
    try { if (overlayWin.isVisible()) overlayWin.hide(); } catch (e) {}
    overlayRectKey = '';
    return;
  }
  const key = r.x + ',' + r.y + ',' + r.width + ',' + r.height;
  if (!force && key === overlayRectKey && overlayWin.isVisible()) return;
  overlayRectKey = key;
  try {
    // 游戏窗口给的是物理像素，Electron 用 DIP，缩放不是 100% 时要换算，不然浮层会错位
    let bounds = { x: r.x, y: r.y, width: r.width, height: r.height };
    try {
      const sc = require('electron').screen;
      if (sc && typeof sc.screenToDipPoint === 'function') {
        const tl = sc.screenToDipPoint({ x: r.x, y: r.y });
        const br = sc.screenToDipPoint({ x: r.x + r.width, y: r.y + r.height });
        bounds = {
          x: Math.round(tl.x),
          y: Math.round(tl.y),
          width: Math.max(200, Math.round(br.x - tl.x)),
          height: Math.max(150, Math.round(br.y - tl.y))
        };
      }
    } catch (e) {}
    overlayWin.setBounds(bounds);
    if (!overlayWin.isVisible()) overlayWin.showInactive();
    overlayWin.setAlwaysOnTop(true, 'screen-saver');
  } catch (e) {}
}

function openOverlay() {
  if (overlayWin && !overlayWin.isDestroyed()) {
    syncOverlayBounds(true);
    return { ok: true, existed: true };
  }
  overlayWin = new BrowserWindow({
    width: 960, height: 540, x: 80, y: 80,
    frame: false, transparent: true, resizable: false, movable: false,
    skipTaskbar: true, focusable: false, hasShadow: false, show: false,
    fullscreenable: false, minimizable: false, maximizable: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload-overlay.js'),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false
    }
  });
  overlayWin.setAlwaysOnTop(true, 'screen-saver');
  overlayWin.setIgnoreMouseEvents(true, { forward: true });
  overlayWin.loadFile(path.join(__dirname, 'renderer', 'overlay.html'));
  overlayWin.webContents.on('did-finish-load', () => syncOverlayBounds(true));
  overlayWin.on('closed', () => { overlayWin = null; overlayRectKey = ''; });
  if (overlayTimer) clearInterval(overlayTimer);
  overlayTimer = setInterval(() => syncOverlayBounds(false), 900);
  if (overlayHitTimer) clearInterval(overlayHitTimer);
  refreshOverlayProfile();
  overlayHit = false;
  overlayHitTimer = setInterval(overlayPointerTick, 70);
  return { ok: true };
}

function closeOverlay() {
  if (overlayTimer) { clearInterval(overlayTimer); overlayTimer = null; }
  if (overlayHitTimer) { clearInterval(overlayHitTimer); overlayHitTimer = null; }
  overlayHit = false;
  // 关浮层时把还按着的键/鼠标全松开
  try {
    overlayHeld.forEach((v) => {
      clearTimeout(v.timer);
      try { sendOverlayInput(v.action, v.key, 'up'); } catch (e) {}
    });
    overlayHeld.clear();
  } catch (e) {}
  if (overlayWin && !overlayWin.isDestroyed()) { try { overlayWin.close(); } catch (e) {} }
  overlayWin = null;
  overlayRectKey = '';
  return { ok: true };
}

function toggleOverlay() {
  if (overlayWin && !overlayWin.isDestroyed()) {
    closeOverlay();
    return { ok: true, on: false };
  }
  const r = openOverlay();
  return Object.assign({ on: true }, r);
}

ipcMain.handle('overlay:open', () => { try { return openOverlay(); } catch (e) { return { ok: false, error: String(e.message || e) }; } });
ipcMain.handle('overlay:close', () => { try { return closeOverlay(); } catch (e) { return { ok: false }; } });
ipcMain.handle('overlay:toggle', () => { try { return toggleOverlay(); } catch (e) { return { ok: false, error: String(e.message || e) }; } });

ipcMain.handle('overlay:profile', () => {
  try {
    const d = touchCore.load(dataDir) || {};
    const list = d.profiles || [];
    const p = list.find((x) => x.id === d.activeId) || list[0];
    if (!p) return { ok: false, error: '先在启动器里建一个触控方案' };
    return {
      ok: true,
      name: p.name || '方案',
      buttons: (p.buttons || []).map((b) => ({
        id: b.id,
        label: b.label || '',
        action: b.action || '',
        type: b.type || 'tap',
        key: b.key || '',
        x: Number(b.x) || 0,
        y: Number(b.y) || 0,
        w: Number(b.w) || 9,
        h: Number(b.h) || 9,
        opacity: Number(b.opacity) || 0.75,
        shape: b.shape || 'round'
      }))
    };
  } catch (e) { return { ok: false, error: String(e.message || e) }; }
});

ipcMain.on('overlay:clickable', (e, v) => {
  if (!overlayWin || overlayWin.isDestroyed()) return;
  try { overlayWin.setIgnoreMouseEvents(!v, { forward: true }); } catch (err) {}
});

ipcMain.on('overlay:close', () => { closeOverlay(); });

ipcMain.on('overlay:focusGame', () => {
  const helper = mouseHelperPath();
  if (!helper) return;
  try {
    require('child_process').spawn(helper, ['focus'], { windowsHide: true, detached: true, stdio: 'ignore' }).unref();
  } catch (e) {}
});

// 浮层上点一下 = 真的按下/抬起这个键或鼠标
const overlayHeld = new Map();

function sendOverlayInput(action, key, phase) {
  return new Promise((resolve) => {
    const helper = mouseHelperPath();
    if (!helper) return resolve({ ok: false, error: '缺少 tools/MouseClick.exe' });
    let args;
    if (OVERLAY_ACTION_MOUSE[action] && !key) {
      args = [phase === 'up' ? 'mouseup' : 'mousedown', OVERLAY_ACTION_MOUSE[action]];
    } else {
      const k = key || OVERLAY_ACTION_KEY[action] || '';
      if (!k) return resolve({ ok: false, error: '这个按钮没绑键' });
      args = [phase === 'up' ? 'keyup' : 'keydown', k];
    }
    let done = false;
    let child;
    const finish = (v) => { if (done) return; done = true; clearTimeout(tm); resolve(v); };
    try { child = require('child_process').spawn(helper, args, { windowsHide: true, stdio: 'ignore' }); }
    catch (err) { return resolve({ ok: false, error: String(err.message || err) }); }
    const tm = setTimeout(() => { try { child.kill(); } catch (e) {} finish({ ok: false, error: '超时' }); }, 2000);
    child.on('exit', (code) => finish({ ok: code === 0, code }));
    child.on('error', (err) => finish({ ok: false, error: String(err.message || err) }));
  });
}

ipcMain.handle('overlay:fire', async (e, payload) => {
  const o = payload || {};
  const action = String(o.action || '');
  const key = String(o.key || '');
  const phase = o.phase === 'up' ? 'up' : 'down';
  const id = action + '|' + key;
  const prev = overlayHeld.get(id);
  if (prev) { clearTimeout(prev.timer); overlayHeld.delete(id); }
  // 鼠标类动作：先让浮层穿透，注入的点击才能落到游戏里，不会又打回按钮上
  if (OVERLAY_ACTION_MOUSE[action] && !key && overlayWin && !overlayWin.isDestroyed()) {
    overlayLockUntil = Date.now() + 300;
    overlayHit = false;
    try { overlayWin.setIgnoreMouseEvents(true, { forward: true }); } catch (err) {}
  }
  const r = await sendOverlayInput(action, key, phase);
  if (phase === 'down') {
    // 兜底：2 秒还没抬手就自己抬，绝不让鼠标键卡在按住状态
    const timer = setTimeout(() => {
      overlayHeld.delete(id);
      try { sendOverlayInput(action, key, 'up'); } catch (err) {}
    }, 2000);
    overlayHeld.set(id, { action, key, timer });
  }
  return Object.assign({ phase, action }, r);
});

ipcMain.handle('overlay:move', async (e, p) => {
  const o = p || {};
  const dx = Math.round(Number(o.dx) || 0);
  const dy = Math.round(Number(o.dy) || 0);
  if (!dx && !dy) return { ok: true };
  const helper = mouseHelperPath();
  if (!helper) return { ok: false };
  try {
    require('child_process').spawn(helper, ['moverel', String(dx), String(dy)], { windowsHide: true, detached: true, stdio: 'ignore' }).unref();
    return { ok: true };
  } catch (err) { return { ok: false }; }
});

app.on('will-quit', () => {
  try { require('electron').globalShortcut.unregisterAll(); } catch (e) {}
});