'use strict';
/* 找机器上已有的 Java：不安装、不下载，只做检测 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFileSync } = require('child_process');

function readReleaseMajor(javaExe) {
  // Mojang 运行时目录里有 release 文件
  const root = path.dirname(path.dirname(javaExe));
  const rel = path.join(root, 'release');
  try {
    const txt = fs.readFileSync(rel, 'utf8');
    const m = txt.match(/JAVA_VERSION="([^"]+)"/);
    if (m) return { version: m[1], major: parseInt(m[1].split('.')[0] === '1' ? m[1].split('.')[1] : m[1].split('.')[0], 10) };
  } catch {}
  return null;
}

function probe(javaExe) {
  if (!javaExe || !fs.existsSync(javaExe)) return null;
  // 我们自己下载的运行时如果带了半成品标记，说明文件不全，先别让人选它
  try {
    const root = path.dirname(path.dirname(javaExe));
    if (fs.existsSync(path.join(root, '.ai-incomplete'))) return null;
  } catch {}
  let info = readReleaseMajor(javaExe);
  if (!info) {
    try {
      const out = execFileSync(javaExe, ['-version'], { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      const m = out.match(/version "([^"]+)"/);
      if (m) {
        const v = m[1];
        info = { version: v, major: parseInt(v.startsWith('1.') ? v.split('.')[1] : v.split('.')[0], 10) };
      }
    } catch (e) {
      const txt = (e.stderr || '') + (e.stdout || '');
      const m = String(txt).match(/version "([^"]+)"/);
      if (m) {
        const v = m[1];
        info = { version: v, major: parseInt(v.startsWith('1.') ? v.split('.')[1] : v.split('.')[0], 10) };
      }
    }
  }
  if (!info) return null;
  return { path: javaExe, version: info.version, major: info.major, source: 'local' };
}

function detectJavas(extraDirs = []) {
  const found = new Map();
  const add = (p) => {
    const info = probe(p);
    if (info && !found.has(info.path)) found.set(info.path, info);
  };
  // Windows 上可执行文件叫 java.exe，Mac / Linux 上就叫 java
  const isWin = process.platform === 'win32';
  const exeName = 'java' + (isWin ? '.exe' : '');

  // 1) 微软启动器的运行时（只有 Windows 有）
  if (isWin) {
    const mojRuntime = path.join(os.homedir(), 'AppData', 'Roaming', '.minecraft', 'runtime');
    if (fs.existsSync(mojRuntime)) {
      for (const d of fs.readdirSync(mojRuntime)) add(path.join(mojRuntime, d, 'bin', exeName));
    }
  }

  // 2) JAVA_HOME / PATH
  if (process.env.JAVA_HOME) add(path.join(process.env.JAVA_HOME, 'bin', exeName));
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    if (dir && fs.existsSync(path.join(dir, exeName))) add(path.join(dir, exeName));
  }

  // 3) 常见安装位置
  if (isWin) {
    const bases = [
      'C:\\Program Files\\Java', 'C:\\Program Files (x86)\\Java',
      'C:\\Program Files\\Eclipse Adoptium', 'C:\\Program Files\\Microsoft',
      'C:\\Program Files\\Amazon Corretto', 'C:\\Program Files\\Zulu',
      'C:\\Program Files\\BellSoft'
    ];
    for (const b of bases) {
      if (!fs.existsSync(b)) continue;
      for (const d of fs.readdirSync(b)) add(path.join(b, d, 'bin', exeName));
    }
  } else {
    // Mac：系统装的 JDK 都在 xxx.jdk/Contents/Home 下；Homebrew 装的是另一套路径
    const jdkRoots = [
      '/Library/Java/JavaVirtualMachines',
      path.join(os.homedir(), 'Library', 'Java', 'JavaVirtualMachines'),
      '/usr/lib/jvm'
    ];
    for (const r of jdkRoots) {
      if (!fs.existsSync(r)) continue;
      let list = [];
      try { list = fs.readdirSync(r); } catch { continue; }
      for (const d of list) {
        add(path.join(r, d, 'Contents', 'Home', 'bin', exeName));
        add(path.join(r, d, 'bin', exeName));
      }
    }
    for (const p of [
      '/opt/homebrew/opt/openjdk/libexec/openjdk.jdk/Contents/Home/bin/java',
      '/opt/homebrew/opt/openjdk@25/libexec/openjdk.jdk/Contents/Home/bin/java',
      '/opt/homebrew/opt/openjdk@21/libexec/openjdk.jdk/Contents/Home/bin/java',
      '/usr/local/opt/openjdk/libexec/openjdk.jdk/Contents/Home/bin/java',
      '/usr/local/opt/openjdk@21/libexec/openjdk.jdk/Contents/Home/bin/java'
    ]) add(p);
    // 注意：/usr/bin/java 在没装 JDK 的 Mac 上是个“空壳”，一执行会弹系统对话框，所以不去碰它
  }

  // 4) 用户指定目录
  for (const d of extraDirs) {
    if (!d) continue;
    add(path.join(d, 'bin', exeName));
    add(d);
  }

  return [...found.values()].sort((a, b) => a.major - b.major);
}

module.exports = { detectJavas, probe };