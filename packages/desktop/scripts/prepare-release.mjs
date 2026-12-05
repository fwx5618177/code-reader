// 核对各平台同一次构建的安装包与更新索引，生成统一的发布目录。
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { copyFile, lstat, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parse } from 'yaml';

function releaseLayout(version) {
  const prefix = `Code-Reader-${version}`;
  const macArm = `${prefix}-mac-arm64`;
  const macIntel = `${prefix}-mac-x64`;
  const winSetup = `${prefix}-win-x64-setup.exe`;
  const winPortable = `${prefix}-win-x64-portable.exe`;
  const linuxAppImage = `${prefix}-linux-x86_64.AppImage`;
  const linuxDeb = `${prefix}-linux-amd64.deb`;
  const macDownloads = [`${macArm}.zip`, `${macIntel}.zip`, `${macArm}.dmg`, `${macIntel}.dmg`];
  return {
    platforms: [
      {
        id: 'macOS',
        manifest: 'latest-mac.yml',
        downloads: macDownloads,
        blockmaps: macDownloads,
        updateFiles: macDownloads,
        requiredUpdates: [`${macArm}.zip`, `${macIntel}.zip`],
      },
      {
        id: 'Windows-x64',
        manifest: 'latest.yml',
        downloads: [winSetup, winPortable],
        blockmaps: [winSetup],
        requiredUpdates: [winSetup],
      },
      {
        id: 'Linux-x64',
        manifest: 'latest-linux.yml',
        downloads: [linuxAppImage, linuxDeb],
        blockmaps: [],
        updateFiles: [linuxAppImage, linuxDeb],
        legacyUpdates: [linuxAppImage, linuxDeb],
        requiredUpdates: [linuxAppImage],
      },
    ],
    notes: [
      '## 下载',
      '',
      '| 平台 | 安装包 |',
      '| --- | --- |',
      `| macOS（Apple 芯片） | \`${macArm}.dmg\` 或 \`${macArm}.zip\` |`,
      `| macOS（Intel） | \`${macIntel}.dmg\` 或 \`${macIntel}.zip\` |`,
      `| Windows（x64） | \`${winSetup}\` 或免安装的 \`${winPortable}\` |`,
      `| Linux（x64） | \`${linuxAppImage}\` 或 Debian / Ubuntu 用的 \`${linuxDeb}\` |`,
      '',
      '`SHA256SUMS.txt` 可核对下载文件。更新索引和差分文件由应用使用。',
      '',
      '应用启动后会检查更新，也可通过 **帮助 → 检查更新…** 手动检查。',
      '',
    ].join('\n'),
  };
}

async function fingerprint(path, name) {
  const info = await lstat(path).catch((error) => {
    if (error.code === 'ENOENT') throw new Error(`缺少发布文件 ${name}`);
    throw error;
  });
  if (!info.isFile() || info.size === 0) throw new Error(`发布文件为空或不是普通文件：${name}`);
  const sha256 = createHash('sha256');
  const sha512 = createHash('sha512');
  for await (const chunk of createReadStream(path)) {
    sha256.update(chunk);
    sha512.update(chunk);
  }
  return { name, path, size: info.size, sha256: sha256.digest('hex'), sha512: sha512.digest('base64') };
}

async function checkPlatform(input, platform, version) {
  const root = join(input, `installers-${platform.id}`);
  const filenames = [...platform.downloads, ...platform.blockmaps.map((name) => `${name}.blockmap`), platform.manifest];
  const files = new Map();
  for (const name of filenames) files.set(name, await fingerprint(join(root, name), name));

  const info = parse(await readFile(files.get(platform.manifest).path, 'utf8'));
  if (info?.version !== version || !Array.isArray(info.files) || info.files.length === 0) {
    throw new Error(`${platform.manifest} 的版本或文件列表无效，预期版本 ${version}`);
  }
  const updated = new Set();
  for (const row of info.files) {
    const name = row?.url;
    if (!(platform.updateFiles ?? platform.requiredUpdates).includes(name) || updated.has(name)) {
      throw new Error(`${platform.manifest} 包含无效或重复的安装包：${String(name)}`);
    }
    const actual = files.get(name);
    if (actual.sha512 !== row.sha512) throw new Error(`${platform.manifest} 中 ${name} 的 SHA-512 不匹配`);
    if (row.size !== undefined && row.size !== actual.size) throw new Error(`${platform.manifest} 中 ${name} 的大小不匹配`);
    updated.add(name);
  }
  for (const name of platform.requiredUpdates) {
    if (!updated.has(name)) throw new Error(`${platform.manifest} 缺少 ${name} 的更新记录`);
  }
  if (!(platform.legacyUpdates ?? platform.requiredUpdates).includes(info.path) || !updated.has(info.path) ||
      files.get(info.path).sha512 !== info.sha512) {
    throw new Error(`${platform.manifest} 的兼容更新路径或 SHA-512 无效`);
  }
  return [...files.values()];
}

async function main([version, input, output]) {
  if (!version || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z]+(?:\.[0-9A-Za-z]+)*)?$/.test(version) || !input || !output) {
    throw new Error('用法：node scripts/prepare-release.mjs <版本> <下载目录> <新发布目录>');
  }
  const { platforms, notes } = releaseLayout(version);
  const artifacts = (await Promise.all(platforms.map((platform) => checkPlatform(input, platform, version))))
    .flat().sort((left, right) => left.name.localeCompare(right.name, 'en'));
  const assets = join(output, 'assets');
  await mkdir(output);
  await mkdir(assets);
  for (const artifact of artifacts) await copyFile(artifact.path, join(assets, artifact.name));
  await writeFile(join(assets, 'SHA256SUMS.txt'), artifacts.map((file) => `${file.sha256}  ${file.name}\n`).join(''));
  await writeFile(join(output, 'release-notes.md'), notes);
  console.log(`[Release] 已核对 ${platforms.length} 个平台的 ${artifacts.length} 个发布文件`);
}

main(process.argv.slice(2)).catch((error) => {
  console.error(`[Release] ${error.message}`);
  process.exitCode = 1;
});
