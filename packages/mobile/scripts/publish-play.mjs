import { sign } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';

const publisher = 'https://androidpublisher.googleapis.com';
const oauth = 'https://oauth2.googleapis.com/token';
const application = 'com.codereader.mobile';

function segment(value) {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

async function json(response) {
  if (response.ok) {
    if (response.status === 204) return undefined;
    return response.json();
  }
  const detail = await response.json().catch(() => null);
  const code = detail?.error?.status ?? detail?.error;
  throw new Error(`Google Play API 请求失败（HTTP ${response.status}${typeof code === 'string' ? ' / ' + code.slice(0, 60) : ''}）`);
}

async function accessToken() {
  let credentials;
  try { credentials = JSON.parse(process.env.GOOGLE_PLAY_SERVICE_ACCOUNT_JSON ?? 'null'); }
  catch { throw new Error('Google Play 服务账号 JSON 无效'); }
  if (typeof credentials?.client_email !== 'string' || !credentials.client_email ||
      typeof credentials.private_key !== 'string' || !credentials.private_key) throw new Error('需要配置 Google Play 服务账号');
  const issued = Math.floor(Date.now() / 1000);
  const head = segment({ alg: 'RS256', typ: 'JWT' });
  const claims = segment({
    iss: credentials.client_email, aud: oauth, scope: 'https://www.googleapis.com/auth/androidpublisher',
    iat: issued, exp: issued + 1800,
  });
  const payload = `${head}.${claims}`;
  const assertion = `${payload}.${sign('RSA-SHA256', Buffer.from(payload), credentials.private_key).toString('base64url')}`;
  const credentialsReply = await json(await fetch(oauth, {
    method: 'POST', body: new URLSearchParams({ assertion, grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer' }),
    signal: AbortSignal.timeout(30_000),
  }));
  if (typeof credentialsReply?.access_token !== 'string') throw new Error('Google Play 未返回访问令牌');
  return credentialsReply.access_token;
}

async function publish(bundlePath, version) {
  const info = await stat(bundlePath);
  if (!info.isFile() || info.size < 1) throw new Error('请选择非空的 AAB 文件');
  const { size } = info;
  const token = await accessToken();
  const auth = { authorization: `Bearer ${token}` };
  const edits = `/androidpublisher/v3/applications/${application}/edits`;
  const edit = await json(await fetch(publisher + edits, { headers: auth, method: 'POST', signal: AbortSignal.timeout(30_000) }));
  if (typeof edit?.id !== 'string' || !edit.id) throw new Error('Google Play 未建立发布编辑');
  const route = `${edits}/${encodeURIComponent(edit.id)}`;
  try {
    const tracks = await json(await fetch(publisher + route + '/tracks', { headers: auth, signal: AbortSignal.timeout(30_000) }));
    const track = ['qa', 'internal'].find((candidate) => tracks?.tracks?.some(({ track }) => track === candidate)) ?? 'qa';
    const releases = tracks?.tracks?.find((entry) => entry.track === track)?.releases ?? [];
    if (releases.some(({ status }) => status === 'draft')) throw new Error('已有 Google Play 内测草稿，请先在 Play Console 完成或移除');
    const uploaded = await json(await fetch(publisher + '/upload' + route + '/bundles?uploadType=media', {
      method: 'POST', headers: { ...auth, 'content-type': 'application/octet-stream', 'content-length': String(size) },
      body: createReadStream(bundlePath), duplex: 'half', signal: AbortSignal.timeout(15 * 60 * 1000),
    }));
    if (!Number.isSafeInteger(uploaded?.versionCode) || uploaded.versionCode < 1) throw new Error('Google Play 未返回有效版本号');
    await json(await fetch(publisher + route + '/tracks/' + track, {
      method: 'PUT', headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify({ track, releases: [...releases,
        { name: version, versionCodes: [String(uploaded.versionCode)], status: 'draft' }] }),
      signal: AbortSignal.timeout(30_000),
    }));
    await json(await fetch(publisher + route + ':commit?changesInReviewBehavior=ERROR_IF_IN_REVIEW', {
      method: 'POST', headers: auth, signal: AbortSignal.timeout(60_000),
    }));
    console.log(`已提交 Google Play 内测草稿 ${version}（${uploaded.versionCode}）`);
  } catch (error) {
    await fetch(publisher + route, { method: 'DELETE', headers: auth, signal: AbortSignal.timeout(15_000) }).catch(() => undefined);
    throw error;
  }
}

const [, , bundle, version] = process.argv;
if (!bundle || !version) throw new Error('需要 AAB 文件与发布版本');
await publish(bundle, version);
