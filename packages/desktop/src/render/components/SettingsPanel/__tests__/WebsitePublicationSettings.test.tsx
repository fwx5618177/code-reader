import React from 'react';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { KnowledgeItem } from '../../../types/knowledge';
import { DataSettings } from '../DataSettings';

const { listAll, getFolders, getWorkspace } = vi.hoisted(() => ({
  listAll: vi.fn(), getFolders: vi.fn(), getWorkspace: vi.fn(),
}));
vi.mock('../../../lib/knowledge/repository', () => ({ knowledgeRepository: { listAll } }));
vi.mock('../../../lib/folders/repository', () => ({ folderRepository: { getAll: getFolders } }));
vi.mock('../../../services/workspaceService', () => ({ workspaceService: { getCurrent: getWorkspace } }));

const transfer = {
  inspectWebsiteAttachments: vi.fn(), beginWebsiteExport: vi.fn(), writeWebsiteFile: vi.fn(),
  copyWebsiteAttachment: vi.fn(), finishWebsiteExport: vi.fn(),
  beginHostedWebsite: vi.fn(), finishHostedWebsite: vi.fn(), unpublishHostedWebsite: vi.fn(),
  getHostedWebsiteAccess: vi.fn(), addHostedWebsitePassword: vi.fn(),
  removeHostedWebsitePassword: vi.fn(), makeHostedWebsitePublic: vi.fn(),
  getHostedWebsiteRevision: vi.fn(), getHostedWebsitePublishers: vi.fn(),
  addHostedWebsitePublisher: vi.fn(), removeHostedWebsitePublisher: vi.fn(),
};

const hostingTarget = { origin: 'https://notes.example.com', site: 'handbook', token: 'a'.repeat(64) };
const publicUrl = 'https://notes.example.com/sites/handbook/';
const credential = { name: '设计组', password: 'private-test-word-405' };
const publicAccess = { mode: 'public', passwords: [] };
const designGroup = { id: '23b5f8a7-4858-4472-846d-d54dc98f17b5', name: credential.name };
const reviewGroup = { id: 'f5b50c5d-c250-4483-b59a-c0aceb1613bd', name: '审阅人' };
const publisher = { id: 'ba63e26e-4d02-4654-aedb-e65f30a8219c', name: '编辑同事' };
const collaborativeTarget = { ...hostingTarget, token: 'crpub_' + 'x'.repeat(43) };
const originalRevision = 'c91bb069-ce77-47b0-a992-63b581b5ac5d';
const changedRevision = '181a6dc7-0cd6-4f53-bb4b-29c00fd75cbe';

function item(id: string, title: string, fields: Partial<KnowledgeItem>): KnowledgeItem {
  return {
    id, title, type: 'note', status: 'ready', createdAt: new Date(0), updatedAt: new Date(0), tagIds: [],
    isFavorite: false, isPinned: false, isIndexed: false, viewCount: 0, ...fields,
  };
}

const publicNote = item('public', '公开.md', {
  relativeFilePath: '资料/公开.md', sourceRevision: 'a'.repeat(64), content: '# 开始\n\n见 [[内部]]。\n\n![[示意.png]]',
});
const privateNote = item('private', '内部.md', {
  relativeFilePath: '资料/内部.md', sourceRevision: 'b'.repeat(64), content: '仅给自己看的正文',
});
const cover = item('image', '示意.png', { type: 'image', relativeFilePath: '资料/示意.png', filePath: '/vault/资料/示意.png' });

async function click(name: string) {
  await act(async () => fireEvent.click(screen.getByRole('button', { name })));
}

async function preview() {
  await act(async () => render(<DataSettings />));
  await click('发布为网站');
  expect((screen.getByRole('button', { name: '预览发布范围' }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(screen.getByRole('checkbox', { name: '资料/公开.md' }));
  await click('预览发布范围');
}

function enterHostingTarget() {
  fireEvent.change(screen.getByLabelText('托管服务器地址'), { target: { value: hostingTarget.origin } });
  fireEvent.change(screen.getByLabelText('站点标识'), { target: { value: hostingTarget.site } });
  fireEvent.change(screen.getByLabelText('发布令牌'), { target: { value: hostingTarget.token } });
}

function enterVisitorPassword() {
  fireEvent.change(screen.getByLabelText('密码名称'), { target: { value: credential.name } });
  fireEvent.change(screen.getByLabelText('访问密码'), { target: { value: credential.password } });
}

beforeEach(() => {
  vi.clearAllMocks();
  listAll.mockResolvedValue([publicNote, privateNote, cover]);
  getFolders.mockResolvedValue([]);
  getWorkspace.mockResolvedValue({ id: 'vault', name: '公开参考资料' });
  transfer.inspectWebsiteAttachments.mockResolvedValue(['first']);
  transfer.beginWebsiteExport.mockResolvedValue({ id: 'export' });
  transfer.finishWebsiteExport.mockImplementation(async (_id, commit) => commit ? '/output/公开参考资料-网站' : null);
  transfer.beginHostedWebsite.mockResolvedValue({ id: 'hosted' });
  transfer.finishHostedWebsite.mockImplementation(async (_id, commit) => commit ? publicUrl : null);
  transfer.getHostedWebsiteAccess.mockResolvedValue(publicAccess);
  transfer.addHostedWebsitePassword.mockResolvedValue({ mode: 'password', passwords: [designGroup] });
  transfer.removeHostedWebsitePassword.mockResolvedValue({ mode: 'password', passwords: [reviewGroup] });
  transfer.makeHostedWebsitePublic.mockResolvedValue(publicAccess);
  transfer.getHostedWebsiteRevision.mockResolvedValue(null);
  transfer.getHostedWebsitePublishers.mockResolvedValue([]);
  transfer.addHostedWebsitePublisher.mockResolvedValue({ publisher, token: collaborativeTarget.token });
  transfer.removeHostedWebsitePublisher.mockResolvedValue([]);
  vi.stubGlobal('electron', { backup: { list: vi.fn().mockResolvedValue([]) }, transfer });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('网站发布设置', () => {
  it('生成明确勾选的笔记和预览中列出的附件', async () => {
    await preview();
    const range = screen.getByRole('region', { name: '发布范围预览' });
    expect(within(range).getByText('资料/公开.md')).toBeTruthy();
    expect(within(range).getByText('示意.png')).toBeTruthy();
    expect(transfer.inspectWebsiteAttachments).toHaveBeenCalledWith('vault', [{ itemId: 'image', path: expect.stringMatching(/^assets\//u) }]);
    expect(transfer.beginWebsiteExport).not.toHaveBeenCalled();

    await click('生成网站');
    expect(transfer.beginWebsiteExport).toHaveBeenCalledWith('vault');
    expect(transfer.copyWebsiteAttachment).toHaveBeenCalledWith('export', expect.stringMatching(/^assets\//u), 'image', 'first');
    const output = transfer.writeWebsiteFile.mock.calls.map(([, , contents]) => String(contents)).join('\n');
    expect(output).toContain('公开参考资料');
    expect(output).not.toContain('仅给自己看的正文');
    expect(transfer.finishWebsiteExport.mock.calls).toEqual([['export', true]]);
    expect(screen.getByText(/已生成网站/)).toBeTruthy();
  });

  it('附件在预览后变化时取消导出，要求重新预览', async () => {
    await preview();
    transfer.inspectWebsiteAttachments.mockResolvedValue(['second']);
    await click('生成网站');
    expect(transfer.copyWebsiteAttachment).not.toHaveBeenCalled();
    expect(transfer.writeWebsiteFile).not.toHaveBeenCalled();
    expect(transfer.finishWebsiteExport.mock.calls).toEqual([['export', false]]);
    expect(screen.getByRole('alert').textContent).toContain('重新预览');
  });

  it('确认站点地址后才向自建服务发布预览选区', async () => {
    await preview();
    enterHostingTarget();
    await click('发布到服务器');
    const confirmation = screen.getByRole('region', { name: '确认站点发布' });
    expect(within(confirmation).getByText(publicUrl)).toBeTruthy();
    expect(transfer.beginHostedWebsite).not.toHaveBeenCalled();

    await click('确认发布');
    expect(transfer.beginHostedWebsite).toHaveBeenCalledWith('vault', hostingTarget, [
      { itemId: 'public', path: publicNote.relativeFilePath, revision: publicNote.sourceRevision },
    ], undefined, undefined, undefined);
    expect(transfer.copyWebsiteAttachment).toHaveBeenCalledWith('hosted', expect.stringMatching(/^assets\//u), 'image', 'first');
    expect(transfer.writeWebsiteFile.mock.calls.map(([, , markup]) => markup).join('')).not.toContain('仅给自己看的正文');
    expect(transfer.finishHostedWebsite.mock.calls).toEqual([['hosted', true]]);
    expect(screen.getByRole('link', { name: '打开站点' }).getAttribute('href')).toBe(publicUrl);
  });

  it('首次受保护发布只在确认后发送首个访问密码', async () => {
    await preview();
    enterHostingTarget();
    fireEvent.click(screen.getByRole('checkbox', { name: '首次发布即启用密码' }));
    enterVisitorPassword();
    expect((screen.getByLabelText('访问密码') as HTMLInputElement).type).toBe('password');
    await click('发布到服务器');
    const confirmation = screen.getByRole('region', { name: '确认受保护发布' });
    expect(confirmation.textContent).toContain(publicUrl);
    expect(confirmation.textContent).not.toContain(credential.password);
    expect(transfer.beginHostedWebsite).not.toHaveBeenCalled();
    await click('确认发布');
    expect(transfer.beginHostedWebsite).toHaveBeenCalledWith('vault', hostingTarget, [
      { itemId: 'public', path: publicNote.relativeFilePath, revision: publicNote.sourceRevision },
    ], credential, undefined, undefined);
    expect(screen.queryByLabelText('访问密码')).toBeNull();
    expect(screen.getByRole('link', { name: '打开站点' }).getAttribute('href')).toBe(publicUrl);
  });

  it('避免把发布令牌当作访客密码分发', async () => {
    await preview();
    enterHostingTarget();
    fireEvent.click(screen.getByRole('checkbox', { name: '首次发布即启用密码' }));
    enterVisitorPassword();
    fireEvent.change(screen.getByLabelText('访问密码'), { target: { value: hostingTarget.token } });
    await click('发布到服务器');
    expect(screen.getByRole('alert').textContent).toContain('发布令牌');
    expect(screen.queryByRole('button', { name: '确认发布' })).toBeNull();
    expect(transfer.beginHostedWebsite).not.toHaveBeenCalled();
  });

  it('允许启用密码，并在明确确认后撤销单个密码或公开站点', async () => {
    await act(async () => render(<DataSettings />));
    await click('自建站点管理');
    enterHostingTarget();
    await click('读取访问设置');
    enterVisitorPassword();
    await click('添加密码');
    expect(transfer.addHostedWebsitePassword).toHaveBeenCalledWith(hostingTarget, credential);
    expect((screen.getByLabelText('访问密码') as HTMLInputElement).value).toBe('');
    expect((screen.getByRole('button', { name: '撤销 设计组' }) as HTMLButtonElement).disabled).toBe(true);

    transfer.getHostedWebsiteAccess.mockResolvedValue({ mode: 'password', passwords: [designGroup, reviewGroup] });
    await click('读取访问设置');
    await click('撤销 设计组');
    expect(transfer.removeHostedWebsitePassword).not.toHaveBeenCalled();
    await click('确认撤销');
    expect(transfer.removeHostedWebsitePassword).toHaveBeenCalledWith(hostingTarget, designGroup.id);
    expect(screen.queryByRole('button', { name: '撤销 设计组' })).toBeNull();
    expect(screen.getByRole('button', { name: '撤销 审阅人' })).toBeTruthy();

    await click('改为公开');
    expect(transfer.makeHostedWebsitePublic).not.toHaveBeenCalled();
    await click('确认公开');
    expect(transfer.makeHostedWebsitePublic).toHaveBeenCalledWith(hostingTarget);
    expect(screen.getByText('访问状态：公开')).toBeTruthy();
  });

  it('换到其他站点时丢弃旧站点的访问设置和撤销确认', async () => {
    await act(async () => render(<DataSettings />));
    await click('自建站点管理');
    enterHostingTarget();
    transfer.getHostedWebsiteAccess.mockResolvedValue({ mode: 'password', passwords: [designGroup, reviewGroup] });
    await click('读取访问设置');
    await click('撤销 设计组');
    fireEvent.change(screen.getByLabelText('站点标识'), { target: { value: 'different-site' } });
    expect(screen.queryByRole('button', { name: '确认撤销' })).toBeNull();
    expect(screen.queryByText(credential.name)).toBeNull();
    expect(transfer.removeHostedWebsitePassword).not.toHaveBeenCalled();
  });

  it('切换托管服务器时清除原服务器的发布令牌', async () => {
    await act(async () => render(<DataSettings />));
    await click('自建站点管理');
    enterHostingTarget();
    await click('读取访问设置');
    expect(transfer.getHostedWebsiteAccess).toHaveBeenCalledTimes(1);
    fireEvent.change(screen.getByLabelText('托管服务器地址'), { target: { value: 'https://other.example.com' } });
    expect((screen.getByLabelText('发布令牌') as HTMLInputElement).value).toBe('');
    await click('读取访问设置');
    expect(transfer.getHostedWebsiteAccess).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('alert').textContent).toContain('发布令牌');
  });

  it('新版本的笔记已经改变时要求重新预览', async () => {
    await preview();
    enterHostingTarget();
    await click('发布到服务器');
    listAll.mockResolvedValue([{ ...publicNote, content: '# 已修改' }, privateNote, cover]);
    await click('确认发布');
    expect(transfer.writeWebsiteFile).not.toHaveBeenCalled();
    expect(transfer.finishHostedWebsite).not.toHaveBeenCalledWith('hosted', true);
    expect(screen.getByRole('alert').textContent).toContain('重新预览');
    expect(screen.getByRole('button', { name: '预览发布范围' })).toBeTruthy();
  });

  it('原始文件在上传途中改动时退回预览，清除上一版的发布结果', async () => {
    await preview();
    enterHostingTarget();
    await click('发布到服务器');
    await click('确认发布');
    expect(screen.getByRole('link', { name: '打开站点' })).toBeTruthy();

    transfer.finishHostedWebsite.mockRejectedValueOnce(new Error('笔记原件已变化，请重新预览发布范围。'));
    await click('发布到服务器');
    await click('确认发布');
    expect(screen.queryByRole('link', { name: '打开站点' })).toBeNull();
    expect(screen.getByRole('button', { name: '预览发布范围' })).toBeTruthy();
    expect(screen.getByRole('alert').textContent).toContain('重新预览');
  });

  it('单独管理自建站点，明确确认后下线', async () => {
    await act(async () => render(<DataSettings />));
    await click('自建站点管理');
    enterHostingTarget();
    await click('下线站点');
    expect(within(screen.getByRole('region', { name: '确认站点下线' })).getByText(publicUrl)).toBeTruthy();
    expect(transfer.unpublishHostedWebsite).not.toHaveBeenCalled();
    await click('确认下线');
    expect(transfer.unpublishHostedWebsite).toHaveBeenCalledWith(hostingTarget);
    expect(screen.getByText('站点已下线。')).toBeTruthy();
  });

  it('协作者确认当前版本和下线数量后，只提交所核对的站点版本', async () => {
    await preview();
    enterHostingTarget();
    fireEvent.change(screen.getByLabelText('发布令牌'), { target: { value: collaborativeTarget.token } });
    transfer.getHostedWebsiteRevision.mockResolvedValue({
      role: 'publisher', revisionId: originalRevision, pages: ['pages/note-existing.html'], routeMode: 'portable',
    });
    await click('发布到服务器');
    expect(transfer.getHostedWebsiteRevision).toHaveBeenCalledWith(collaborativeTarget);
    expect(transfer.beginHostedWebsite).not.toHaveBeenCalled();
    const confirmation = screen.getByRole('region', { name: '确认站点发布' });
    expect(confirmation.textContent).toContain('已核对站点的当前版本');
    expect(confirmation.textContent).toContain('下线 1 个现有页面');
    await click('确认发布');
    expect(transfer.beginHostedWebsite).toHaveBeenCalledWith('vault', collaborativeTarget, [
      { itemId: 'public', path: publicNote.relativeFilePath, revision: publicNote.sourceRevision },
    ], undefined, originalRevision, 'portable');
  });

  it('生成新的发布地址时仍核对原预览中附件的版本', async () => {
    await preview();
    enterHostingTarget();
    transfer.getHostedWebsiteRevision.mockResolvedValue({ role: 'owner', revisionId: null, pages: [], routeMode: 'portable' });
    transfer.inspectWebsiteAttachments.mockResolvedValueOnce(['portable-path']).mockResolvedValueOnce(['changed-source']);
    await click('发布到服务器');
    expect(screen.getByRole('alert').textContent).toContain('重新预览');
    expect(screen.queryByRole('button', { name: '确认发布' })).toBeNull();
    expect(transfer.beginHostedWebsite).not.toHaveBeenCalled();
  });

  it('线上版本变化后撤回旧确认，并重新核对后续尝试', async () => {
    await preview();
    enterHostingTarget();
    transfer.getHostedWebsiteRevision.mockResolvedValue({ role: 'owner', revisionId: originalRevision, pages: [] });
    await click('发布到服务器');
    transfer.finishHostedWebsite.mockRejectedValueOnce(new Error('站点发布版本已变化，请重新预览发布范围。'));
    await click('确认发布');
    expect(screen.getByRole('alert').textContent).toContain('站点发布版本已变化');
    expect(screen.queryByRole('button', { name: '确认发布' })).toBeNull();

    transfer.getHostedWebsiteRevision.mockResolvedValue({ role: 'owner', revisionId: changedRevision, pages: [] });
    await click('发布到服务器');
    await click('确认发布');
    expect(transfer.beginHostedWebsite.mock.calls.at(-1)?.[4]).toBe(changedRevision);
  });

  it('站点管理员生成仅展示一次的令牌，并在明确确认后撤销协作者', async () => {
    await act(async () => render(<DataSettings />));
    await click('自建站点管理');
    enterHostingTarget();
    await click('读取协作者');
    expect(transfer.getHostedWebsitePublishers).toHaveBeenCalledWith(hostingTarget);
    fireEvent.change(screen.getByLabelText('协作者名称'), { target: { value: publisher.name } });
    await click('创建协作令牌');
    expect(transfer.addHostedWebsitePublisher).toHaveBeenCalledWith(hostingTarget, publisher.name);
    const issued = within(screen.getByRole('region', { name: '新建协作令牌' })).getByLabelText('协作令牌') as HTMLInputElement;
    expect(issued.value).toBe(collaborativeTarget.token);
    expect(issued.readOnly).toBe(true);
    await click('关闭令牌');
    expect(screen.queryByLabelText('协作令牌')).toBeNull();

    await click('撤销 编辑同事');
    expect(transfer.removeHostedWebsitePublisher).not.toHaveBeenCalled();
    await click('确认撤销');
    expect(transfer.removeHostedWebsitePublisher).toHaveBeenCalledWith(hostingTarget, publisher.id);
    expect(screen.queryByRole('button', { name: '撤销 编辑同事' })).toBeNull();
  });
});
