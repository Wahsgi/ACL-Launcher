'use strict';
/* 测试启动：node tools/launch-test.js <版本号> [游戏目录] [等待秒数] */
const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');
const mc = require('../core/mc');
const { detectJavas } = require('../core/java');

const id = process.argv[2];
const gameDir = process.argv[3] || path.join(__dirname, '..', 'minecraft');
const waitSec = parseInt(process.argv[4] || '25', 10);

(async () => {
  const javas = detectJavas();
  console.log('Java:', javas.map(j => j.major + '/' + j.version).join(', '));
  const json = JSON.parse(fs.readFileSync(path.join(gameDir, 'versions', id, id + '.json'), 'utf8'));
  // 加载器版本（Fabric/Forge）自己不带 javaVersion，要顺着 inheritsFrom 往上找父版本
  let cur = json;
  let need = cur.javaVersion ? cur.javaVersion.majorVersion : 0;
  for (let depth = 0; !need && depth < 6 && cur.inheritsFrom; depth++) {
    try {
      cur = JSON.parse(fs.readFileSync(path.join(gameDir, 'versions', cur.inheritsFrom, cur.inheritsFrom + '.json'), 'utf8'));
    } catch { break; }
    if (cur.javaVersion && cur.javaVersion.majorVersion) need = cur.javaVersion.majorVersion;
  }
  if (!need) need = 8;
  const java = mc.pickJava(javas, need);
  console.log('需要 Java', need, '-> 选用', java.version);

  const { args } = await mc.buildLaunch({
    gameDir, id, javaPath: java.path,
    username: 'TestPlayer', uuid: '00000000000000000000000000000001', accessToken: '0',
    userType: 'legacy', memoryMB: 2048, width: 854, height: 480
  });

  const child = spawn(java.path, args, { cwd: gameDir, windowsHide: false });
  let buf = '';
  child.stdout.on('data', d => { buf += d.toString(); });
  child.stderr.on('data', d => { buf += d.toString(); });

  const t0 = Date.now();
  const timer = setTimeout(() => {
    console.log('--- ' + waitSec + 's 后仍有进程在运行，判定为启动成功 ---');
    console.log(buf.split('\n').slice(-25).join('\n'));
    try { child.kill(); } catch {}
    process.exit(0);
  }, waitSec * 1000);

  child.on('exit', (code) => {
    clearTimeout(timer);
    console.log('--- 进程退出 code=' + code + '，耗时 ' + ((Date.now() - t0) / 1000).toFixed(1) + 's ---');
    console.log(buf.split('\n').slice(-40).join('\n'));
    process.exit(code === 0 ? 0 : 1);
  });
})();