export interface CommunityDirectoryEntry {
  id: string;
  name: string;
  version: string;
  description?: string;
  author?: string;
  permissions: readonly string[];
  source: string;
  license: string;
  download: string;
  readme: string;
  licenseFile: string;
}

export const communityDirectoryName = 'Code Reader 社区插件';

const entities: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

function text(value: string): string {
  return value.replace(/[&<>"']/g, (symbol) => entities[symbol]);
}

function localLink(path: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9._/-]*$/u.test(path) ||
      path.split('/').some((part) => !part || part === '.' || part === '..')) {
    throw new Error('社区目录文件路径无效');
  }
  return text(path);
}

function sourceLink(source: string): string {
  const url = new URL(source);
  if (url.protocol !== 'https:' || url.username || url.password || !url.hostname) throw new Error('社区插件源码链接无效');
  return text(url.href);
}

function card(entry: CommunityDirectoryEntry): string {
  return `<li>
    <article>
      <header class="plugin-head">
        <div><h2>${text(entry.name)}</h2><p class="identifier">${text(entry.id)}</p></div>
        <span class="version">v${text(entry.version)}</span>
      </header>
      ${entry.description ? `<p class="description">${text(entry.description)}</p>` : ''}
      <dl class="metadata">
        ${entry.author ? `<dt>作者</dt><dd>${text(entry.author)}</dd>` : ''}
        <dt>权限</dt><dd>${entry.permissions.length ? entry.permissions.map((permission) => `<code>${text(permission)}</code>`).join(' ') : '无'}</dd>
      </dl>
      <footer class="links">
        <a href="${localLink(entry.download)}" download>下载插件包</a>
        <a href="${sourceLink(entry.source)}" rel="noreferrer">查看源码</a>
        <a href="${localLink(entry.readme)}">使用说明</a>
        <a href="${localLink(entry.licenseFile)}">许可证 · ${text(entry.license)}</a>
      </footer>
    </article>
  </li>`;
}

export function renderCommunityDirectory(entries: readonly CommunityDirectoryEntry[]): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="referrer" content="no-referrer">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'self' file:; base-uri 'none'; form-action 'none'; object-src 'none'">
  <title>${communityDirectoryName}</title>
  <link rel="stylesheet" href="directory.css">
</head>
<body>
  <main>
    <header class="directory-head">
      <div>
        <h1>${communityDirectoryName}</h1>
        <p>将市场索引的网址添加到 Code Reader 的插件市场，即可浏览和安装。</p>
      </div>
      <a class="registry" href="registry.json">打开市场索引</a>
    </header>
    ${entries.length > 0
      ? `<ul class="directory" aria-label="已收录插件">${entries.map(card).join('\n')}</ul>`
      : '<p class="empty">暂无已收录的插件。</p>'}
  </main>
</body>
</html>
`;
}

export const communityDirectoryCss = `
:root {
  color-scheme: light dark;
  --canvas: #f3f5f2;
  --panel: #fff;
  --line: #ccd6d0;
  --ink: #162822;
  --dim: #4f6258;
  --accent: #075e50;
  --accent-ink: #fff;
  --well: #eaf2ed;
  color: var(--ink);
  background: var(--canvas);
  font: 100%/1.55 system-ui, sans-serif;
}

@media (prefers-color-scheme: dark) {
  :root {
    --canvas: #121b18;
    --panel: #1a2822;
    --line: #3b5045;
    --ink: #eef8f0;
    --dim: #b5cbbd;
    --accent: #a1dfc6;
    --accent-ink: #15332a;
    --well: #293b32;
  }
}

* { box-sizing: border-box; }
body { margin: 0; }
a { color: var(--accent); text-underline-offset: .2em; }
a:focus-visible { outline: 2px solid var(--accent); outline-offset: 4px; }
main { max-width: 76rem; margin: auto; padding: clamp(1.25rem, 5vw, 4rem); }
.directory-head { display: flex; flex-wrap: wrap; align-items: end; justify-content: space-between; gap: 1.25rem; }
h1 { margin: 0; font-size: clamp(1.85rem, 4vw, 3rem); line-height: 1.17; }
.directory-head p { margin: .7rem 0 0; color: var(--dim); }
.registry { display: inline-block; padding: .55rem .9rem; border-radius: .45rem; background: var(--accent); color: var(--accent-ink); font-weight: 600; text-decoration: none; }
.registry:hover { text-decoration: underline; }
.directory { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 24rem), 1fr)); gap: 1rem; padding: 0; margin: 1.75rem 0 0; list-style: none; }
article, .empty { padding: 1.25rem; border: 1px solid var(--line); border-radius: .8rem; background: var(--panel); overflow-wrap: anywhere; }
article { display: flex; flex-direction: column; height: 100%; }
h2 { margin: 0; font-size: 1.3rem; line-height: 1.3; }
.plugin-head { display: flex; justify-content: space-between; align-items: start; gap: .75rem; }
.identifier { color: var(--dim); margin: .2rem 0 0; font-size: .875rem; }
.version { border-radius: .4rem; background: var(--well); padding: .15rem .45rem; font-size: .875rem; }
.description { margin: .8rem 0 0; }
.metadata { display: grid; grid-template-columns: auto 1fr; gap: .45rem 1rem; margin: 1rem 0; }
.metadata dt { color: var(--dim); }
.metadata dd { margin: 0; }
code { display: inline-block; margin-right: .2rem; padding: 0 .3rem; border-radius: .25rem; background: var(--well); }
.links { display: flex; flex-wrap: wrap; gap: .45rem 1rem; padding-top: .85rem; margin-top: auto; border-top: 1px solid var(--line); }
.empty { margin-top: 1.75rem; color: var(--dim); }
`;
