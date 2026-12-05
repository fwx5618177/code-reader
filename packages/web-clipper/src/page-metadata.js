const FIELDS = {
  description: [2_048, 'og:description', 'description', 'twitter:description'],
  author: [512, 'author', 'article:author'],
  publishedAt: [128, 'article:published_time', 'datepublished', 'date', 'pubdate'],
  siteName: [512, 'og:site_name'],
};
const TAG_LIMITS = new Map(Object.values(FIELDS).flatMap(([limit, ...keys]) => keys.map((key) => [key, limit])));
const ARTICLE_TYPES = new Set([
  'Article', 'NewsArticle', 'AnalysisNewsArticle', 'AskPublicNewsArticle', 'BackgroundNewsArticle',
  'OpinionNewsArticle', 'ReportageNewsArticle', 'ReviewNewsArticle', 'AdvertiserContentArticle',
  'SatiricalArticle', 'ScholarlyArticle', 'MedicalScholarlyArticle', 'TechArticle', 'APIReference',
  'BlogPosting', 'LiveBlogPosting', 'SocialMediaPosting', 'DiscussionForumPosting', 'Report',
]);
const MAX_SOURCE_ELEMENTS = 128;
const MAX_JSON_UNITS = 64 * 1024;
const MAX_TOTAL_JSON_UNITS = 256 * 1024;
const MAX_GRAPH_DEPTH = 12;
const MAX_GRAPH_NODES = 256;
const MAX_TYPES = 32;
const MAX_VALUE_UNITS = 16 * 1024;
const MAX_RETURNED_UNITS = 128 * 1024;
const MAX_TEMPLATE_STEPS = 16_384;
const META_KEYS = ['property', 'name', 'itemprop'];
const SENSITIVE = /token|password|passphrase|passwd|secret|csrf|xsrf|session|credential|cookie|authorization|verification|(?:api|access|private)[-_:]?key|(?:^|[-_:])(?:auth|nonce|otp|pin|private)(?:[-_:]|$)/iu;
const INTERNAL = new Set(['__proto__', 'constructor', 'prototype', '@context']);
const MISSING = Symbol('missing');
const cachedGraphs = new WeakMap();
const ownValue = (object, key) => object !== null && typeof object === 'object' && Object.hasOwn(object, key) ? object[key] : undefined;

export function pageMetadata(doc) {
  const tags = new Map();
  const metas = doc.getElementsByTagName('meta');
  for (let index = 0; index < MAX_SOURCE_ELEMENTS; index++) {
    const tag = metas.item(index);
    if (!tag) break;
    const key = tag.getAttribute('property') || tag.getAttribute('name') || tag.getAttribute('itemprop');
    if (!key || key.length > 64) continue;
    const normalized = key.trim().toLowerCase();
    const limit = TAG_LIMITS.get(normalized);
    if (!limit || tags.has(normalized)) continue;
    const value = text(tag.getAttribute('content'), limit);
    if (value) tags.set(normalized, value);
  }

  const { article, types } = structuredMetadata(doc);
  const result = {};
  for (const [field, [, ...keys]] of Object.entries(FIELDS)) {
    const value = keys.map((key) => tags.get(key)).find(Boolean) ?? article?.[field];
    if (value) result[field] = value;
  }
  if (types.size) result.types = [...types];
  return Object.keys(result).length ? result : undefined;
}

function text(value, limit) {
  if (typeof value === 'string' && value.length <= limit) return value.trim() || undefined;
}

function scriptText(script, limit) {
  let source = '';
  let scanned = 0;
  for (let node = script.firstChild; node; node = node.nextSibling) {
    if (++scanned > MAX_TYPES) return undefined;
    if (node.nodeType !== 3 && node.nodeType !== 4) continue;
    if (node.length > limit - source.length) return undefined;
    source += node.data;
  }
  return source || undefined;
}

function articleAuthor(value) {
  for (const author of Array.isArray(value) ? value.slice(0, MAX_TYPES) : [value]) {
    const name = text(ownValue(author, 'name') ?? author, FIELDS.author[0]);
    if (name) return name;
  }
}

function schemaType(value) {
  if (typeof value !== 'string' || value.length > 88) return undefined;
  const name = value.trim().replace(/^(?:https?:\/\/schema\.org\/|schema:)/i, '');
  return /^[A-Za-z][A-Za-z0-9]{0,63}$/.test(name) ? name : undefined;
}

function jsonLdSources(doc) {
  const sources = [];
  const scripts = doc.getElementsByTagName('script');
  let remainingUnits = MAX_TOTAL_JSON_UNITS;
  for (let index = 0; index < MAX_SOURCE_ELEMENTS && remainingUnits > 0; index++) {
    const script = scripts.item(index);
    if (!script) break;
    if (text(script.getAttribute('type'), 64)?.toLowerCase() !== 'application/ld+json') continue;
    const source = scriptText(script, Math.min(remainingUnits, MAX_JSON_UNITS));
    if (!source) continue;
    remainingUnits -= source.length;
    sources.push(source);
  }
  return sources;
}

function structuredMetadata(doc) {
  const sources = jsonLdSources(doc);
  const cached = cachedGraphs.get(doc);
  if (cached && cached.sources.length === sources.length && sources.every((source, index) => source === cached.sources[index])) {
    return cached;
  }

  const types = new Set();
  const nodes = [];
  let article;
  let remainingNodes = MAX_GRAPH_NODES;

  // 只遍历结构化文档的数组与 @graph。作者、描述与上下文始终按数据读取，不加载 URL。
  function visit(value, depth) {
    remainingNodes--;
    if (Array.isArray(value)) {
      if (depth === MAX_GRAPH_DEPTH) return;
      for (let index = 0; index < value.length && remainingNodes > 0; index++) visit(value[index], depth + 1);
      return;
    }
    if (!value || typeof value !== 'object') return;

    const rawTypes = ownValue(value, '@type');
    const names = (Array.isArray(rawTypes) ? rawTypes.slice(0, MAX_TYPES) : [rawTypes]).map(schemaType).filter(Boolean);
    nodes.push({ value, names });
    for (const type of names) {
      if (types.size < MAX_TYPES) types.add(type);
    }
    if (!article && names.some((type) => ARTICLE_TYPES.has(type))) {
      const description = text(ownValue(value, 'description'), FIELDS.description[0]);
      const author = articleAuthor(ownValue(value, 'author'));
      const publishedAt = text(ownValue(value, 'datePublished'), FIELDS.publishedAt[0]);
      if (description || author || publishedAt) article = { description, author, publishedAt };
    }
    const nested = ownValue(value, '@graph');
    if (depth < MAX_GRAPH_DEPTH && remainingNodes > 0 && nested) visit(nested, depth + 1);
  }

  for (const source of sources) {
    if (remainingNodes <= 0) break;
    let data;
    try { data = JSON.parse(source); } catch { continue; }
    visit(data, 0);
  }
  const snapshot = { sources, nodes, article, types };
  cachedGraphs.set(doc, snapshot);
  return snapshot;
}

function publicKey(key) {
  return typeof key === 'string' && key.length > 0 && key.length <= 128 &&
    !/[\u0000-\u001f\u007f-\u009f\uD800-\uDFFF]/u.test(key) && !INTERNAL.has(key.toLowerCase()) && !SENSITIVE.test(key);
}

function namedMeta(doc, attribute, key, work) {
  if (!META_KEYS.includes(attribute) || !publicKey(key)) return MISSING;
  const name = key.trim().toLowerCase();
  if (!name) return MISSING;
  const metas = doc.getElementsByTagName('meta');
  for (let index = 0; index < MAX_SOURCE_ELEMENTS; index++) {
    const tag = metas.item(index);
    if (!tag) break;
    work();
    if (text(tag.getAttribute(attribute), 128)?.toLowerCase() !== name || tag.hasAttribute('http-equiv') ||
        tag.hasAttribute('hidden') || tag.hasAttribute('inert') || tag.getAttribute('aria-hidden')?.toLowerCase() === 'true') continue;
    const labels = META_KEYS.map((label) => tag.getAttribute(label));
    if (labels.some((label) => label !== null && !publicKey(label.trim()))) continue;
    const value = tag.getAttribute('content');
    if (value === null) continue;
    if (value.length > MAX_VALUE_UNITS) throw new Error('网页模板元数据字段过大。');
    return value.trim();
  }
  return MISSING;
}

function graphLinks(doc, nodes) {
  const base = doc.location?.href;
  const page = base?.split('#', 1)[0];
  function localId(value) {
    if (!base || typeof value !== 'string' || value.length > 4_096 || !value.includes('#') || /[\\\s]/u.test(value)) return undefined;
    try {
      const id = new URL(value, base);
      const href = id.href;
      if (id.hash.length > 1 && href.slice(0, -id.hash.length) === page) return href;
    } catch { /* 只接受在当前文档中已声明的引用。 */ }
  }
  const locations = new Map();
  for (const { value } of nodes) {
    const id = localId(ownValue(value, '@id'));
    if (!id) continue;
    if (!locations.has(id)) locations.set(id, []);
    locations.get(id).push(value);
  }
  return { localId, locations };
}

function graphField(value, path, index, links, work, resolving) {
  work();
  if (index === path.length) return value;
  if (!value || typeof value !== 'object') return MISSING;
  const key = path[index];
  if (Array.isArray(value)) {
    if (key === null) {
      const values = [];
      for (const item of value) {
        const projected = graphField(item, path, index + 1, links, work, resolving);
        if (projected !== MISSING && projected !== null) values.push(projected);
      }
      return values;
    }
    return typeof key === 'number' && Object.hasOwn(value, key)
      ? graphField(value[key], path, index + 1, links, work, resolving) : MISSING;
  }
  if (typeof key !== 'string') return MISSING;
  if (Object.hasOwn(value, key)) return graphField(value[key], path, index + 1, links, work, resolving);
  const id = links.localId(ownValue(value, '@id'));
  if (!id || resolving.has(id)) return MISSING;
  resolving.add(id);
  try {
    for (const local of links.locations.get(id) ?? []) {
      if (local === value) continue;
      const resolved = graphField(local, path, index, links, work, resolving);
      if (resolved !== MISSING) return resolved;
    }
    return MISSING;
  } finally { resolving.delete(id); }
}

function credentialUrl(value) {
  if (!/^https?:/iu.test(value.trim())) return false;
  try {
    const url = new URL(value);
    let sensitive = Boolean(url.username || url.password);
    const scan = (_unused, key) => { if (SENSITIVE.test(key)) sensitive = true; };
    url.searchParams.forEach(scan);
    if (url.hash.includes('=')) new URLSearchParams(url.hash.slice(1)).forEach(scan);
    return sensitive;
  } catch { return false; }
}

/** 在当前文档的有限快照中读取结构化值，不解析远程上下文，也不请求引用。 */
export function createPageTemplateMetadata(doc) {
  let graph;
  let links;
  let steps = MAX_TEMPLATE_STEPS;
  let remaining = MAX_RETURNED_UNITS;
  const work = () => {
    if (--steps < 0) throw new Error('网页模板元数据查询超过工作量上限。');
  };
  const charge = (length) => {
    remaining -= length;
    if (remaining < 0) throw new Error('网页模板元数据结果过大。');
  };

  function copy(value, depth = 0, active = new Set()) {
    work();
    if (depth > MAX_GRAPH_DEPTH) throw new Error('网页模板元数据的层级过深。');
    if (typeof value === 'string') {
      if (value.length > MAX_VALUE_UNITS) throw new Error('网页模板元数据字段过大。');
      charge(value.length + 2);
      return credentialUrl(value) ? null : value.replaceAll('\0', ' ').replace(/[\uD800-\uDFFF]/gu, '\uFFFD');
    }
    charge(2);
    if (value === null || value === MISSING || (typeof value === 'number' && !Number.isFinite(value))) return null;
    if (Array.isArray(value)) return value.map((item) => copy(item, depth + 1, active));
    if (typeof value !== 'object') return value;
    const rawId = ownValue(value, '@id');
    const id = links?.localId(rawId);
    if (id && active.has(id)) {
      charge(7);
      return { '@id': copy(rawId, depth + 1, active) };
    }
    if (id) active.add(id);
    try {
      // 只展开没有内联字段的同页引用；保留内联对象的已有值，循环处只返回 ID。
      if (id && Object.keys(value).every((key) => key === '@id' || key === '@context')) {
        for (const local of links.locations.get(id) ?? []) {
          work();
          if (local !== value && Object.keys(local).some((key) => key !== '@id' && key !== '@type' && publicKey(key))) {
            value = local;
            break;
          }
        }
      }
      const entries = [];
      for (const [key, item] of Object.entries(value)) {
        work();
        if (!publicKey(key)) continue;
        charge(key.length + 4);
        entries.push([key, copy(item, depth + 1, active)]);
      }
      return Object.fromEntries(entries);
    } finally {
      if (id) active.delete(id);
    }
  }

  return (request) => {
    if (!request || typeof request !== 'object') return null;
    work();
    if (request.kind === 'meta') return copy(namedMeta(doc, request.attribute, request.key, work));
    if (request.kind !== 'schema') return null;
    const { type, path } = request;
    const filter = type === undefined ? undefined : schemaType(type)?.toLowerCase();
    if ((type !== undefined && !filter) || !Array.isArray(path) || path.length > MAX_GRAPH_DEPTH ||
        !path.every((key) => key === null || (Number.isSafeInteger(key) && key >= 0) || publicKey(key))) return null;
    graph ??= structuredMetadata(doc);
    links ??= graphLinks(doc, graph.nodes);
    for (const { value, names } of graph.nodes) {
      work();
      if (filter && !names.some((name) => name.toLowerCase() === filter)) continue;
      const found = graphField(value, path, 0, links, work, new Set());
      if (found !== MISSING) return copy(found);
    }
    return null;
  };
}
