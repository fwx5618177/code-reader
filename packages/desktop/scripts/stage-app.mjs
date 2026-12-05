// ================================
// 打包前整理应用目录（electron-builder 的 directories.app）
// 渲染进程与主进程都已由 Vite / esbuild 打包进 dist，运行时只有主进程标记为 external 的依赖需要随应用分发：
// 原生模块 better-sqlite3，以及自动更新的 electron-updater。
// pnpm 的隔离式 node_modules 让 electron-builder 找不到它们的间接依赖（如 bindings、prebuild-install），
// 因此在 .app-stage 中放入 dist 与使用工作区已安装版本的 package.json，用 npm 安装扁平的生产依赖，
// 再由 electron-builder 按目标平台与架构重建原生模块。
//
// 用法：node scripts/stage-app.mjs（版本号默认取 package.json，可用环境变量 APP_VERSION 覆盖，如发布标签 v1.2.0）
// ================================

import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const stage = join(root, '.app-stage');
const dist = join(root, 'dist');

/** 随应用分发的运行时依赖（与 vite.config.ts 中主进程的 external 一致，electron 除外） */
const RUNTIME_DEPENDENCIES = ['better-sqlite3', 'electron-updater'];

if (!existsSync(join(dist, 'main', 'index.mjs'))) {
  console.error('[stage-app] 未找到 dist/main/index.mjs，请先运行 pnpm build');
  process.exit(1);
}

const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const version = (process.env.APP_VERSION || pkg.version).replace(/^v/, '');
if (!/^\d+\.\d+\.\d+(-[\w.]+)?$/.test(version)) {
  console.error(`[stage-app] 版本号无效：${version}`);
  process.exit(1);
}

const dependencies = Object.fromEntries(
  RUNTIME_DEPENDENCIES.map((name) => {
    if (!pkg.dependencies?.[name]) {
      console.error(`[stage-app] package.json 的 dependencies 中缺少 ${name}`);
      process.exit(1);
    }
    const manifest = join(root, 'node_modules', name, 'package.json');
    if (!existsSync(manifest)) {
      console.error(`[stage-app] 缺少已安装的 ${name}，请先运行 pnpm install --frozen-lockfile`);
      process.exit(1);
    }
    const installed = JSON.parse(readFileSync(manifest, 'utf8')).version;
    if (typeof installed !== 'string' || !/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(installed)) {
      console.error(`[stage-app] 已安装的 ${name} 没有有效的版本号`);
      process.exit(1);
    }
    return [name, installed];
  })
);

rmSync(stage, { recursive: true, force: true });
cpSync(dist, join(stage, 'dist'), { recursive: true, filter: (source) => !source.endsWith('.map') });
writeFileSync(
  join(stage, 'package.json'),
  `${JSON.stringify(
    {
      name: 'code-reader',
      productName: 'Code Reader',
      version,
      description: '个人知识库 + 写作编辑器（Markdown / LaTeX）',
      author: { name: 'Code Reader Team', email: 'fwx5618177@gmail.com' },
      homepage: 'https://github.com/fwx5618177/code-reader',
      license: 'ISC',
      type: pkg.type,
      main: pkg.main,
      dependencies,
    },
    null,
    2
  )}\n`
);

// 不运行安装脚本：原生模块由 electron-builder 针对 Electron ABI 与目标架构重建
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
execFileSync(npm, ['install', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund', '--no-package-lock'], {
  cwd: stage,
  stdio: 'inherit',
  shell: process.platform === 'win32',
});

console.log(`[stage-app] 已准备 ${stage}（版本 ${version}）`);
