// @vitest-environment node
import { once } from 'node:events';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { expect, it } from 'vitest';
import { parseSiteAccessPassword, parseSiteHostTarget, parseSitePublisherName, sitePublicUrl, WEBSITE_REVISION_CHANGED } from '../../../shared/site-host-target';
import {
  addHostedWebsitePassword, addHostedWebsitePublisher, getHostedWebsiteAccess, getHostedWebsitePublishers,
  getHostedWebsiteRevision, makeHostedWebsitePublic, publishHostedWebsite, removeHostedWebsitePassword,
  removeHostedWebsitePublisher, unpublishHostedWebsite, type HostedWebsiteStage,
} from '../hosted-website';

const token = 'test-authorization-key-'.padEnd(56, 'A');
const collaboratorToken = `crpub_${'B'.repeat(43)}`;
const release = '606c62a2-30b8-4b55-8e42-451003965b19';
const path = '/api/v1/sites/project-notes';
const releasePath = `${path}/releases/${release}`;
const contents = { 'index.html': Buffer.from('<h1>公开笔记</h1>'), 'styles.css': Buffer.from('body{}'),
  'assets/file-01.png': Buffer.alloc(300_000, 31) };

async function loopback(action: (request: IncomingMessage, response: ServerResponse) => Promise<void> | void) {
  const server = createServer((request, response) => void Promise.resolve(action(request, response)).catch(() => response.destroy()));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('无法启动测试服务器');
  return { address, close: async () => {
    const closed = once(server, 'close');
    server.close();
    await closed;
  } };
}

function stage(signal = new AbortController().signal, verify = async () => {}): HostedWebsiteStage {
  return {
    signal, verify,
    files: Object.entries(contents).map(([path, body]) => ({ path, size: body.length })),
    withFile: async (file, send) => {
      const body = contents[file.path as keyof typeof contents];
      await send(Readable.from([body.subarray(0, 1024), body.subarray(1024)]));
    },
  };
}

async function body(request: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

it('仅接受 HTTP 字面回环或常规 HTTPS，规范化独立源并构建公开地址', () => {
  const target = parseSiteHostTarget({ site: 'project-notes', origin: 'https://Example.test:443/', token });
  expect(target.origin).toBe('https://example.test');
  expect(sitePublicUrl(target)).toBe('https://example.test/sites/project-notes/');
  for (const origin of ['http://localhost:3000', 'http://127.0.0.1:37', 'http://[::1]:9']) {
    expect(parseSiteHostTarget({ origin, site: 'a', token }).origin).toBe(origin);
  }
  for (const origin of ['http://example.test', 'http://127.1', 'http://2130706433', 'http://localhost.',
    'http://localhost@127.0.0.1', 'https://user:pass@example.test/', 'https://example.test/?', 'https://example.test/#',
    'https://example.test/./', 'https://example.test\\', 'https://exam\nple.test', 'file:///tmp']) {
    expect(() => parseSiteHostTarget({ origin, site: 'a', token })).toThrow();
  }
  expect(() => parseSiteHostTarget({ ...target, site: 'a\n' })).toThrow();
  expect(() => parseSiteHostTarget({ ...target, site: '../b' })).toThrow();
  expect(() => parseSiteHostTarget({ ...target, token: `${token}\n` })).toThrow();
  expect(() => parseSiteHostTarget({ ...target, token: '短令牌' })).toThrow();
});

it('用固定回环解析 localhost，流式上传明确长度和原始字节，并构造稳定公开 URL', async () => {
  const requests: { method?: string; url?: string; length: unknown; auth: unknown; host: unknown; bytes: Buffer }[] = [];
  const host = await loopback(async (req, res) => {
    requests.push({ method: req.method, url: req.url, length: req.headers['content-length'],
      auth: req.headers.authorization, host: req.headers.host, bytes: await body(req) });
    if (req.url === `${path}/releases`) res.writeHead(201).end(JSON.stringify({ releaseId: release }));
    else res.writeHead(204).end();
  });
  try {
    const target = { site: 'project-notes', token, origin: `http://localhost:${host.address.port}` };
    expect(await publishHostedWebsite(target, stage())).toBe(`${target.origin}/sites/project-notes/`);
    await unpublishHostedWebsite(target);
    expect(requests.map((item) => [item.method, item.url])).toEqual([
      ['POST', `${path}/releases`], ...Object.keys(contents).map((file) => ['PUT', `${releasePath}/files/${file}`]),
      ['POST', `${releasePath}/commit`], ['DELETE', path],
    ]);
    expect(JSON.parse(requests[0]!.bytes.toString())).toEqual({ files: stage().files });
    expect(requests.every((item) => item.auth === `Bearer ${token}` && item.host === `localhost:${host.address.port}`)).toBe(true);
    Object.values(contents).forEach((bytes, index) => {
      expect(requests[index + 1]!.length).toBe(String(bytes.length));
      expect(requests[index + 1]!.bytes.equals(bytes)).toBe(true);
    });
  } finally { await host.close(); }
});

it('保留密码原始内容并在清单中提交可选初始密码', async () => {
  const credential = { name: ' 读者 ', password: ' 1234567890 ' };
  expect(parseSiteAccessPassword(credential)).toEqual({ name: '读者', password: credential.password });
  for (const invalid of [
    { ...credential, name: ' ' }, { ...credential, name: 'a'.repeat(65) }, { ...credential, name: 'a\tb' },
    { ...credential, password: '太短' }, { ...credential, password: 'a'.repeat(129) }, { ...credential, password: 'bad\npassword-' },
  ]) expect(() => parseSiteAccessPassword(invalid)).toThrow();
  expect(parseSiteAccessPassword({ name: '读者', password: '汉'.repeat(12) }).password).toBe('汉'.repeat(12));

  const manifests: unknown[] = [];
  const host = await loopback(async (req, res) => {
    const bytes = await body(req);
    if (req.url === '/api/v1/capabilities') {
      res.writeHead(200).end(JSON.stringify({ passwordProtectedSites: 1 }));
    } else if (req.url === `${path}/releases`) {
      manifests.push(JSON.parse(bytes.toString()));
      res.writeHead(201).end(JSON.stringify({ releaseId: release, access: 'password' }));
    } else res.writeHead(204).end();
  });
  try {
    const target = { site: 'project-notes', token, origin: `http://127.0.0.1:${host.address.port}` };
    await publishHostedWebsite(target, stage(), credential);
    expect(manifests).toEqual([{ files: stage().files, initialPassword: { name: '读者', password: credential.password } }]);
  } finally { await host.close(); }
});

it.each(['旧服务器', '无效能力版本', '回执未确认'] as const)('受保护发布遇到%s时不上传资源或提交', async (mode) => {
  const requests: string[] = [];
  const credential = { name: '读者', password: 'synthetic-access-key' };
  const host = await loopback(async (req, res) => {
    const bytes = await body(req);
    requests.push(`${req.method} ${req.url}`);
    if (req.url === '/api/v1/capabilities') {
      expect(bytes).toHaveLength(0);
      expect(req.headers.authorization).toBe(`Bearer ${token}`);
      if (mode === '旧服务器') res.writeHead(404).end();
      else res.writeHead(200).end(JSON.stringify({ passwordProtectedSites: mode === '无效能力版本' ? '1' : 1 }));
    } else if (req.url === `${path}/releases`) res.writeHead(201).end(JSON.stringify({ releaseId: release }));
    else res.writeHead(204).end();
  });
  try {
    const target = { site: 'project-notes', token, origin: `http://127.0.0.1:${host.address.port}` };
    await expect(publishHostedWebsite(target, stage(), credential)).rejects.toThrow(/升级网站服务/);
    expect(requests).toEqual(['GET /api/v1/capabilities', ...(mode === '回执未确认' ? [
      `POST ${path}/releases`, `DELETE ${releasePath}`,
    ] : [])]);
  } finally { await host.close(); }
});

it('经认证管理访问模式与密码，只返回安全元数据并按约定使用路径', async () => {
  const access = `${path}/access`;
  const requests: { method?: string; url?: string; auth?: string; bytes: string }[] = [];
  const credential = { name: '团队', password: 'synthetic-access-key' };
  const key = { id: release, name: credential.name };
  const publicStatus = { mode: 'public', passwords: [] };
  const protectedStatus = { mode: 'password', passwords: [key] };
  const host = await loopback(async (req, res) => {
    requests.push({ method: req.method, url: req.url, auth: req.headers.authorization, bytes: (await body(req)).toString() });
    if (req.method === 'GET' || req.url === access && req.method === 'DELETE') {
      res.writeHead(200).end(JSON.stringify(publicStatus));
    } else {
      res.writeHead(200).end(JSON.stringify({ mode: 'password', token, passwords: [{ ...key, hash: 'private', ...credential }] }));
    }
  });
  try {
    const target = { site: 'project-notes', token, origin: `http://127.0.0.1:${host.address.port}` };
    expect(await getHostedWebsiteAccess(target)).toEqual(publicStatus);
    expect(await addHostedWebsitePassword(target, credential)).toEqual(protectedStatus);
    expect(await removeHostedWebsitePassword(target, release)).toEqual(protectedStatus);
    expect(await makeHostedWebsitePublic(target)).toEqual(publicStatus);
    expect(requests).toEqual([
      { method: 'GET', url: access, auth: `Bearer ${token}`, bytes: '' },
      { method: 'POST', url: `${access}/passwords`, auth: `Bearer ${token}`, bytes: JSON.stringify(credential) },
      { method: 'DELETE', url: `${access}/passwords/${release}`, auth: `Bearer ${token}`, bytes: '' },
      { method: 'DELETE', url: access, auth: `Bearer ${token}`, bytes: '' },
    ]);
  } finally { await host.close(); }
});

it('访问设置拒绝无效标识与不合规回执，对缺失站点和最后一条密码提供固定提示', async () => {
  let status = 404;
  let reply = '任意响应文字';
  const requests: string[] = [];
  const host = await loopback((req, res) => {
    requests.push(req.url ?? '');
    res.writeHead(status).end(reply);
  });
  try {
    const target = { site: 'project-notes', token, origin: `http://127.0.0.1:${host.address.port}` };
    await expect(removeHostedWebsitePassword(target, '../access')).rejects.toThrow(/密码标识无效/);
    expect(requests).toEqual([]);
    await expect(getHostedWebsiteAccess(target)).rejects.toThrow(/^站点尚未发布，或服务器不支持访问设置。$/);
    status = 409;
    await expect(removeHostedWebsitePassword(target, release)).rejects.toThrow(/至少保留一条访问密码/);
    status = 503;
    await expect(makeHostedWebsitePublic(target)).rejects.toThrow(/未确认访问设置/);
    await expect(unpublishHostedWebsite(target)).rejects.toThrow(/未确认下线结果/);
    status = 200;
    for (const response of [
      { mode: 'unexpected', passwords: [] }, { mode: 'password', passwords: [] }, { mode: 'public', passwords: [{ id: release, name: '读者' }] },
      { mode: 'password', passwords: [{ id: 'x/y', name: '读者' }] },
      { mode: 'password', passwords: [{ id: release, name: '\t异常' }] },
      { mode: 'password', passwords: [{ id: release, name: '甲' }, { id: release, name: '乙' }] },
    ]) {
      reply = JSON.stringify(response);
      await expect(getHostedWebsiteAccess(target)).rejects.toThrow(/^网站服务返回的访问设置无效。$/);
    }
  } finally { await host.close(); }
});

it('所有者通过明确路由管理发布协作者，令牌只出现在新建回执中', async () => {
  const publisher = { id: release, name: '文档维护者' };
  const requests: unknown[] = [];
  const host = await loopback(async (req, res) => {
    requests.push({ method: req.method, url: req.url, auth: req.headers.authorization, body: (await body(req)).toString() });
    if (req.method === 'POST') res.writeHead(201).end(JSON.stringify({ publisher: { ...publisher, token }, token: collaboratorToken }));
    else res.writeHead(200).end(JSON.stringify({ publishers: req.method === 'DELETE' ? [] : [{ ...publisher, token }], token }));
  });
  try {
    const target = { site: 'project-notes', token, origin: `http://127.0.0.1:${host.address.port}` };
    expect(parseSitePublisherName(' 文档维护者 ')).toBe(publisher.name);
    expect(() => parseSitePublisherName('\t文档维护者')).toThrow();
    expect(() => parseSitePublisherName('人'.repeat(65))).toThrow();
    expect(await getHostedWebsitePublishers(target)).toEqual([publisher]);
    expect(await addHostedWebsitePublisher(target, ` ${publisher.name} `)).toEqual({ publisher, token: collaboratorToken });
    expect(await removeHostedWebsitePublisher(target, publisher.id)).toEqual([]);
    expect(requests).toEqual([
      { method: 'GET', url: `${path}/publishers`, auth: `Bearer ${token}`, body: '' },
      { method: 'POST', url: `${path}/publishers`, auth: `Bearer ${token}`, body: JSON.stringify({ name: publisher.name }) },
      { method: 'DELETE', url: `${path}/publishers/${publisher.id}`, auth: `Bearer ${token}`, body: '' },
    ]);
  } finally { await host.close(); }
});

it('拒绝错误的协作者 ID、列表和新令牌，403 不回显服务器内容', async () => {
  let status = 200;
  let reply = { publishers: [{ id: '../release', name: '错误' }] } as unknown;
  const requests: string[] = [];
  const host = await loopback((req, res) => {
    requests.push(req.url ?? '');
    res.writeHead(status).end(JSON.stringify(reply));
  });
  try {
    const target = { site: 'project-notes', token, origin: `http://127.0.0.1:${host.address.port}` };
    const delegated = { ...target, token: collaboratorToken };
    await expect(removeHostedWebsitePublisher(target, '../release')).rejects.toThrow(/标识无效/);
    await expect(getHostedWebsitePublishers(delegated)).rejects.toThrow(/无权.*所有者令牌/);
    await expect(publishHostedWebsite(delegated, stage())).rejects.toThrow(/协作者.*不可用/);
    expect(requests).toEqual([]);
    await expect(getHostedWebsitePublishers(target)).rejects.toThrow(/回执无效/);
    reply = { publishers: Array.from({ length: 33 }, () => ({ id: release, name: '文档维护者' })) };
    await expect(getHostedWebsitePublishers(target)).rejects.toThrow(/回执无效/);
    status = 201;
    reply = { publisher: { id: release, name: '文档维护者' }, token };
    await expect(addHostedWebsitePublisher(target, '文档维护者')).rejects.toThrow(/回执无效/);
    status = 403;
    reply = { reason: token };
    await expect(getHostedWebsitePublishers(target)).rejects.toThrow(/无权.*所有者令牌/);
  } finally { await host.close(); }
});

it('读取大量页面的站点版本，旧站点兼容只对非协作者令牌的 404 生效', async () => {
  const pages = Array.from({ length: 4096 }, (_, index) => `pages/${'a'.repeat(124)}${index.toString(16).padStart(4, '0')}.html`);
  let status = 200;
  let reply: unknown = { role: 'publisher', revisionId: release, pages, token };
  const requests: unknown[] = [];
  const host = await loopback((req, res) => {
    requests.push([req.method, req.url, req.headers.authorization]);
    res.writeHead(status).end(JSON.stringify(reply));
  });
  try {
    const target = { site: 'project-notes', token, origin: `http://127.0.0.1:${host.address.port}` };
    const delegated = { ...target, token: collaboratorToken };
    expect(await getHostedWebsiteRevision(delegated)).toEqual({ role: 'publisher', revisionId: release, pages });
    expect(requests[0]).toEqual(['GET', `${path}/revision`, `Bearer ${collaboratorToken}`]);
    reply = { role: 'owner', revisionId: null, pages: [] };
    expect(await getHostedWebsiteRevision(target)).toEqual(reply);
    for (const routeMode of ['legacy', 'portable']) {
      reply = { role: 'owner', revisionId: null, pages: [], routeMode };
      expect(await getHostedWebsiteRevision(target)).toEqual(reply);
    }
    for (const routeMode of [null, 'invalid']) {
      reply = { role: 'owner', revisionId: null, pages: [], routeMode };
      await expect(getHostedWebsiteRevision(target)).rejects.toThrow(/回执无效/);
    }
    reply = { role: 'publisher', revisionId: null, pages: [] };
    await expect(getHostedWebsiteRevision(delegated)).rejects.toThrow(/回执无效/);
    reply = { role: 'owner', revisionId: release, pages: ['pages/../index.html'] };
    await expect(getHostedWebsiteRevision(target)).rejects.toThrow(/回执无效/);
    reply = 'x'.repeat(1024 * 1024);
    await expect(getHostedWebsiteRevision(target)).rejects.toThrow(/回执过大/);
    status = 404;
    expect(await getHostedWebsiteRevision(target)).toBeNull();
    await expect(getHostedWebsiteRevision(delegated)).rejects.toThrow(/协作者.*不可用/);
    status = 401;
    await expect(getHostedWebsiteRevision(target)).rejects.toThrow(/令牌无效/);
    status = 403;
    await expect(getHostedWebsiteRevision(delegated)).rejects.toThrow(/无权/);
  } finally { await host.close(); }
});

it.each([null, release])('附带预览版本 %s，服务端拒绝过期版本时不上传', async (revision) => {
  const requests: unknown[] = [];
  const host = await loopback(async (req, res) => {
    requests.push([req.method, req.url, JSON.parse((await body(req)).toString())]);
    res.writeHead(409).end('服务器提供的内容不得透传');
  });
  try {
    const target = { site: 'project-notes', token, origin: `http://127.0.0.1:${host.address.port}` };
    await expect(publishHostedWebsite(target, stage(), undefined, revision)).rejects.toThrow(WEBSITE_REVISION_CHANGED);
    expect(requests).toEqual([['POST', `${path}/releases`, { files: stage().files, expectedRevisionId: revision }]]);
  } finally { await host.close(); }
});

it('发布清单只附带合法且明确提供的路由模式', async () => {
  const requests: unknown[] = [];
  const host = await loopback(async (req, res) => {
    requests.push([req.method, req.url, JSON.parse((await body(req)).toString())]);
    res.writeHead(409).end();
  });
  try {
    const target = { site: 'project-notes', token, origin: `http://127.0.0.1:${host.address.port}` };
    await expect(publishHostedWebsite(target, stage(), undefined, null, 'portable')).rejects.toThrow(WEBSITE_REVISION_CHANGED);
    expect(requests).toEqual([['POST', `${path}/releases`, {
      files: stage().files, expectedRevisionId: null, routeMode: 'portable',
    }]]);
  } finally { await host.close(); }
});

it('上传失败就删除暂存版本，显示固定错误且不暴露服务器响应内容', async () => {
  const requests: string[] = [];
  const host = await loopback(async (req, res) => {
    requests.push(`${req.method} ${req.url}`);
    await body(req);
    if (req.method === 'POST') res.writeHead(201).end(JSON.stringify({ releaseId: release }));
    else if (req.method === 'PUT') res.writeHead(409).end(`攻击者提供的响应 ${token}`);
    else res.writeHead(204).end();
  });
  try {
    const target = { site: 'project-notes', token, origin: `http://127.0.0.1:${host.address.port}` };
    await expect(publishHostedWebsite(target, stage())).rejects.toThrow(/^发布与服务器状态冲突/);
    expect(requests).toEqual([`POST ${path}/releases`, `PUT ${releasePath}/files/index.html`, `DELETE ${releasePath}`]);
  } finally { await host.close(); }
});

it('不跟随重定向或传递认证，拒绝过大回执并报告固定认证错误', async () => {
  let forwarded = false;
  const untrusted = await loopback((_req, res) => { forwarded = true; res.writeHead(204).end(); });
  let response = 'redirect';
  const host = await loopback((_req, res) => {
    if (response === 'redirect') res.writeHead(307, { Location: `http://127.0.0.1:${untrusted.address.port}/other` }).end();
    else if (response === 'unauthorized') res.writeHead(401).end(token);
    else res.writeHead(201).end('x'.repeat(8193));
  });
  try {
    const target = { site: 'project-notes', token, origin: `http://127.0.0.1:${host.address.port}` };
    await expect(publishHostedWebsite(target, stage())).rejects.toThrow(/重定向/);
    response = 'unauthorized';
    await expect(unpublishHostedWebsite(target)).rejects.toThrow(/^网站发布令牌无效/);
    response = 'oversize';
    await expect(publishHostedWebsite(target, stage())).rejects.toThrow(/回执过大/);
    expect(forwarded).toBe(false);
  } finally { await Promise.all([host.close(), untrusted.close()]); }
});

it('取消上传时中断请求并尽力删除远端暂存', async () => {
  const controller = new AbortController();
  let deleted = false;
  const host = await loopback(async (req, res) => {
    await body(req);
    if (req.method === 'POST') res.writeHead(201).end(JSON.stringify({ releaseId: release }));
    else if (req.method === 'PUT') controller.abort();
    else {
      deleted = req.url === releasePath;
      res.writeHead(204).end();
    }
  });
  try {
    const target = { site: 'project-notes', token, origin: `http://127.0.0.1:${host.address.port}` };
    await expect(publishHostedWebsite(target, stage(controller.signal))).rejects.toThrow(/中止/);
    expect(deleted).toBe(true);
  } finally { await host.close(); }
});

it.each(['断线', '冲突', '旧预览'] as const)('提交时%s，区分结果未确认和服务器明确拒绝', async (mode) => {
  const requests: string[] = [];
  const host = await loopback(async (req, res) => {
    requests.push(`${req.method} ${req.url}`);
    await body(req);
    if (req.url === `${path}/releases`) res.writeHead(201).end(JSON.stringify({ releaseId: release }));
    else if (req.url === `${releasePath}/commit`) {
      if (mode === '断线') res.destroy();
      else res.writeHead(409).end();
    } else res.writeHead(204).end();
  });
  try {
    const target = { site: 'project-notes', token, origin: `http://127.0.0.1:${host.address.port}` };
    const expectedError = mode === '旧预览' ? WEBSITE_REVISION_CHANGED : mode === '断线' ? /未确认发布结果/ : /服务器状态冲突/;
    await expect(publishHostedWebsite(target, stage(), undefined, mode === '旧预览' ? release : undefined)).rejects.toThrow(expectedError);
    expect(requests.slice(-2)).toEqual([`POST ${releasePath}/commit`, `DELETE ${releasePath}`]);
  } finally { await host.close(); }
});
