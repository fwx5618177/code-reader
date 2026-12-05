import { describe, expect, it } from 'vitest';
import { renderCommunityDirectory, type CommunityDirectoryEntry } from '../../../../scripts/community-directory-page';

const plugin: CommunityDirectoryEntry = {
  id: 'reading-log',
  name: '阅读记录',
  version: '1.4.2',
  description: '在笔记中补写阅读进度。',
  author: 'Example Reader',
  permissions: ['editor:write', 'storage'],
  source: 'https://example.com/reading-log/src?at=v1.4.2&view=code',
  license: 'MIT',
  download: 'packages/reading-log-1.4.2.zip',
  readme: 'docs/reading-log/1.4.2/README.txt',
  licenseFile: 'docs/reading-log/1.4.2/LICENSE.txt',
};

const page = (entries: readonly CommunityDirectoryEntry[]) =>
  new DOMParser().parseFromString(renderCommunityDirectory(entries), 'text/html');

describe('社区插件目录网页', () => {
  it('展示安装入口及审核版本的来源、许可证、说明和权限', () => {
    const document = page([plugin]);
    expect(document.querySelector('h1')?.textContent).toBe('Code Reader 社区插件');
    expect(document.querySelector('a[href="registry.json"]')?.textContent).toBe('打开市场索引');
    const card = document.querySelector('article');
    expect(card?.querySelector('h2')?.textContent).toBe(plugin.name);
    expect(card?.textContent).toContain('editor:write');
    expect(card?.textContent).toContain(plugin.author);
    expect(card?.querySelector('a[href^="https:"]')?.getAttribute('href')).toBe(plugin.source);
    expect(card?.querySelector(`a[href="${plugin.readme}"]`)?.textContent).toBe('使用说明');
    expect(card?.querySelector(`a[href="${plugin.licenseFile}"]`)?.textContent).toContain('许可证');
    expect(card?.querySelector(`a[href="${plugin.download}"]`)?.hasAttribute('download')).toBe(true);
  });

  it('按文本显示外部作者内容并拒绝不合规的链接', () => {
    const name = '<img src=x onerror="window.unwanted=true">';
    const document = page([{ ...plugin, name, description: '<script>bad</script>', author: 'Alpha & Beta' }]);
    expect(document.querySelector('article h2')?.textContent).toBe(name);
    expect(document.querySelector('article')?.textContent).toContain('Alpha & Beta');
    expect(document.querySelector('article')?.textContent).toContain('<script>bad</script>');
    expect(document.querySelector('img, script')).toBeNull();
    expect(() => page([{ ...plugin, source: 'javascript:alert(1)' }])).toThrow();
    expect(() => page([{ ...plugin, readme: 'docs/../other.txt' }])).toThrow();
  });

  it('目录尚未收录插件时保留市场地址', () => {
    const document = page([]);
    expect(document.querySelector('article')).toBeNull();
    expect(document.body.textContent).toContain('暂无已收录的插件');
    expect(document.querySelector('a[href="registry.json"]')).toBeTruthy();
  });
});
