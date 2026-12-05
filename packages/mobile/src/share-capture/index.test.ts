import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { parseVaultMarkdown, previewMarkdown, visitMarkdown } from '../markdown';
import { clearSharePlan, importShareCapture, loadSharePlan, shareCaptureTitle, type ShareCapture, type ShareCaptureIO } from './index';

const id = '12345678-1234-4567-89ab-123456789abc';
const otherId = '55aaaaaa-1234-4567-89ab-123456789abc';
const createdAt = Date.parse('2026-12-05T08:15:00.000Z');
const destination = { folderId: 'root-id', folderName: '我的知识库', directory: '收集/网页' };
const capture: ShareCapture = {
  id,
  createdAt,
  title: '捕获\n![外链](https://evil.test/)',
  text: '第一行\r\n```query\nforged\n```\n[危险](https://evil.test) <script>script</script> [[秘密]]',
  url: 'https://example.test/posts/a(b)?t=1#章节',
  files: [
    { id: '第一份', name: '../谈话 (1)#.PDF', size: 7 },
    { id: '第二份', name: 'C:\\other\\谈话 (1)#.pdf', size: 5 },
    { id: '第三份', name: '原始文件%(扩展).unknown', size: 8 },
  ],
};

function fixture() {
  const metadata = new Map<string, string>();
  const events: string[] = [];
  const storage = {
    getItem: (key: string) => metadata.get(key) ?? null,
    setItem(key: string, value: string) { metadata.set(key, value); events.push('journal'); },
    removeItem(key: string) { metadata.delete(key); events.push('clear'); },
  };
  const directories = new Map<string, string>([[destination.directory, 'identity-selected']]);
  const notes = new Map<string, { content: string; revision: string }>();
  const files = new Map<string, string>();
  const inbox = new Set([id, otherId]);
  let failsFile = '';
  let failsRemove = false;
  const io: ShareCaptureIO = {
    async shareList() { return { items: [capture].filter((item) => inbox.has(item.id)) }; },
    async list() { return { files: [...notes.keys()].map((path) => ({ path, size: 1, modified: 1 })), folders: [...directories.keys()] }; },
    async directoryIdentity({ path }) {
      const identity = directories.get(path);
      if (!identity) throw new Error('文件夹不存在');
      return { identity };
    },
    async createDirectory({ path }) {
      events.push('mkdir');
      if (!directories.has(path)) directories.set(path, 'identity-attachments');
    },
    async read({ path }) {
      const current = notes.get(path);
      if (!current) throw new Error('笔记不存在');
      return current;
    },
    async write({ path, content, expected }) {
      events.push('note');
      const current = notes.get(path);
      if (expected !== (current?.revision ?? null)) return { outcome: 'conflict', current: current ?? null };
      notes.set(path, { content, revision: 'revision' });
      return { outcome: 'saved', revision: 'revision' };
    },
    async shareCopyFile({ id, fileId, path }) {
      expect(inbox.has(id)).toBe(true);
      events.push(`copy:${fileId}`);
      if (fileId === failsFile) throw new Error('文件提供方写入失败');
      if (files.has(path) && files.get(path) !== fileId) throw new Error('附件文件名冲突');
      files.set(path, fileId);
    },
    async shareRemove({ id }) {
      events.push('remove');
      if (failsRemove) throw new Error('收件箱移除失败');
      inbox.delete(id);
    },
  };
  return {
    storage, metadata, io, directories, notes, files, inbox, events,
    failCopy(fileId: string) { failsFile = fileId; },
    failRemove(value: boolean) { failsRemove = value; },
  };
}

describe('移动分享导入', () => {
  const clip: ShareCapture = { id, createdAt, title: '网页摘录', url: 'https://example.test/read', text: '## 来源原文\r\n\r\n**保留**',
    origin: 'web-clipper', clipMode: 'selection', files: [] };
  const day = '2026-12-05';
  const diary = '日记 2026-12-05.md';

  it('为模板建议绑定规范化收据，尚未清理的普通新笔记不接收改变后的建议', async () => {
    const f = fixture();
    const suggested: ShareCapture = { ...clip, clipDestination: { kind: 'new', directory: 'Cafe\u0301' } };
    const wire = { version: 1, id, title: clip.title, url: clip.url, mode: clip.clipMode, markdown: clip.text,
      capturedAt: createdAt, destination: { kind: 'new', directory: 'Cafe\u0301' } };
    const hash = (value: object) => createHash('sha256').update(JSON.stringify(value), 'utf8').digest('hex');
    f.failRemove(true);
    await expect(importShareCapture(suggested, destination, f.io, f.storage)).rejects.toThrow('移除失败');
    expect(loadSharePlan(id, f.storage)?.clipReceipt).toBe(hash(wire));
    f.failRemove(false);
    await expect(importShareCapture({ ...clip, clipDestination: { kind: 'new', directory: 'Café' } }, destination, f.io, f.storage))
      .rejects.toThrow('剪藏内容已变化');
    await expect(importShareCapture(clip, destination, f.io, f.storage)).rejects.toThrow('剪藏内容已变化');
    expect(f.inbox.has(id)).toBe(true);
    await expect(importShareCapture({ ...suggested, clipDestination: { directory: 'Cafe\u0301', kind: 'new' } }, destination, f.io, f.storage))
      .resolves.toMatchObject({ revision: 'revision' });
    expect(f.notes.size).toBe(1);

    const legacy = fixture();
    const path = '现有.md';
    legacy.notes.set(path, { content: '原件', revision: 'start' });
    legacy.failRemove(true);
    await expect(importShareCapture(clip, { ...destination, clipDestination: { kind: 'note', path, placement: 'bottom' } }, legacy.io, legacy.storage))
      .rejects.toThrow('移除失败');
    const { destination: _unused, ...legacyWire } = wire;
    expect(loadSharePlan(id, legacy.storage)?.webClip?.receipt).toBe(hash(legacyWire));
  });

  it('网页剪藏插入已有笔记并固定位置，收件箱清理失败后重试不重复', async () => {
    const f = fixture();
    const path = `${destination.directory}/已有.md`;
    const original = '\uFEFF---\r\ntags: [研究]\r\n---\r\n\r\n# 已有笔记\r\n';
    f.notes.set(path, { content: original, revision: 'original' });
    f.failRemove(true);
    await expect(importShareCapture(clip, { ...destination, clipDestination: { kind: 'note', path, placement: 'top' } }, f.io, f.storage))
      .rejects.toThrow('移除失败');
    const written = f.notes.get(path)!.content;
    expect(written).toContain('tags: [研究]');
    expect(written.indexOf('网页摘录')).toBeLessThan(written.indexOf('# 已有笔记'));
    expect(written).toContain('https://example.test/read');
    expect([...f.metadata.values()][0]).not.toMatch(/来源原文|example\.test/);
    expect(loadSharePlan(id, f.storage)).toMatchObject({ path, webClip: { kind: 'note', placement: 'top', receipt: expect.stringMatching(/^[0-9a-f]{64}$/u) } });
    f.failRemove(false);
    f.notes.set(path, { content: written + '\r\n外部补充', revision: 'external' });
    await expect(importShareCapture({ ...clip, text: '改变的剪藏' }, destination, f.io, f.storage)).rejects.toThrow('剪藏内容已变化');
    await expect(importShareCapture(clip, { ...destination, clipDestination: { kind: 'diary', day, placement: 'bottom' } }, f.io, f.storage))
      .resolves.toMatchObject({ path, revision: 'external' });
    expect(f.events.filter((event) => event === 'note')).toHaveLength(1);
    expect(f.notes.get(path)?.content).toBe(written + '\r\n外部补充');
    expect(f.inbox.has(id)).toBe(false);
  });

  it('复用已移动的同日日记，遇到多个同名文件保留剪藏且不写入', async () => {
    const f = fixture();
    const path = `${destination.directory}/${diary}`;
    f.notes.set(path, { content: '# 旧日记\n', revision: 'existing' });
    const target = { ...destination, clipDestination: { kind: 'diary', day, placement: 'bottom' } } as const;
    f.notes.set(diary, { content: '# 同一天重复日记\n', revision: 'other' });
    await expect(importShareCapture(clip, target, f.io, f.storage)).rejects.toThrow('多篇');
    expect(f.events).toEqual([]);
    expect(f.inbox.has(id)).toBe(true);
    f.notes.delete(diary);
    await expect(importShareCapture(clip, target, f.io, f.storage)).resolves.toMatchObject({ path });
    expect(f.notes.get(path)?.content).toMatch(/^# 旧日记\n[\s\S]*网页摘录/u);
    expect(f.notes.has(diary)).toBe(false);
  });

  it('新日记用独占创建，遇到外部创建保护内容并在重试时保持原日期与路径', async () => {
    const f = fixture();
    const target = { ...destination, clipDestination: { kind: 'diary', day, placement: 'bottom' } } as const;
    const racing: ShareCaptureIO = { ...f.io, async write(input) {
      expect(input.expected).toBeNull();
      expect(input.path).toBe(diary);
      expect(input.content).toContain('tags: [日记]');
      expect(input.content).toContain('# 2026年12月5日星期六');
      f.notes.set(diary, { content: '# 刚创建的日记\n用户数据', revision: 'external' });
      return f.io.write(input);
    } };
    await expect(importShareCapture(clip, target, racing, f.storage)).rejects.toThrow('今日日记已变化');
    expect(f.notes.get(diary)?.content).toContain('用户数据');
    expect(f.inbox.has(id)).toBe(true);
    expect(loadSharePlan(id, f.storage)).toMatchObject({ path: diary, webClip: { kind: 'diary', day, placement: 'bottom' } });
    await expect(importShareCapture(clip, { ...target, clipDestination: { kind: 'diary', day: '2026-12-06', placement: 'top' } }, f.io, f.storage))
      .resolves.toMatchObject({ path: diary });
    expect(f.notes.get(diary)?.content).toMatch(/用户数据[\s\S]*网页摘录/u);
    expect(f.notes.size).toBe(1);
  });

  it('配置的日记剪藏先固定路径，目录创建失败后仍使用原目录和模板重试', async () => {
    const f = fixture();
    f.notes.set('旧模板.md', { content: '---\n来源: 模板\n---\n\n# {{date}}\n', revision: 'template' });
    const target = {
      ...destination,
      clipDestination: { kind: 'diary', day, placement: 'bottom' },
      dailySettings: { directory: '随记', format: 'YYYY/MM/YYYY-MM-DD', template: '旧模板.md', previous: [] },
    } as const;
    const first = { ...f.io, async createDirectory({ path }: { path: string }) {
      if (path === '随记/2026') throw new Error('暂时无法创建年目录');
      await f.io.createDirectory({ folderId: destination.folderId, path });
    } };
    const path = '随记/2026/12/2026-12-05.md';
    await expect(importShareCapture(clip, target, first, f.storage)).rejects.toThrow('暂时无法创建年目录');
    expect(loadSharePlan(id, f.storage)).toMatchObject({ path });
    expect(f.inbox.has(id)).toBe(true);
    await expect(importShareCapture(clip, { ...target,
      dailySettings: { directory: '另一处', format: 'YYYY-MM-DD', template: '', previous: [] },
    }, f.io, f.storage)).resolves.toMatchObject({ path });
    expect(f.notes.get(path)?.content).toContain('来源: 模板');
    expect(f.notes.get(path)?.content).toContain('日记');
    expect(f.notes.get(path)?.content).toContain('# 2026-12-05');
    expect(f.notes.get(path)?.content).toContain('网页摘录');
    expect(f.notes.has('另一处/2026-12-05.md')).toBe(false);
  });

  it('读取旧版日记计划时沿用已保存的日记，收件箱清理不重复写入', async () => {
    const f = fixture();
    const target = { ...destination, clipDestination: { kind: 'diary', day, placement: 'bottom' } } as const;
    f.failRemove(true);
    await expect(importShareCapture(clip, target, f.io, f.storage)).rejects.toThrow('移除失败');
    const [key, value] = [...f.metadata.entries()][0]!;
    const old = JSON.parse(value);
    delete old.plan.webClip.settings;
    delete old.plan.webClip.time;
    f.metadata.set(key, JSON.stringify(old));
    f.failRemove(false);
    await expect(importShareCapture(clip, { ...target,
      dailySettings: { directory: '新位置', format: 'YYYY-MM-DD', template: '', previous: [] },
    }, f.io, f.storage)).resolves.toMatchObject({ path: diary });
    expect(f.events.filter((event) => event === 'note')).toHaveLength(1);
  });

  it('旧位置只有本机草稿也保留原计划和剪藏，避免在新位置另写同日日记', async () => {
    const f = fixture();
    const path = `${destination.directory}/${diary}`;
    const target = { ...destination, clipDestination: { kind: 'diary', day, placement: 'bottom' },
      dailySettings: { directory: '新位置', format: 'YYYY-MM-DD', template: '', previous: [] },
    } as const;
    await expect(importShareCapture(clip, target, f.io, f.storage, {
      dailyDraftPaths: async () => [path],
      beforeNoteWrite: async ({ path: targetPath }) => {
        expect(targetPath).toBe(path);
        throw new Error('本机草稿仍在编辑');
      },
    })).rejects.toThrow('本机草稿仍在编辑');
    expect(f.notes.size).toBe(0);
    expect(f.inbox.has(id)).toBe(true);
    expect(loadSharePlan(id, f.storage)?.path).toBe(path);
  });

  it('链接剪藏保留经验证的来源和剪藏方式，不生成空正文', async () => {
    const f = fixture();
    const result = await importShareCapture({ id, title: '剪藏标题', createdAt, url: 'https://example.test/a?q=x&b=y',
      origin: 'web-clipper', clipMode: 'link', files: [] }, destination, f.io, f.storage);
    expect(result.content).toContain('剪藏方式：网页链接');
    expect(result.content).not.toContain('## 剪藏内容');
    expect(previewMarkdown(result.content)).toContain('href="https://example.test/a?q=x&amp;b=y"');
    expect(f.events).toEqual(['journal', 'note', 'remove', 'clear']);
  });

  it('保留链接剪藏模板的 Markdown 和可独立打开的原始网址', async () => {
    const f = fixture();
    const markdown = '## 参考材料\r\n\r\n- 作者 **林青**\r\n';
    const result = await importShareCapture({ id, title: '剪藏模板', createdAt, url: 'https://example.test/read', text: markdown,
      origin: 'web-clipper', clipMode: 'link', files: [] }, destination, f.io, f.storage);
    expect(result.content).toContain(markdown);
    expect(previewMarkdown(result.content)).toContain('href="https://example.test/read"');
    expect(previewMarkdown(result.content)).toContain('<strong>林青</strong>');
    expect(f.events).toEqual(['journal', 'note', 'remove', 'clear']);
  });

  it('无效的剪藏数据在生成导入计划之前拒绝写入', async () => {
    const f = fixture();
    const invalid: ShareCapture = { id, createdAt, title: '网页', url: 'https://me:password@example.test',
      origin: 'web-clipper', clipMode: 'selection', text: '**原始内容**', files: [] };
    await expect(importShareCapture(invalid, destination, f.io, f.storage)).rejects.toThrow('网页剪藏内容无效');
    await expect(importShareCapture({ ...invalid, url: 'https://example.test', text: '' },
      destination, f.io, f.storage)).rejects.toThrow('网页剪藏内容无效');
    await expect(importShareCapture({ ...invalid, url: 'https://example.test', textTruncated: true },
      destination, f.io, f.storage)).rejects.toThrow('网页剪藏内容无效');
    expect(f.events).toEqual([]);
  });

  it('录音导入先复制原件，再生成可在笔记中播放的音频引用', async () => {
    const f = fixture();
    const recording: ShareCapture = {
      id, createdAt, origin: 'recording', durationMs: 65_000, title: '实地记录',
      files: [{ id: 'audio', name: '现场.m4a', size: 1088, mimeType: 'audio/mp4' }],
    };
    const result = await importShareCapture(recording, destination, f.io, f.storage);
    expect(result.content).toContain('录音时长 01:05');
    expect(result.content).not.toContain('分享时间');
    expect(previewMarkdown(result.content)).toContain('data-vault-media="./');
    expect(previewMarkdown(result.content)).toContain('.m4a"');
    expect(f.events.indexOf('copy:audio')).toBeLessThan(f.events.indexOf('note'));
    expect(f.events.slice(-3)).toEqual(['note', 'remove', 'clear']);
    expect([...f.files.values()]).toEqual(['audio']);
  });

  it('录音原件不完整时不写入笔记，也不删除收件箱', async () => {
    const f = fixture();
    await expect(importShareCapture({
      id, createdAt, origin: 'recording', files: [{ id: 'audio', name: 'broken.m4a', size: 0 }],
    }, destination, f.io, f.storage)).rejects.toThrow('录音原件');
    expect(f.events).toEqual([]);
    expect(f.inbox.has(id)).toBe(true);
  });

  it('录音追加到已有笔记时保留原始正文和换行，收件箱清理失败后重试也只追加一次', async () => {
    const f = fixture();
    const path = `${destination.directory}/采访.md`;
    const original = '\uFEFF# 采访\r\n\r\n保留原文\r\n';
    f.notes.set(path, { content: original, revision: 'first' });
    f.failRemove(true);
    const recording: ShareCapture = {
      id, createdAt, origin: 'recording', title: '采访原声',
      files: [{ id: 'audio', name: '录音.m4a', size: 128, mimeType: 'audio/mp4' }],
    };
    await expect(importShareCapture(recording, { ...destination, appendTo: path }, f.io, f.storage)).rejects.toThrow('移除失败');
    const saved = f.notes.get(path)!;
    expect(saved.content.startsWith(original)).toBe(true);
    expect(saved.content.replace(/\r\n/g, '')).not.toContain('\n');
    expect(saved.content.match(/!\[录音\]/g)).toHaveLength(1);
    expect(f.notes.size).toBe(1);
    f.notes.set(path, { content: saved.content + '其他人补充的内容\r\n', revision: 'external' });
    f.failRemove(false);
    await expect(importShareCapture(recording, { folderId: destination.folderId }, f.io, f.storage)).resolves.toMatchObject({
      path, revision: 'external',
    });
    expect(f.notes.get(path)?.content.match(/!\[录音\]/g)).toHaveLength(1);
    expect(f.notes.get(path)?.content).toContain('其他人补充的内容');
    expect(f.inbox.has(id)).toBe(false);
  });

  it('追加期间有外部写入时拒绝覆盖，保留原件供重试', async () => {
    const f = fixture();
    const path = `${destination.directory}/已有.md`;
    f.notes.set(path, { content: '初始内容', revision: 'first' });
    const audio: ShareCapture = {
      id, createdAt, origin: 'recording', files: [{ id: 'audio', name: '录音.m4a', size: 128 }],
    };
    const conflicting: ShareCaptureIO = {
      ...f.io,
      async write(input) {
        expect(input.expected).toBe('first');
        f.notes.set(path, { content: '外部保存的内容', revision: 'external' });
        return f.io.write(input);
      },
    };
    await expect(importShareCapture(audio, { ...destination, appendTo: path }, conflicting, f.storage)).rejects.toThrow('笔记已变化');
    expect(f.notes.get(path)?.content).toBe('外部保存的内容');
    expect(f.inbox.has(id)).toBe(true);
    await expect(importShareCapture(audio, destination, f.io, f.storage)).resolves.toMatchObject({ path });
    expect(f.notes.get(path)?.content).toContain('外部保存的内容');
  });

  it('先保存不含正文的计划，按用户目标原样复制附件，最后生成可读的 Markdown', async () => {
    const f = fixture();
    const result = await importShareCapture(capture, { ...destination, title: '我的页面' }, f.io, f.storage);

    expect(result.path).toBe(`收集/网页/我的页面 - ${id}.md`);
    expect(result.revision).toBe('revision');
    expect(result.content).toContain('# 我的页面');
    expect(result.content).toContain('2026-12-05T08:15:00.000Z');
    expect(result.content).toContain('第一行');
    const links: string[] = [];
    visitMarkdown(parseVaultMarkdown(result.content).document, () => {}, (node) => {
      expect(node.name).not.toBe('wiki_link');
      expect(node.type).not.toBe('image');
      if (node.type === 'link' && 'url' in node && node.url) links.push(node.url);
    });
    expect(links[0]).toBe(new URL(capture.url!).href);
    expect(links.slice(1).map(decodeURIComponent)).toEqual([
      `./分享附件-${id}/谈话 (1)#.PDF`,
      `./分享附件-${id}/谈话 (1)# (2).pdf`,
      `./分享附件-${id}/原始文件%(扩展).unknown`,
    ]);
    expect([...f.files.values()]).toEqual(['第一份', '第二份', '第三份']);
    expect(f.events[0]).toBe('journal');
    expect(f.events.slice(-3)).toEqual(['note', 'remove', 'clear']);
    expect(f.inbox.has(id)).toBe(false);
    expect(loadSharePlan(id, f.storage)).toBeUndefined();
  });

  it('中途失败不删除收件箱，锁定原库和目标，重复导入不会产生重复文件', async () => {
    const f = fixture();
    f.failCopy('第二份');
    await expect(importShareCapture(capture, { ...destination, title: '初次名称' }, f.io, f.storage)).rejects.toThrow('写入失败');
    expect(f.notes.size).toBe(0);
    expect(f.files.size).toBe(1);
    expect(f.inbox.has(id)).toBe(true);
    expect([...f.metadata.values()].join()).not.toMatch(/第一行|example\.test|evil\.test/);

    const planned = loadSharePlan(id, f.storage);
    expect(planned).toMatchObject({ ...destination, title: '初次名称', path: `收集/网页/初次名称 - ${id}.md` });
    await expect(importShareCapture(capture, { ...destination, folderId: 'other-root' }, f.io, f.storage)).rejects.toThrow('原知识库');

    f.failCopy('');
    const result = await importShareCapture(capture, { folderId: destination.folderId, title: '新名字' }, f.io, f.storage);
    expect(result.path).toBe(planned?.path);
    expect(result.content).toContain('# 初次名称');
    expect(f.files.size).toBe(3);
    expect(f.notes.size).toBe(1);
    expect(f.inbox.has(id)).toBe(false);
  });

  it('写好笔记后移除收件箱失败，再次导入校验相同正文并完成，拒绝覆盖外部编辑', async () => {
    const f = fixture();
    f.failRemove(true);
    await expect(importShareCapture(capture, { folderId: destination.folderId }, f.io, f.storage)).rejects.toThrow('移除失败');
    const planned = loadSharePlan(id, f.storage)!;
    const original = f.notes.get(planned.path)!;
    f.notes.set(planned.path, { content: '外部笔记', revision: 'external' });
    f.failRemove(false);
    await expect(importShareCapture(capture, { folderId: destination.folderId }, f.io, f.storage)).rejects.toThrow('不会覆盖');
    expect(f.notes.get(planned.path)?.content).toBe('外部笔记');
    expect(f.inbox.has(id)).toBe(true);
    f.notes.set(planned.path, original);
    await expect(importShareCapture(capture, { folderId: destination.folderId }, f.io, f.storage)).resolves.toMatchObject({ revision: 'revision', path: planned.path });
  });

  it('选中的目录或已创建的附件目录被外部换掉后停止重试', async () => {
    const f = fixture();
    f.failCopy('第二份');
    await expect(importShareCapture(capture, destination, f.io, f.storage)).rejects.toThrow('写入失败');
    const attachmentDirectory = `${destination.directory}/分享附件-${id}`;
    f.directories.set(attachmentDirectory, 'another-attachment-folder');
    await expect(importShareCapture(capture, destination, f.io, f.storage)).rejects.toThrow('附件目录');
    f.directories.set(destination.directory, 'another-selected-folder');
    await expect(importShareCapture(capture, destination, f.io, f.storage)).rejects.toThrow('目标目录');
    expect(f.inbox.has(id)).toBe(true);
    expect(f.files.size).toBe(1);
  });

  it('计划无法持久化或路径穿越时不修改原目录，支持显式清除计划', async () => {
    const f = fixture();
    const broken = { ...f.storage, setItem() { throw new Error('quota'); } };
    await expect(importShareCapture(capture, destination, f.io, broken)).rejects.toThrow('quota');
    await expect(importShareCapture(capture, { ...destination, directory: '../其他库' }, f.io, f.storage)).rejects.toThrow('目录');
    expect(f.events).toEqual([]);
    f.failCopy('第一份');
    await expect(importShareCapture(capture, destination, f.io, f.storage)).rejects.toThrow();
    clearSharePlan(id, f.storage);
    expect(loadSharePlan(id, f.storage)).toBeUndefined();
  });

  it('安全来源才被写成链接，默认名称来自共享内容', async () => {
    const f = fixture();
    const simple: ShareCapture = { id: otherId, createdAt, url: 'javascript:alert(1)', text: '一句话\n第二行', files: [] };
    expect(shareCaptureTitle(simple)).toBe('一句话');
    expect(shareCaptureTitle({ ...simple, url: 'https://example.test/guide' })).toBe('example.test');
    const result = await importShareCapture(simple, { folderId: destination.folderId }, f.io, f.storage);
    expect(result.path).toBe(`一句话 - ${otherId}.md`);
    expect(result.content).not.toContain('javascript:');
    expect(f.directories.size).toBe(1);
  });

  it('从 Android 分享正文识别单独的 URL 行，完整保留原分享文字', async () => {
    const f = fixture();
    const url = 'https://example.test/a(b)%20c?x=a%20b#记录';
    const browser: ShareCapture = { id, createdAt, text: `文章标题\n${url}\n我自己的备注`, files: [] };
    expect(shareCaptureTitle(browser)).toBe('文章标题');
    const result = await importShareCapture(browser, { folderId: 'root-id' }, f.io, f.storage);
    const links: string[] = [];
    visitMarkdown(parseVaultMarkdown(result.content).document, () => {}, (node) => {
      if (node.type === 'link' && 'url' in node && node.url) links.push(node.url);
    });
    expect(links).toEqual([new URL(url).href]);
    expect(result.content).toContain('我自己的备注');
    expect(result.content.split('\n').filter((line) => line.startsWith('> '))).toHaveLength(3);
  });

  it('Markdown 解析后保留 URL 中像字符引用或转义符的原始字符', async () => {
    const f = fixture();
    const address = 'https://example.test/share?query=&copy;&slash=\\(keep)';
    const result = await importShareCapture({ id, createdAt, url: address, files: [] }, { folderId: 'root-id' }, f.io, f.storage);
    const links: string[] = [];
    visitMarkdown(parseVaultMarkdown(result.content).document, () => {}, (node) => {
      if (node.type === 'link' && 'url' in node && node.url) links.push(node.url);
    });
    expect(links).toEqual([new URL(address).href]);
  });

  it('单独分享非网页 URL 时保留原地址，预览不会产生可点击链接', async () => {
    const f = fixture();
    const address = 'ftp://example.test/shared/book.epub';
    const result = await importShareCapture({ id, createdAt, url: address, files: [] }, { folderId: 'root-id' }, f.io, f.storage);
    const text: string[] = [];
    visitMarkdown(parseVaultMarkdown(result.content).document, () => {}, (node) => {
      expect(node.type).not.toBe('link');
      expect(node.type).not.toBe('autolink');
      if (node.type === 'text' && node.content) text.push(node.content);
    });
    expect(text.join('')).toContain(address);
  });

  it('截短文件名时保留原扩展名、Unicode 字符和目录内的可读名称', async () => {
    const f = fixture();
    const result = await importShareCapture({ ...capture, files: [{ id: '长文件', name: `${'📘'.repeat(150)}.pdf`, size: 1 }] },
      { folderId: 'root-id' }, f.io, f.storage);
    const leaf = [...f.files.keys()][0]?.split('/').at(-1);
    expect(leaf).toMatch(/^📘+\.pdf$/u);
    expect(new TextEncoder().encode(leaf).length).toBeLessThan(255);
    expect(result.content).toContain('.pdf)');
  });
});
