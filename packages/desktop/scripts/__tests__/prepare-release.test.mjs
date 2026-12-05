import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse, stringify } from 'yaml';

const version = '0.3.0-beta.1';
const prefix = `Code-Reader-${version}`;
const collectScript = fileURLToPath(new URL('../prepare-release.mjs', import.meta.url));
const configFile = new URL('../../electron-builder.json', import.meta.url);
const macZips = [`${prefix}-mac-arm64.zip`, `${prefix}-mac-x64.zip`];
const macDmgs = [`${prefix}-mac-arm64.dmg`, `${prefix}-mac-x64.dmg`];
const winSetup = `${prefix}-win-x64-setup.exe`;
const winPortable = `${prefix}-win-x64-portable.exe`;
const linuxAppImage = `${prefix}-linux-x86_64.AppImage`;
const linuxDeb = `${prefix}-linux-amd64.deb`;

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'code-reader-release-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const input = join(root, 'downloads');
  const output = join(root, 'result');
  async function platform(id, feed, files, updates) {
    const directory = join(input, `installers-${id}`);
    await mkdir(directory, { recursive: true });
    for (const file of files) await writeFile(join(directory, file), file);
    const records = updates.map((url) => ({
      url,
      sha512: createHash('sha512').update(url).digest('base64'),
      size: Buffer.byteLength(url),
    }));
    await writeFile(join(directory, feed), stringify({
      version,
      files: records,
      path: records[0].url,
      sha512: records[0].sha512,
    }));
    return { directory, records, feed };
  }
  const mac = await platform('macOS', 'latest-mac.yml',
    [...macZips, ...macDmgs].flatMap((file) => [file, `${file}.blockmap`]),
    [...macZips, ...macDmgs]);
  const win = await platform('Windows-x64', 'latest.yml', [winSetup, winPortable, `${winSetup}.blockmap`], [winSetup]);
  const linux = await platform('Linux-x64', 'latest-linux.yml', [linuxAppImage, linuxDeb], [linuxAppImage, linuxDeb]);
  return {
    output, mac, win, linux,
    run: () => spawnSync(process.execPath, [collectScript, version, input, output], { encoding: 'utf8' }),
  };
}

test('builder names and architectures match the release contract', async () => {
  const config = JSON.parse(await readFile(configFile));
  assert.deepEqual(config.mac.target, [
    { target: 'dmg', arch: ['arm64', 'x64'] },
    { target: 'zip', arch: ['arm64', 'x64'] },
  ]);
  assert.equal(config.nsis.artifactName, 'Code-Reader-${version}-win-${arch}-setup.${ext}');
  assert.equal(config.portable.artifactName, 'Code-Reader-${version}-win-${arch}-portable.${ext}');
  assert.equal(config.linux.artifactName, 'Code-Reader-${version}-linux-${arch}.${ext}');
  assert.equal(config.nsis.installerIcon, undefined);
  assert.equal(config.nsis.uninstallerIcon, undefined);
});

test('Debian package declares the actual Electron graphics and audio dependencies', async () => {
  const config = JSON.parse(await readFile(configFile));
  assert.ok(config.deb?.depends.includes('libgbm1'));
  assert.ok(config.deb?.depends.includes('libasound2 | libasound2t64'));
  assert.ok(config.deb?.depends.includes('libgtk-3-0'));
});

test('a manual dispatch is a dry run by default even when its Git ref is a tag', async () => {
  const workflow = parse(await readFile(new URL('../../../../.github/workflows/release.yml', import.meta.url), 'utf8'));
  assert.equal(workflow.on.workflow_dispatch.inputs.publish.default, false);
  assert.equal(workflow.jobs.release.if, "github.event_name == 'push' || inputs.publish");
});

test('staging pins runtime dependencies to the installed workspace versions', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'code-reader-stage-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dependencies = { 'better-sqlite3': '11.10.0', 'electron-updater': '6.8.9' };
  await mkdir(join(root, 'scripts'));
  await mkdir(join(root, 'dist', 'main'), { recursive: true });
  await mkdir(join(root, 'bin'));
  await copyFile(new URL('../stage-app.mjs', import.meta.url), join(root, 'scripts', 'stage-app.mjs'));
  await writeFile(join(root, 'dist', 'main', 'index.mjs'), '');
  await writeFile(join(root, 'package.json'), JSON.stringify({
    version, dependencies: Object.fromEntries(Object.entries(dependencies).map(([name, value]) => [name, `^${value}`])),
  }));
  for (const [name, installedVersion] of Object.entries(dependencies)) {
    const path = join(root, 'node_modules', name);
    await mkdir(path, { recursive: true });
    await writeFile(join(path, 'package.json'), JSON.stringify({ version: installedVersion }));
  }
  const windows = process.platform === 'win32';
  await writeFile(join(root, 'bin', windows ? 'npm.cmd' : 'npm'), windows ? '@exit /b 0\n' : '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const staged = spawnSync(process.execPath, [join(root, 'scripts', 'stage-app.mjs')], {
    encoding: 'utf8',
    env: { ...process.env, PATH: [join(root, 'bin'), process.env.PATH].join(delimiter) },
  });
  assert.equal(staged.status, 0, staged.stderr);
  assert.deepEqual(JSON.parse(await readFile(join(root, '.app-stage', 'package.json'))).dependencies, dependencies);
});

test('collects all checked installers and produces accurate checksums and release notes', async (t) => {
  const context = await fixture(t);
  const result = context.run();
  assert.equal(result.status, 0, result.stderr);
  const checksums = await readFile(join(context.output, 'assets', 'SHA256SUMS.txt'), 'utf8');
  assert.equal(checksums.trim().split('\n').length, 16);
  for (const file of [winSetup, winPortable, linuxAppImage, linuxDeb, ...macZips, ...macDmgs]) {
    const expected = createHash('sha256').update(file).digest('hex');
    assert.ok(checksums.includes(`${expected}  ${file}\n`));
    assert.equal(await readFile(join(context.output, 'assets', file), 'utf8'), file);
  }
  const notes = await readFile(join(context.output, 'release-notes.md'), 'utf8');
  for (const file of [winSetup, winPortable, linuxAppImage, linuxDeb, ...macDmgs]) assert.ok(notes.includes(file));
});

test('refuses a missing platform package even when its update manifest is present', async (t) => {
  const context = await fixture(t);
  await unlink(join(context.linux.directory, linuxDeb));
  const result = context.run();
  assert.notEqual(result.status, 0);
  assert.ok(result.stderr.includes(linuxDeb), result.stderr);
});

test('refuses a manifest from a different build even if every file is named correctly', async (t) => {
  const context = await fixture(t);
  await writeFile(join(context.win.directory, winSetup), '另一次构建的安装程序');
  const result = context.run();
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /SHA-512/);
});

test('rejects macOS metadata without a ZIP update for both architectures', async (t) => {
  const context = await fixture(t);
  const next = context.mac.records.filter((record) => record.url !== macZips[1]);
  await writeFile(join(context.mac.directory, context.mac.feed), stringify({
    version,
    files: next,
    path: next[0].url,
    sha512: next[0].sha512,
  }));
  const result = context.run();
  assert.notEqual(result.status, 0);
  assert.ok(result.stderr.includes(macZips[1]), result.stderr);
});

test('keeps the Windows portable executable out of the installer update channel', async (t) => {
  const context = await fixture(t);
  const portable = { url: winPortable, sha512: createHash('sha512').update(winPortable).digest('base64') };
  await writeFile(join(context.win.directory, context.win.feed), stringify({
    version,
    files: [portable, ...context.win.records],
    path: portable.url,
    sha512: portable.sha512,
  }));
  const result = context.run();
  assert.notEqual(result.status, 0);
  assert.ok(result.stderr.includes(winPortable), result.stderr);
});

test('accepts the Debian target finishing before AppImage in the Linux update index', async (t) => {
  const context = await fixture(t);
  const [appImage, deb] = context.linux.records;
  await writeFile(join(context.linux.directory, context.linux.feed), stringify({
    version,
    files: [deb, appImage],
    path: deb.url,
    sha512: deb.sha512,
  }));
  const result = context.run();
  assert.equal(result.status, 0, result.stderr);
});
