'use strict';
/*
 * 启动失败自动诊断：读启动日志 / logs\latest.log 的尾巴，按常见报错给出人话结论。
 * 只做规则匹配，不上传任何东西。
 */
const fs = require('fs');
const path = require('path');

const RULES = [
  {
    re: /UnsupportedClassVersionError|class file version (\d+)|Unrecognized option: -p|has been compiled by a more recent version/i,
    title: 'Java 版本不对',
    advice: '游戏要求的 Java 和你现在用的不一样。去「版本管理 → 设置 → Java 运行环境」挑推荐的那个 Java 再启动。'
  },
  {
    re: /java\.lang\.OutOfMemoryError|GC overhead limit exceeded/i,
    title: '内存不够',
    advice: '把「版本独立设置 → 内存」调大一点（比如 6144 或 8192），或者关掉一些占内存的程序。'
  },
  {
    re: /Missing or unsupported mandatory dependencies|Incompatible mod set|ModResolutionException|mod resolution failed/i,
    title: '模组缺依赖或冲突',
    advice: '有模组要求的前置没装，或者两个模组互相打架。进「模组」页把缺的前置补上，实在不行先删最近装的模组再试。'
  },
  {
    re: /java\.lang\.NoClassDefFoundError|java\.lang\.ClassNotFoundException/i,
    title: '缺库或者版本不匹配',
    advice: '多半是加载器和模组版本对不上（比如 Forge 模组装进了 Fabric 版本）。检查这个版本的 mods 文件夹里有没有别的加载器的 jar。'
  },
  {
    re: /Pixel format not accelerated|GLFW error|WGL|Failed to create window|EXCEPTION_ACCESS_VIOLATION.*nvoglv/i,
    title: '显卡驱动 / OpenGL 出问题',
    advice: '更新显卡驱动；笔记本记得让 Minecraft 用独显跑。也可以先把光影关掉再试。'
  },
  {
    re: /Connection timed out|UnknownHostException|Failed to download|SocketTimeoutException/i,
    title: '网络问题',
    advice: '下载或验证账号超时。去「设置 → 下载源」换成 BMCLAPI 镜像，或者检查一下代理 / 加速器。'
  },
  {
    re: /Could not find or load main class|Error: Could not find or load/i,
    title: '版本文件不完整',
    advice: '这个版本的核心文件缺了。在版本管理里删掉它，回版本库重装一次（整合包就重新导入）。'
  },
  {
    re: /Duplicate mods|双开|already running|Another instance/i,
    title: '游戏已经在跑',
    advice: '同一个游戏目录已经有一个 Minecraft 在运行了，先把之前的窗口关掉。'
  }
];

function readTail(file, maxBytes) {
  try {
    const st = fs.statSync(file);
    const len = Math.min(st.size, maxBytes || 320 * 1024);
    const fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, Math.max(0, st.size - len));
    fs.closeSync(fd);
    return buf.toString('utf8');
  } catch { return ''; }
}

function latestLogOf(gameDir) {
  const logs = path.join(gameDir, 'logs');
  const cands = [];
  try {
    for (const f of fs.readdirSync(logs)) {
      if (!/\.log$/i.test(f)) continue;
      const p = path.join(logs, f);
      try { cands.push({ p, t: fs.statSync(p).mtimeMs }); } catch {}
    }
  } catch {}
  cands.sort((a, b) => b.t - a.t);
  return cands.length ? cands[0].p : null;
}

function crashReportOf(gameDir) {
  const dir = path.join(gameDir, 'crash-reports');
  try {
    const list = fs.readdirSync(dir).filter(f => /\.txt$/i.test(f))
      .map(f => ({ f, t: fs.statSync(path.join(dir, f)).mtimeMs })).sort((a, b) => b.t - a.t);
    return list.length ? path.join(dir, list[0].f) : null;
  } catch { return null; }
}

function analyze(gameDir, logPath) {
  const parts = [];
  if (logPath) parts.push(readTail(logPath));
  const latest = latestLogOf(gameDir);
  if (latest && latest !== logPath) parts.push(readTail(latest));
  const crash = crashReportOf(gameDir);
  if (crash) parts.push(readTail(crash, 120 * 1024));
  const text = parts.join('\n');

  if (!text.trim()) {
    return {
      ok: false,
      summary: '没读到日志（游戏可能还没写出内容就退出了）',
      reasons: [{ title: '没有日志', advice: '再启动一次，等它真正跑起来；如果还是一闪就退，多半是 Java 或版本文件问题。' }],
      excerpt: ''
    };
  }

  const hits = [];
  for (const r of RULES) {
    const m = text.match(r.re);
    if (m) hits.push({ title: r.title, advice: r.advice, match: String(m[0]).slice(0, 120) });
  }
  // 只留前三条，够用不啰嗦
  const reasons = hits.slice(0, 3);
  const excerpt = text.split(/\r?\n/).filter(l => /error|exception|caused by|crash|fatal/i.test(l)).slice(-6).join('\n').slice(0, 900);

  return {
    ok: true,
    summary: reasons.length ? '找到 ' + reasons.length + ' 个可能的原因' : '没认出具体原因，但日志已经有了',
    reasons: reasons.length ? reasons : [{ title: '可能是模组或配置问题', advice: '把最近装的模组先删掉试一次；还不行就点「AI 助手 → 闪退怎么查」，把日志贴过去。' }],
    excerpt,
    logPath: latest || logPath || ''
  };
}

module.exports = { analyze, latestLogOf, crashReportOf };