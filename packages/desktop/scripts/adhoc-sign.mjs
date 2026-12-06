// ================================
// electron-builder afterPack 钩子：构建 macOS 更新助手，无证书时给整个包做 ad-hoc 签名。
// 未签名时 .app 只带链接器生成的签名、资源没有封存，Apple 芯片的 Mac 下载后会提示“已损坏，无法打开”；
// ad-hoc 签名后只会提示“无法验证开发者”，用户可在“系统设置 → 隐私与安全性”中放行。
// 配置了证书（CSC_LINK）时由 electron-builder 正式签名，这里不处理。
// ================================

import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export default async function afterPack(context) {
  if (context.electronPlatformName !== 'darwin') return;
  const app = join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`);
  execFileSync('/usr/bin/clang', [
    '-arch', 'arm64', '-arch', 'x86_64',
    '-Xarch_arm64', '-mmacosx-version-min=11.0',
    '-Xarch_x86_64', '-mmacosx-version-min=10.15',
    '-O2',
    '-Wall', '-Wextra', '-Werror',
    fileURLToPath(new URL('./macos-update.c', import.meta.url)),
    '-o', join(app, 'Contents', 'MacOS', 'code-reader-update'),
  ], { stdio: 'inherit' });
  if (process.env.CSC_LINK) return;
  execFileSync('codesign', ['--force', '--deep', '--sign', '-', app], { stdio: 'inherit' });
  execFileSync('codesign', ['--verify', '--deep', '--strict', app], { stdio: 'inherit' });
  console.log(`[adhoc-sign] 已 ad-hoc 签名 ${app}`);
}
