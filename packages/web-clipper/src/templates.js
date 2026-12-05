import { MAX_TITLE_LENGTH } from './protocol.js';
import { validateClipDestination } from './clip-destination.js';
import { compileClipTemplate } from './clip-template.js';
import { compileClipFilter } from './clip-template-filters.js';
import { maxAiContextBytes } from './clip-ai.js';

export const TEMPLATE_STORAGE_KEY = 'codeReaderClipTemplates';
const MAX_TEMPLATES = 50;
const MAX_TEMPLATE_JSON_LENGTH = 1_048_576;
const MAX_RULES = 20;
const MAX_MARKDOWN_LENGTH = 4_194_304;
const MAX_TEMPLATE_WORK = MAX_MARKDOWN_LENGTH * 16;
const MAX_TEMPLATE_FIELDS = 20;
const MAX_SELECTOR_MATCHES = 128;
const MAX_DATA_DEPTH = 16;
const MAX_DATA_NODES = 8_192;
const MAX_AI_PROMPTS = 8;
const DEFAULT_AI_CONTEXT = '{{content ?? description ?? title}}';
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu;
const MODES = new Set(['auto', 'article', 'selection', 'link']);
const TOKENS = new Set(['title', 'url', 'hostname', 'author', 'description', 'publishedAt', 'siteName', 'date', 'content', 'mode']);
const ENTITIES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

function urlPath(pathname) {
  return pathname.replace(/%[0-9a-f]{2}/giu, (value) => value.toUpperCase());
}

function validHostname(hostname) {
  return hostname.length <= 253 && hostname.split('.').every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label));
}

function parseRule(source) {
  const schema = /^schema:([a-z][a-z0-9_-]{0,95})$/i.exec(source);
  if (schema) return { schema: schema[1].toLowerCase() };

  const invalid = () => new Error('匹配规则必须是 HTTP(S) 地址、域名、子域通配符或 schema 类型。');
  if (/[\s\u0000-\u001f\u007f\\?#]/u.test(source)) throw invalid();
  const parts = /^(?:(https?):\/\/)?(\*\.)?([^/]+)(\/.*)?$/iu.exec(source);
  if (!parts) throw invalid();
  const [, scheme, wildcard, authority, path = ''] = parts;
  const hostParts = /^(\[[0-9a-f:.]+\]|[a-z0-9.-]+)(?::([0-9]+))?$/iu.exec(authority);
  if (!hostParts || (scheme && wildcard)) throw invalid();
  const [, hostname, port] = hostParts;
  const ipv6 = hostname.startsWith('[');
  if (port && (!scheme || port.length > 5 || Number(port) < 1 || Number(port) > 65_535)) throw invalid();
  if (!ipv6 && !validHostname(hostname)) throw invalid();
  if (wildcard && (ipv6 || /^\d+(?:\.\d+){3}$/u.test(hostname))) throw invalid();

  // URL 会改写点路径和简写 IP，先拒绝歧义写法，再使用规范化地址匹配。
  if (/%(?![0-9a-f]{2})|%2f|%5c/iu.test(path) || /(?:^|\/)\.{1,2}(?:\/|$)/u.test(path.replace(/%2e/giu, '.'))) throw invalid();
  let url;
  try {
    url = new URL((scheme?.toLowerCase() ?? 'https') + '://' + authority + path);
  } catch {
    throw invalid();
  }
  if (!ipv6 && url.hostname !== hostname.toLowerCase()) throw invalid();
  return {
    origin: scheme ? url.origin : undefined,
    hostname: url.hostname,
    wildcard: Boolean(wildcard),
    path: urlPath(url.pathname).replace(/\/$/u, ''),
  };
}

export function validateTemplate(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('模板格式无效。');
  const { id, name, rules, title, markdown, mode, aiContext, implicitPrompts } = input;
  if (typeof id !== 'string' || id.length !== 36 || !UUID.test(id)) throw new Error('模板标识无效。');
  if (typeof name !== 'string' || !name.trim() || name.trim().length > 80 || /[\u0000-\u001f\u007f]/u.test(name.trim())) {
    throw new Error('模板名称必须为 1 至 80 个字符。');
  }
  if (!Array.isArray(rules) || rules.length > MAX_RULES) throw new Error('每份模板最多 20 条匹配规则。');
  if (typeof title !== 'string' || title.length > 4_096 || typeof markdown !== 'string' || markdown.length > 65_536) {
    throw new Error('模板标题最多 4,096 个字符，Markdown 最多 65,536 个字符。');
  }
  if (!MODES.has(mode)) throw new Error('模板的剪藏范围无效。');
  if ((aiContext !== undefined && (typeof aiContext !== 'string' || aiContext.length > 16_384))
      || (implicitPrompts !== undefined && typeof implicitPrompts !== 'boolean')) {
    throw new Error('AI 输入模板无效或超过 16,384 字符。');
  }

  const normalizedRules = [];
  for (const rule of rules) {
    if (typeof rule !== 'string' || rule.length > 2_048) throw new Error('每条匹配规则最多 2,048 个字符。');
    const trimmed = rule.trim();
    if (!trimmed) continue;
    parseRule(trimmed);
    normalizedRules.push(trimmed);
  }
  prepareClipTemplate({ title, markdown, mode, aiContext, implicitPrompts });
  const destination = validateClipDestination(input.destination);
  return { id: id.toLowerCase(), name: name.trim(), rules: normalizedRules, title, markdown, mode,
    ...(aiContext?.trim() ? { aiContext } : {}), ...(implicitPrompts ? { implicitPrompts: true } : {}),
    ...(destination ? { destination } : {}) };
}

function validateTemplates(input) {
  if (!Array.isArray(input) || input.length > MAX_TEMPLATES) throw new Error('最多保存 50 份剪藏模板。');
  const templates = [];
  const ids = new Set();
  for (const value of input) {
    const template = validateTemplate(value);
    if (ids.has(template.id)) throw new Error('模板标识重复。');
    ids.add(template.id);
    templates.push(template);
  }
  return templates;
}

export function parseTemplateJSON(source) {
  if (typeof source !== 'string' || source.length > MAX_TEMPLATE_JSON_LENGTH) throw new Error('模板 JSON 文件过大或格式无效。');
  let envelope;
  try {
    envelope = JSON.parse(source);
  } catch {
    throw new Error('无法解析模板 JSON。');
  }
  if (envelope?.version !== 1) throw new Error('模板 JSON 版本无效。');
  return validateTemplates(envelope.templates);
}

export function serializeTemplates(input) {
  const source = JSON.stringify({ version: 1, templates: validateTemplates(input) });
  if (source.length > MAX_TEMPLATE_JSON_LENGTH) throw new Error('模板 JSON 文件过大。');
  return source;
}

export function readTemplates(storage) {
  const source = storage.getItem(TEMPLATE_STORAGE_KEY);
  return source == null ? [] : parseTemplateJSON(source);
}

export function writeTemplates(storage, templates) {
  storage.setItem(TEMPLATE_STORAGE_KEY, serializeTemplates(templates));
}

function pageURL(value) {
  if (typeof value !== 'string' || /[\u0000-\u0020\u007f\\]/u.test(value)) return undefined;
  const authority = /^https?:\/\/([^/?#]+)/iu.exec(value)?.[1];
  if (!authority || /[@%]/u.test(authority)) return undefined;
  try {
    const url = new URL(value);
    if (url.hostname.startsWith('[') || validHostname(url.hostname.replace(/\.$/u, ''))) return url;
  } catch {
    return undefined;
  }
  return undefined;
}

export function matchTemplate(templates, page) {
  const url = pageURL(page.url);
  if (!url) return undefined;
  const pathname = urlPath(url.pathname);
  const types = Array.isArray(page.metadata?.types)
    ? new Set(page.metadata.types.filter((value) => typeof value === 'string').map((value) => value.toLowerCase()))
    : new Set();
  return templates.find((template) => template.rules.some((source) => {
    if (!source.trim()) return false;
    const rule = parseRule(source.trim());
    if (rule.schema) return types.has(rule.schema);
    if (rule.origin && rule.origin !== url.origin) return false;
    const matchesHost = rule.wildcard ? url.hostname.endsWith('.' + rule.hostname) : url.hostname === rule.hostname;
    return matchesHost && (pathname === rule.path || pathname.startsWith(rule.path + '/'));
  }));
}

function cleanText(value) {
  return value.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/gu, ' ');
}

function markdownText(value) {
  return cleanText(value).replace(/[&<>"'\\\x60*_{}[\]()#+.!~|:$^=-]/gu,
    (character) => ENTITIES[character] ?? '\\' + character);
}

function markdownURL(url) {
  return url.replace(/[()'<>"\x60]/gu, (character) => '%' + character.charCodeAt(0).toString(16).toUpperCase())
    .replace(/&/gu, '&amp;');
}

function titleText(parts, fallbackTitle, spend) {
  let title = '';
  for (const { literal, value } of parts) {
    const input = literal ?? value;
    spend(input.length);
    const text = cleanText(input);
    title += (title ? text : text.trimStart()).slice(0, MAX_TITLE_LENGTH - title.length);
    if (title.length === MAX_TITLE_LENGTH) break;
  }
  const trimTitle = (value) => value.slice(0, MAX_TITLE_LENGTH).trimEnd().replace(/[\uD800-\uDBFF]$/u, '');
  return trimTitle(title) || trimTitle(fallbackTitle.trimStart());
}

function markdownPart({ literal, variable, value }, values) {
  if (literal !== undefined) return literal;
  if (variable === 'content' || ((variable === 'date' || variable === 'mode') && value === values[variable])) return value;
  if (variable === 'url' && (value === values.url || pageURL(value))) return markdownURL(value);
  if (variable === '@prompt') return value.split(/\r\n?|\n/u).map(markdownText).join('\n');
  return markdownText(value);
}

export function prepareClipTemplate(template) {
  const fieldKeys = new Map();
  const requests = [];
  const prompts = [];
  const promptKeys = new Map();
  const register = (request, parts) => {
    const identity = JSON.stringify(parts);
    if (fieldKeys.has(identity)) return fieldKeys.get(identity);
    if (requests.length >= MAX_TEMPLATE_FIELDS) throw new Error('每份剪藏模板最多可以使用 20 个网页字段。');
    const key = `@field${requests.length}`;
    fieldKeys.set(identity, key);
    requests.push(request);
    return key;
  };
  const registerSelector = (request) => {
    const attribute = request.attribute?.toLowerCase();
    return register(attribute ? { ...request, attribute } : request, [request.format, request.css, attribute ?? '']);
  };
  const registerMetadata = (request) => {
    if (request.kind === 'meta') {
      const key = request.key.toLowerCase();
      return register({ ...request, key }, [request.kind, request.attribute, key]);
    }
    return register(request, [request.kind, request.type?.toLowerCase() ?? '', ...request.path]);
  };
  const fields = { registerSelector, registerMetadata };
  const expressionOptions = { ...fields, implicitPrompts: template.implicitPrompts, registerPrompt(question) {
    if (promptKeys.has(question)) return promptKeys.get(question);
    if (prompts.length >= MAX_AI_PROMPTS) throw new Error('每份模板最多包含 8 条 AI 提示词。');
    const id = `p${prompts.length + 1}`;
    const key = `@prompt:${id}`;
    prompts.push({ id, question });
    promptKeys.set(question, key);
    return key;
  } };
  const renderTitle = compileClipTemplate(template.title, TOKENS, compileClipFilter, expressionOptions);
  const renderMarkdown = compileClipTemplate(template.markdown, TOKENS, compileClipFilter, expressionOptions);
  const context = template.aiContext?.trim() ? template.aiContext : DEFAULT_AI_CONTEXT;
  const renderContext = prompts.length ? compileClipTemplate(context, TOKENS, compileClipFilter, fields) : undefined;
  if (template.aiContext && !renderContext) {
    compileClipTemplate(context, TOKENS, compileClipFilter, {
      registerSelector: () => '@field', registerMetadata: () => '@field',
    });
  }
  return {
    requests,
    prompts,
    aiContext: renderContext ? (options) => {
      const values = templateValues(template, requests, options);
      return limitContext(renderContext(values, templateWork()));
    } : undefined,
    render: (options) => renderPreparedTemplate(template, renderTitle, renderMarkdown, requests, prompts, options),
  };
}

function limitContext(parts) {
  let bytes = 0;
  const output = [];
  for (const { literal, value } of parts) {
    const text = (literal ?? value).replace(/\u0000/gu, ' ').replace(/[\uD800-\uDFFF]/gu, '\uFFFD');
    let end = 0;
    for (const character of text) {
      const code = character.codePointAt(0);
      bytes += code <= 0x7f ? 1 : code <= 0x7ff ? 2 : code <= 0xffff ? 3 : 4;
      if (bytes > maxAiContextBytes) {
        output.push(text.slice(0, end));
        return { text: output.join(''), shortened: true };
      }
      end += character.length;
    }
    output.push(text);
  }
  return { text: output.join(''), shortened: false };
}

function invalidFields() {
  return new Error('无法读取模板的网页字段，请重新打开剪藏。');
}

function fieldText(value, allowLink, spend) {
  if (typeof value !== 'string' || /[\u0000\uD800-\uDFFF]/u.test(value)) throw invalidFields();
  spend(value.length);
  return { value, variable: allowLink && pageURL(value) ? 'url' : undefined };
}

function selectorValue(matches, request, spend) {
  if (!Array.isArray(matches) || matches.length > MAX_SELECTOR_MATCHES) throw invalidFields();
  const html = request.format === 'markdown';
  const items = Array.from(matches, (value) => {
    const result = fieldText(value, Boolean(request.attribute), spend);
    if (html) result.variable = 'content';
    return result;
  });
  return {
    value: items.map(({ value }) => value).join(html ? '\n\n' : ', '),
    variable: html ? 'content' : items.length === 1 ? items[0].variable : undefined,
    items,
  };
}

function metadataValue(input, spend, depth = 0) {
  if (depth > MAX_DATA_DEPTH) throw invalidFields();
  spend(0);
  if (input === null) return { value: '' };
  if (typeof input === 'string') return fieldText(input, true, spend);
  if (typeof input === 'boolean') return { value: String(input), boolean: input };
  if (Number.isFinite(input)) return { value: String(input), numeric: true };
  if (Array.isArray(input)) {
    const items = Array.from(input, (item) => metadataValue(item, spend, depth + 1));
    return { items, value: items.map(({ value }) => value).join(', ') };
  }
  if (!input || typeof input !== 'object') throw invalidFields();
  const fields = new Map();
  for (const [name, value] of Object.entries(input)) {
    if (name === '__proto__' || name === 'constructor' || name === 'prototype') throw invalidFields();
    spend(name.length);
    fields.set(name, metadataValue(value, spend, depth + 1));
  }
  return { fields, value: JSON.stringify(input) };
}

function addTemplateFieldValues(values, requests, fieldItems) {
  if (!requests.length) return;
  if (!Array.isArray(fieldItems) || fieldItems.length !== requests.length) throw invalidFields();
  let remainingLength = MAX_MARKDOWN_LENGTH;
  let remainingNodes = MAX_DATA_NODES;
  const spend = (length) => {
    remainingLength -= length;
    if (--remainingNodes < 0 || remainingLength < 0) throw invalidFields();
  };
  for (const [index, request] of requests.entries()) {
    const item = fieldItems[index];
    values[`@field${index}`] = request.kind ? metadataValue(item, spend) : selectorValue(item, request, spend);
  }
}

function templateValues(template, requests, { page, mode, now = new Date(), fieldItems }) {
  const string = (value) => typeof value === 'string' ? value : '';
  const article = string(page.article);
  const selection = string(page.selection);
  const requestedMode = mode ?? template.mode;
  const scope = requestedMode === 'auto' ? (selection.trim() ? 'selection' : article.trim() ? 'article' : 'link') : requestedMode;
  if (scope !== 'article' && scope !== 'selection' && scope !== 'link') throw new Error('请选择剪藏内容。');
  const url = pageURL(page.url);
  const metadata = page.metadata;
  const values = {
    title: cleanText(string(page.title)),
    url: url?.href ?? '',
    hostname: url?.hostname ?? '',
    author: string(metadata?.author),
    description: string(metadata?.description),
    publishedAt: string(metadata?.publishedAt),
    siteName: string(metadata?.siteName),
    date: now.toISOString().slice(0, 10),
    content: scope === 'article' ? article : scope === 'selection' ? selection : '',
    mode: scope,
  };
  addTemplateFieldValues(values, requests, fieldItems);
  return values;
}

function templateWork() {
  let remainingWork = MAX_TEMPLATE_WORK;
  return (length) => {
    remainingWork -= length;
    if (remainingWork < 0) throw new Error('模板运算量过大，请缩短正文或减少重复处理。');
  };
}

function renderPreparedTemplate(template, renderTitle, renderMarkdown, requests, prompts, options) {
  const values = templateValues(template, requests, options);
  for (const { id } of prompts) {
    const answer = options.aiAnswers && Object.getOwnPropertyDescriptor(options.aiAnswers, id)?.value;
    if (typeof answer === 'string') values[`@prompt:${id}`] = answer;
  }
  const spend = templateWork();
  const title = titleText(renderTitle(values, spend), values.title, spend);
  const parts = [];
  let length = 0;
  for (const part of renderMarkdown(values, spend)) {
    spend((part.literal ?? part.value).length);
    const markdown = markdownPart(part, values);
    length += markdown.length;
    if (length > MAX_MARKDOWN_LENGTH) throw new Error('模板输出过大。');
    parts.push(markdown);
  }
  return { title, markdown: parts.join('') };
}

export function renderTemplate(template, options) {
  return prepareClipTemplate(template).render(options);
}
