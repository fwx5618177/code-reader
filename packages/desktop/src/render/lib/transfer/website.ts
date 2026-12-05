import { DOCUMENT_EXTENSIONS } from '@code-reader/reading-formats/document-extensions';
import { normalizeVaultPath } from '@code-reader/reading-formats/vault-path';
import { readBaseProperties } from '@code-reader/vault-views/base-properties';
import { locateFrontmatter } from '@code-reader/vault-views/markdown-frontmatter';
import { DOMSerializer } from 'prosemirror-model';
import type { SiteRouteMode } from '../../../shared/site-host-target';
import type { KnowledgeItem } from '../../types/knowledge';
import type { Folder } from '../folders/types';
import { displayTitle, LinkIndex } from '../links/link-index';
import { blockRefId, collectDocBlocks, extractBlock, stripBlockMarker } from '../markdown/block-ref';
import { extractSection } from '../markdown/extract';
import { MEDIA_SRC_ATTR, type MediaKind } from '../markdown/media';
import { parseMarkdown } from '../markdown/parser';
import { markdownSchema } from '../markdown/schema';
import { findHeadingIndex } from '../markdown/wiki-link';
import { folderPathResolver, safeName } from './exporter';
import { md5Hex } from './md5';
import { renderMath } from '../math';
import mathStyles from '../../styles/math-rendering.scss?inline';
import stylesheet from './website.css?raw';

export interface WebsitePublication {
  pages: { path: string; text: string }[];
  attachments: { itemId: string; path: string; title: string }[];
  warnings: string[];
  noteCount: number;
}

interface WebsiteNote {
  id: string;
  title: string;
  path: string;
  source: string;
  body: HTMLElement;
  headings: Array<{ text: string; id: string }>;
  blocks: Map<string, string>;
}

interface WebsiteAsset {
  itemId: string;
  path: string;
  title: string;
  kind: MediaKind | 'document';
}

interface RenderSite {
  document: Document;
  index: LinkIndex;
  notes: ReadonlyMap<string, WebsiteNote>;
  assets: ReadonlyMap<string, WebsiteAsset>;
  usedAssets: Map<string, WebsiteAsset>;
  backlinks: Map<string, Set<string>>;
  omitted: number;
}

const MEDIA_KINDS = new Map<string, MediaKind>([
  ...['png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'bmp'].map(ext => [ext, 'image'] as const),
  ...['mp3', 'wav', 'ogg', 'm4a', 'flac'].map(ext => [ext, 'audio'] as const),
  ...['mp4', 'webm', 'ogv'].map(ext => [ext, 'video'] as const),
]);

const NON_MARKDOWN = [...DOCUMENT_EXTENSIONS.latex, ...DOCUMENT_EXTENSIONS.plain,
  ...DOCUMENT_EXTENSIONS.canvas, ...DOCUMENT_EXTENSIONS.base];
const STATIC_ELEMENTS = new Set('p div span h1 h2 h3 h4 h5 h6 pre code blockquote ul ol li dl dt dd table caption thead tbody tr th td hr br strong em del s ins mark sup sub abbr'.split(' '));
const CONTENT_POLICY = "default-src 'none'; style-src 'self' file:; img-src 'self' file:; media-src 'self' file:; base-uri 'none'; form-action 'none'; object-src 'none'";
const HEADING_SELECTOR = 'h1,h2,h3,h4,h5,h6';
const serializer = DOMSerializer.fromSchema(markdownSchema);
const encoder = new TextEncoder();

export function isWebsiteNote(item: KnowledgeItem): boolean {
  if (item.isDeleted || (item.type !== 'note' && item.type !== 'webpage') || !item.content?.trim()) return false;
  if (item.type === 'note') {
    const name = (item.relativeFilePath ?? item.title).toLowerCase();
    if (item.relativeFilePath ? !DOCUMENT_EXTENSIONS.markdown.some(ext => name.endsWith(ext))
      : NON_MARKDOWN.some(ext => name.endsWith(ext))) return false;
  }
  try {
    const legacy = item.metadata?.frontmatter;
    const oldValue = legacy && typeof legacy === 'object' && 'publish' in legacy ? legacy.publish : undefined;
    return ![oldValue, readBaseProperties(item.content).get('publish')].some(value =>
      value === false || (typeof value === 'string' && value.toLowerCase().trim() === 'false'));
  } catch {
    // 无法判断发布属性时，保留源笔记并排除在网站之外。
    return false;
  }
}

function publicTitle(title: string): string {
  // 导入旧条目时可能用绝对路径作标题。
  return /^(?:[a-z]:[/\\]|[/\\]|file:)/i.test(title)
    ? title.split(/[/\\]/).at(-1) || '未命名'
    : title;
}

function opaqueName(id: string): string {
  return md5Hex(encoder.encode(id));
}

function websiteFileName(item: KnowledgeItem, mode: SiteRouteMode): string {
  const path = mode === 'portable' && item.relativeFilePath ? normalizeVaultPath(item.relativeFilePath) : null;
  // 文件夹知识库在不同设备上的记录 ID 各自生成。同一个库内路径应产生同一个发布地址。
  return opaqueName(path ? `vault-path\u0000${path.normalize('NFC')}` : item.id);
}

function readAsset(item: KnowledgeItem, mode: SiteRouteMode): WebsiteAsset | undefined {
  const ext = /\.([a-z0-9]+)$/i.exec(item.filePath ?? '')?.[1]?.toLowerCase();
  const kind = ext === 'pdf' ? 'document' : ext && MEDIA_KINDS.get(ext);
  if (!kind || item.type !== kind) return undefined;
  return {
    itemId: item.id,
    path: `assets/file-${websiteFileName(item, mode)}.${ext}`,
    title: publicTitle(item.title),
    kind,
  };
}

function renderMarkdown(document: Document, source: string) {
  const parsed = parseMarkdown(source);
  const body = document.createElement('div');
  body.appendChild(serializer.serializeFragment(parsed.content, { document }));
  const headings = Array.from(body.querySelectorAll<HTMLElement>(HEADING_SELECTOR));
  const anchors = body.querySelectorAll('p,' + HEADING_SELECTOR);
  const blocks = new Map<string, string>();
  headings.forEach((heading, position) => { heading.id = `heading-${position}`; });
  for (const block of collectDocBlocks(parsed)) {
    if (!block.id || !block.marker) continue;
    const anchor = anchors[block.marker.anchorIndex];
    if (!anchor) continue;
    let element: Element | null = anchor;
    if (block.marker.standalone) {
      element = anchor.previousElementSibling;
      anchor.remove();
    } else if (anchor.lastChild?.nodeType === 3) {
      anchor.lastChild.textContent = stripBlockMarker(anchor.lastChild.textContent ?? '');
    }
    if (block.relation === 'list-item') element = element?.parentElement ?? null;
    if (!element) continue;
    if (!element.id) element.id = `block-${block.id}`;
    if (!blocks.has(block.id)) blocks.set(block.id, element.id);
  }
  return {
    body, blocks,
    headings: headings.map(heading => ({ text: heading.textContent ?? '', id: heading.id })),
  };
}

const slug = (text: string): string => text.toLowerCase().trim().replace(/[^\p{L}\p{N}\p{M}_\s-]/gu, '').replace(/\s+/g, '-');

function anchorOf(note: WebsiteNote, fragment: string): string | undefined {
  const block = blockRefId(fragment);
  if (block) return note.blocks.get(block);
  const exact = findHeadingIndex(note.headings, fragment);
  if (exact >= 0) return note.headings[exact]?.id;
  return note.headings.find(heading => heading.id === fragment || slug(heading.text) === fragment.toLowerCase())?.id ??
    [...note.blocks.values()].find(id => id === fragment);
}

function readLink(value: string) {
  const safe = value.trim();
  if (/^[a-z][\w+.-]*:|^[\\/]{2}/i.test(safe)) return undefined;
  const split = safe.indexOf('#');
  const pathname = split < 0 ? safe : safe.slice(0, split);
  try {
    const path = decodeURIComponent(pathname.split('?')[0] ?? '');
    if (/^[a-z][\w+.-]*:|^[\\/]{2}|[\u0000-\u001f]/i.test(path) || path.includes('\\')) return undefined;
    return { path, fragment: split < 0 ? '' : decodeURIComponent(safe.slice(split + 1)) };
  } catch {
    return undefined;
  }
}

function safeExternalLink(value: string): string | undefined {
  if (!/^https?:\/\/[^\u0000-\u0020]+$/i.test(value)) return undefined;
  try {
    const url = new URL(value);
    if (!url.username && !url.password && (url.protocol === 'https:' || url.protocol === 'http:')) return url.href;
  } catch {
    // 畸形地址仅保留原作者提供的可见标签。
  }
  return undefined;
}

function pageLink(site: RenderSite, origin: WebsiteNote, note: WebsiteNote, fragment: string) {
  const anchor = fragment && anchorOf(note, fragment);
  if (fragment && !anchor) return undefined;
  if (origin !== note) {
    const incoming = site.backlinks.get(note.id) ?? new Set<string>();
    incoming.add(origin.id);
    site.backlinks.set(note.id, incoming);
  }
  const suffix = anchor ? '#' + anchor : '';
  return pageFilename(note) + suffix;
}

function pageFilename(note: WebsiteNote): string {
  return note.path.slice('pages/'.length);
}

function unavailable(site: RenderSite, label?: string | null): HTMLElement {
  site.omitted++;
  const span = site.document.createElement('span');
  span.className = 'unavailable';
  span.textContent = label || '未发布的引用';
  return span;
}

function mediaElement(site: RenderSite, asset: WebsiteAsset, label: string): HTMLElement {
  site.usedAssets.set(asset.itemId, asset);
  if (asset.kind === 'document') {
    const download = anchor(site.document, '../' + asset.path, label);
    download.setAttribute('download', '');
    return download;
  }
  const element = site.document.createElement(asset.kind === 'image' ? 'img' : asset.kind);
  element.setAttribute('src', '../' + asset.path);
  if (asset.kind === 'image') {
    element.setAttribute('alt', label);
    element.setAttribute('loading', 'lazy');
  } else {
    element.setAttribute('controls', '');
    element.setAttribute('preload', 'metadata');
    element.setAttribute('aria-label', label);
  }
  return element;
}

function renderEmbed(site: RenderSite, node: Element, origin: WebsiteNote, chain: ReadonlySet<string>): Node {
  const target = node.getAttribute('data-wiki-embed') ?? '';
  const fragment = node.getAttribute('data-wiki-heading') ?? '';
  const alias = node.getAttribute('data-wiki-alias');
  const id = target ? site.index.resolve(target, origin.id)?.id : origin.id;
  const asset = id ? site.assets.get(id) : undefined;
  if (asset && !fragment) return mediaElement(site, asset, alias || asset.title);

  const note = id ? site.notes.get(id) : undefined;
  const href = note && pageLink(site, origin, note, fragment);
  if (!note || !href) return unavailable(site, alias);
  const key = note.id + ':' + fragment;
  const quote = site.document.createElement('aside');
  quote.className = 'note-embed';
  quote.appendChild(anchor(site.document, href, alias || note.title));
  // 循环或多层引用仍可打开，避免嵌入重复放大正文。
  if (chain.has(key) || chain.size >= 3) return quote;
  const idBlock = blockRefId(fragment);
  const content = idBlock ? extractBlock(note.source, idBlock)
    : fragment ? extractSection(note.source, fragment) : note.source;
  if (content !== null) {
    const excerpt = fragment ? renderMarkdown(site.document, content).body : note.body;
    quote.append(...renderChildren(site, excerpt, note, new Set([...chain, key]), false));
  }
  return quote;
}

function anchor(document: Document, href: string, text: string): HTMLAnchorElement {
  const node = document.createElement('a');
  node.setAttribute('href', href);
  node.textContent = text;
  return node;
}

function renderFormula(document: Document, latex: string, display: boolean): HTMLElement {
  const formula = document.createElement(display ? 'div' : 'span');
  formula.className = display ? 'math-block-wrapper' : 'math-inline-wrapper';
  formula.setAttribute('role', 'math');
  formula.setAttribute('aria-label', latex);
  const result = renderMath(latex, { displayMode: display });
  if (!result.success) {
    formula.textContent = latex;
    return formula;
  }
  const template = document.createElement('template');
  template.innerHTML = result.html;
  const copy = (node: Node): Node => {
    if (node.nodeType !== 1) return document.createTextNode(node.textContent ?? '');
    const source = node as Element;
    const span = document.createElement('span');
    // 把矩阵的表格转换成 CSS 表格，以免段内公式破坏段落结构。
    const layout = source.localName;
    const classes = Array.from(source.classList).filter(name => /^math-[a-z0-9-]+$/.test(name));
    if (layout === 'table' || layout === 'tbody' || layout === 'tr' || layout === 'td') classes.push('math-layout-' + layout);
    if (classes.length) span.className = classes.join(' ');
    if (source.getAttribute('aria-hidden') === 'true') span.setAttribute('aria-hidden', 'true');
    span.append(...Array.from(source.childNodes, copy));
    return span;
  };
  formula.append(...Array.from(template.content.childNodes, copy));
  return formula;
}

function renderChildren(
  site: RenderSite, node: Node, origin: WebsiteNote, chain: ReadonlySet<string>, anchors: boolean,
): Node[] {
  return Array.from(node.childNodes, child => renderNode(site, child, origin, chain, anchors));
}

function renderNode(site: RenderSite, node: Node, origin: WebsiteNote, chain: ReadonlySet<string>, anchors: boolean): Node {
  const document = site.document;
  if (node.nodeType !== 1) return document.createTextNode(node.textContent ?? '');
  const source = node as Element;
  const tag = source.localName;
  const children = () => renderChildren(site, source, origin, chain, anchors);

  if (source.hasAttribute('data-wiki-embed')) {
    const embedded = renderEmbed(site, source, origin, chain);
    if (anchors && source.id && embedded.nodeType === 1) (embedded as Element).id = source.id;
    return embedded;
  }
  if (tag === 'a') {
    const wiki = source.getAttribute('data-wiki-target');
    const rawHref = source.getAttribute('href') ?? '';
    const external = wiki === null ? safeExternalLink(rawHref) : undefined;
    if (external) {
      const linked = anchor(document, external, '');
      linked.rel = 'noreferrer';
      linked.append(...children());
      return linked;
    }
    const reference = wiki === null ? readLink(rawHref) : undefined;
    const target = wiki !== null
      ? wiki ? site.index.resolve(wiki, origin.id)?.id : origin.id
      : reference && (reference.path ? site.index.resolveMarkdownPath(reference.path, origin.id)?.id : origin.id);
    const fragment = wiki === null ? reference?.fragment ?? '' : source.getAttribute('data-wiki-heading') ?? '';
    const note = target ? site.notes.get(target) : undefined;
    const asset = target ? site.assets.get(target) : undefined;
    const href = note ? pageLink(site, origin, note, fragment) : asset && !fragment ? '../' + asset.path : undefined;
    if (!href) {
      const label = wiki !== null ? source.getAttribute('data-wiki-alias') :
        source.textContent === rawHref && /^https?:/i.test(rawHref) ? null : source.textContent;
      return unavailable(site, label);
    }
    const linked = anchor(document, href, '');
    if (asset) {
      site.usedAssets.set(asset.itemId, asset);
      if (asset.kind === 'document') linked.setAttribute('download', '');
    }
    if (wiki === null) linked.append(...children());
    else linked.textContent = source.getAttribute('data-wiki-alias') || note?.title || asset?.title || '';
    return linked;
  }
  if (tag === 'img' || tag === 'audio' || tag === 'video') {
    const path = readLink(source.getAttribute(MEDIA_SRC_ATTR) ?? source.getAttribute('src') ?? '')?.path;
    const id = path ? site.index.resolveMarkdownPath(path, origin.id)?.id : undefined;
    const label = source.getAttribute('alt') || source.getAttribute('aria-label');
    const asset = id ? site.assets.get(id) : undefined;
    return asset ? mediaElement(site, asset, label || asset.title) : unavailable(site, label);
  }
  const latex = source.getAttribute('data-math-inline') ?? source.getAttribute('data-math-block');
  if (latex !== null) return renderFormula(document, latex, source.hasAttribute('data-math-block'));
  if (!STATIC_ELEMENTS.has(tag)) {
    const fragment = document.createDocumentFragment();
    fragment.append(...children());
    return fragment;
  }
  const element = document.createElement(tag);
  if (anchors && /^(?:heading-\d+|block-[a-z0-9-]+)$/i.test(source.id)) element.id = source.id;
  const checked = source.getAttribute('data-checked');
  if (tag === 'li' && checked !== null) element.append(checked === 'true' ? '☑ ' : '☐ ');
  for (const name of ['start', 'colspan', 'rowspan']) {
    const value = source.getAttribute(name);
    if (value && /^\d{1,4}$/.test(value)) element.setAttribute(name, value);
  }
  element.append(...children());
  return element;
}

function frame(site: RenderSite, title: string, heading: string, fromNote: boolean, contents: Node[]): string {
  const document = site.document;
  const html = document.createElement('html');
  html.lang = 'zh-CN';
  const head = document.createElement('head');
  const charset = document.createElement('meta');
  charset.setAttribute('charset', 'utf-8');
  const policy = document.createElement('meta');
  policy.httpEquiv = 'Content-Security-Policy';
  policy.content = CONTENT_POLICY;
  const viewport = document.createElement('meta');
  viewport.name = 'viewport';
  viewport.content = 'width=device-width, initial-scale=1';
  const referrer = document.createElement('meta');
  referrer.name = 'referrer';
  referrer.content = 'no-referrer';
  const tab = document.createElement('title');
  tab.textContent = fromNote ? `${heading} · ${title}` : title;
  const css = document.createElement('link');
  css.rel = 'stylesheet';
  css.setAttribute('href', (fromNote ? '../' : '') + 'styles.css');
  head.append(charset, policy, viewport, referrer, tab, css);
  const body = document.createElement('body');
  if (fromNote) {
    const header = document.createElement('header');
    header.append(anchor(document, '../index.html', title));
    body.append(header);
  }
  const main = document.createElement('main');
  const first = fromNote ? (contents[0] as HTMLElement | undefined)?.firstElementChild : undefined;
  if (first?.localName === 'h1' && first.textContent?.replace(/\s+/gu, '') === heading.replace(/\s+/gu, '')) {
    first.classList.add('page-title');
  } else {
    const h1 = document.createElement('h1');
    h1.className = 'page-title';
    h1.textContent = heading;
    main.append(h1);
  }
  main.append(...contents);
  body.append(main);
  html.append(head, body);
  return '<!doctype html>\n' + html.outerHTML;
}

function noteList(document: Document, notes: readonly WebsiteNote[], fromNote: boolean): HTMLElement {
  const list = document.createElement('ul');
  for (const note of notes) {
    const entry = document.createElement('li');
    entry.append(anchor(document, fromNote ? pageFilename(note) : note.path, note.title));
    list.append(entry);
  }
  return list;
}

export function planWebsitePublication(input: {
  title: string;
  items: KnowledgeItem[];
  folders: Folder[];
  selectedIds: ReadonlySet<string>;
  routeMode?: SiteRouteMode;
}): WebsitePublication {
  const mode = input.routeMode ?? 'legacy';
  const folderPath = folderPathResolver(input.folders);
  const index = new LinkIndex();
  const items = input.items.filter(item => !item.isDeleted);
  index.update(items.map(item => {
    if (item.relativeFilePath) return item;
    const ext = /\.[a-z\d]+$/i.exec(item.title)?.[0].toLowerCase() ?? '';
    const needsExtension = (item.type === 'note' || item.type === 'webpage') &&
      !DOCUMENT_EXTENSIONS.markdown.includes(ext) && !NON_MARKDOWN.includes(ext);
    const leaf = safeName(item.title) + (needsExtension ? '.md' : '');
    const path = normalizeVaultPath([...folderPath(item.folderId).map(safeName), leaf].join('/'));
    return path ? { ...item, relativeFilePath: path } : item;
  }));
  // 单独的无浏览上下文文档不会请求正文里的远程图片或媒体。
  const document = window.document.implementation.createHTMLDocument('');
  const assets = new Map<string, WebsiteAsset>();
  const notes = new Map<string, WebsiteNote>();
  const paths = new Set<string>();
  const reserve = (path: string) => {
    if (paths.has(path)) throw new Error('网站发布文件名冲突');
    paths.add(path);
  };
  let skipped = 0;
  for (const item of items) {
    const asset = readAsset(item, mode);
    if (asset) assets.set(item.id, asset);
    if (!input.selectedIds.has(item.id)) continue;
    if (!isWebsiteNote(item) || notes.has(item.id)) {
      skipped++;
      continue;
    }
    const path = `pages/note-${websiteFileName(item, mode)}.html`;
    reserve(path);
    const content = item.content ?? '';
    const source = content.slice(locateFrontmatter(content)?.bodyStart ?? 0).replace(/^\uFEFF/, '');
    notes.set(item.id, {
      id: item.id, title: publicTitle(displayTitle(item.title)), path, source, ...renderMarkdown(document, source),
    });
  }
  const site: RenderSite = { document, index, assets, notes, usedAssets: new Map(), backlinks: new Map(), omitted: 0 };
  const rendered = new Map<string, HTMLElement>();
  for (const note of notes.values()) {
    const article = document.createElement('article');
    article.append(...renderChildren(site, note.body, note, new Set([note.id + ':']), true));
    rendered.set(note.id, article);
  }
  const title = input.title.trim() || '笔记网站';
  const ordered = [...notes.values()].sort((a, b) => a.title.localeCompare(b.title) || a.path.localeCompare(b.path));
  const warnings: string[] = [];
  if (skipped) warnings.push(`已跳过 ${skipped} 项不可发布的所选笔记。`);
  if (site.omitted) warnings.push(`已停用 ${site.omitted} 处未发布、无法解析或不受支持的引用。`);
  const pages: WebsitePublication['pages'] = [
    { path: 'index.html', text: frame(site, title, title, false, [noteList(document, ordered, false)]) },
    { path: 'styles.css', text: mathStyles + '\n' + stylesheet },
    ...ordered.map(note => {
      const contents: Node[] = [rendered.get(note.id)!];
      const incoming = site.backlinks.get(note.id);
      if (incoming?.size) {
        const section = document.createElement('section');
        const label = document.createElement('h2');
        label.textContent = '反向链接';
        section.append(label, noteList(document, ordered.filter(candidate => incoming.has(candidate.id)), true));
        contents.push(section);
      }
      return { path: note.path, text: frame(site, title, note.title, true, contents) };
    }),
  ];
  const attachments = [...site.usedAssets.values()].map(({ itemId, path, title }) => {
    reserve(path);
    return { itemId, path, title };
  });
  return { pages, attachments, warnings, noteCount: notes.size };
}
