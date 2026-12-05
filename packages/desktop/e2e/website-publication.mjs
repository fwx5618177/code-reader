import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, extname, join, relative, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { launch, reloadWithData, waitFor } from './cdp.mjs';

const desktop = fileURLToPath(new URL('../', import.meta.url));
const electron = createRequire(import.meta.url)('electron');
const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'code-reader-e2e-publication-')));
const vault = join(scratch, 'vault');
const destination = join(scratch, 'output');
const bootstrap = join(scratch, 'bootstrap');
const pickerLog = join(scratch, 'picker.jsonl');
const pickerSwap = join(scratch, 'replace-at-picker.png');
const workspaceId = 'website-publication-e2e';

const firstNote = '公开/发布验收.md';
const secondNote = '指南/操作 说明.md';
const unselectedNote = '私密/内部记录.md';
const optOutNote = '私密/禁止发布.md';
const ordinaryText = '公开/原始文字.txt';
const rasterName = '公开图片.png';
const hiddenRaster = '图片/未选图片.png';
const firstBody = 'PUBLIC_OVERVIEW_BODY_13C26B';
const secondBody = 'PUBLIC_GUIDE_BODY_88E7E5';
const secretBody = 'PRIVATE_NOTE_BODY_9F65D1';
const optOutBody = 'PRIVATE_OPTOUT_BODY_175C49';
const textBody = 'UNSELECTED_PLAIN_TEXT_0C6D76';
const siteName = '发布验收站点';
const heading = '定位目标';
const wikiLabel = '查看指南标题';
const relativeLabel = '查看相对链接';
const hiddenLabel = '仅保留内部引用的文字';
const externalUrl = 'https://example.invalid/reference';
const scriptMarker = '__publicationFixtureScriptRan';
const publicRaster = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAJAAAABICAIAAACWSeutAAAAv0lEQVR42u3RQQ2AMBAAwarACaIwgBweeEALOCE8SLBwD0KvdJJVsFPO61ZDFQuACZiAARMwAQOmfGDLtjsFTMCAAQMmYMCAAROw2o3rHAwYMGDAgAEDBgwYMGDAgAEDBgxYU2BVdgADBgwYMGDAgAHrDWyYjmDAgAEDBqwvsPw7gAEDBgwYMGDAgAEDBgwYMGDAgAEDBgwYMGDAgAEDBgwYMGDAfgemD3oNTHkCBkzABAyYgAkYMAETMGACpkgPbvrj212a48wAAAAASUVORK5CYII=',
  'base64',
);
const secretRaster = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGM4kKDwHwAFZAJAswuDggAAAABJRU5ErkJggg==', 'base64');
const replacementRaster = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAJAAAABICAIAAACWSeutAAAAv0lEQVR42u3RQQ2AMBAAwToBCcjCEwku0IIARBAeJFi4B6FXOskq2CnndauhigXABEzAgAmYgAFTPrB1250CJmDAgAETMGDAgAlY7Y5lCgYMGDBgwIABAwYMGDBgwIABAwasKbAqO4ABAwYMGDBgwID1BjYOczBgwIABA9YXWP4dwIABAwYMGDBgwIABAwYMGDBgwIABAwYMGDBgwIABAwYMGDBgvwPTB70GpjwBAyZgAgZMwAQMmIAJGDABU6QHNpy0/bh/DR4AAAAASUVORK5CYII=',
  'base64',
);
const fixtures = new Map([
  [firstNote, `# 发布概览\n\n${firstBody}\n\n[[指南/操作 说明#${heading}|${wikiLabel}]]\n\n`
    + `[${relativeLabel}](<../指南/操作 说明.md>)\n\n![公开配图](../图片/${rasterName})\n\n`
    + `[[私密/内部记录|${hiddenLabel}]]\n\n`
    + `[公开参考](${externalUrl})\n\n![外部配图](https://example.invalid/remote.png)\n\n`
    + `<script>globalThis.${scriptMarker} = true</script>\n\n`
    + '<span onclick="globalThis.__publicationFixtureScriptRan = true">普通文字</span>\n'],
  [secondNote, `# 操作说明\n\n## ${heading}\n\n${secondBody}\n\n比例示例为 $\\frac{1}{2}$。\n\n`
    + `$$\nx^2 + y^2 = z^2\n$$\n\n![公开配图](../图片/${rasterName})\n`],
  [unselectedNote, `# 内部记录\n\n${secretBody}\n\n![内部配图](../${hiddenRaster})\n`],
  [optOutNote, `---\npublish: false\n---\n# 禁止发布\n\n${optOutBody}\n`],
  [ordinaryText, textBody],
  [`图片/${rasterName}`, publicRaster],
  [hiddenRaster, secretRaster],
]);

let app;
let appReload = 0;
const publication = '[aria-label="网站发布"]';
const preview = '[aria-label="发布范围预览"]';
const hostedToken = randomBytes(32).toString('hex');
const hostedSite = 'publication-e2e';
const protectedSite = 'protected-e2e';
const firstPassword = { name: '访客甲', value: randomBytes(24).toString('hex') };
const secondPassword = { name: '访客乙', value: randomBytes(24).toString('hex') };
const collaboratorName = '验收协作者';
let collaboratorToken;

function write(path, content) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

function launchPublicationProfile(folderPath, id, appPath = desktop) {
  return launch({ executable: electron, debugPort: 0, extraArgs: [appPath], prepareUserData(userData) {
    const now = new Date().toISOString();
    write(join(userData, 'config', 'workspaces.json'), JSON.stringify({
      version: 1, currentId: id,
      workspaces: [{ id, name: '网站发布验收库', color: 'accent', folderPath, createdAt: now, lastOpenedAt: now }],
    }));
  } });
}

function filesAt(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return filesAt(path);
    assert(entry.isFile(), `网站输出不应包含符号链接：${path}`);
    return [path];
  }).sort();
}

function publishedSites() {
  return readdirSync(destination, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.') && existsSync(join(destination, entry.name, 'index.html')))
    .map((entry) => join(destination, entry.name));
}

async function button(label) {
  await waitFor(() => app.call((text) => {
    const element = [...document.querySelectorAll('button')].find((candidate) =>
      (candidate.getAttribute('aria-label') === text || candidate.textContent.trim() === text)
      && candidate.checkVisibility() && !candidate.disabled);
    if (!element) return false;
    element.click();
    return true;
  }, label), { message: `按钮未就绪：${label}` });
}

async function fill(label, value, scope = publication) {
  await waitFor(() => app.call((scope, name) => {
    const input = [...document.querySelectorAll(`${scope} input`)].find((element) => element.type !== 'checkbox'
      && element.checkVisibility() && !element.matches(':disabled')
      && (element.getAttribute('aria-label') === name || [...element.labels].some((item) => item.textContent.trim() === name)));
    if (!input) return false;
    input.focus();
    input.select();
    return true;
  }, scope, label), { message: `找不到输入框：${label}` });
  if (value) await app.type(value);
  else await app.press('Backspace');
}

function checkbox(path, click = false) {
  return app.call((scope, name, toggle) => {
    const input = [...document.querySelectorAll(`${scope} input[type="checkbox"]`)].find((element) =>
      element.getAttribute('aria-label') === name || [...element.labels].some((item) => item.textContent.trim() === name));
    if (toggle) {
      if (!input || input.matches(':disabled')) throw Error(`无法选择发布笔记：${name}`);
      input.click();
    }
    return input?.checked ?? null;
  }, publication, path, click);
}

async function selectAndPreview(includeGuide = true) {
  await button('发布为网站');
  await waitFor(async () => (await checkbox(firstNote)) !== null, { message: '原目录笔记未出现在可发布列表' });
  for (const path of [firstNote, secondNote, unselectedNote]) {
    assert.equal(await checkbox(path), false, `${path} 必须手动选择才会发布`);
  }
  assert.equal(await checkbox(optOutNote), null, '头部属性 publish: false 的笔记不应允许选择');
  assert.equal(await checkbox(ordinaryText), null, '普通文本文件不应作为 Markdown 笔记发布');

  await fill('网站名称', siteName);
  if (includeGuide) {
    await fill('查找可发布笔记', '操作 说明');
    await waitFor(async () => (await checkbox(secondNote)) !== null && (await checkbox(firstNote)) === null,
      { message: '发布笔记搜索没有按路径收窄列表' });
    await checkbox(secondNote, true);
    await fill('查找可发布笔记', '');
    await waitFor(async () => (await checkbox(firstNote)) !== null);
    assert.equal(await checkbox(secondNote), true, '清除搜索后应保留选择');
  }
  await checkbox(firstNote, true);
  await button('预览发布范围');
  const previewText = await waitFor(async () => {
    const value = await app.text(preview);
    return value?.includes(firstNote) && value.includes(secondNote) === includeGuide && value.includes(rasterName) && value;
  }, { message: '预览没有明确列出本次选择的笔记及引用图片' });
  assert(!previewText.includes(unselectedNote) && !previewText.includes(basename(hiddenRaster)));
}

async function generateSite(previous) {
  await button('生成网站');
  const site = await waitFor(() => publishedSites().find((path) => path !== previous),
    { message: '所选父目录未出现新的网站目录' });
  await waitFor(async () => {
    const status = await app.text(`${publication} [role="status"]`);
    return status?.includes('已生成网站') && status.includes(site);
  }, { message: '应用没有确认发布成功并显示真实输出位置' });
  return site;
}

async function rejectChangedAttachment() {
  await selectAndPreview();
  const asset = join(vault, '图片', rasterName);
  const originalOutput = readdirSync(destination).sort();
  const originalSites = new Set(publishedSites());
  assert.equal(replacementRaster.length, publicRaster.length);
  assert(!replacementRaster.equals(publicRaster));
  writeFileSync(pickerSwap, replacementRaster);
  try {
    await button('生成网站');
    const outcome = await waitFor(async () => {
      const unexpectedSite = publishedSites().find((path) => !originalSites.has(path));
      if (unexpectedSite) return { unexpectedSite };
      const alert = await app.call(() => [...document.querySelectorAll('[role="alert"]')]
        .find((element) => element.checkVisibility())?.innerText);
      return alert && { alert };
    }, { message: '更换预览附件后应显示错误并取消发布' });
    assert(!existsSync(pickerSwap), '测试目录选择器没有实际更换图片');
    assert.deepEqual(readFileSync(asset), replacementRaster);
    if (outcome.unexpectedSite) {
      const copied = filesAt(outcome.unexpectedSite).some((path) => readFileSync(path).equals(replacementRaster));
      assert.fail(copied ? '发布了预览后更换的 PNG 字节' : '附件变化后仍生成了新的站点');
    }
    assert.match(outcome.alert, /附件.{0,24}(变化|更改)|重新预览/u);
    assert.deepEqual(readdirSync(destination).sort(), originalOutput, '取消后不得留下新站点或暂存目录');
  } finally {
    writeFileSync(asset, publicRaster);
    rmSync(pickerSwap, { force: true });
  }
}

function verifyPrivateData(site) {
  const forbidden = [secretBody, optOutBody, textBody, basename(hiddenRaster), secretRaster];
  const files = filesAt(site);
  assert.equal(files.filter((path) => path.endsWith('.html')).length, 3, '仅为首页和两份选中的笔记生成 HTML');
  for (const path of files) {
    assert(!path.includes(basename(hiddenRaster)), '发布目录不应留下未选择的图片文件');
    const bytes = readFileSync(path);
    for (const needle of forbidden) {
      assert(!bytes.includes(needle), `发布范围外的数据写入了 ${path}`);
    }
  }
}

async function links() {
  return app.call(() => [...document.querySelectorAll('a[href]')].map((link) => ({
    label: link.textContent.trim(), href: link.href,
  })));
}

async function follow(href) {
  await app.call((url) => {
    const link = [...document.querySelectorAll('a[href]')].find((anchor) => anchor.href === url);
    if (!link) throw Error('目标链接未出现在页面');
    link.click();
  }, href);
  await waitFor(() => app.eval('location.href').then((url) => url === href), { message: `浏览器没有打开 ${href}` });
}

async function seeBody(marker) {
  await waitFor(() => app.call((expected) => document.body?.innerText.includes(expected), marker),
    { message: `浏览器页面正文缺少 ${marker}` });
}

async function verifyMountedSite(site) {
  const prefix = '/kb/';
  const types = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.png': 'image/png' };
  const routes = new Map(filesAt(site).map((file) => [
    prefix + relative(site, file).split(sep).map(encodeURIComponent).join('/'), file,
  ]));
  const served = new Set();
  // 仅通过回环地址提供已生成的独立站点，路径使用输出文件清单查找。
  const server = createServer((request, response) => {
    const [path] = (request.url ?? '').split('?', 1);
    const file = request.method === 'GET' && routes.get(path === prefix ? `${prefix}index.html` : path);
    if (!file) {
      response.writeHead(404).end();
      return;
    }
    served.add(path);
    response.writeHead(200, { 'Content-Type': types[extname(file)] ?? 'application/octet-stream' });
    response.end(readFileSync(file));
  });
  const listening = once(server, 'listening');
  server.listen(0, '127.0.0.1');
  await listening;
  try {
    const origin = `http://127.0.0.1:${server.address().port}`;
    const result = await app.session.send('Page.navigate', { url: `${origin}${prefix}` });
    assert(!result.errorText, 'Chromium 应能打开挂载在 /kb/ 的首页');
    const guide = await waitFor(async () => (await links()).find(({ label }) => label === '操作 说明'),
      { message: '挂载首页未列出选中的指南' });
    const note = new URL(guide.href);
    assert(note.origin === origin && note.pathname.startsWith(`${prefix}pages/`), '笔记链接应保留网站前缀');
    await follow(guide.href);
    await seeBody(secondBody);

    const { css, image } = await waitFor(() => app.call(() => {
      const style = document.querySelector('link[rel="stylesheet"]');
      const raster = [...document.images].find((item) => item.alt === '公开配图');
      if (!style?.sheet?.cssRules.length || !raster?.complete || !raster.naturalWidth) return null;
      return { css: style.href, image: raster.currentSrc };
    }), { message: '/kb/ 下的笔记没有加载生成的样式和图片' });
    assert.equal(css, `${origin}${prefix}styles.css`);
    const raster = new URL(image);
    assert(raster.origin === origin && raster.pathname.startsWith(`${prefix}assets/`), '图片链接应保留网站前缀');
    for (const resource of [note.pathname, new URL(css).pathname, raster.pathname]) {
      assert(served.has(resource), `Chromium 未实际请求 ${resource}`);
    }
  } finally {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
}

async function openPublicationSettings(url) {
  const page = new URL(url);
  page.searchParams.set('website-e2e', String(++appReload));
  const result = await app.session.send('Page.navigate', { url: page.href });
  assert(!result.errorText, '应能回到已构建的桌面应用');
  await waitFor(() => app.call((address) => location.href === address && Boolean(window.electron?.transfer), page.href));
  await button('设置');
  await button('导入导出与备份');
}

async function fillHosting(origin, token, site = hostedSite) {
  await fill('托管服务器地址', origin);
  await fill('站点标识', site);
  await fill('发布令牌', token);
  const password = await app.call((scope) => [...document.querySelectorAll(`${scope} input`)]
    .find((input) => [...input.labels].some((label) => label.textContent.trim() === '发布令牌'))?.type, publication);
  assert.equal(password, 'password', '发布令牌应通过密码型输入框录入');
}

function visiblePublicationLink(url) {
  return app.call((scope, address) => [...document.querySelectorAll(`${scope} a[href]`)]
    .some((anchor) => anchor.href === address && anchor.checkVisibility()), publication, url);
}

function visiblePublicationError() {
  return app.call(() => [...document.querySelectorAll('[role="alert"]')]
    .find((element) => element.checkVisibility() && element.innerText.trim())?.innerText);
}

async function responseAt(url, cookie) {
  const response = await fetch(url, {
    cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(5000),
    headers: cookie ? { Cookie: cookie } : undefined,
  });
  return { status: response.status, bytes: Buffer.from(await response.arrayBuffer()) };
}

async function prepareHostedPublication(origin, url, records, {
  first = false, credential, site = hostedSite, token = hostedToken, reviewedRemoval = false,
} = {}) {
  await fillHosting(origin, token, site);
  if (credential) {
    assert.equal(await checkbox('首次发布即启用密码', true), true, '首次发布的访问方式应可选择密码');
    await fill('密码名称', credential.name);
    await fill('访问密码', credential.value);
  }
  const label = credential ? '确认受保护发布' : '确认站点发布';
  const previousWrites = records.length;
  await button('发布到服务器');
  const confirmation = await waitFor(() => app.call((address, name) => {
    const confirmation = document.querySelector(`[aria-label="${name}"]`);
    return confirmation?.checkVisibility() && confirmation.innerText.includes(address) && confirmation.innerText;
  }, url, label), { message: `未在提交服务器前显示 ${label}` });
  if (reviewedRemoval) {
    assert.match(confirmation, /已核对站点的当前版本/u);
    assert.match(confirmation, /(?:移除|下线|删除)[^\d。]{0,12}1\s*(?:个|篇|页|项)/u,
      '协作者应能在提交前确认移除一个已公开的页面');
  }
  const before = await responseAt(url);
  if (first) assert.equal(before.status, 404, '确认之前不应有公开站点');
  assert.equal(records.length, previousWrites, '只有明确确认后才能发送发布请求');
}

async function confirmHostedPublication(origin, url, records, options) {
  await prepareHostedPublication(origin, url, records, options);
  await button('确认发布');
}

async function inspectHostedSite(url, cookie) {
  const result = await app.session.send('Page.navigate', { url });
  assert(!result.errorText, 'Chromium 应能打开真实托管地址');
  const overview = await waitFor(async () => (await links()).find(({ label }) => label === '发布验收'),
    { message: '托管首页没有列出本次发布的笔记' });
  assert(overview.href.startsWith(url + 'pages/'));
  const guide = (await links()).find(({ label }) => label === '操作 说明');
  assert(guide?.href.startsWith(url + 'pages/'), '第二篇选中笔记链接应保留站点前缀');
  await follow(overview.href);
  await seeBody(firstBody);
  await seeBody(hiddenLabel);
  const overviewLinks = await links();
  assert(!overviewLinks.some(({ label }) => label === hiddenLabel), '未选中的引用不能导航到私密笔记');
  const loaded = await waitFor(() => app.call(() => {
    const element = [...document.images].find((image) => image.alt === '公开配图');
    const css = document.querySelector('link[rel="stylesheet"]');
    return element?.complete && element.naturalWidth > 0 && css?.sheet?.cssRules.length
      && { asset: element.currentSrc, css: css.href };
  }), { message: '浏览器没有加载托管站点的相对样式及图片' });
  assert(loaded.asset.startsWith(url + 'assets/'));
  assert.equal(loaded.css, url + 'styles.css');
  assert.deepEqual((await responseAt(loaded.asset, cookie)).bytes, publicRaster);
  const wiki = overviewLinks.find(({ label }) => label === wikiLabel);
  assert(wiki?.href.startsWith(guide.href + '#'));
  await follow(wiki.href);
  await seeBody(secondBody);
  assert.equal(await app.eval('document.querySelector(":target")?.textContent.trim()'), heading);
  for (const route of [url, overview.href, guide.href]) {
    const { status, bytes } = await responseAt(route, cookie);
    assert.equal(status, 200);
    for (const needle of [secretBody, optOutBody, textBody, basename(hiddenRaster), hostedToken]) {
      assert(!bytes.includes(needle), '公开托管站点包含私密资料或发布令牌');
    }
  }
  return { overview: overview.href, guide: guide.href, asset: loaded.asset };
}

async function waitForSavedNote(marker) {
  await waitFor(async () => {
    const row = await app.row(
      'SELECT k.content FROM knowledge_items k JOIN vault_documents v ON v.item_id = k.id WHERE v.relative_path = ?',
      [firstNote],
    );
    return row?.content.includes(marker);
  }, { message: '原目录笔记更改没有进入当前知识库' });
}

async function submitHostedPassword(url, password) {
  // 只清除这次测试独立 Electron 配置中的浏览器 Cookie。
  await app.session.send('Network.clearBrowserCookies');
  const result = await app.session.send('Page.navigate', { url });
  assert(!result.errorText, 'Chromium 应能打开托管站点的访问表单');
  await fill('访问密码', password, 'body');
  await button('访问站点');
}

async function signInToHostedSite(url, password) {
  await submitHostedPassword(url, password);
  await waitFor(async () => (await links()).some(({ label, href }) => label === '发布验收' && href.startsWith(url)),
    { message: '正确的访问密码未进入受保护的站点' });
  const { cookies } = await app.session.send('Network.getCookies', { urls: [url] });
  const session = cookies.filter((cookie) => cookie.httpOnly);
  assert(session.length > 0, '访问表单应建立一个 HttpOnly 会话');
  return session.map(({ name, value }) => `${name}=${value}`).join('; ');
}

async function openSiteManagement(appUrl, origin, site = protectedSite) {
  await openPublicationSettings(appUrl);
  await button('自建站点管理');
  await fillHosting(origin, hostedToken, site);
}

async function openSiteAccessSettings(appUrl, origin) {
  await openSiteManagement(appUrl, origin);
  await button('读取访问设置');
}

async function hostApi(origin, path, token, { method = 'GET', json, bytes } = {}) {
  const address = new URL(path, origin);
  assert.equal(address.origin, origin, '托管 API 验收应仅访问隔离的回环服务器');
  return fetch(address, {
    method, redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(5000),
    headers: {
      Authorization: `Bearer ${token}`,
      ...(json !== undefined ? { 'Content-Type': 'application/json' }
        : bytes !== undefined ? { 'Content-Type': 'application/octet-stream' } : {}),
    },
    body: json !== undefined ? JSON.stringify(json) : bytes,
  });
}

const siteApi = (site) => `/api/v1/sites/${site}`;

async function siteRevision(origin, site, token) {
  const response = await hostApi(origin, `${siteApi(site)}/revision`, token);
  assert.equal(response.status, 200, '当前令牌应能读取目标站点的版本');
  const revision = await response.json();
  assert(typeof revision.revisionId === 'string' && revision.revisionId.length && Array.isArray(revision.pages));
  return revision;
}

async function expectSiteDenied(origin, path, token, options) {
  const response = await hostApi(origin, path, token, options);
  await response.arrayBuffer();
  assert([401, 403].includes(response.status), `协作者应被拒绝访问此管理操作，实际 HTTP ${response.status}`);
}

async function publishOwnerSnapshot(origin, site, expectedRevisionId, files) {
  const api = `${siteApi(site)}/releases`;
  const offer = await hostApi(origin, api, hostedToken, {
    method: 'POST', json: { expectedRevisionId, files: [...files].map(([path, data]) => ({ path, size: data.length })) },
  });
  assert.equal(offer.status, 201, '所有者应能在同一站点提交此测试版本');
  const { releaseId } = await offer.json();
  assert(typeof releaseId === 'string' && /^[a-f0-9-]+$/u.test(releaseId));
  for (const [path, bytes] of files) {
    const upload = await hostApi(origin, `${api}/${releaseId}/files/${path}`, hostedToken, { method: 'PUT', bytes });
    assert.equal(upload.status, 204, '所有者应能上传已生成站点文件');
  }
  const commit = await hostApi(origin, `${api}/${releaseId}/commit`, hostedToken, { method: 'POST' });
  assert.equal(commit.status, 204, '所有者的并发版本应成功提交');
}

async function readCollaboratorToken(appUrl, origin) {
  await openSiteManagement(appUrl, origin);
  await button('读取协作者');
  await fill('协作者名称', collaboratorName);
  await button('创建协作令牌');
  const value = await waitFor(() => app.call(() => {
    const region = document.querySelector('[aria-label="新建协作令牌"]');
    if (!region?.checkVisibility()) return undefined;
    const field = [...region.querySelectorAll('input')].find((element) => element.getAttribute('aria-label') === '协作令牌'
      || [...element.labels].some((item) => item.textContent.trim() === '协作令牌'));
    return field?.readOnly && field.value;
  }), { message: '站点所有者没有收到一次性展示的协作令牌' });
  assert(value !== hostedToken && /^[A-Za-z0-9_-]{32,256}$/u.test(value));
  await button('关闭令牌');
  await waitFor(() => app.call(() => !document.querySelector('[aria-label="新建协作令牌"]')?.checkVisibility()));
  return value;
}

async function publicationItemIds(profile) {
  const paths = [firstNote, secondNote, `图片/${rasterName}`];
  return waitFor(async () => {
    const rows = await profile.rows(
      `SELECT v.relative_path AS path, k.id AS id, v.item_id AS itemId
       FROM vault_documents v JOIN knowledge_items k ON k.id = v.item_id
       WHERE v.relative_path IN (?, ?, ?)`, paths,
    );
    return rows.length === paths.length && new Map(rows.map(({ path, id, itemId }) => [path, { id, itemId }]));
  }, { message: '独立配置未索引到这两篇笔记和引用附件' });
}

async function publishFromCollaboratorProfile(origin, url, records, token, marker) {
  const owner = app;
  const ownerIds = await publicationItemIds(owner);
  const folder = join(scratch, 'collaborator-vault');
  const changedNote = fixtures.get(firstNote).replace(firstBody, marker);
  for (const [path, content] of fixtures) write(join(folder, path), path === firstNote ? changedNote : content);
  const other = await launchPublicationProfile(folder, 'website-publication-collaborator-e2e');
  try {
    app = other;
    await reloadWithData(other);
    const collaboratorAppUrl = await other.eval('location.href');
    assert.notEqual(other.userData, owner.userData);
    const collaboratorIds = await publicationItemIds(other);
    for (const [path, expected] of ownerIds) {
      const actual = collaboratorIds.get(path);
      assert(actual?.id && actual.itemId === actual.id && expected.itemId === expected.id);
      assert.notEqual(actual.id, expected.id, `两个设备配置不应为 ${path} 共用本地数据库 ID`);
    }
    await openPublicationSettings(collaboratorAppUrl);
    await waitForSavedNote(marker);
    await selectAndPreview(false);
    await confirmHostedPublication(origin, url, records, { site: protectedSite, token, reviewedRemoval: true });
    await waitFor(() => visiblePublicationLink(url), { message: '独立设备上的协作者应成功更新原站点地址' });
    assert.equal(readFileSync(join(folder, firstNote), 'utf8'), changedNote, '发布不能改写协作者原文件');
  } catch (error) {
    await logPublicationState();
    throw error;
  } finally {
    app = owner;
    await other.close();
  }
}

async function verifySiteCollaborators(appUrl, origin, records, url, protectedRoutes, readerCookie, otherUrl) {
  collaboratorToken = await readCollaboratorToken(appUrl, origin);
  const token = collaboratorToken;
  const before = await siteRevision(origin, protectedSite, token);
  assert.equal(before.role, 'publisher');
  const other = await siteRevision(origin, hostedSite, hostedToken);
  const otherPage = await responseAt(otherUrl);
  assert.equal(otherPage.status, 200, '越权测试应命中另一个仍在线的站点');
  const fileList = ['index.html', 'styles.css'].map((path) => ({ path, size: 1 }));
  await expectSiteDenied(origin, `${siteApi(hostedSite)}/revision`, token);
  await expectSiteDenied(origin, `${siteApi(hostedSite)}/releases`, token, {
    method: 'POST', json: { expectedRevisionId: other.revisionId, files: fileList },
  });
  await expectSiteDenied(origin, `${siteApi(protectedSite)}/access/passwords`, token, {
    method: 'POST', json: { name: '越权测试', password: randomBytes(24).toString('hex') },
  });
  await expectSiteDenied(origin, `${siteApi(protectedSite)}/access`, token, { method: 'DELETE' });
  await expectSiteDenied(origin, siteApi(protectedSite), token, { method: 'DELETE' });
  assert.deepEqual((await responseAt(otherUrl)).bytes, otherPage.bytes);
  assert.equal((await responseAt(url)).status, 401);

  const original = fixtures.get(firstNote);
  const source = join(vault, firstNote);
  const collaboratorBody = 'SCOPED_PUBLISHER_BODY_2CA7D1';
  const ownerSource = readFileSync(source);
  await publishFromCollaboratorProfile(origin, url, records, token, collaboratorBody);
  assert.deepEqual(readFileSync(source), ownerSource, '协作者发布不能改写所有者的本地笔记');
  const accepted = await responseAt(protectedRoutes.overview, readerCookie);
  assert.equal(accepted.status, 200);
  assert(accepted.bytes.includes(collaboratorBody), '访客应看到经过协作者实际发布的新正文');
  assert(accepted.bytes.includes(`src="../${protectedRoutes.asset.slice(url.length)}"`),
    '跨设备更新后的正文应继续引用同一个附件网址');
  const directory = await responseAt(url, readerCookie);
  assert.equal(directory.status, 200);
  assert(directory.bytes.includes(`href="${protectedRoutes.overview.slice(url.length)}"`),
    '跨设备更新后的站点首页应继续链接同一个笔记网址');
  assert.equal((await responseAt(protectedRoutes.guide, readerCookie)).status, 404, '经审核移除的笔记不得继续公开');
  assert.equal((await responseAt(protectedRoutes.asset)).status, 401, '协作者更新不能关闭密码保护');
  assert.deepEqual((await responseAt(protectedRoutes.asset, readerCookie)).bytes, publicRaster);
  const after = await siteRevision(origin, protectedSite, token);
  assert.notEqual(after.revisionId, before.revisionId);
  assert.equal(before.routeMode, 'portable');
  assert.equal(after.routeMode, before.routeMode, '协作者发布不能更改已有站点的路径模式');
  const removedPage = protectedRoutes.guide.slice(url.length);
  assert(before.pages.includes(removedPage), '待移除页面应出现在原站点版本中');
  assert.deepEqual([...after.pages].sort(), before.pages.filter((path) => path !== removedPage).sort(),
    '跨设备发布只能移除明确取消选择的地址，保留其余现有地址');

  const staleBody = 'SCOPED_STALE_BODY_0FD43B';
  writeFileSync(source, original.replace(firstBody, staleBody));
  await openPublicationSettings(appUrl);
  await waitForSavedNote(staleBody);
  await selectAndPreview(false);
  await prepareHostedPublication(origin, url, records, { site: protectedSite, token });
  const ownerBody = 'SCOPED_OWNER_WON_BODY_69CDE2';
  const snapshot = new Map();
  for (const path of ['index.html', 'styles.css', ...[protectedRoutes.overview, protectedRoutes.asset]
    .map((address) => address.slice(url.length))]) {
    const file = await responseAt(new URL(path, url), readerCookie);
    assert.equal(file.status, 200);
    const bytes = file.bytes.includes(collaboratorBody)
      ? Buffer.from(file.bytes.toString('utf8').replace(collaboratorBody, ownerBody))
      : file.bytes;
    snapshot.set(path, bytes);
  }
  await publishOwnerSnapshot(origin, protectedSite, after.revisionId, snapshot);
  const newest = await siteRevision(origin, protectedSite, hostedToken);
  assert.notEqual(newest.revisionId, after.revisionId);
  const ownerPage = await responseAt(protectedRoutes.overview, readerCookie);
  assert.equal(ownerPage.status, 200);
  assert(ownerPage.bytes.includes(ownerBody));
  await button('确认发布');
  const conflict = await waitFor(visiblePublicationError, { message: '协作者的旧确认不应覆盖所有者的新发布' });
  assert.match(conflict, /版本|重新/u);
  assert.equal((await siteRevision(origin, protectedSite, hostedToken)).revisionId, newest.revisionId);
  assert.deepEqual((await responseAt(protectedRoutes.overview, readerCookie)).bytes, ownerPage.bytes);

  await openSiteManagement(appUrl, origin);
  await button('读取协作者');
  await button(`撤销 ${collaboratorName}`);
  await button('确认撤销');
  await waitFor(() => app.call((name) => ![...document.querySelectorAll('button')]
    .some((entry) => entry.getAttribute('aria-label') === name && entry.checkVisibility()), `撤销 ${collaboratorName}`),
  { message: '撤销协作者后应更新名单' });
  await expectSiteDenied(origin, `${siteApi(protectedSite)}/releases`, token, {
    method: 'POST', json: { expectedRevisionId: newest.revisionId, files: fileList },
  });
  assert.equal((await siteRevision(origin, protectedSite, hostedToken)).revisionId, newest.revisionId);
  assert.deepEqual((await responseAt(protectedRoutes.overview, readerCookie)).bytes, ownerPage.bytes);
  assert.equal((await responseAt(url)).status, 401);
  assert.equal(readFileSync(source, 'utf8'), original.replace(firstBody, staleBody), '托管站点的发布和撤销不能修改源笔记');
  return ownerBody;
}

async function verifyProtectedPublication(appUrl, origin, records, committedAccess, otherUrl) {
  const url = `${origin}/sites/${protectedSite}/`;
  const updatedBody = 'PROTECTED_UPDATED_BODY_1E20F3';
  await openPublicationSettings(appUrl);
  await waitForSavedNote(firstBody);
  await selectAndPreview();
  await confirmHostedPublication(origin, url, records, { first: true, site: protectedSite, credential: firstPassword });
  await waitFor(() => visiblePublicationLink(url), { message: '应用没有展示受保护站点的真实地址' });
  const initialAccess = await waitFor(committedAccess, { message: '未完成首次提交后的匿名访问验证' });
  assert.equal(initialAccess.status, 401, '首次提交后，在桌面收到完成响应之前，站点就必须要求密码');
  assert(!initialAccess.bytes.includes(firstBody), '首次发布不应把受保护的正文交给匿名访问者');

  const firstSession = await signInToHostedSite(url, firstPassword.value);
  const protectedRoutes = await inspectHostedSite(url, firstSession);
  for (const resource of [url, protectedRoutes.overview, protectedRoutes.asset]) {
    const response = await responseAt(resource);
    assert.equal(response.status, 401, '无会话直接访问站点、笔记或附件应被拒绝');
    for (const needle of [firstBody, secondBody, publicRaster, firstPassword.value]) {
      assert(!response.bytes.includes(needle), '拒绝响应泄露了笔记、附件或访问密码');
    }
  }

  writeFileSync(join(vault, firstNote), fixtures.get(firstNote).replace(firstBody, updatedBody));
  await openPublicationSettings(appUrl);
  await waitForSavedNote(updatedBody);
  await selectAndPreview();
  await confirmHostedPublication(origin, url, records, { site: protectedSite });
  await waitFor(() => visiblePublicationLink(url), { message: '已有保护的站点应可在同一地址正常更新正文' });
  for (const resource of [url, protectedRoutes.asset]) {
    assert.equal((await responseAt(resource)).status, 401, '未提供新密码的内容更新应保留现有站点保护');
  }
  const updated = await responseAt(protectedRoutes.overview, firstSession);
  assert.equal(updated.status, 200, '已登录的读者应保留访问权限');
  assert(updated.bytes.includes(updatedBody) && !updated.bytes.includes(firstBody));
  const navigation = await app.session.send('Page.navigate', { url: protectedRoutes.overview });
  assert(!navigation.errorText, '已登录读者应可在浏览器中打开更新后的笔记');
  await seeBody(updatedBody);
  const finalBody = await verifySiteCollaborators(appUrl, origin, records, url, protectedRoutes, firstSession, otherUrl);

  await openSiteAccessSettings(appUrl, origin);
  await fill('密码名称', secondPassword.name);
  await fill('访问密码', secondPassword.value);
  await button('添加密码');
  await waitFor(async () => (await app.text(publication))?.includes(secondPassword.name),
    { message: '添加的访问密码未出现在站点管理中' });
  const secondSession = await signInToHostedSite(url, secondPassword.value);
  assert(secondSession !== firstSession, '两个密码应建立相互独立的访问会话');
  assert.equal((await responseAt(protectedRoutes.overview, firstSession)).status, 200);
  assert.deepEqual((await responseAt(protectedRoutes.asset, secondSession)).bytes, publicRaster);

  await openSiteAccessSettings(appUrl, origin);
  await button(`撤销 ${firstPassword.name}`);
  await button('确认撤销');
  await waitFor(async () => (await responseAt(protectedRoutes.overview, firstSession)).status === 401,
    { message: '撤销密码后，原有会话仍可访问受保护笔记' });
  assert.equal((await responseAt(protectedRoutes.asset, firstSession)).status, 401, '撤销后不能用旧会话读取独立附件');
  assert.deepEqual((await responseAt(protectedRoutes.asset, secondSession)).bytes, publicRaster, '其他有效密码的会话应仍可访问');
  await waitFor(() => app.call((label) => [...document.querySelectorAll('button')]
    .some((element) => element.getAttribute('aria-label') === label && element.checkVisibility()
      && element.matches(':disabled')), `撤销 ${secondPassword.name}`),
  { message: '最后一个密码不可在撤销操作中被移除' });

  const beforeRevokedLogin = records.length;
  await submitHostedPassword(url, firstPassword.value);
  await waitFor(() => records.slice(beforeRevokedLogin).some(({ method, status }) => method === 'POST' && status === 401),
    { message: '撤销后的密码仍可用于重新登录' });
  const { cookies } = await app.session.send('Network.getCookies', { urls: [url] });
  assert(!cookies.some(({ httpOnly }) => httpOnly), '撤销后的密码不得建立新会话');

  await openSiteAccessSettings(appUrl, origin);
  await button('改为公开');
  assert.equal((await responseAt(url)).status, 401, '确认之前匿名访问应继续被拒绝');
  await button('确认公开');
  await waitFor(async () => (await responseAt(url)).status === 200, { message: '明确确认公开后应允许匿名访问' });
  assert((await responseAt(protectedRoutes.overview)).bytes.includes(finalBody));
  assert.deepEqual((await responseAt(protectedRoutes.asset)).bytes, publicRaster);

  await button('下线站点');
  await button('确认下线');
  await waitFor(async () => (await responseAt(url)).status === 404, { message: '原受保护站点下线后应停止提供首页' });
  assert.equal((await responseAt(protectedRoutes.overview, secondSession)).status, 404);
  assert.equal((await responseAt(protectedRoutes.asset)).status, 404);
}

async function verifyHostedPublication(appUrl) {
  const { createSiteHost } = await import('../../site-host/server.mjs');
  const root = join(scratch, 'hosting');
  mkdirSync(root, { recursive: true });
  const server = await createSiteHost({ root, token: hostedToken, secureCookies: false });
  const records = [];
  let rejectCommit = false;
  let revokeOnUpload = false;
  let committedAccess;
  const source = join(vault, firstNote);
  const handlers = server.listeners('request');
  assert(handlers.length > 0, '托管测试服务没有注册 HTTP 路由');
  server.removeAllListeners('request');
  server.on('request', (request, response) => {
    if (!['GET', 'HEAD'].includes(request.method)) {
      const record = { method: request.method, path: request.url, status: 0 };
      records.push(record);
      response.once('finish', () => { record.status = response.statusCode; });
    }
    if (revokeOnUpload && request.method === 'PUT') {
      revokeOnUpload = false;
      // 在桌面收到首个上传响应之前，从文件夹中直接撤销该笔记的发布权限。
      writeFileSync(source, '---\npublish: false\n---\n' + readFileSync(source, 'utf8'));
    }
    // 模拟主机在完整接收新版本之后暂时无法提交，公开 GET 和其他 API 均走真实服务。
    if (rejectCommit && request.method === 'POST' && request.url?.endsWith('/commit')) {
      rejectCommit = false;
      response.writeHead(503, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: '测试：提交暂不可用' }));
      return;
    }
    if (!committedAccess && request.method === 'POST' && request.url?.startsWith(`/api/v1/sites/${protectedSite}/releases/`)
      && request.url.endsWith('/commit')) {
      const end = response.end.bind(response);
      response.end = (...args) => {
        if (response.statusCode !== 204) return end(...args);
        // 暂缓实际提交响应，先探测托管端是否已同步启用保护。
        void responseAt(`http://127.0.0.1:${server.address().port}/sites/${protectedSite}/`)
          .then((access) => { committedAccess = access; }, (error) => { committedAccess = { status: error.message }; })
          .finally(() => end(...args));
        return response;
      };
    }
    for (const handle of handlers) handle.call(server, request, response);
  });
  const listening = once(server, 'listening');
  server.listen(0, '127.0.0.1');
  await listening;
  const origin = `http://127.0.0.1:${server.address().port}`;
  const url = `${origin}/sites/${hostedSite}/`;
  const changed = 'HOSTED_UPDATED_BODY_3F26B2';
  const revoked = 'HOSTED_REVOKED_BODY_12CD09';
  const denied = 'HOSTED_DENIED_BODY_8AB112';
  const original = fixtures.get(firstNote);
  try {
    await openPublicationSettings(appUrl);
    await selectAndPreview();
    await confirmHostedPublication(origin, url, records, { first: true });
    await waitFor(() => visiblePublicationLink(url), { message: '应用没有展示可打开的真实公开网址' });
    const initial = await inspectHostedSite(url);
    const stored = filesAt(root).map((path) => readFileSync(path));
    for (const needle of [secretBody, optOutBody, textBody, secretRaster, hostedToken]) {
      assert(!stored.some((bytes) => bytes.includes(needle)), '托管服务收到了发布范围外的数据或保存了发布令牌');
    }

    writeFileSync(source, original.replace(firstBody, changed));
    await openPublicationSettings(appUrl);
    await waitForSavedNote(changed);
    await selectAndPreview(false);
    await confirmHostedPublication(origin, url, records);
    await waitFor(() => visiblePublicationLink(url), { message: '更新后应继续使用原站点网址' });
    const fresh = await responseAt(initial.overview);
    assert.equal(fresh.status, 200);
    assert(fresh.bytes.includes(changed) && !fresh.bytes.includes(firstBody), '原笔记网址应指向新发布的正文');
    assert.equal((await responseAt(initial.guide)).status, 404, '取消勾选的笔记旧网址应失效');
    assert(!(await responseAt(url)).bytes.includes('操作 说明'), '新首页应移除旧目录入口');
    assert.deepEqual((await responseAt(initial.asset)).bytes, publicRaster);

    writeFileSync(source, original.replace(firstBody, revoked));
    await openPublicationSettings(appUrl);
    await waitForSavedNote(revoked);
    await selectAndPreview(false);
    const beforeRevocation = records.length;
    revokeOnUpload = true;
    await confirmHostedPublication(origin, url, records);
    await waitFor(() => !revokeOnUpload, { message: '未在真实上传请求期间触发笔记撤销发布' });
    assert(readFileSync(source, 'utf8').startsWith('---\npublish: false\n---\n'));
    const revocationError = await waitFor(visiblePublicationError, { message: '撤销发布后应提示重新预览' });
    assert.match(revocationError, /预览/u);
    assert(!records.slice(beforeRevocation).some(({ path }) => path?.endsWith('/commit')),
      '上传期间撤销发布后不得提交该版本');
    assert.deepEqual((await responseAt(initial.overview)).bytes, fresh.bytes, '撤销发布后应保留原来的公开版本');

    writeFileSync(source, original.replace(firstBody, denied));
    await openPublicationSettings(appUrl);
    await waitForSavedNote(denied);
    await selectAndPreview(false);
    const beforeRejected = records.length;
    rejectCommit = true;
    await confirmHostedPublication(origin, url, records);
    await waitFor(() => records.slice(beforeRejected).some(({ status }) => status === 503),
      { message: '新版本未提交到托管服务的预期故障点' });
    assert(records.slice(beforeRejected).some(({ method, status }) => method === 'PUT' && status === 204),
      '故障前应由真实托管服务接收新版本的文件');
    await waitFor(visiblePublicationError, { message: '应用应向用户报告服务器拒绝发布' });
    assert.deepEqual((await responseAt(initial.overview)).bytes, fresh.bytes, '服务器拒绝发布后应保留上次成功的站点');

    assert.equal(readFileSync(source, 'utf8'), original.replace(firstBody, denied), '发布失败不能修改源笔记');
    writeFileSync(source, original);
    // 与受保护站点同时保留另一个在线站点，验证协作者无法操作它。
    await verifyProtectedPublication(appUrl, origin, records, () => committedAccess, url);
    console.log('PASS 受密码保护的托管站点：首次提交即保护、浏览器登录、更新后保留保护、密码撤销及会话失效、显式公开与下线');
    console.log('PASS 站点协作者：独立配置和不同条目 ID 保留网址、确认移除、站点及管理权限隔离、冲突保护、撤销');

    const beforeUnpublish = readFileSync(source);
    await openSiteManagement(appUrl, origin, hostedSite);
    await button('下线站点');
    await waitFor(() => app.call((address) => {
      const confirmation = document.querySelector('[aria-label="确认站点下线"]');
      return confirmation?.checkVisibility() && confirmation.innerText.includes(address);
    }, url), { message: '下线前应向用户显示对应的公开地址' });
    assert.equal((await responseAt(url)).status, 200, '确认前站点应仍可公开访问');
    await button('确认下线');
    await waitFor(async () => (await responseAt(url)).status === 404, { message: '站点下线后首页仍可访问' });
    assert.equal((await responseAt(initial.overview)).status, 404);
    assert.equal((await responseAt(initial.asset)).status, 404);
    assert.deepEqual(readFileSync(source), beforeUnpublish, '下线不能修改源笔记');
    console.log('PASS 自建网站发布：显式确认、Chromium 正文和附件访问、保留网址更新、上传期间撤销发布、提交失败保留旧版、下线');
  } finally {
    writeFileSync(source, original);
    await new Promise((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
      server.closeAllConnections();
    });
  }
}

async function logPublicationState() {
  const state = await app?.call((selector) => {
    const section = document.querySelector(selector);
    if (!section) return null;
    const alerts = [...document.querySelectorAll('[role="alert"]')].map((element) => element.innerText);
    return [section.innerText, ...alerts].join('\n');
  }, publication).catch(() => null);
  if (state) console.error([hostedToken, firstPassword.value, secondPassword.value, collaboratorToken].filter(Boolean)
    .reduce((output, secret) => output.replaceAll(secret, '[凭据]'), state));
}

try {
  for (const [path, content] of fixtures) write(join(vault, path), content);
  const existingFile = join(destination, 'index.html');
  const existingBytes = Buffer.from('已经存在的验收文件\n');
  write(existingFile, existingBytes);
  write(join(bootstrap, 'package.json'), JSON.stringify({ name: 'code-reader-publication-e2e', type: 'module', main: 'main.mjs' }));
  // 在本测试进程代填系统目录，并模拟目录选择期间外部替换图片。
  write(join(bootstrap, 'main.mjs'), `
    import { app, dialog } from 'electron';
    import { appendFileSync, existsSync, renameSync } from 'node:fs';
    app.setAppPath(${JSON.stringify(desktop)});
    const choose = dialog.showOpenDialog.bind(dialog);
    dialog.showOpenDialog = async (...args) => {
      const options = args.at(-1);
      if (!options?.properties?.includes('openDirectory')) return choose(...args);
      appendFileSync(${JSON.stringify(pickerLog)}, JSON.stringify(options.properties) + '\\n');
      if (existsSync(${JSON.stringify(pickerSwap)})) renameSync(${JSON.stringify(pickerSwap)}, ${JSON.stringify(join(vault, '图片', rasterName))});
      return { canceled: false, filePaths: [${JSON.stringify(destination)}] };
    };
    await import(${JSON.stringify(new URL('../dist/main/index.mjs', import.meta.url).href)});
  `);

  app = await launchPublicationProfile(vault, workspaceId, bootstrap);
  await reloadWithData(app);
  const appUrl = await app.eval('location.href');
  await button('设置');
  await button('导入导出与备份');
  await selectAndPreview();
  assert.deepEqual(readdirSync(destination), ['index.html'], '预览阶段不应生成网站文件');

  const site = await generateSite();
  assert.deepEqual(publishedSites(), [site], '首次发布应在所选目录创建一个独立站点');
  assert.deepEqual(readFileSync(existingFile), existingBytes, '生成网站不得覆盖目标目录的 index.html');
  const previousIndex = join(site, 'index.html');
  writeFileSync(previousIndex, '\n<!-- previously edited publication -->\n', { flag: 'a' });
  const firstPublication = new Map(filesAt(site).map((path) => [path, readFileSync(path)]));

  // 使用同一个站点名再次发布，核对已经存在的整个站点逐文件保持原样。
  await selectAndPreview();
  const secondSite = await generateSite(site);
  assert.deepEqual(filesAt(site), [...firstPublication.keys()]);
  for (const [path, bytes] of firstPublication) assert.deepEqual(readFileSync(path), bytes);
  assert.deepEqual(readFileSync(existingFile), existingBytes);
  assert.equal(readFileSync(pickerLog, 'utf8').trim().split('\n').length, 2, '两次发布均应打开生成位置选择器');
  await rejectChangedAttachment();
  for (const published of [site, secondSite]) verifyPrivateData(published);
  for (const [path, content] of fixtures) assert.deepEqual(readFileSync(join(vault, path)), Buffer.from(content));

  const indexUrl = pathToFileURL(join(secondSite, 'index.html')).href;
  const result = await app.session.send('Page.navigate', { url: indexUrl });
  assert(!result.errorText, 'Chromium 应能打开独立的本地发布站点');
  await waitFor(() => app.call((name) => document.body?.innerText.includes(name), siteName), { message: '站点名称未在生成首页显示' });
  const overview = (await links()).find(({ label }) => label.includes('发布概览') || label.includes('发布验收'));
  assert(overview, '生成首页应链接到公开笔记');
  await follow(overview.href);
  await seeBody(firstBody);

  const firstPage = await app.eval('location.href');
  const firstLinks = await links();
  const wiki = firstLinks.find(({ label }) => label === wikiLabel);
  const relative = firstLinks.find(({ label }) => label === relativeLabel);
  assert(wiki && relative, '生成页必须保留 Wiki 标题链接与相对链接');
  assert(new URL(wiki.href).hash, 'Wiki 标题链接缺少锚点');
  assert.equal(wiki.href.split('#')[0], relative.href, '两种链接都应指向发布后的同一份笔记');
  assert(firstLinks.some(({ label, href }) => label === '公开参考' && href === externalUrl), '公开 HTTPS 引用应保留为普通链接');
  await seeBody(hiddenLabel);
  assert(!firstLinks.some(({ label }) => label === hiddenLabel), '公开页面的引用不可打开未选中的笔记');
  const activeContent = await app.call((marker) => Boolean(globalThis[marker]
    || document.querySelector('script, iframe, [onclick], [onerror], img[src^="http:"], img[src^="https:"]')), scriptMarker);
  assert.equal(activeContent, false, '生成页不得执行原笔记脚本、保留内联事件或加载远程图片');
  const image = await waitFor(() => app.call(() => [...document.images].find((item) =>
    item.alt === '公开配图' && item.complete && item.naturalWidth > 0)?.src), { message: '浏览器没有加载公开图片' });
  assert.equal(new URL(image).protocol, 'file:');
  assert(filesAt(secondSite).includes(fileURLToPath(image)), '公开图片必须来自生成站点，不应回读原知识库');
  assert.deepEqual(readFileSync(fileURLToPath(image)), publicRaster, '发布后的图片字节应与原件一致');

  await follow(wiki.href);
  await seeBody(secondBody);
  assert.equal(await app.eval('document.querySelector(":target")?.textContent.trim()'), heading, 'Wiki 链接应定位到实际标题');
  const backlink = (await links()).find(({ href }) => href === firstPage);
  assert(backlink, '公开目标页缺少指回引用笔记的反向链接');
  await follow(backlink.href);
  await seeBody(firstBody);
  await follow(relative.href);
  await seeBody(secondBody);
  await waitFor(() => app.call(() => {
    const fraction = document.querySelector('.math-frac');
    const numerator = fraction?.querySelector('.math-frac-num');
    const denominator = fraction?.querySelector('.math-frac-den');
    if (!fraction || numerator?.textContent !== '1' || denominator?.textContent !== '2') return false;
    return getComputedStyle(fraction).flexDirection === 'column'
      && numerator.getBoundingClientRect().bottom <= denominator.getBoundingClientRect().top;
  }), { message: '生成页没有以已加载的公式样式上下排列分子与分母' });
  const screenshot = process.env.CODE_READER_WEBSITE_SCREENSHOT;
  if (screenshot) await app.screenshot(screenshot).catch((error) => console.warn(`未能保存网站验收截图：${error.message}`));
  await verifyMountedSite(secondSite);
  console.log('PASS 网站发布：范围预览、私密数据排除、重复发布保护、附件变化取消、Chromium 本地与 /kb/ 挂载加载');
  await verifyHostedPublication(appUrl);
} catch (error) {
  await logPublicationState();
  throw error;
} finally {
  try { await app?.close(); } finally { rmSync(scratch, { recursive: true, force: true }); }
}
