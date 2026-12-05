import { Readability } from '@mozilla/readability';
import TurndownService from 'turndown';
import { createPageTemplateMetadata, pageMetadata } from './page-metadata.js';
import { webUrl } from './protocol.js';

const EXCLUDED = 'script,style,template,noscript,iframe,object,embed,svg,form,input,textarea,button,select,link,meta,[hidden],[aria-hidden="true"]';
const MAX_ELEMENTS = 25_000;
const MAX_MARKDOWN_UNITS = 4_194_304;
const MAX_TEMPLATE_REQUESTS = 20;
const MAX_SELECTOR_MATCHES = 128;
const MAX_SELECTED_NODES = 50_000;
const MAX_SELECTOR_DEPTH = 96;
const MAX_ITEM_UNITS = 128 * 1024;
const MAX_TEMPLATE_FIELD_BYTES = 512 * 1024;
const TEXT_ATTRIBUTES = new Set(['alt', 'aria-label', 'class', 'content', 'datetime', 'id', 'lang', 'role', 'title']);
const URL_ATTRIBUTES = new Set(['href', 'src', 'poster', 'data-href', 'data-src', 'data-url', 'data-link', 'data-image', 'data-original']);
const SELECTOR_ATTRIBUTES = new Set(['aria-hidden', 'hidden', 'itemprop', 'name', 'property', 'rel', 'type']);
const STRUCTURAL_PSEUDOS = new Set(['empty', 'first-child', 'first-of-type', 'is', 'last-child', 'last-of-type', 'not',
  'nth-child', 'nth-last-child', 'nth-of-type', 'nth-last-of-type', 'only-child', 'only-of-type', 'root', 'scope', 'where']);
const SECRET = /token|password|passphrase|passwd|secret|csrf|xsrf|session|credential|cookie|authorization|api[-_:]?key|private[-_:]?key|(?:^|[-_:])(?:auth|nonce|otp|pin)(?:[-_:]|$)/iu;
const BLOCKED_TAGS = new Set(['audio', 'button', 'canvas', 'embed', 'form', 'head', 'iframe', 'input', 'link', 'meta', 'noscript',
  'object', 'option', 'script', 'select', 'style', 'svg', 'template', 'textarea', 'title']);
const EDITABLE_ROLES = new Set(['combobox', 'listbox', 'searchbox', 'spinbutton', 'textbox']);
const BLOCK_DISPLAY = /^(?:block|flow-root|flex|grid|list-item|table(?:-row|-cell|-row-group)?)$/u;
const encoder = new TextEncoder();
const documentNavigations = new WeakMap();

export function capturePage(doc) {
  const url = webUrl(doc.location.href);
  if (!url) return null;
  const base = webUrl(doc.baseURI) ?? url;
  const selection = captureSelection(doc, base);
  const title = doc.title.trim() || new URL(url).hostname;
  // 绑定实际文档，避免网页与扩展之间传递浮点时间戳时出现精度差异。
  let navigation = documentNavigations.get(doc);
  if (!navigation) {
    navigation = crypto.getRandomValues(new Uint32Array(4)).join('-');
    documentNavigations.set(doc, navigation);
  }
  const details = { title, url, selection, navigation };
  const metadata = pageMetadata(doc);
  if (metadata) details.metadata = metadata;
  if (!doc.body || doc.getElementsByTagName('*').length > MAX_ELEMENTS) {
    return { ...details, article: '', articleUnavailable: '网页结构过大，可以保存选区或链接。' };
  }

  try {
    const clone = doc.cloneNode(true);
    const article = new Readability(clone, {
      serializer: (element) => element,
      keepClasses: true,
      charThreshold: 120,
      maxElemsToParse: MAX_ELEMENTS,
    }).parse();
    const content = article?.content ?? doc.querySelector('article, main, [role="main"]');
    const markdown = content ? toMarkdown(content, base) : '';
    if (markdown.length > MAX_MARKDOWN_UNITS) {
      return { ...details, title: article?.title || title, article: '', articleUnavailable: '正文过大，可以保存选区或链接。' };
    }
    return { ...details, title: article?.title || title, article: markdown };
  } catch {
    return {
      ...details, article: '',
      articleUnavailable: '无法提取这个网页的正文，可以保存选区或链接。',
    };
  }
}

function publicAttribute(name) {
  return !SECRET.test(name) && (TEXT_ATTRIBUTES.has(name) || URL_ATTRIBUTES.has(name) || /^data-[a-z0-9][a-z0-9_-]*$/u.test(name));
}

function validateSelector(css) {
  if (typeof css !== 'string' || !css.trim() || css.length > 512 || /[\\\u0000-\u0008\u000b\u000e-\u001f\u007f]/u.test(css)) {
    throw new Error('网页选择器无效或过长。');
  }
  // 排除能间接查询登录字段、危险属性或大范围关联状态的写法，保留常用结构选择器。
  const structure = css.replace(/"[^"\r\n]*"|'[^'\r\n]*'/gu, '""');
  if (structure.includes('/*') || (structure.match(/[,(]/gu)?.length ?? 0) > 12) throw new Error('网页选择器结构不受支持或过于复杂。');
  for (const match of structure.matchAll(/\[\s*([a-z][a-z0-9_-]*)/giu)) {
    const name = match[1].toLowerCase();
    if (name === 'content' || (!publicAttribute(name) && !SELECTOR_ATTRIBUTES.has(name))) throw new Error('网页选择器包含受限制的属性。');
  }
  // 属性比较符可以使用 : 字符；只在属性谓词外判断伪类。
  const outsideAttributes = structure.replace(/\[[^\]]*\]/gu, '');
  if (outsideAttributes.includes('::')) throw new Error('网页选择器不支持伪元素。');
  for (const match of outsideAttributes.matchAll(/:([a-z-]+)/giu)) {
    if (!STRUCTURAL_PSEUDOS.has(match[1].toLowerCase())) throw new Error('网页选择器包含不支持的伪类。');
  }
}

function matchesDocument(doc, expected) {
  const navigation = documentNavigations.get(doc);
  return Boolean(navigation) && navigation === expected?.navigation &&
    Boolean(doc.body && doc.location && webUrl(doc.location.href) === expected?.url && expected.url);
}

export function captureTemplateFields(doc, requests, expected) {
  if (!matchesDocument(doc, expected)) return { error: '页面已导航或无法读取，请重新打开剪藏弹窗。' };
  try {
    if (!Array.isArray(requests) || requests.length > MAX_TEMPLATE_REQUESTS) throw new Error('网页字段请求过多。');
    const selected = new Map();
    let reader;
    let metadata;
    let bytes = 0;
    const charge = (value) => {
      bytes += encoder.encode(value).length;
      if (bytes > MAX_TEMPLATE_FIELD_BYTES) throw new Error('网页字段结果总量过大。');
    };
    const items = requests.map((request) => {
      if (request?.kind === 'schema' || request?.kind === 'meta') {
        metadata ??= createPageTemplateMetadata(doc);
        const value = metadata(request);
        charge(JSON.stringify(value));
        return value;
      }
      if (!reader) {
        if (doc.getElementsByTagName('*').length > MAX_ELEMENTS) throw new Error('网页结构过大，无法运行选择器。');
        reader = selectorReader(doc, webUrl(doc.baseURI) ?? expected.url);
      }
      const { css, attribute, format } = request ?? {};
      if (format !== 'text' && format !== 'markdown') throw new Error('网页选择器的提取格式无效。');
      let name;
      if (attribute !== undefined) {
        if (format !== 'text' || typeof attribute !== 'string' || attribute.length > 80 || !publicAttribute(attribute.toLowerCase())) {
          throw new Error('网页选择器不能读取此属性。');
        }
        name = attribute.toLowerCase();
      }
      if (!selected.has(css)) {
        validateSelector(css);
        let matches;
        try { matches = doc.querySelectorAll(css); }
        catch { throw new Error('网页选择器语法无效。'); }
        if (matches.length > MAX_SELECTOR_MATCHES) throw new Error('网页选择器匹配结果过多。');
        selected.set(css, matches);
      }
      const values = [];
      for (const element of selected.get(css)) {
        const value = name ? reader.attribute(element, name) : reader.read(element, format);
        if (!value) continue;
        if (value.length > MAX_ITEM_UNITS) throw new Error('网页选择器结果过大。');
        charge(value);
        values.push(value);
      }
      return values;
    });
    return matchesDocument(doc, expected) ? { items } : { error: '页面已导航，请重新打开剪藏弹窗。' };
  } catch (error) {
    return { error: error instanceof Error ? error.message : '无法读取模板的网页字段。' };
  }
}

function selectedUrl(value, base) {
  const normalized = webUrl(value, base);
  if (!normalized) return undefined;
  const url = new URL(normalized);
  if (hasPrivateParameter(url.searchParams)) return undefined;
  if (url.hash.includes('=') && hasPrivateParameter(new URLSearchParams(url.hash.slice(1)))) return undefined;
  return normalized;
}

function hasPrivateParameter(parameters) {
  let found = false;
  // Firefox 的隔离世界可以调用 URLSearchParams 方法，但其键迭代器不能跨世界展开。
  parameters.forEach((_, name) => { found ||= SECRET.test(name); });
  return found;
}

function selectorReader(doc, base) {
  const visibility = new WeakMap();
  const inert = doc.implementation.createHTMLDocument('');
  let visited = 0;
  function visit(depth) {
    if (++visited > MAX_SELECTED_NODES || depth > MAX_SELECTOR_DEPTH) throw new Error('网页选择器遍历范围过大。');
  }

  function markedHidden(element) {
    return element.hasAttribute('hidden') || element.hasAttribute('inert') || element.getAttribute('aria-hidden')?.toLowerCase() === 'true';
  }

  function firstSummary(element) {
    return Array.prototype.find.call(element.children, (child) => child.localName === 'summary');
  }

  function visible(element, depth = 0) {
    if (visibility.has(element)) return visibility.get(element);
    visit(depth);
    const parent = element.parentElement;
    const belongsToSummary = parent?.localName !== 'details' || parent.open ||
      (element.localName === 'summary' && firstSummary(parent) === element);
    const editable = element.getAttribute('contenteditable');
    const editingArea = (editable !== null && editable.toLowerCase() !== 'false') || EDITABLE_ROLES.has(element.getAttribute('role')?.toLowerCase());
    let state = null;
    if (!BLOCKED_TAGS.has(element.localName) && element.namespaceURI === 'http://www.w3.org/1999/xhtml' && !markedHidden(element) &&
        !editingArea && belongsToSummary && (element.localName !== 'dialog' || element.open) && (!parent || visible(parent, depth + 1))) {
      const style = doc.defaultView.getComputedStyle(element);
      if (style.display !== 'none' && style.visibility !== 'hidden' && style.visibility !== 'collapse' &&
          style.opacity !== '0' && style.contentVisibility !== 'hidden') state = { display: style.display };
    }
    visibility.set(element, state);
    return state;
  }

  function rawAttribute(element, name) {
    const value = element.getAttribute(name);
    if (value && value.length > MAX_ITEM_UNITS) throw new Error('网页选择器属性值过大。');
    return value;
  }

  function attribute(element, name) {
    if (name === 'content') {
      const parent = element.parentElement;
      if (element.localName !== 'meta' || !parent || markedHidden(element) || element.hasAttribute('http-equiv') ||
          !(parent === doc.head ? !markedHidden(parent) && visible(doc.documentElement) : visible(parent))) return undefined;
      const labels = ['property', 'name', 'itemprop'].flatMap((key) => {
        const label = rawAttribute(element, key)?.trim();
        return label ? [label] : [];
      });
      if (!labels.length || labels.some((label) => SECRET.test(label))) return undefined;
      const value = rawAttribute(element, name);
      return labels.some((label) => /(?:^|:)(?:url|image|video|audio|secure_url)$/iu.test(label))
        ? selectedUrl(value, base) : value?.trim();
    }
    if (!visible(element) || (name === 'href' && element.localName !== 'a') ||
        (name === 'src' && element.localName !== 'img') || (name === 'poster' && element.localName !== 'video')) return undefined;
    const value = rawAttribute(element, name);
    return URL_ATTRIBUTES.has(name) ? selectedUrl(value, base) : value?.trim();
  }

  function read(element, format) {
    if (!visible(element)) return undefined;
    const text = [];
    const root = format === 'markdown' ? inert.createElement('div') : null;
    let units = 0;
    function charge(length) {
      units += length;
      if (units > MAX_ITEM_UNITS) throw new Error('网页选择器结果过大。');
    }
    function add(node, parent, depth) {
      visit(depth);
      if (node.nodeType === 3) {
        charge(node.length);
        if (parent) parent.append(inert.createTextNode(node.data));
        else text.push(node.data);
      } else if (node.nodeType === 1) {
        const style = visible(node);
        if (!style) return;
        const tag = node.localName;
        const copy = parent ? inert.createElement(tag) : null;
        if (copy) {
          // 只复制 Markdown 转换实际使用的属性，页面上的脚本、事件和表单数据不进入副本。
          let names = [];
          if (tag === 'a') names = ['href'];
          if (tag === 'img') names = ['src', 'alt'];
          if (tag === 'code') names = ['class'];
          if (tag === 'td' || tag === 'th') names = ['colspan', 'rowspan'];
          for (const name of names) {
            const value = attribute(node, name);
            if (value) { charge(value.length); copy.setAttribute(name, value); }
          }
          parent.append(copy);
        }
        const boundary = !copy && (tag === 'br' || BLOCK_DISPLAY.test(style.display));
        if (boundary) text.push(' ');
        if (tag === 'details' && !node.open) {
          const summary = firstSummary(node);
          if (summary) add(summary, copy, depth + 1);
        } else {
          for (let child = node.firstChild; child; child = child.nextSibling) add(child, copy, depth + 1);
        }
        if (boundary) text.push(' ');
      }
    }
    add(element, root, 0);
    return root ? toMarkdown(root, base) : text.join('').replace(/\s+/gu, ' ').trim();
  }

  return { attribute, read };
}

function captureSelection(doc, base) {
  const selection = doc.getSelection();
  if (!selection || selection.isCollapsed) return '';
  const inert = doc.implementation.createHTMLDocument('');
  const container = inert.createElement('div');
  for (let index = 0; index < selection.rangeCount; index++) {
    const section = inert.createElement('div');
    section.append(inert.importNode(selection.getRangeAt(index).cloneContents(), true));
    container.append(section);
  }
  const markdown = toMarkdown(container, base);
  return markdown.length <= MAX_MARKDOWN_UNITS ? markdown : '';
}

export function toMarkdown(content, base) {
  // 非活动文档保留 DOM 结构，且转换期间不会加载图片等页面资源。
  const inert = content.ownerDocument.implementation.createHTMLDocument('');
  const root = inert.importNode(content, true);
  root.querySelectorAll(EXCLUDED).forEach((element) => element.remove());
  for (const anchor of root.querySelectorAll('a[href]')) {
    const url = webUrl(anchor.getAttribute('href'), base);
    if (url) anchor.setAttribute('href', url);
    else anchor.removeAttribute('href');
  }
  for (const image of root.querySelectorAll('img')) {
    const url = webUrl(image.getAttribute('src'), base);
    if (url) image.setAttribute('src', url);
    else image.replaceWith(root.ownerDocument.createTextNode(image.getAttribute('alt') ?? ''));
  }
  for (const pre of root.querySelectorAll('pre')) {
    if (pre.firstChild?.nodeName !== 'CODE') {
      const code = root.ownerDocument.createElement('code');
      code.textContent = pre.textContent;
      pre.replaceChildren(code);
    }
    const code = pre.firstChild;
    const language = [...code.classList].find((name) => /^language-[A-Za-z0-9_+.-]{1,48}$/.test(name));
    code.className = language ?? '';
  }
  return converter().turndown(root).trim();
}

function escapeHtml(value) {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

function destination(url) {
  const encoded = url.replace(/[<>\\]/g, encodeURIComponent);
  return `<${escapeHtml(encoded)}>`;
}

function converter() {
  const service = new TurndownService({
    headingStyle: 'atx',
    codeBlockStyle: 'fenced',
    bulletListMarker: '-',
    emDelimiter: '*',
  });
  const escapeMarkdown = service.escape.bind(service);
  service.escape = (value) => escapeMarkdown(escapeHtml(value)).replaceAll('~', '\\~');
  service.addRule('webLink', {
    filter: (node) => node.nodeName === 'A' && node.hasAttribute('href'),
    replacement: (content, node) => `[${content}](${destination(node.getAttribute('href'))})`,
  });
  service.addRule('webImage', {
    filter: 'img',
    replacement: (_, node) => `![${service.escape((node.getAttribute('alt') ?? '').replace(/\s+/g, ' '))}](${destination(node.getAttribute('src'))})`,
  });
  service.addRule('strikethrough', {
    filter: ['del', 's', 'strike'],
    replacement: (content) => content.trim() ? `~~${content.trim()}~~` : '',
  });
  service.addRule('pipeTable', {
    filter: 'table',
    replacement: (content, table) => tableMarkdown(table, service) ?? content,
  });
  return service;
}

function tableMarkdown(table, service) {
  const rows = Array.from(table.rows);
  const width = rows[0]?.cells.length;
  if (!width || table.querySelector('table, [rowspan], [colspan]') || rows.some((row) => row.cells.length !== width)) return null;
  const line = (cells) => `| ${cells.join(' | ')} |`;
  const lines = rows.map((row) => line(Array.from(row.cells, (cell) =>
    service.turndown(cell).trim().replace(/\s*\n\s*/g, ' ').replaceAll('|', '\\|'))));
  lines.splice(1, 0, line(Array.from({ length: width }, () => '---')));
  return `\n\n${lines.join('\n')}\n\n`;
}
