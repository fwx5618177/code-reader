import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const scripts = dirname(fileURLToPath(import.meta.url));
const result = await build({
  entryPoints: [join(scripts, 'plugin-tools.ts')],
  bundle: true,
  platform: 'node',
  format: 'esm',
  packages: 'external',
  // 工作区生成的 ESM 仍含无扩展名导入，直接打包与桌面一致的生命周期校验。
  alias: { '@code-reader/plugin-system/lifecycle': join(scripts, '../../plugin-system/src/lifecycle/index.ts') },
  write: false,
  logLevel: 'warning',
});

// 同一工作树里的签名、审核和构建可以并行运行，各自加载完整的临时模块。
const modulePath = join(scripts, `.plugin-tools-${randomUUID()}.mjs`);
await writeFile(modulePath, result.outputFiles[0].contents, { flag: 'wx' });
try {
  process.exitCode = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [modulePath, ...process.argv.slice(2)], { stdio: 'inherit' });
    child.once('error', reject);
    child.once('close', (code) => resolve(code ?? 1));
  });
} finally {
  await unlink(modulePath);
}
