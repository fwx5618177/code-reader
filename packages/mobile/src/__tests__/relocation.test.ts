import { expect, it, vi } from 'vitest';
import { applyRelocation, planRelocation, type RelocationJob, type RelocationIO } from '../organize/relocation';
import { directoryPath, relocatedPath, relocatedDirectoryPath, pathAfterRelocation } from '../vault-paths';
import { VaultLinkIndex } from '../graph/vault-link-index';
import { runVaultOperation } from '../vault-operation';

const address = { folderId: 'notes', path: '写作/原稿.md' };
const target = '归档/原稿.md';
const patch = { path: '索引.md', content: '[[/归档/原稿.md]]', expected: 'link-old' };
const initial: RelocationJob = {
  ...address, target, phase: 'prepared', sourceRevision: 'original', patches: [patch], skipped: [],
};

function io(overrides: Partial<RelocationIO> = {}): RelocationIO {
  return {
    list: vi.fn(async () => ({ files: [{ path: address.path, size: 12, modified: 7 }], folders: [] })),
    read: vi.fn(async () => ({ content: '[[原稿]]', revision: 'link-old' })),
    revision: vi.fn(async () => ({ revision: 'original' })),
    directoryIdentity: vi.fn(async () => ({ identity: 'directory-identity' })),
    write: vi.fn(async () => ({ outcome: 'saved', revision: 'link-new' } as const)),
    relocate: vi.fn(async () => ({ outcome: 'moved' } as const)),
    relocateDirectory: vi.fn(async () => ({ outcome: 'moved' } as const)),
    drafts: vi.fn(async () => []),
    store: vi.fn(async () => undefined),
    clear: vi.fn(async () => undefined),
    ...overrides,
  };
}

it('创建目录和重命名在当前目录内，保留原始扩展名', () => {
  expect(directoryPath('资料', '会议')).toBe('资料/会议');
  expect(directoryPath('资料', '../会议')).toBeUndefined();
  expect(relocatedPath('资料/某篇.MD', { rename: '下一篇.md' })).toBe('资料/下一篇.MD');
  expect(relocatedPath('资料/图.png', { directory: '' })).toBe('图.png');
});

it('只映射目录本身和完整路径下的子项目，拒绝将目录移动进子目录', () => {
  expect(relocatedDirectoryPath('资料/写作', { rename: '已发布' })).toBe('资料/已发布');
  expect(relocatedDirectoryPath('资料/写作', { directory: '归档/旧稿' })).toBe('归档/旧稿/写作');
  expect(relocatedDirectoryPath('资料/写作', { directory: '资料/写作/子集' })).toBeUndefined();
  expect(relocatedDirectoryPath('', { rename: '根目录' })).toBeUndefined();
  expect(pathAfterRelocation('资料/写作/第一章.md', '资料/写作', '归档/已发布', true)).toBe('归档/已发布/第一章.md');
  expect(pathAfterRelocation('资料/写作备份/第一章.md', '资料/写作', '归档/已发布', true)).toBe('资料/写作备份/第一章.md');
});

it('整目录只移动一次，按旧新子文件路径更新内外引用并报告待处理的新路径', async () => {
  const documents = new Map([
    ['草稿/章节/原稿.md', '[配图](../../公共/配图.png)\n[附录](./附录.md)'],
    ['草稿/章节/附录.md', '# 附录'],
    ['草稿备份/章节/原稿.md', '# 一篇不同的稿子'],
    ['公共/配图.png', 'image'],
    ['索引.md', '[[草稿/章节/原稿#条目|查看]]\n[[草稿备份/章节/原稿]]'],
  ]);
  const files = [...documents].map(([path, content]) => ({ path, size: content.length, modified: 1 }));
  const read: RelocationIO['read'] = async ({ path }) => ({ content: documents.get(path)!, revision: path });
  const service = io({ list: async () => ({ files, folders: ['草稿', '草稿/章节', '草稿/空目录', '草稿备份', '归档', '公共'] }), read });
  const links = new VaultLinkIndex('notes', read);
  const plan = await planRelocation({ folderId: 'notes', path: '草稿' }, '归档/草稿', service, links, 'directory');
  expect(plan).toMatchObject({ kind: 'directory', sourceRevision: 'directory-identity' });
  expect(plan.patches).toEqual(expect.arrayContaining([
    { path: '归档/草稿/章节/原稿.md', content: '[配图](../../../%E5%85%AC%E5%85%B1/%E9%85%8D%E5%9B%BE.png)\n[附录](./附录.md)', expected: '草稿/章节/原稿.md' },
    { path: '索引.md', content: '[[/归档/草稿/章节/原稿.md#条目|查看]]\n[[草稿备份/章节/原稿]]', expected: '索引.md' },
  ]));
  const drafts = vi.fn<Parameters<RelocationIO['drafts']>, ReturnType<RelocationIO['drafts']>>()
    .mockResolvedValueOnce([]).mockResolvedValueOnce(['归档/草稿/章节/原稿.md']);
  const waiting = io({ list: service.list, read, drafts });
  expect(await applyRelocation(plan, waiting)).toMatchObject({ moved: true, updated: ['索引.md'], pending: ['归档/草稿/章节/原稿.md'] });
  expect(waiting.relocateDirectory).toHaveBeenCalledWith({ folderId: 'notes', path: '草稿', target: '归档/草稿', expectedIdentity: 'directory-identity' });
  expect(waiting.relocate).not.toHaveBeenCalled();
});

it('恢复空目录移动时核对原目录身份，拒绝改写指向另一个同路径目录', async () => {
  const empty = { ...initial, path: '旧目录', target: '新目录', kind: 'directory' as const, sourceRevision: 'directory-identity', patches: [] };
  const list = async () => ({ files: [], folders: ['新目录'] });
  const verified = io({ list });
  expect(await applyRelocation(empty, verified)).toMatchObject({ moved: true, rebindPaths: true, pending: [] });
  expect(verified.relocateDirectory).not.toHaveBeenCalled();
  const replaced = io({ list, directoryIdentity: async () => ({ identity: 'different' }) });
  await expect(applyRelocation({ ...empty, phase: 'moved', patches: [patch] }, replaced)).rejects.toThrow(/目录.*变化/);
  expect(replaced.write).not.toHaveBeenCalled();
});

it('目录内的旧草稿或目标路径下待恢复的草稿会暂停移动', async () => {
  const list = async () => ({ files: [], folders: ['草稿', '归档'] });
  const links = new VaultLinkIndex('notes', async () => ({ content: '', revision: '' }));
  const service = io({ list, drafts: async () => ['归档/草稿/原稿.md'] });
  await expect(planRelocation({ folderId: 'notes', path: '草稿' }, '归档/草稿', service, links, 'directory')).rejects.toThrow(/草稿/);
  expect(service.store).not.toHaveBeenCalled();
});

it('生成计划前后核对同一个真实目录，拒绝移动期间换入的同路径目录', async () => {
  const directoryIdentity = vi.fn<Parameters<RelocationIO['directoryIdentity']>, ReturnType<RelocationIO['directoryIdentity']>>()
    .mockResolvedValueOnce({ identity: '旧目录的身份' }).mockResolvedValueOnce({ identity: '换入的新目录' });
  const service = io({ directoryIdentity, list: async () => ({ files: [], folders: ['草稿', '归档'] }) });
  const links = new VaultLinkIndex('notes', service.read);
  await expect(planRelocation({ folderId: 'notes', path: '草稿' }, '归档/草稿', service, links, 'directory')).rejects.toThrow(/目录.*变化/);
  expect(service.store).not.toHaveBeenCalled();
});

it('目标目录身份匹配时可恢复已完成的移动，保留原位置后来创建的目录', async () => {
  const service = io({ list: async () => ({ files: [], folders: ['旧目录', '新目录'] }) });
  const job = { ...initial, path: '旧目录', target: '新目录', kind: 'directory' as const, sourceRevision: 'directory-identity' };
  expect(await applyRelocation(job, service)).toMatchObject({ moved: true, rebindPaths: false, updated: ['索引.md'] });
  expect(service.relocateDirectory).not.toHaveBeenCalled();
  expect(service.store).toHaveBeenCalledWith(expect.objectContaining({ phase: 'moved' }));
});

it('目录外未使用的引用定义也随 Markdown 目标移动', async () => {
  const documents = new Map([['草稿/原稿.md', '# 原稿'], ['索引.md', '[稍后使用]: <草稿/原稿.md> "标题"']]);
  const files = [...documents].map(([path, content]) => ({ path, size: content.length, modified: 1 }));
  const read: RelocationIO['read'] = async ({ path }) => ({ content: documents.get(path)!, revision: path });
  const service = io({ list: async () => ({ files, folders: ['草稿', '归档'] }), read });
  const links = new VaultLinkIndex('notes', read);
  const snapshot = await links.update(files, new AbortController().signal);
  expect(snapshot.incoming.get('草稿/原稿.md')).toBeUndefined();
  const job = await planRelocation({ folderId: 'notes', path: '草稿' }, '归档/草稿', service, links, 'directory');
  expect(job.patches).toEqual([{ path: '索引.md', content: '[稍后使用]: <%E5%BD%92%E6%A1%A3/%E8%8D%89%E7%A8%BF/%E5%8E%9F%E7%A8%BF.md> "标题"', expected: '索引.md' }]);
});

it('先持久记录移动成功，再按原修订版本写回引用', async () => {
  const service = io();
  expect(await applyRelocation(initial, service)).toMatchObject({ moved: true, updated: ['索引.md'], pending: [] });
  expect(service.relocate).toHaveBeenCalledWith({ ...address, target, expectedRevision: 'original' });
  expect(service.store).toHaveBeenCalledWith(expect.objectContaining({ phase: 'moved' }));
  expect(vi.mocked(service.store).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(service.write).mock.invocationCallOrder[0]!);
  expect(service.write).toHaveBeenCalledWith({ folderId: 'notes', ...patch });
  expect(service.clear).toHaveBeenCalledWith('notes');
});

it('路径冲突时不改写链接，已移动后的外部编辑或未保存草稿也不被覆盖', async () => {
  const service = io({ relocate: vi.fn(async () => ({ outcome: 'conflict' } as const)) });
  expect(await applyRelocation(initial, service)).toMatchObject({ moved: false });
  expect(service.write).not.toHaveBeenCalled();
  const moved = vi.fn(async () => ({ files: [{ path: target, size: 12, modified: 7 }], folders: [] }));
  const changed = io({ list: moved, read: vi.fn(async () => ({ content: '另外的修改', revision: 'link-external' })) });
  expect(await applyRelocation({ ...initial, phase: 'moved' }, changed)).toMatchObject({ moved: true, pending: ['索引.md'] });
  expect(changed.relocate).not.toHaveBeenCalled();
  expect(changed.write).not.toHaveBeenCalled();
  const drafted = io({ list: moved, drafts: vi.fn(async () => ['索引.md']) });
  expect(await applyRelocation({ ...initial, phase: 'moved' }, drafted)).toMatchObject({ pending: ['索引.md'] });
  expect(drafted.write).not.toHaveBeenCalled();
});

it('崩溃恢复时只对已验证身份的目标更新链接，已更新的引用不会重复保存', async () => {
  const service = io({
    list: vi.fn(async () => ({ files: [{ path: target, size: 12, modified: 7 }], folders: [] })),
    read: vi.fn(async ({ path }) => path === target
      ? { content: '原文', revision: 'original' } : { content: patch.content, revision: 'link-new' }),
  });
  expect(await applyRelocation(initial, service)).toMatchObject({ moved: true, pending: [] });
  expect(service.relocate).not.toHaveBeenCalled();
  expect(service.write).not.toHaveBeenCalled();
  const unknown = io({ list: service.list, revision: vi.fn(async () => ({ revision: 'other-file' })) });
  await expect(applyRelocation(initial, unknown)).rejects.toThrow(/无法确认/);
  expect(unknown.write).not.toHaveBeenCalled();
});

it('重试时发现目标已被换成其他文件，不更新旧链接；合法的自身链接改写仍可恢复', async () => {
  const list = vi.fn(async () => ({ files: [{ path: target, size: 12, modified: 7 }], folders: [] }));
  const revision = vi.fn(async () => ({ revision: 'after-move' }));
  const moved = { ...initial, phase: 'moved' } as const;
  const replaced = io({ list, revision });
  await expect(applyRelocation(moved, replaced)).rejects.toThrow(/目标位置的文件内容已变化/);
  expect(replaced.write).not.toHaveBeenCalled();

  const self = { path: target, content: '改写过的相对链接', expected: 'original' };
  const recovered = io({ list, revision, read: vi.fn(async ({ path }) => path === target
    ? { content: self.content, revision: 'after-move' } : { content: '[[原稿]]', revision: 'link-old' }) });
  expect(await applyRelocation({ ...moved, patches: [self, patch] }, recovered)).toMatchObject({ updated: ['索引.md'], pending: [] });
});

it('改名遮住已有 YAML 别名时保留此前已解析的链接目标', async () => {
  const documents = new Map([
    ['目录/原稿.md', '正文'],
    ['目录/前文.md', '---\naliases: [新标题]\n---\n前一个条目'],
    ['目录/首页.md', '[[新标题|此前的链接]]'],
  ]);
  const files = [...documents].map(([path, text]) => ({ path, size: text.length, modified: 1 }));
  const read: RelocationIO['read'] = async ({ path }) => ({ content: documents.get(path)!, revision: path });
  const service = io({ list: async () => ({ files, folders: ['目录'] }), read });
  const links = new VaultLinkIndex('notes', read);
  const job = await planRelocation({ folderId: 'notes', path: '目录/原稿.md' }, '目录/新标题.md', service, links);
  expect(job.patches).toEqual([{ path: '目录/首页.md', content: '[[/目录/前文.md|此前的链接]]', expected: '目录/首页.md' }]);
});

it('按知识库串行执行同步和整理，失败的操作会释放队列', async () => {
  const state: string[] = [];
  let finish!: () => void;
  const ongoing = new Promise<void>((resolve) => { finish = resolve; });
  const one = runVaultOperation('A', async () => { state.push('同步'); await ongoing; throw new Error('断开连接'); });
  const two = runVaultOperation('A', async () => { state.push('整理'); });
  await runVaultOperation('B', async () => { state.push('其他知识库'); });
  expect(state).toEqual(['同步', '其他知识库']);
  finish();
  await expect(one).rejects.toThrow('断开连接');
  await two;
  expect(state).toEqual(['同步', '其他知识库', '整理']);
});
