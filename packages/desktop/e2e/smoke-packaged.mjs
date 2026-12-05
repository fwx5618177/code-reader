// 在临时资料目录启动实际打包的应用，确认原生 SQLite、渲染进程与附带资源可读。
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { launch } from './cdp.mjs';

const executables = process.argv.slice(2);
if (executables.length === 0) throw new Error('用法：node e2e/smoke-packaged.mjs <打包应用可执行文件> [...]');

for (const executable of executables) {
  const app = await launch({
    executable: resolve(executable),
    extraArgs: process.platform === 'linux' ? ['--no-sandbox'] : [],
  });
  try {
    await app.sql('CREATE TABLE release_smoke (text TEXT NOT NULL)');
    await app.sql('INSERT INTO release_smoke (text) VALUES (?)', ['本地知识库']);
    assert.equal((await app.row('SELECT text FROM release_smoke'))?.text, '本地知识库');
    const listing = await app.call(() => window.electron.plugins.marketList('catalog'));
    assert.ok(listing.plugins.some((plugin) => plugin.id === 'code-reader-note-templates'));
    console.log(`[Release] 打包应用可运行：${executable}`);
  } finally {
    await app.close();
  }
}
