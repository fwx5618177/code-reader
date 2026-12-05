// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import type { KnowledgeItem } from '../../../types/knowledge';
import { isWebsiteNote, planWebsitePublication } from '../website';

const item = (id: string, title: string, relativeFilePath: string, content?: string, type: KnowledgeItem['type'] = 'note'): KnowledgeItem => ({
  id, title, relativeFilePath, content, type, status: 'ready', createdAt: new Date(1), updatedAt: new Date(1),
  tagIds: [], isFavorite: false, isPinned: false, isIndexed: false, viewCount: 0,
});
const plan = (items: KnowledgeItem[], ids: string[]) =>
  planWebsitePublication({ title: '小型 <网站>', items, folders: [], selectedIds: new Set(ids) });

const body = (html: string): Document => new DOMParser().parseFromString(html, 'text/html');

describe('static website publication', () => {
  it('exports only explicit public notes, preserves relative navigation and records backlinks', () => {
    const source = item('source', '开始', 'notes/开始.md',
      '# 开始\n\n[章末](nested/End.md#next-chapter) · [[nested/End#^example|案例]]\n\n![[nested/End]]\n\n![[Private]]\n\n![[OptOut]]');
    const end = item('end', 'End', 'notes/nested/End.md', '# Next Chapter\n\nSample body ^example');
    const hidden = item('hidden', 'Private', 'notes/Private.md', 'HIDDEN_SENTINEL ![](../media/photo.png)');
    const optOut = item('opted-out', 'OptOut', 'notes/OptOut.md', '\uFEFF---\r\npublish: false\r\n---\r\nPRIVATE_SENTINEL');
    const result = plan([source, end, hidden, optOut], ['source', 'end', 'opted-out']);
    expect(result.noteCount).toBe(2);
    const sourcePage = result.pages.find(page => page.path.startsWith('pages/') && body(page.text).title.startsWith('开始'))!;
    const endPage = result.pages.find(page => page.path.startsWith('pages/') && body(page.text).title.startsWith('End'))!;
    expect(body(sourcePage.text).querySelectorAll('main > h1, main > article > h1')).toHaveLength(1);
    expect(body(sourcePage.text).querySelector('h1.page-title')?.id).toBe('heading-0');
    const endHref = endPage.path.slice('pages/'.length);
    const links = [...body(sourcePage.text).querySelectorAll('a[href]')].map(link => link.getAttribute('href'));
    expect(links).toContain(endHref + '#heading-0');
    expect(links).toContain(endHref + '#block-example');
    expect(body(endPage.text).querySelector('#block-example')?.textContent).toBe('Sample body');
    expect(sourcePage.text).toContain('Sample body');
    expect(endPage.text).toContain(sourcePage.path.slice('pages/'.length));
    expect(result.pages.map(page => page.text).join()).not.toMatch(/HIDDEN_SENTINEL|PRIVATE_SENTINEL|notes\/nested/);
    expect(result.warnings.length).toBeGreaterThan(0);
    expect(plan([hidden, end, source], ['end']).pages.map(page => page.path)).toContain(endPage.path);
  });

  it('includes only referenced passive attachments and emits inert HTML with portable relative URLs', () => {
    const source = item('source', 'Pages <script>', 'notes/Page.md',
      '![photograph](../media/photo.png)\n\n[math file](../media/photo.png)\n\n![[clip.mp3]]\n\n![unsafe](../media/active.svg)\n\n![remote](https://example.test/remote.jpg)\n\n[a local secret](file:///private/a)\n\n<script>alert(1)</script>');
    const photo = { ...item('image', 'photo.png', 'media/photo.png', undefined, 'image'), filePath: '/private/vault/media/photo.png' };
    const unused = { ...item('unused', 'unused.png', 'media/unused.png', undefined, 'image'), filePath: '/private/vault/media/unused.png' };
    const active = { ...item('svg', 'active.svg', 'media/active.svg', undefined, 'image'), filePath: '/private/vault/media/active.svg' };
    const audio = { ...item('audio', 'clip.mp3', 'media/clip.mp3', undefined, 'audio'), filePath: '/private/vault/media/clip.mp3' };
    const result = plan([source, photo, unused, active, audio], ['source', 'unused']);
    expect(result.attachments.map(({ itemId }) => itemId).sort()).toEqual(['audio', 'image']);
    const page = result.pages.find(entry => entry.path.startsWith('pages/'))!;
    const parsed = body(page.text);
    const photoAsset = result.attachments.find(asset => asset.itemId === photo.id)!;
    expect(photoAsset.path).toMatch(/^assets\/[a-z0-9-]+\.png$/);
    expect(parsed.querySelector('img')?.getAttribute('src')).toBe('../' + photoAsset.path);
    expect([...parsed.querySelectorAll('a[href]')].map(link => link.getAttribute('href'))).toContain('../' + photoAsset.path);
    expect(parsed.querySelector('audio')?.hasAttribute('controls')).toBe(true);
    expect(parsed.querySelectorAll('script,iframe,object,svg,[srcset],[onload]')).toHaveLength(0);
    expect(page.text).not.toMatch(/private\/vault\/|https:\/\/example.test|media\/photo/);
    expect([...parsed.querySelectorAll('[href],[src]')].map(element => element.getAttribute('href') || element.getAttribute('src')))
      .not.toContain('file:///private/a');
    expect(parsed.querySelector('meta[http-equiv="Content-Security-Policy"]')?.getAttribute('content')).toContain("default-src 'none'");
    expect(parsed.querySelector('link[rel=stylesheet]')?.getAttribute('href')).toBe('../styles.css');
  });

  it('limits publication to Markdown notes and articles and honors the publish flag', () => {
    for (const path of ['math.tex', 'draft.txt', 'board.canvas', 'data.base']) {
      expect(isWebsiteNote(item(path, path, path, '# A title'))).toBe(false);
    }
    expect(isWebsiteNote(item('article', 'Article', '', '# Article', 'webpage'))).toBe(true);
    expect(isWebsiteNote(item('unstated', 'Draft', '', '---\npublish: true\n---\n# A title'))).toBe(true);
    expect(isWebsiteNote(item('opt', 'Draft', '', '---\npublish: false\n---\n# A title'))).toBe(false);
  });

  it('links safe external citations without exporting remote media or URL credentials', () => {
    const source = item('article', 'Article', 'article.md', [
      '[Source](https://example.test/source?chapter=1#intro)',
      '[Bad](https://person:PASS@example.test/)',
      '![Remote image](https://example.test/image.png)',
    ].join('\n\n'), 'webpage');
    const result = plan([source], [source.id]);
    const page = body(result.pages.find(entry => entry.path.startsWith('pages/'))!.text);
    const external = [...page.querySelectorAll('a')].find(link => link.textContent === 'Source');
    expect(external?.getAttribute('href')).toBe('https://example.test/source?chapter=1#intro');
    expect(external?.rel).toContain('noreferrer');
    expect(page.querySelector('img')).toBeNull();
    expect(page.documentElement.outerHTML).not.toMatch(/PASS|image\.png/);
  });

  it('uses the app math renderer without exposing active source markup', () => {
    const source = item('science', 'Science', 'science.md',
      '# Formula\n\nBefore $\\frac{1}{2}$ after.\n\n$$\n\\begin{pmatrix}1 & 2 \\\\ 3 & 4\\end{pmatrix}\n$$');
    const result = plan([source], [source.id]);
    const page = body(result.pages.find(entry => entry.path.startsWith('pages/'))!.text);
    expect(page.querySelector('.math-inline-wrapper .math-frac-num')?.textContent).toBe('1');
    expect(page.querySelector('.math-block-wrapper .math-matrix-cell')?.textContent).toBe('1');
    expect(page.querySelectorAll('[style], script')).toHaveLength(0);
  });

  it('copies referenced PDFs once and offers downloads without embedding a viewer', () => {
    const source = item('note', 'Note', 'note.md',
      '[Reading](docs/paper.pdf) and [[docs/paper.pdf|Paper]]\n\n![[docs/paper.pdf]]');
    const pdf = { ...item('pdf', 'paper.pdf', 'docs/paper.pdf', undefined, 'document'), filePath: '/private/docs/paper.pdf' };
    const result = plan([source, pdf], [source.id]);
    expect(result.attachments).toHaveLength(1);
    expect(result.attachments[0]?.path).toMatch(/^assets\/file-[a-f0-9]{32}\.pdf$/);
    const page = body(result.pages.find(entry => entry.path.startsWith('pages/'))!.text);
    const downloads = [...page.querySelectorAll('a[download]')];
    expect(downloads.map(link => link.getAttribute('href'))).toEqual(Array(3).fill('../' + result.attachments[0]!.path));
    expect(page.querySelector('iframe,object,embed')).toBeNull();
  });

  it('preserves portable note and attachment addresses across independent vault indexes', () => {
    const makeSource = (device: string, titlePath: string, content: string) => [
      item(`${device}-note`, '阅读说明', titlePath, content),
      { ...item(`${device}-asset`, '图.png', '图片/图.png', undefined, 'image'),
        filePath: `/${device}/vault/图片/图.png` },
    ];
    const first = makeSource('device-a', '资料/Résumé.md', '# 阅读说明\n\n![](../图片/图.png)');
    const second = makeSource('device-b', '资料/Résumé.md'.normalize('NFD'), '# 阅读说明\n\n补充内容\n\n![](../图片/图.png)');
    const generated = (items: KnowledgeItem[]) => planWebsitePublication({
      title: '共用资料', items, folders: [], selectedIds: new Set([items[0]!.id]), routeMode: 'portable',
    });
    const before = generated(first);
    const after = generated(second);
    expect(before.pages.map(({ path }) => path)).toEqual(after.pages.map(({ path }) => path));
    expect(before.attachments.map(({ path }) => path)).toEqual(after.attachments.map(({ path }) => path));
    expect(after.pages.map(({ text }) => text).join('')).toContain('补充内容');
    expect(after.pages.map(({ text }) => text).join('')).not.toContain('device-b');
  });
});
