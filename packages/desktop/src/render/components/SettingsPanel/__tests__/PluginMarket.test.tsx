// ================================
// 插件市场与信任界面测试：列出市场插件、安装 / 更新按钮、添加市场；签名徽标文字；信任策略切换
// ================================

import React from 'react';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MarketListing, MarketPlugin } from '../../../types/electron';

const pluginService = vi.hoisted(() => ({ installFromMarket: vi.fn(), refresh: vi.fn() }));
vi.mock('../../../services/pluginService', () => ({ pluginService }));
const invoke = vi.fn();

import { installAction, PluginMarket } from '../PluginMarket';
import { PluginTrust } from '../PluginTrust';
import { signatureLabel } from '../PluginSettings';

const plugin = (overrides: Partial<MarketPlugin>): MarketPlugin => ({
  id: 'demo',
  name: 'Demo',
  version: '1.2.0',
  permissions: ['storage'],
  download: 'https://a.com/demo.zip',
  sha256: 'a'.repeat(64),
  registry: 'https://a.com/registry.json',
  registryName: '测试市场',
  installedVersion: null,
  installedSource: null,
  updateAvailable: false,
  ...overrides,
});

const plugins = {
  marketList: vi.fn(),
  marketAddRegistry: vi.fn(),
  marketRemoveRegistry: vi.fn(),
  getTrust: vi.fn(),
  setPolicy: vi.fn(),
  addTrustedKey: vi.fn(),
  removeTrustedKey: vi.fn(),
};

function MarketFixture() {
  const [search, setSearch] = React.useState('');
  return <PluginMarket search={search} onSearchChange={setSearch} onOpenInstalled={() => undefined} />;
}

function catalogListing(listing: MarketListing): MarketListing {
  return { ...listing, plugins: listing.plugins.filter((entry) => entry.registry === 'code-reader://plugin-catalog'), errors: [] };
}

function provideListing(listing: MarketListing) {
  plugins.marketList.mockImplementation(async (scope?: 'catalog') => scope === 'catalog' ? catalogListing(listing) : listing);
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

beforeEach(() => {
  vi.clearAllMocks();
  provideListing({
    registries: ['https://a.com/registry.json', 'https://b.com/r.json'],
    plugins: [plugin({}), plugin({ id: 'old', name: 'Old', installedVersion: '1.0.0', installedSource: 'user', updateAvailable: true })],
    errors: [{ registry: 'https://b.com/r.json', error: '下载失败' }],
  });
  pluginService.installFromMarket.mockResolvedValue(undefined);
  invoke.mockResolvedValue(undefined);
  vi.stubGlobal('electron', { plugins, ipcRenderer: { invoke } });
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe('installAction', () => {
  it('未安装、可更新、已是最新、覆盖内置', () => {
    expect(installAction(plugin({}))).toBe('安装');
    expect(installAction(plugin({ installedVersion: '1.0.0', updateAvailable: true }))).toBe('更新到 v1.2.0');
    expect(installAction(plugin({ installedVersion: '1.2.0', installedSource: 'user' }))).toBeNull();
    expect(installAction(plugin({ installedVersion: '1.2.0', installedSource: 'builtin' }))).toContain('覆盖内置');
  });
});

describe('PluginMarket', () => {
  it('显示社区许可证并可搜索，源码只在点击安全链接时交给系统浏览器', async () => {
    const source = 'https://code.example.test/community/tree/v1.2.0';
    provideListing({
      registries: ['https://a.com/registry.json'],
      plugins: [plugin({ id: 'community', name: '社区插件', license: 'Apache-2.0', source }),
        plugin({ id: 'invalid', name: '异常链接', source: 'https://user:pass@code.example.test/repo' }), plugin({})],
      errors: [],
    });
    render(<MarketFixture />);
    expect(await screen.findByText('社区插件')).toBeTruthy();
    expect(screen.getByText(/许可证.*Apache-2.0/)).toBeTruthy();
    const links = screen.getAllByRole('link', { name: '查看源码' });
    expect(links).toHaveLength(1);
    expect(links[0].getAttribute('href')).toBe(source);
    expect(invoke).not.toHaveBeenCalled();
    fireEvent.click(links[0]);
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(invoke).toHaveBeenCalledWith('open-external', source);
    fireEvent.change(screen.getByRole('searchbox', { name: '搜索插件' }), { target: { value: 'apache-2.0' } });
    expect(screen.getByText('社区插件')).toBeTruthy();
    expect(screen.queryByText('Demo')).toBeNull();
  });

  it('精选条目遇到旧的同 ID 安装时说明冲突，不提供覆盖或更新操作', async () => {
    const registry = 'code-reader://plugin-catalog';
    provideListing({
      registries: [],
      plugins: [
        plugin({ registry, id: 'old-user', name: '旧用户插件', installedVersion: '0.9.0', installedSource: 'user' }),
        plugin({ registry, id: 'old-builtin', name: '旧内置插件', installedVersion: '1.2.0', installedSource: 'builtin' }),
        plugin({ registry, id: 'bad-version', name: '失效旧插件', installedVersion: null, installedSource: 'user' }),
      ],
      errors: [],
    });
    render(<MarketFixture />);
    expect(await screen.findByText('旧用户插件')).toBeTruthy();
    expect(screen.getAllByText('同 ID 已安装')).toHaveLength(3);
    expect(screen.queryByRole('button', { name: /^(安装|更新)/ })).toBeNull();
  });

  it('无自定义市场时也显示精选内容，并可按名称、ID、作者、简介和来源搜索', async () => {
    const suggested = plugin({
      id: 'local-statistics',
      name: '写作统计',
      author: 'Editor Team',
      description: '估算阅读时长',
      registry: 'code-reader://plugin-catalog',
      registryName: 'Code Reader 精选',
    });
    provideListing({ registries: [], plugins: [suggested], errors: [] });
    const { unmount } = render(<MarketFixture />);
    expect(await screen.findByText('写作统计')).toBeTruthy();
    expect(screen.getByText('Code Reader 精选')).toBeTruthy();
    expect(screen.queryByLabelText('已添加的市场')).toBeNull();
    unmount();

    provideListing({
      registries: ['https://a.com/registry.json'],
      plugins: [suggested, plugin({})],
      errors: [],
    });
    render(<MarketFixture />);
    expect(await screen.findByText('Demo')).toBeTruthy();
    const search = screen.getByRole('searchbox', { name: '搜索插件' });
    for (const value of [' 写作统计 ', 'LOCAL-STATISTICS', 'editor TEAM', '阅读时长', 'code reader', '精选']) {
      fireEvent.change(search, { target: { value } });
      expect(screen.getByText('写作统计')).toBeTruthy();
      expect(screen.queryByText('Demo')).toBeNull();
    }
    fireEvent.change(search, { target: { value: '没有这种插件' } });
    expect(screen.getByText('没有匹配的插件')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '清除搜索' }));
    expect(screen.getByText('Demo')).toBeTruthy();
    expect(screen.getByText('写作统计')).toBeTruthy();
  });

  it('列出插件与失败的市场，安装后刷新', async () => {
    await act(async () => {
      render(<MarketFixture />);
    });
    expect(screen.getByText('https://b.com/r.json：下载失败')).toBeTruthy();
    expect(screen.getByRole('button', { name: '更新到 v1.2.0' })).toBeTruthy();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '安装' }));
    });
    expect(pluginService.installFromMarket).toHaveBeenCalledWith('https://a.com/registry.json', 'demo', {
      version: '1.2.0', sha256: 'a'.repeat(64),
    });
    expect(screen.getByText(/已安装「Demo」v1.2.0/)).toBeTruthy();
    expect(plugins.marketList.mock.calls).toContainEqual(['catalog']);
    expect(plugins.marketList.mock.calls.filter((args) => args.length === 0)).toHaveLength(2);
  });

  it('第三方读取挂起时可安装精选插件，旧响应和后续读取失败不会抹去安装', async () => {
    const registry = 'https://a.com/registry.json';
    const curated = plugin({ id: 'curated', name: '精选写作', registry: 'code-reader://plugin-catalog', registryName: 'Code Reader 精选' });
    const remote = deferred<MarketListing>();
    const added = deferred<string[]>();
    plugins.marketAddRegistry.mockReturnValueOnce(added.promise);
    const local = { registries: [registry], plugins: [curated], errors: [] };
    let catalogRequests = 0;
    plugins.marketList.mockImplementation((scope?: 'catalog') => {
      if (scope !== 'catalog') return remote.promise;
      catalogRequests += 1;
      return catalogRequests === 1 ? Promise.resolve(local) : Promise.reject(new Error('无法重读本地市场'));
    });

    render(<MarketFixture />);
    expect(await screen.findByText('精选写作')).toBeTruthy();
    expect(within(screen.getByLabelText('已添加的市场')).getByText(registry)).toBeTruthy();
    fireEvent.change(screen.getByLabelText('市场地址'), { target: { value: 'https://b.com/registry.json' } });
    fireEvent.click(screen.getByRole('button', { name: '添加市场' }));
    expect(plugins.marketAddRegistry).toHaveBeenCalledWith('https://b.com/registry.json');
    const install = screen.getByRole('button', { name: '安装' }) as HTMLButtonElement;
    expect(install.disabled).toBe(false);
    await act(async () => { fireEvent.click(install); });
    expect(pluginService.installFromMarket).toHaveBeenCalledWith(curated.registry, curated.id, {
      version: curated.version, sha256: curated.sha256,
    });
    expect(screen.getByRole('button', { name: '前往已安装' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '管理 精选写作' })).toBeTruthy();
    expect(screen.getByRole('alert').textContent).toContain('无法重读本地市场');

    await act(async () => { remote.resolve({ ...local, plugins: [curated, plugin({ name: '稍后到达的第三方插件' })] }); });
    expect(screen.getByText('稍后到达的第三方插件')).toBeTruthy();
    expect(screen.getByText('已安装 v1.2.0')).toBeTruthy();
    expect(screen.getByRole('button', { name: '管理 精选写作' })).toBeTruthy();
    expect(screen.getAllByRole('button', { name: '安装' })).toHaveLength(1);
    await act(async () => { added.resolve([registry, 'https://b.com/registry.json']); });
  });

  it('刷新后忽略先发后到的第三方列表，第三方失败仍保留本地精选', async () => {
    const registry = 'https://a.com/registry.json';
    const home = plugin({ id: 'curated', name: '精选写作', registry: 'code-reader://plugin-catalog', registryName: 'Code Reader 精选' });
    const older = deferred<MarketListing>();
    const local = { registries: [registry], plugins: [home], errors: [] };
    const current = { ...local, plugins: [home, plugin({ name: '刷新后的第三方插件' })] };
    let fullRequests = 0;
    plugins.marketList.mockImplementation((scope?: 'catalog') => {
      if (scope === 'catalog') return Promise.resolve(local);
      fullRequests += 1;
      if (fullRequests === 1) return older.promise;
      if (fullRequests === 2) return Promise.resolve(current);
      return Promise.reject(new Error('第三方暂时不可用'));
    });

    render(<MarketFixture />);
    expect(await screen.findByText('精选写作')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '刷新' }));
    expect(await screen.findByText('刷新后的第三方插件')).toBeTruthy();
    await act(async () => { older.resolve({ ...local, plugins: [home, plugin({ name: '迟到的旧列表' })] }); });
    expect(screen.queryByText('迟到的旧列表')).toBeNull();
    expect(screen.getByText('刷新后的第三方插件')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '刷新' }));
    expect((await screen.findByRole('alert')).textContent).toContain('第三方暂时不可用');
    expect(screen.getByText('精选写作')).toBeTruthy();
    expect(screen.getByText('刷新后的第三方插件')).toBeTruthy();
  });

  it('第三方旧响应不会覆盖刚装好的插件或同 ID 的更新提示', async () => {
    const item = plugin({ name: '待安装插件' });
    const newer = plugin({ name: '另一市场版本', registry: 'https://b.com/registry.json', version: '2.0.0' });
    const listing = { registries: [item.registry, newer.registry], plugins: [item, newer], errors: [] };
    const older = deferred<MarketListing>();
    let fullRequests = 0;
    plugins.marketList.mockImplementation((scope?: 'catalog') => {
      if (scope === 'catalog') return Promise.resolve(catalogListing(listing));
      fullRequests += 1;
      if (fullRequests === 1) return Promise.resolve(listing);
      if (fullRequests === 2) return older.promise;
      return Promise.reject(new Error('第三方暂时不可用'));
    });

    render(<MarketFixture />);
    expect(await screen.findByText('待安装插件')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '刷新' }));
    fireEvent.click(screen.getAllByRole('button', { name: '安装' })[0]!);
    expect(await screen.findByRole('button', { name: '管理 待安装插件' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '更新到 v2.0.0' })).toBeTruthy();
    await act(async () => { older.resolve(listing); });
    expect(screen.getByRole('button', { name: '管理 待安装插件' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '更新到 v2.0.0' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: '安装' })).toBeNull();
  });

  it('添加市场地址', async () => {
    plugins.marketAddRegistry.mockResolvedValue(['https://a.com/registry.json', 'https://c.com/r.json']);
    await act(async () => {
      render(<MarketFixture />);
    });
    fireEvent.change(screen.getByLabelText('市场地址'), { target: { value: 'https://c.com/r.json' } });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '添加市场' }));
    });
    expect(plugins.marketAddRegistry).toHaveBeenCalledWith('https://c.com/r.json');
  });
});

describe('PluginTrust', () => {
  it('切换策略后重新扫描插件', async () => {
    plugins.getTrust.mockResolvedValue({ policy: 'warn', keys: [] });
    plugins.setPolicy.mockResolvedValue({ policy: 'require', keys: [] });
    await act(async () => {
      render(<PluginTrust />);
    });
    await act(async () => {
      fireEvent.change(screen.getByRole('combobox'), { target: { value: 'require' } });
    });
    expect(plugins.setPolicy).toHaveBeenCalledWith('require');
    expect(pluginService.refresh).toHaveBeenCalled();
  });
});

describe('signatureLabel', () => {
  it('四种签名状态', () => {
    expect(signatureLabel({ status: 'trusted', keyId: 'k', signer: '作者' }).text).toBe('已签名 · 作者');
    expect(signatureLabel({ status: 'untrusted', keyId: 'k' }).text).toBe('签名者未受信任');
    expect(signatureLabel({ status: 'invalid', reason: '改动' }).title).toBe('改动');
    expect(signatureLabel({ status: 'unsigned' }).text).toBe('未签名');
  });
});
