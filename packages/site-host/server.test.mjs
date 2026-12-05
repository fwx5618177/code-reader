import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, open, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createSiteHost } from './server.mjs';

const TOKEN = 'disposable_Code_Reader_Test_0123456789';
const SITE = 'sample-site';
const API = `/api/v1/sites/${SITE}`;
const PUBLIC = `/sites/${SITE}`;
const content = (title) => ({ 'index.html': `<!doctype html><h1>${title}</h1>`, 'styles.css': 'body{margin:1rem}' });

async function fixture(t, options = {}) {
  const root = await mkdtemp(join(tmpdir(), 'code-reader-site-host-test-'));
  let server;
  let origin;
  async function close() {
    if (server?.listening) await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
  async function start() {
    server = await createSiteHost({ root, token: TOKEN, ...options });
    assert.equal(server.listening, false);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    origin = `http://127.0.0.1:${server.address().port}`;
  }
  t.after(async () => {
    await close();
    await rm(root, { recursive: true, force: true });
  });
  await start();
  const send = (path, { method = 'GET', body, headers, redirect, authenticated = method !== 'GET' && method !== 'HEAD' } = {}) =>
    fetch(`${origin}${path}`, { method, body, redirect, headers: { ...(authenticated ? { Authorization: `Bearer ${TOKEN}` } : {}), ...headers } });
  async function begin(files, initialPassword) {
    const result = await send(`${API}/releases`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ files: Object.entries(files).map(([path, value]) => ({ path, size: Buffer.byteLength(value) })), initialPassword }),
    });
    assert.equal(result.status, 201, await result.clone().text());
    const { releaseId, access } = await result.json();
    assert.match(releaseId, /^[0-9a-f-]{36}$/);
    if (initialPassword) assert.equal(access, 'password');
    return `${API}/releases/${releaseId}`;
  }
  const upload = (attempt, path, body) => send(`${attempt}/files/${path}`, { method: 'PUT', body });
  async function stage(files, initialPassword) {
    const attempt = await begin(files, initialPassword);
    for (const [path, body] of Object.entries(files)) assert.equal((await upload(attempt, path, body)).status, 204);
    return attempt;
  }
  return { root, send, begin, upload, stage, get origin() { return origin; }, restart: async () => { await close(); await start(); } };
}

test('发布之前无公开字节，提交后仅提供清单中的静态内容和受限响应头', async (t) => {
  const { send, stage } = await fixture(t);
  const files = { ...content('电子书'), 'pages/note-a1.html': '<p>内容</p>', 'assets/download-a1.pdf': '%PDF-1.7\n测试' };
  const attempt = await stage(files);
  assert.equal((await send(`${PUBLIC}/`)).status, 404);
  assert.equal((await send(`${attempt}/files/index.html`)).status, 404);
  assert.equal((await send(`${attempt}/commit`, { method: 'POST' })).status, 204);
  const page = await send(`${PUBLIC}/`);
  assert.equal(page.status, 200);
  assert.equal(await page.text(), files['index.html']);
  assert.equal(page.headers.get('content-type'), 'text/html; charset=utf-8');
  assert.equal(page.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(page.headers.get('cache-control'), 'no-store');
  assert.match(page.headers.get('content-security-policy'), /script-src 'none'/);
  assert.equal(page.headers.get('access-control-allow-origin'), null);
  const head = await send(`${PUBLIC}/pages/note-a1.html`, { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(Number(head.headers.get('content-length')), Buffer.byteLength(files['pages/note-a1.html']));
  assert.equal(await head.text(), '');
  const partial = await send(`${PUBLIC}/assets/download-a1.pdf`, { headers: { Range: 'bytes=0-4' } });
  assert.equal(partial.status, 206);
  assert.equal(await partial.text(), '%PDF-');
  assert.equal(partial.headers.get('content-disposition'), 'attachment; filename="download-a1.pdf"');
  assert.equal((await send(`${PUBLIC}/assets/unknown.pdf`)).status, 404);
});

test('原版本在部分上传、长度错误和并发提交时保持一致', async (t) => {
  const { send, upload, begin, stage } = await fixture(t);
  const previous = await stage(content('先前版本'));
  assert.equal((await send(`${previous}/commit`, { method: 'POST' })).status, 204);
  const next = content('稍后版本');
  const first = await begin(next);
  assert.equal((await upload(first, 'index.html', next['index.html'])).status, 204);
  assert.equal((await upload(first, 'styles.css', '错误长度')).status, 409);
  assert.equal((await send(`${first}/commit`, { method: 'POST' })).status, 409);
  assert.match(await (await send(`${PUBLIC}/`)).text(), /先前版本/);
  assert.equal((await upload(first, 'styles.css', next['styles.css'])).status, 204);
  const second = await stage(content('竞争版本'));
  const results = await Promise.all([first, second].map((attempt) => send(`${attempt}/commit`, { method: 'POST' })));
  assert.deepEqual(results.map(({ status }) => status).sort(), [204, 409]);
  const winner = results[0].status === 204 ? '稍后版本' : '竞争版本';
  assert.match(await (await send(`${PUBLIC}/`)).text(), new RegExp(winner));
  assert.equal((await send(results[0].status === 409 ? first : second, { method: 'DELETE' })).status, 204);
});

test('授权失败不启动上传，路径及清单拒绝穿越、活动资源和大小写冲突', async (t) => {
  const { send, begin, origin } = await fixture(t);
  for (const headers of [undefined, { Authorization: 'Bearer wrong' }]) {
    const response = await send(`${API}/releases`, { method: 'POST', authenticated: false, headers });
    assert.equal(response.status, 401);
  }
  const preflight = await send(`${API}/releases`, { method: 'OPTIONS', headers: { Origin: 'https://foreign.example' }, authenticated: false });
  assert.equal(preflight.headers.get('access-control-allow-origin'), null);
  for (const paths of [['../../outside.html'], ['pages/../../index.html'], ['pages/CON.html'], ['assets/file.svg'],
    ['pages/Example.html', 'pages/example.html']]) {
    const bad = { files: ['index.html', 'styles.css', ...paths].map((path) => ({ path, size: 1 })) };
    assert.equal((await send(`${API}/releases`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(bad),
    })).status, 400);
  }
  const attempt = await begin(content('保留'));
  assert.equal((await send(`${attempt}/files/pages/%2e%2e%2findex.html`, { method: 'PUT', body: 'x' })).status, 404);
  const response = await new Promise((resolve, reject) => {
    const req = request(origin, { path: `${attempt}/files/index.html`, method: 'PUT', headers: { Authorization: `Bearer ${TOKEN}` } }, resolve);
    req.on('error', reject);
    req.write('chunked');
    req.end();
  });
  assert.equal(response.statusCode, 411);
  response.resume();
});

test('重启后保留已发布版本并清理遗留暂存，下线后旧版本无法恢复', async (t) => {
  const { root, send, stage, restart } = await fixture(t);
  const committed = await stage(content('仍然可见'));
  assert.equal((await send(`${committed}/commit`, { method: 'POST' })).status, 204);
  const orphaned = await stage(content('尚未公开'));
  await restart();
  assert.match(await (await send(`${PUBLIC}/index.html`)).text(), /仍然可见/);
  assert.equal((await send(`${orphaned}/commit`, { method: 'POST' })).status, 404);
  assert.equal((await readdir(join(root, '.code-reader-site-host', 'releases'))).length, 1);
  const racing = await stage(content('过期事务'));
  assert.equal((await send(API, { method: 'DELETE' })).status, 204);
  assert.equal((await send(`${racing}/commit`, { method: 'POST' })).status, 409);
  assert.equal((await send(racing, { method: 'DELETE' })).status, 204);
  assert.equal((await send(racing, { method: 'DELETE' })).status, 204);
  assert.equal((await send(API, { method: 'DELETE' })).status, 204);
  await restart();
  assert.equal((await send(`${PUBLIC}/`)).status, 404);
  assert.deepEqual(await readdir(join(root, '.code-reader-site-host', 'releases')), []);
});

async function interceptRegistryDirectorySync(t, root, beforeSync) {
  const home = join(root, '.code-reader-site-host');
  const directory = await open(home);
  const identity = await directory.stat({ bigint: true });
  const prototype = Object.getPrototypeOf(directory);
  const sync = prototype.sync;
  await directory.close();
  t.mock.method(prototype, 'sync', async function () {
    const current = await this.stat({ bigint: true });
    if (current.dev === identity.dev && current.ino === identity.ino) await beforeSync();
    return sync.call(this);
  });
}

async function simulateRegistrySyncError(t, root) {
  let fail = false;
  await interceptRegistryDirectorySync(t, root, () => {
    if (fail) throw Object.assign(new Error('directory sync failed'), { code: 'EIO' });
  });
  return (value) => { fail = value; };
}

test('活动表目录刷新失败时保留先前版本，后续刷新成功才回收', async (t) => {
  const { root, send, stage, begin } = await fixture(t);
  const setFailure = await simulateRegistrySyncError(t, root);
  const old = await stage(content('耐久版本'));
  assert.equal((await send(`${old}/commit`, { method: 'POST' })).status, 204);
  const next = await stage(content('新版本'));
  setFailure(true);
  assert.equal((await send(`${next}/commit`, { method: 'POST' })).status, 204);
  assert.match(await (await send(`${PUBLIC}/`)).text(), /新版本/);
  const releases = join(root, '.code-reader-site-host', 'releases');
  assert.ok((await readdir(releases)).includes(old.split('/').pop()));
  setFailure(false);
  const pending = await begin(content('触发清理'));
  assert.ok(!(await readdir(releases)).includes(old.split('/').pop()));
  assert.equal((await send(pending, { method: 'DELETE' })).status, 204);
});

async function until(check) {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (await check()) return;
    await delay(10);
  }
  assert.fail('Timed out waiting for streamed upload');
}

test('客户端中断流式上传，清理部分文件并允许按清单重试', async (t) => {
  const { root, origin, send, begin, upload } = await fixture(t);
  const body = Buffer.alloc(2 * 1024 * 1024, 'x');
  const files = content('断线重试');
  const attempt = await begin({ ...files, 'assets/video-a1.mp4': body });
  const directory = join(root, '.code-reader-site-host', 'releases', attempt.split('/').pop());
  const uploading = request(origin, {
    path: `${attempt}/files/assets/video-a1.mp4`, method: 'PUT',
    headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Length': body.length },
  });
  uploading.on('error', () => undefined);
  t.after(() => uploading.destroy());
  uploading.write(body.subarray(0, 32 * 1024));
  const partial = async () => (await readdir(directory)).some((name) => name.startsWith('.upload-'));
  try {
    await until(partial);
    assert.equal((await send(`${attempt}/commit`, { method: 'POST' })).status, 409);
  } finally {
    uploading.destroy();
  }
  await until(async () => !await partial());
  assert.equal((await send(`${PUBLIC}/assets/video-a1.mp4`)).status, 404);
  for (const [path, value] of Object.entries(files)) assert.equal((await upload(attempt, path, value)).status, 204);
  assert.equal((await upload(attempt, 'assets/video-a1.mp4', body)).status, 204);
  assert.equal((await send(`${attempt}/commit`, { method: 'POST' })).status, 204);
  const published = await send(`${PUBLIC}/assets/video-a1.mp4`);
  assert.equal(published.status, 200);
  assert.deepEqual(Buffer.from(await published.arrayBuffer()), body);
});

test('超出清单、单文件或单版本大小上限时不会分配暂存空间', async (t) => {
  const { root, origin, send } = await fixture(t);
  const start = (value) => send(`${API}/releases`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(value),
  });
  const required = [{ path: 'index.html', size: 1 }, { path: 'styles.css', size: 1 }];
  const oversizedManifestStatus = await new Promise((resolve, reject) => {
    const pending = request(origin, {
      method: 'POST', path: `${API}/releases`, headers: {
        Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json', 'Content-Length': 1024 * 1024 + 1,
      },
    }, (response) => {
      response.once('error', reject);
      response.once('end', () => { resolve(response.statusCode); pending.destroy(); });
      response.resume();
    });
    pending.once('error', reject);
    pending.setTimeout(5000, () => pending.destroy(new Error('服务端未在接收超限请求体前返回状态。')));
    // 只发送请求头，验证服务端在分配暂存或接收正文之前拒绝超限清单。
    pending.flushHeaders();
  });
  assert.equal(oversizedManifestStatus, 413);
  assert.equal((await start({ files: [...required, { path: 'assets/large.mp4', size: 256 * 1024 * 1024 + 1 }] })).status, 413);
  assert.equal((await start({ files: [...required, ...Array.from({ length: 4 }, (_, index) => ({
    path: `assets/large-${index}.mp4`, size: 256 * 1024 * 1024,
  }))] })).status, 413);
  assert.deepEqual(await readdir(join(root, '.code-reader-site-host', 'releases')), []);
});

const FIRST_SECRET = '  素材第一组密码 Pass  ';
const SECOND_SECRET = 'temporary-group-two-visitor';

function unlock(send, password, next) {
  return send(`${PUBLIC}/unlock`, {
    method: 'POST', redirect: 'manual', authenticated: false,
    body: new URLSearchParams({ password, ...(next !== undefined ? { next } : {}) }),
  });
}

function passwordEndpoint(send, name, password) {
  return send(`${API}/access/passwords`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name, password }),
  });
}

test('首次版本与密码原子上线，保护页面、样式和媒体范围请求', async (t) => {
  const { root, send, stage } = await fixture(t);
  const files = { ...content('内部资料'), 'pages/note-a1.html': '<p>资料正文</p>', 'assets/file-a1.mp4': 'private media bytes' };
  const attempt = await stage(files, { name: '  同事  ', password: FIRST_SECRET });
  assert.equal((await send(`${PUBLIC}/`)).status, 404);
  assert.equal((await send(`${API}/access`, { authenticated: true })).status, 404);
  assert.equal((await send(`${attempt}/commit`, { method: 'POST' })).status, 204);
  assert.equal((await send(`${API}/access`)).status, 401);
  const access = await (await send(`${API}/access`, { authenticated: true })).json();
  assert.deepEqual(access, { mode: 'password', passwords: [{ id: access.passwords[0].id, name: '同事' }] });
  const page = await send(`${PUBLIC}/pages/note-a1.html`);
  assert.equal(page.status, 401);
  assert.match(page.headers.get('content-security-policy'), /form-action 'self'/);
  assert.equal(page.headers.get('cache-control'), 'no-store');
  const form = await page.text();
  assert.match(form, /访问密码/u);
  assert.match(form, /访问站点/u);
  assert.match(form, /name="next" value="\/sites\/sample-site\/pages\/note-a1.html"/u);
  assert.ok(!form.includes('资料正文'));
  for (const [path, headers] of [['styles.css', {}], ['assets/file-a1.mp4', { Range: 'bytes=0-3' }]]) {
    const denied = await send(`${PUBLIC}/${path}`, { headers });
    assert.equal(denied.status, 401);
    assert.equal(denied.headers.get('content-range'), null);
    assert.equal(denied.headers.get('cache-control'), 'no-store');
    assert.equal(await denied.text(), '');
  }
  assert.equal((await unlock(send, FIRST_SECRET.trim())).status, 401);
  const login = await unlock(send, FIRST_SECRET, `${PUBLIC}/pages/note-a1.html`);
  assert.equal(login.status, 303);
  assert.equal(login.headers.get('location'), `${PUBLIC}/pages/note-a1.html`);
  assert.equal(login.headers.get('cache-control'), 'no-store');
  const cookie = login.headers.get('set-cookie');
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /SameSite=Lax/);
  assert.match(cookie, /; Secure/);
  assert.match(cookie, /Path=\/sites\/sample-site\//);
  const media = await send(`${PUBLIC}/assets/file-a1.mp4`, { headers: { Cookie: cookie.split(';')[0], Range: 'bytes=0-6' } });
  assert.equal(media.status, 206);
  assert.equal(await media.text(), 'private');
  const record = await readFile(join(root, '.code-reader-site-host', 'active.json'), 'utf8');
  assert.ok(!record.includes(FIRST_SECRET));
  assert.match(record, /"salt":"[a-f0-9]{32}"/u);
});

test('多个密码独立撤销，发布和重启保留访问策略与有效会话', async (t) => {
  const { send, stage, restart } = await fixture(t, { secureCookies: false });
  const first = await stage(content('第一版本'));
  assert.equal((await send(`${first}/commit`, { method: 'POST' })).status, 204);
  assert.equal((await (await send(`${API}/access`, { authenticated: true })).json()).mode, 'public');
  const restricted = await passwordEndpoint(send, '项目组', FIRST_SECRET);
  const firstId = (await restricted.json()).passwords[0].id;
  assert.equal((await send(`${PUBLIC}/`)).status, 401);
  assert.equal((await passwordEndpoint(send, ' 项目组 ', SECOND_SECRET)).status, 409);
  assert.equal((await passwordEndpoint(send, '外部', FIRST_SECRET)).status, 409);
  assert.equal((await passwordEndpoint(send, '外部', 'short')).status, 400);
  const second = await passwordEndpoint(send, '外部', SECOND_SECRET);
  assert.equal(second.status, 200);
  const secondId = (await second.json()).passwords[1].id;
  const a = await unlock(send, FIRST_SECRET, '//other.example/private');
  const b = await unlock(send, SECOND_SECRET);
  assert.equal(a.headers.get('location'), `${PUBLIC}/`);
  assert.doesNotMatch(a.headers.get('set-cookie'), /; Secure/);
  const cookieA = a.headers.get('set-cookie').split(';')[0];
  const cookieB = b.headers.get('set-cookie').split(';')[0];
  const visit = (cookie) => send(`${PUBLIC}/`, { headers: { Cookie: cookie } });
  const next = await stage(content('第二版本'));
  assert.equal((await send(`${next}/commit`, { method: 'POST' })).status, 204);
  await restart();
  assert.match(await (await visit(cookieA)).text(), /第二版本/u);
  assert.equal((await visit(cookieB)).status, 200);
  const removed = await send(`${API}/access/passwords/${firstId}`, { method: 'DELETE' });
  assert.deepEqual(await removed.json(), { mode: 'password', passwords: [{ id: secondId, name: '外部' }] });
  assert.equal((await visit(cookieA)).status, 401);
  assert.equal((await unlock(send, FIRST_SECRET)).status, 401);
  assert.equal((await visit(cookieB)).status, 200);
  assert.equal((await send(`${API}/access/passwords/${secondId}`, { method: 'DELETE' })).status, 409);
  const publicAccess = await send(`${API}/access`, { method: 'DELETE' });
  assert.deepEqual(await publicAccess.json(), { mode: 'public', passwords: [] });
  assert.equal((await send(`${PUBLIC}/`)).status, 200);
  await restart();
  assert.equal((await send(`${PUBLIC}/`)).status, 200);
});

test('首次发布密码不能在已有站点或竞争事务中覆盖访问策略', async (t) => {
  const { send, stage } = await fixture(t);
  const opened = await stage(content('已经公开'));
  const competitor = await stage(content('竞争限制'), { name: '新密码', password: FIRST_SECRET });
  assert.equal((await send(`${opened}/commit`, { method: 'POST' })).status, 204);
  assert.equal((await send(`${competitor}/commit`, { method: 'POST' })).status, 409);
  const initial = await send(`${API}/releases`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ files: [{ path: 'index.html', size: 1 }, { path: 'styles.css', size: 1 }],
      initialPassword: { name: '覆盖', password: SECOND_SECRET } }),
  });
  assert.equal(initial.status, 409);
  assert.equal((await send(`${PUBLIC}/`)).status, 200);
});

test('能力探针需认证，旧版登记表作为公开读取，受保护登记表禁止旧版服务读取', async (t) => {
  const { root, send, stage, restart } = await fixture(t);
  const path = join(root, '.code-reader-site-host', 'active.json');
  const endpoint = '/api/v1/capabilities';
  assert.equal((await send(endpoint)).status, 401);
  assert.deepEqual(await (await send(endpoint, { authenticated: true })).json(), { passwordProtectedSites: 1 });
  const attempt = await stage(content('旧版公开记录'));
  assert.equal((await send(`${attempt}/commit`, { method: 'POST' })).status, 204);
  const old = { sites: [{ site: SITE, id: attempt.split('/').pop() }] };
  await writeFile(path, JSON.stringify(old));
  await restart();
  assert.equal((await send(`${PUBLIC}/`)).status, 200);
  assert.equal((await passwordEndpoint(send, '保护迁移', FIRST_SECRET)).status, 200);
  const updated = JSON.parse(await readFile(path, 'utf8'));
  assert.equal(updated.version, 3);
  assert.ok(!Object.hasOwn(updated, 'sites'));
  assert.equal(updated.releases[0].passwords.length, 1);
  await restart();
  assert.equal((await send(`${PUBLIC}/`)).status, 401);
});

test('新版登记表缺失访问字段时拒绝加载', async (t) => {
  const { root, send, stage, restart } = await fixture(t);
  const attempt = await stage(content('正在保护'), { name: '限制读取', password: FIRST_SECRET });
  assert.equal((await send(`${attempt}/commit`, { method: 'POST' })).status, 204);
  const path = join(root, '.code-reader-site-host', 'active.json');
  const record = JSON.parse(await readFile(path, 'utf8'));
  delete record.releases[0].passwords;
  await writeFile(path, JSON.stringify(record));
  await assert.rejects(restart, /access registry/);
});

test('管理员令牌不能作为访客密码，普通 HTTP 登录限于直接回环访问', async (t) => {
  const { send, stage } = await fixture(t, { secureCookies: false });
  const response = await send(`${API}/releases`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ files: [{ path: 'index.html', size: 1 }, { path: 'styles.css', size: 1 }],
      initialPassword: { name: '不安全的访客密码', password: TOKEN } }),
  });
  assert.equal(response.status, 400);
  assert.ok(!(await response.text()).includes(TOKEN));
  const attempt = await stage(content('实际保护'), { name: '访问组', password: FIRST_SECRET });
  assert.equal((await send(`${attempt}/commit`, { method: 'POST' })).status, 204);
  assert.equal((await passwordEndpoint(send, '不能分发管理令牌', TOKEN)).status, 400);
  const proxied = await send(`${PUBLIC}/unlock`, {
    method: 'POST', redirect: 'manual', authenticated: false,
    headers: { 'X-Forwarded-For': '198.51.100.1' }, body: new URLSearchParams({ password: FIRST_SECRET }),
  });
  assert.equal(proxied.status, 403);
  assert.equal(proxied.headers.get('set-cookie'), null);
});

test('并发发布和密码设置同时保留，过期会话不能继续读取新版本', async (t) => {
  const { send, stage } = await fixture(t);
  const original = await stage(content('旧正文'));
  assert.equal((await send(`${original}/commit`, { method: 'POST' })).status, 204);
  const next = await stage(content('最新正文'));
  const [access, publish] = await Promise.all([
    passwordEndpoint(send, '并发添加', FIRST_SECRET),
    send(`${next}/commit`, { method: 'POST' }),
  ]);
  assert.equal(access.status, 200);
  assert.equal(publish.status, 204);
  assert.equal((await send(`${PUBLIC}/`)).status, 401);
  const login = await unlock(send, FIRST_SECRET);
  const cookie = login.headers.get('set-cookie');
  const headers = { Cookie: cookie.split(';')[0] };
  assert.match(await (await send(`${PUBLIC}/`, { headers })).text(), /最新正文/u);
  const expired = Date.now() + 12 * 3600 * 1000 + 1000;
  const clock = t.mock.method(Date, 'now', () => expired);
  try {
    assert.equal((await send(`${PUBLIC}/`, { headers })).status, 401);
  } finally {
    clock.mock.restore();
  }
});

test('连续猜测错误会限制后续密码验证次数', async (t) => {
  const { send, stage } = await fixture(t);
  const attempt = await stage(content('受限站点'), { name: '正常密码', password: FIRST_SECRET });
  assert.equal((await send(`${attempt}/commit`, { method: 'POST' })).status, 204);
  for (let attempt = 0; attempt < 12; attempt++) {
    const response = await unlock(send, SECOND_SECRET);
    assert.equal(response.status, 401);
    await response.text();
  }
  const limited = await unlock(send, FIRST_SECRET);
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get('retry-after'), '60');
  assert.equal(limited.headers.get('set-cookie'), null);
});

test('下线索引未完成刷新时不确认成功，刷新前保留原发布字节', async (t) => {
  const { root, send, stage, restart } = await fixture(t);
  const setFailure = await simulateRegistrySyncError(t, root);
  const attempt = await stage(content('仍可能需要恢复'), { name: '受限站点', password: FIRST_SECRET });
  assert.equal((await send(`${attempt}/commit`, { method: 'POST' })).status, 204);
  const releases = join(root, '.code-reader-site-host', 'releases');
  setFailure(true);
  assert.equal((await send(API, { method: 'DELETE' })).status, 503);
  assert.equal((await send(`${PUBLIC}/`)).status, 404);
  assert.ok((await readdir(releases)).includes(attempt.split('/').pop()));
  assert.equal((await send(`${API}/access`, { authenticated: true })).status, 503);
  assert.equal((await send(API, { method: 'DELETE' })).status, 503);
  setFailure(false);
  assert.equal((await send(API, { method: 'DELETE' })).status, 204);
  await restart();
  assert.deepEqual(await readdir(releases), []);
});

test('撤销和改为公开的重试应等待访问策略写入确认', async (t) => {
  const { root, send, stage, restart } = await fixture(t);
  const setFailure = await simulateRegistrySyncError(t, root);
  const attempt = await stage(content('正在改变设置'), { name: '保留密码', password: FIRST_SECRET });
  assert.equal((await send(`${attempt}/commit`, { method: 'POST' })).status, 204);
  const adding = await passwordEndpoint(send, '撤销密码', SECOND_SECRET);
  const { passwords: [, removed] } = await adding.json();
  setFailure(true);
  const remove = () => send(`${API}/access/passwords/${removed.id}`, { method: 'DELETE' });
  assert.equal((await remove()).status, 503);
  assert.equal((await remove()).status, 503);
  setFailure(false);
  assert.equal((await remove()).status, 200);
  setFailure(true);
  const publish = () => send(`${API}/access`, { method: 'DELETE' });
  assert.equal((await publish()).status, 503);
  assert.equal((await publish()).status, 503);
  assert.equal((await send(`${API}/access`, { authenticated: true })).status, 503);
  setFailure(false);
  assert.deepEqual(await (await publish()).json(), { mode: 'public', passwords: [] });
  await restart();
  assert.equal((await send(`${PUBLIC}/`)).status, 200);
});

test('不存在和公开的站点不会消耗访客密码尝试额度', async (t) => {
  const { send, stage } = await fixture(t);
  for (let index = 0; index < 61; index++) {
    const missing = await send(`/sites/missing-${index}/unlock`, {
      method: 'POST', authenticated: false, redirect: 'manual', body: new URLSearchParams({ password: FIRST_SECRET }),
    });
    assert.equal(missing.status, 404);
    await missing.text();
  }
  const attempt = await stage(content('公开站点'));
  assert.equal((await send(`${attempt}/commit`, { method: 'POST' })).status, 204);
  const open = await unlock(send, '');
  assert.equal(open.status, 303);
  assert.equal(open.headers.get('set-cookie'), null);
  assert.equal((await passwordEndpoint(send, '访客', FIRST_SECRET)).status, 200);
  assert.equal((await unlock(send, FIRST_SECRET)).status, 303);
});

const asBearer = (send, token) => (path, options = {}) => send(path, {
  ...options, headers: { ...options.headers, Authorization: `Bearer ${token}` },
});

const postJson = (send, path, value) => send(path, {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(value),
});

const revision = (send, api = API) => send(`${api}/revision`, { authenticated: true });

async function grant(send, name, api = API) {
  const created = await postJson(send, `${api}/publishers`, { name });
  assert.equal(created.status, 201, await created.clone().text());
  const grant = await created.json();
  assert.match(grant.token, /^crpub_[A-Za-z0-9_-]{43}$/u);
  assert.equal(grant.publisher.name, name.trim());
  return grant;
}

function declareFiles(files) {
  return Object.entries(files).map(([path, bytes]) => ({ path, size: Buffer.byteLength(bytes) }));
}

async function stageFor(send, api, files, expectedRevisionId, routeMode) {
  const begin = await postJson(send, `${api}/releases`, { files: declareFiles(files), expectedRevisionId, routeMode });
  assert.equal(begin.status, 201, await begin.clone().text());
  const release = `${api}/releases/${(await begin.json()).releaseId}`;
  for (const [path, body] of Object.entries(files)) {
    assert.equal((await send(`${release}/files/${path}`, { method: 'PUT', body })).status, 204);
  }
  return release;
}

test('协作者令牌仅适用于一个站点，管理权限和其他站点版本保持隔离', async (t) => {
  const { root, send, stage, restart } = await fixture(t);
  assert.deepEqual(await (await revision(send)).json(), { role: 'owner', revisionId: null, pages: [], routeMode: 'portable' });
  assert.equal((await postJson(send, `${API}/publishers`, { name: '尚未发布' })).status, 404);
  const a = await stage({ ...content('原站点'), 'pages/page-a.html': '现有页面', 'assets/asset-a.png': '附件' });
  assert.equal((await send(`${a}/commit`, { method: 'POST' })).status, 204);
  const other = '/api/v1/sites/other-site';
  const b = await stageFor(send, other, content('另一站点'), null);
  assert.equal((await send(`${b}/commit`, { method: 'POST' })).status, 204);

  const invited = await grant(send, '  编辑同事  ');
  const byPublisher = asBearer(send, invited.token);
  const listing = await send(`${API}/publishers`, { authenticated: true });
  assert.deepEqual(await listing.json(), { publishers: [invited.publisher] });
  assert.equal((await postJson(send, `${API}/publishers`, { name: '编辑同事' })).status, 409);
  const entry = await readFile(join(root, '.code-reader-site-host', 'active.json'), 'utf8');
  assert.ok(!entry.includes(invited.token));
  assert.ok(entry.includes(createHash('sha256').update(invited.token).digest('hex')));
  assert.equal(JSON.parse(entry).version, 3);
  await restart();
  const current = { role: 'publisher', revisionId: a.split('/').pop(), pages: ['pages/page-a.html'], routeMode: 'legacy' };
  assert.deepEqual(await (await revision(byPublisher)).json(), current);
  for (const path of [`${other}/revision`, `${API}/publishers`, `${API}/access`, '/api/v1/capabilities']) {
    assert.equal((await byPublisher(path)).status, 403);
  }
  assert.equal((await byPublisher(API, { method: 'DELETE' })).status, 403);
  const files = declareFiles(content('新版本'));
  assert.equal((await byPublisher(`${other}/releases`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{',
  })).status, 403);
  assert.equal((await postJson(byPublisher, `${other}/releases`, { files, expectedRevisionId: b.split('/').pop() })).status, 403);
  assert.equal((await postJson(byPublisher, `${API}/releases`, { files })).status, 400);
  assert.equal((await postJson(byPublisher, `${API}/releases`, { files, expectedRevisionId: a.split('/').pop(),
    initialPassword: { name: '不可修改', password: 'some-private-password' } })).status, 403);
});

test('审核版本在上传前核对，协作者只能操作自己的发布，提交后保留访客密码与其他授予', async (t) => {
  const { send, stage, restart } = await fixture(t);
  const original = await stage(content('原先'), { name: '访客', password: FIRST_SECRET });
  assert.equal((await send(`${original}/commit`, { method: 'POST' })).status, 204);
  const a = await grant(send, '编辑一');
  const b = await grant(send, '编辑二');
  const byA = asBearer(send, a.token);
  const byB = asBearer(send, b.token);
  const { revisionId } = await (await revision(byA)).json();
  const files = declareFiles(content('审核过期'));
  assert.equal((await postJson(byA, `${API}/releases`, { files, expectedRevisionId: randomUUID() })).status, 409);
  assert.equal((await postJson(send, `${API}/releases`, { files, expectedRevisionId: null })).status, 409);
  const staged = await stageFor(byA, API, content('未发布的同事修改'), revisionId);
  assert.equal((await byB(`${staged}/files/index.html`, { method: 'PUT', body: 'x' })).status, 403);
  assert.equal((await byB(`${staged}/commit`, { method: 'POST' })).status, 403);
  assert.equal((await byB(staged, { method: 'DELETE' })).status, 403);
  assert.equal((await send(`${staged}/commit`, { method: 'POST' })).status, 403);
  const intervening = await stageFor(send, API, content('所有者先行更新'), revisionId);
  assert.equal((await send(`${intervening}/commit`, { method: 'POST' })).status, 204);
  assert.equal((await byA(`${staged}/commit`, { method: 'POST' })).status, 409);
  assert.equal((await byA(staged, { method: 'DELETE' })).status, 204);
  const own = await stageFor(byA, API, { ...content('协作完成'), 'pages/page-b.html': '新页面' }, intervening.split('/').pop());
  assert.equal((await byA(`${own}/commit`, { method: 'POST' })).status, 204);
  assert.equal((await send(`${PUBLIC}/`)).status, 401);
  const visitor = await unlock(send, FIRST_SECRET);
  const cookie = visitor.headers.get('set-cookie').split(';')[0];
  assert.match(await (await send(`${PUBLIC}/`, { headers: { Cookie: cookie } })).text(), /协作完成/u);
  await restart();
  assert.equal((await byA(`${own}/commit`, { method: 'POST' })).status, 204);
  assert.equal((await byB(`${own}/commit`, { method: 'POST' })).status, 403);
  assert.deepEqual(await (await revision(byB)).json(), {
    role: 'publisher', revisionId: own.split('/').pop(), pages: ['pages/page-b.html'], routeMode: 'legacy',
  });
});

test('撤销会中断该协作者的上传，并拒绝排在撤销之后的提交', async (t) => {
  const { root, origin, send, stage, restart } = await fixture(t);
  const original = await stage(content('仍在发布'));
  assert.equal((await send(`${original}/commit`, { method: 'POST' })).status, 204);
  const invited = await grant(send, '即将撤销');
  const remaining = await grant(send, '保留');
  const byPublisher = asBearer(send, invited.token);
  const revisionId = original.split('/').pop();
  const ready = await stageFor(byPublisher, API, content('不得提交'), revisionId);
  const mediaPath = 'assets/file-a.mp4';
  const reserve = await postJson(byPublisher, `${API}/releases`, {
    files: [...declareFiles(content('中途中断')), { path: mediaPath, size: 2 * 1024 * 1024 }], expectedRevisionId: revisionId,
  });
  assert.equal(reserve.status, 201);
  const { releaseId } = await reserve.json();
  const staging = join(root, '.code-reader-site-host', 'releases', releaseId);
  const uploading = request(origin, {
    path: `${API}/releases/${releaseId}/files/${mediaPath}`, method: 'PUT',
    headers: { Authorization: `Bearer ${invited.token}`, 'Content-Length': 2 * 1024 * 1024 },
  });
  uploading.on('error', () => undefined);
  let unblock;
  let entered;
  const waiting = new Promise((resolve) => { entered = resolve; });
  const pause = new Promise((resolve) => { unblock = resolve; });
  await interceptRegistryDirectorySync(t, root, async () => {
    entered();
    await pause;
  });
  try {
    uploading.write(Buffer.alloc(16 * 1024));
    await until(async () => (await readdir(staging)).some((name) => name.startsWith('.upload-')));
    const revoking = send(`${API}/publishers/${invited.publisher.id}`, { method: 'DELETE' });
    assert.equal(await Promise.race([waiting.then(() => 'entered'), delay(1000, 'timeout')]), 'entered');
    const committing = byPublisher(`${ready}/commit`, { method: 'POST' });
    unblock();
    const revoked = await revoking;
    assert.equal(revoked.status, 200);
    assert.deepEqual(await revoked.json(), { publishers: [remaining.publisher] });
    assert.equal((await committing).status, 403);
    await assert.rejects(readdir(staging), { code: 'ENOENT' });
    assert.match(await (await send(`${PUBLIC}/`)).text(), /仍在发布/u);
    assert.equal((await send(`${API}/publishers/${invited.publisher.id}`, { method: 'DELETE' })).status, 200);
    await restart();
    assert.equal((await revision(byPublisher)).status, 403);
    assert.equal((await revision(asBearer(send, remaining.token))).status, 200);
    assert.equal((await send(API, { method: 'DELETE' })).status, 204);
    assert.equal((await revision(asBearer(send, remaining.token))).status, 403);
  } finally {
    unblock();
    uploading.destroy();
  }
});

test('协作者撤销重试等待持久化确认，旧版带密码登记表可安全升级', async (t) => {
  const { root, send, stage, restart } = await fixture(t);
  const original = await stage(content('旧版受保护'), { name: '旧访客', password: FIRST_SECRET });
  assert.equal((await send(`${original}/commit`, { method: 'POST' })).status, 204);
  const path = join(root, '.code-reader-site-host', 'active.json');
  const current = JSON.parse(await readFile(path, 'utf8'));
  await writeFile(path, JSON.stringify({ version: 2, releases: current.releases.map(({ site, id, passwords }) => ({ site, id, passwords })) }));
  await restart();
  assert.equal((await (await revision(send)).json()).routeMode, 'legacy');
  assert.equal((await send(`${PUBLIC}/`)).status, 401);
  assert.equal((await unlock(send, FIRST_SECRET)).status, 303);
  assert.deepEqual(await (await send(`${API}/publishers`, { authenticated: true })).json(), { publishers: [] });
  const invited = await grant(send, '可撤销');
  const fail = await simulateRegistrySyncError(t, root);
  const revoke = () => send(`${API}/publishers/${invited.publisher.id}`, { method: 'DELETE' });
  fail(true);
  assert.equal((await revoke()).status, 503);
  assert.equal((await revoke()).status, 503);
  assert.equal((await send(`${API}/publishers`, { authenticated: true })).status, 503);
  assert.equal((await revision(asBearer(send, invited.token))).status, 403);
  fail(false);
  assert.deepEqual(await (await revoke()).json(), { publishers: [] });
  const migrated = JSON.parse(await readFile(path, 'utf8'));
  assert.equal(migrated.version, 3);
  assert.deepEqual(migrated.releases[0].publishers, []);
  assert.equal(migrated.releases[0].routeMode, 'legacy');
  delete migrated.releases[0].routeMode;
  await writeFile(path, JSON.stringify(migrated));
  await restart();
  assert.equal((await (await revision(send)).json()).routeMode, 'legacy');
  delete migrated.releases[0].publishers;
  await writeFile(path, JSON.stringify(migrated));
  await assert.rejects(restart, /publisher registry/);
});

test('新站点可选择可移植路径，旧客户端更新和访问设置不会改变已确定的模式', async (t) => {
  const { root, send, restart } = await fixture(t);
  const fresh = await (await revision(send)).json();
  assert.deepEqual(fresh, { role: 'owner', revisionId: null, pages: [], routeMode: 'portable' });
  const files = { ...content('跨设备版本'), 'pages/note-a.html': '路径相同的笔记' };
  const first = await stageFor(send, API, files, fresh.revisionId, fresh.routeMode);
  assert.equal((await send(`${first}/commit`, { method: 'POST' })).status, 204);
  const portable = await (await revision(send)).json();
  assert.deepEqual(portable, { role: 'owner', revisionId: first.split('/').pop(), pages: ['pages/note-a.html'], routeMode: 'portable' });
  assert.equal((await postJson(send, `${API}/releases`, {
    files: declareFiles(files), expectedRevisionId: portable.revisionId, routeMode: 'legacy',
  })).status, 409);
  assert.equal((await postJson(send, `${API}/releases`, { files: declareFiles(files), routeMode: 'unknown' })).status, 400);

  const grantResult = await grant(send, '发布同事');
  const byPublisher = asBearer(send, grantResult.token);
  assert.equal((await passwordEndpoint(send, '访客', FIRST_SECRET)).status, 200);
  const update = await stageFor(byPublisher, API, { ...files, 'pages/note-a.html': '第二台设备更新' }, portable.revisionId);
  assert.equal((await byPublisher(`${update}/commit`, { method: 'POST' })).status, 204);
  await restart();
  const updated = await (await revision(byPublisher)).json();
  assert.deepEqual(updated, { role: 'publisher', revisionId: update.split('/').pop(), pages: portable.pages, routeMode: 'portable' });
  const index = JSON.parse(await readFile(join(root, '.code-reader-site-host', 'active.json'), 'utf8'));
  assert.equal(index.releases[0].routeMode, 'portable');
  assert.equal((await send(`${PUBLIC}/pages/note-a.html`)).status, 401);
});
