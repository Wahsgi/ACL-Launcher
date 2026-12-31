// 批量安装：把所有 type=release 的正式版按时间顺序装进游戏目录
// 用法：node tools/batch-install.js <gameDir> [只装前 N 个]
const fs = require('fs');
const path = require('path');
const mc = require('../core/mc');

const GAME_DIR = process.argv[2] || path.join(__dirname, '..', 'minecraft');
const LIMIT = parseInt(process.argv[3] || '0', 10);
const MANIFEST = path.join(__dirname, '..', 'data', 'version_manifest_v2.json');

const LOG_FILE = path.join(__dirname, '..', '..', '.build', 'batch-install.log');

function log(s) {
  const line = '[' + new Date().toISOString().replace('T', ' ').slice(0, 19) + '] ' + s;
  console.log(line);
  try { fs.appendFileSync(LOG_FILE, line + '\n'); } catch {}
}

(async () => {
  const raw = JSON.parse(fs.readFileSync(MANIFEST, 'utf8'));
  let list = raw.versions.filter(v => v.type === 'release')
    .sort((a, b) => new Date(a.releaseTime) - new Date(b.releaseTime));
  if (LIMIT > 0) list = list.slice(0, LIMIT);
  log('总共 ' + list.length + ' 个正式版，目标目录 ' + GAME_DIR);

  let ok = 0, skip = 0, fail = 0;
  for (let i = 0; i < list.length; i++) {
    const id = list[i].id;
    const vjson = path.join(GAME_DIR, 'versions', id, id + '.json');
    if (fs.existsSync(vjson)) {
      skip++;
      log('[' + (i + 1) + '/' + list.length + '] ' + id + ' 已存在，跳过');
      continue;
    }
    const t0 = Date.now();
    try {
      await mc.install({
        gameDir: GAME_DIR,
        manifestPath: MANIFEST,
        id,
        onProgress: () => {}
      });
      ok++;
      log('[' + (i + 1) + '/' + list.length + '] ' + id + ' 完成，用时 ' + Math.round((Date.now() - t0) / 1000) + 's');
    } catch (e) {
      fail++;
      log('[' + (i + 1) + '/' + list.length + '] ' + id + ' 失败: ' + (e.message || e));
    }
  }
  log('全部结束：成功 ' + ok + '，跳过 ' + skip + '，失败 ' + fail);
})();