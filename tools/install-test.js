'use strict';
/* 命令行测试：node tools/install-test.js <版本号> [游戏目录] */
const path = require('path');
const mc = require('../core/mc');
const { detectJavas } = require('../core/java');

const id = process.argv[2];
const gameDir = process.argv[3] || path.join(__dirname, '..', 'minecraft');
const manifest = path.join(__dirname, '..', 'data', 'version_manifest_v2.json');

(async () => {
  const t0 = Date.now();
  let last = '';
  try {
    const info = await mc.install({
      gameDir, manifestPath: manifest, id,
      onProgress: (p) => {
        const line = `[${String(p.percent).padStart(3)}%] ${p.text}`;
        if (line !== last) { console.log(line); last = line; }
      }
    });
    console.log('安装完成:', JSON.stringify(info));
    console.log('耗时 ' + ((Date.now() - t0) / 1000).toFixed(1) + 's');
    console.log('可用 Java:', detectJavas().map(j => `${j.major}(${j.version})`).join(', '));
  } catch (e) {
    console.error('失败:', e.message);
    process.exit(1);
  }
})();