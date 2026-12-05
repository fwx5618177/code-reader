import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join, resolve } from 'node:path';
import { build } from 'esbuild';
import { zipSync } from 'fflate';
import { compile } from 'sass';

const root = new URL('../', import.meta.url);
const path = (name) => fileURLToPath(new URL(name, root));
const outputRoot = resolve(process.env.CODE_READER_CLIPPER_OUTPUT ?? path('dist'));
const { version } = JSON.parse(await readFile(path('package.json'), 'utf8'));
const { minimum_chrome_version, host_permissions, ...manifest } = JSON.parse(await readFile(path('src/manifest.json'), 'utf8'));
const options = { bundle: true, target: ['chrome103', 'firefox140', 'safari15.4'], platform: 'browser', legalComments: 'inline', minify: true, write: false };
const buildPopup = (ios) => build({ ...options, entryPoints: [path('src/popup.js')], format: 'esm',
  define: { __CODE_READER_IOS__: String(ios) } });
const contentSecurityPolicy = (connect) => ({ extension_pages: `${manifest.content_security_policy.extension_pages}; connect-src ${connect}` });
const loopbackPolicy = contentSecurityPolicy('http://127.0.0.1:*');

const [capture, popup, iosPopup, sources] = await Promise.all([
  build({ ...options, entryPoints: [path('src/capture.js')], format: 'iife',
    globalName: 'CodeReaderPage', footer: { js: 'globalThis.CodeReaderPage = CodeReaderPage; CodeReaderPage.capturePage(document);' } }),
  buildPopup(false),
  buildPopup(true),
  Promise.all(Object.entries({
    'popup.html': 'src/popup.html',
    'icon-32.png': '../desktop/assets/icons/icon_32x32.png',
    'icon-128.png': '../desktop/assets/icons/icon_128x128.png',
    'LICENSE-readability.txt': 'node_modules/@mozilla/readability/LICENSE.md',
    'LICENSE-turndown.txt': 'node_modules/turndown/LICENSE',
  }).map(async ([name, source]) => [name, await readFile(path(source))])),
]);

const commonFiles = {
  ...Object.fromEntries(sources),
  'popup.css': Buffer.from(compile(path('src/popup.module.scss'), { style: 'compressed' }).css),
  'capture.js': capture.outputFiles[0].contents,
  'popup.js': popup.outputFiles[0].contents,
};

async function writeExtension(directory, archive, manifestFields, popupBundle = commonFiles['popup.js']) {
  const output = join(outputRoot, directory);
  await rm(output, { recursive: true, force: true });
  await mkdir(output, { recursive: true });
  const files = { ...commonFiles, 'popup.js': popupBundle,
    'manifest.json': Buffer.from(JSON.stringify({ ...manifest, ...manifestFields, version }, null, 2) + '\n') };
  await Promise.all(Object.entries(files).map(([name, contents]) => writeFile(join(output, name), contents)));
  if (archive) await writeFile(join(outputRoot, archive), zipSync(files, { level: 9, mtime: new Date(2024, 0, 1) }));
  console.log(`Unpacked extension: ${output}${archive ? `. ZIP: ${join(outputRoot, archive)}` : ''}`);
}

const safariPermissions = [...manifest.permissions.filter((permission) => permission !== 'storage'), 'nativeMessaging'];

await Promise.all([
  writeExtension('unpacked', 'code-reader-web-clipper.zip', { minimum_chrome_version, host_permissions, content_security_policy: loopbackPolicy }),
  writeExtension('firefox-unpacked', 'code-reader-web-clipper-firefox.zip', {
    permissions: manifest.permissions.filter((permission) => permission !== 'storage'),
    host_permissions,
    content_security_policy: loopbackPolicy,
    incognito: 'not_allowed',
    browser_specific_settings: {
      gecko: {
        id: 'web-clipper@code-reader.app',
        strict_min_version: '140.0',
        data_collection_permissions: { required: ['authenticationInfo', 'browsingActivity', 'websiteContent'] },
      },
    },
  }),
  writeExtension('safari-unpacked', 'code-reader-web-clipper-safari.zip', {
    permissions: safariPermissions,
    content_security_policy: contentSecurityPolicy("'none'"),
    browser_specific_settings: { safari: { strict_min_version: '18.4' } },
  }),
  writeExtension('ios-safari-unpacked', null, {
    permissions: safariPermissions,
    content_security_policy: contentSecurityPolicy("'none'"),
    browser_specific_settings: { safari: { strict_min_version: '15.4' } },
  }, iosPopup.outputFiles[0].contents),
]);
