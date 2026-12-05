import { createHmac, randomBytes, randomUUID, scrypt as derive, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';

export const MAX_PASSWORDS = 12;
export const MAX_ACCESS_BODY = 4096;
export const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u;
const CONTROL = /[\u0000-\u001f\u007f]/u;
const SCRYPT_OPTIONS = { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const scrypt = promisify(derive);
const COOKIE_NAME = 'code_reader_visitor';
const SESSION_AGE = 12 * 3600;
const MAX_CHECKS = 3;
const CHECK_WINDOW = 60_000;
const MAX_PEER_FAILURES = 12;
const MAX_FAILURES = 60;

export function validPassword(value) {
  return typeof value === 'string' && value.length >= 12 && value.length <= 128 && !CONTROL.test(value);
}

function validName(name) {
  return typeof name === 'string' && name.trim() === name && name.length > 0 && name.length <= 64 && !CONTROL.test(name);
}

export function passwordInput(input) {
  const name = typeof input?.name === 'string' ? input.name.trim() : '';
  if (!validName(name) || !validPassword(input?.password)) return null;
  return { name, password: input.password };
}

export function restorePasswords(value) {
  if (!Array.isArray(value) || value.length > MAX_PASSWORDS) throw new Error('Invalid site access registry');
  const names = new Set();
  const ids = new Set();
  return value.map((item) => {
    const name = item?.name;
    const id = item?.id;
    const salt = item?.salt;
    const verifier = item?.verifier;
    if (!validName(name) || names.has(name.toLowerCase()) || typeof id !== 'string' || !UUID.test(id) || id.length !== 36 || ids.has(id) ||
        typeof salt !== 'string' || salt.length !== 32 || !/^[a-f0-9]+$/u.test(salt) ||
        typeof verifier !== 'string' || verifier.length !== 64 || !/^[a-f0-9]+$/u.test(verifier)) {
      throw new Error('Invalid site access registry');
    }
    names.add(name.toLowerCase());
    ids.add(id);
    return { id, name, salt, verifier };
  });
}

async function derivePassword(password, salt) {
  // 使用原始 JS 字符单元，避免截断、修剪或 Unicode 归一化改变用户设置的密码。
  const bytes = Buffer.from(password, 'utf16le');
  try {
    return await scrypt(bytes, salt, 32, SCRYPT_OPTIONS);
  } finally {
    bytes.fill(0);
  }
}

export async function makePassword({ name, password }) {
  const salt = randomBytes(16);
  const key = await derivePassword(password, salt);
  try {
    return { id: randomUUID(), name, salt: salt.toString('hex'), verifier: key.toString('hex') };
  } finally {
    key.fill(0);
  }
}

export async function findPassword(password, passwords) {
  let id;
  // 顺序执行使单个请求始终只占用一次 scrypt 的内存，并减少命中顺序的时间差。
  for (const item of passwords) {
    const key = await derivePassword(password, Buffer.from(item.salt, 'hex'));
    if (timingSafeEqual(key, Buffer.from(item.verifier, 'hex'))) id = item.id;
    key.fill(0);
  }
  return id;
}

export const accessMetadata = (passwords) => ({ mode: passwords.length ? 'password' : 'public',
  passwords: passwords.map(({ id, name }) => ({ id, name })) });

export class VisitorSessions {
  #key;

  constructor(token, secure) {
    this.#key = createHmac('sha256', token).update('code-reader/site-host/visitor-session/v1').digest();
    this.secure = secure;
  }

  #sign(site, value) {
    return createHmac('sha256', this.#key).update(`${site}.${value}`).digest();
  }

  cookie(site, credential) {
    const expires = Math.floor(Date.now() / 1000) + SESSION_AGE;
    const value = `${credential}.${expires}.${randomBytes(16).toString('base64url')}`;
    return `${COOKIE_NAME}=${value}.${this.#sign(site, value).toString('base64url')}; Path=/sites/${site}/; ` +
      `Max-Age=${SESSION_AGE}; HttpOnly; SameSite=Lax${this.secure ? '; Secure' : ''}`;
  }

  credential(site, header) {
    if (typeof header !== 'string') return undefined;
    const cookies = header.split(';').map((part) => part.trim()).filter((part) => part.startsWith(`${COOKIE_NAME}=`));
    if (cookies.length !== 1) return undefined;
    const [id, expires, nonce, signature, ...extra] = cookies[0].slice(COOKIE_NAME.length + 1).split('.');
    if (extra.length || !UUID.test(id) || id.length !== 36 || !/^\d{10}$/u.test(expires) ||
        !/^[A-Za-z0-9_-]{22}$/u.test(nonce) || !/^[A-Za-z0-9_-]{43}$/u.test(signature) ||
        Number(expires) <= Math.floor(Date.now() / 1000)) return undefined;
    const expected = this.#sign(site, `${id}.${expires}.${nonce}`);
    const actual = Buffer.from(signature, 'base64url');
    if (actual.length === expected.length && timingSafeEqual(expected, actual)) return id;
    return undefined;
  }
}

export class LoginChecks {
  #running = 0;
  #window = { expires: 0, failures: 0, peers: new Map() };

  begin(peer, site) {
    const now = Date.now();
    if (this.#window.expires <= now) this.#window = { expires: now + CHECK_WINDOW, failures: 0, peers: new Map() };
    const window = this.#window;
    const key = `${peer}/${site}`;
    const previous = window.peers.get(key) ?? 0;
    if (this.#running >= MAX_CHECKS || window.failures >= MAX_FAILURES || previous >= MAX_PEER_FAILURES) return null;
    this.#running++;
    window.failures++;
    window.peers.set(key, previous + 1);
    return (success) => {
      this.#running--;
      if (!success) return;
      window.failures--;
      const count = window.peers.get(key) - 1;
      if (count === 0) window.peers.delete(key);
      else window.peers.set(key, count);
    };
  }
}

export function signInPage(root, next, error) {
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>访问站点</title><style>
  :root{color-scheme:light dark;font:100%/1.55 system-ui,sans-serif}
  body{margin:0;min-height:100svh;display:grid;place-items:center;background:Canvas;color:CanvasText}
  main{width:min(28rem,calc(100% - 4rem));padding:clamp(1rem,4vw,2rem);border:1px solid GrayText;border-radius:1rem}
  h1{font-size:1.5rem;margin:0 0 .5rem}p{margin:.4rem 0 1rem}label{display:block;font-weight:600}
  input,button{font:inherit;padding:.65rem .8rem;border-radius:.4rem}input{margin:.3rem 0 1rem;width:100%;box-sizing:border-box}
  button{cursor:pointer}p[role=alert]{font-weight:600}
</style></head><body><main><h1>此站点需要密码</h1>
<form method="post" action="${root}unlock">
<label for="password">访问密码</label>
<input id="password" type="password" name="password" autocomplete="current-password" minlength="12" maxlength="128" required>
<input type="hidden" name="next" value="${next}">
${error ? `<p role="alert">${error}</p>` : ''}<button type="submit">访问站点</button>
</form></main></body></html>`;
}
