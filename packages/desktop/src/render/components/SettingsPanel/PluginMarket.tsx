// ================================
// 插件市场：搜索精选与第三方插件，安装、更新或管理市场来源
// ================================

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { AlertCircle, ArrowRight, Download, Plus, RefreshCw, Search, Trash2 } from 'lucide-react';
import { compareVersions } from '@code-reader/plugin-system/lifecycle';
import { CATALOG_REGISTRY, normalizePluginSource } from '../../../shared/plugin-market';
import type { MarketListing, MarketPlugin } from '../../types/electron';
import { pluginService } from '../../services/pluginService';
import { openExternal } from '../ReadingWorkspace/system';
import styles from './SettingsPanel.module.scss';
import pluginStyles from './PluginSettings.module.scss';

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function hasLegacyInstallation(plugin: MarketPlugin): boolean {
  return plugin.registry === CATALOG_REGISTRY &&
    (plugin.installedSource === 'builtin' || plugin.installedSource === 'user');
}

/** 安装按钮的文字；null 表示只能管理现有安装 */
export function installAction(plugin: MarketPlugin): string | null {
  if (hasLegacyInstallation(plugin)) return null;
  if (!plugin.installedVersion) return '安装';
  if (plugin.updateAvailable) return `更新到 v${plugin.version}`;
  return plugin.installedSource === 'builtin' ? `安装 v${plugin.version}（覆盖内置）` : null;
}

interface PluginMarketProps {
  search: string;
  onSearchChange: (search: string) => void;
  onOpenInstalled: (id: string) => void;
}

type MarketScope = 'catalog' | 'full';

interface MarketFeed {
  listing: MarketListing | null;
  loading: boolean;
  error: string | null;
}

const EMPTY_FEED: MarketFeed = { listing: null, loading: false, error: null };

function mergeListings(catalog: MarketListing | null, full: MarketListing | null): MarketListing | null {
  if (!catalog) return full;
  const registries = new Set(catalog.registries);
  return {
    registries: catalog.registries,
    // 远端列表可能早于最近一次本机安装。精选条目始终以本地读取的状态为准。
    plugins: [
      ...catalog.plugins.filter((plugin) => plugin.registry === CATALOG_REGISTRY),
      ...(full?.plugins.filter((plugin) => plugin.registry !== CATALOG_REGISTRY && registries.has(plugin.registry)) ?? []),
    ],
    errors: [...catalog.errors, ...(full?.errors.filter((failure) => registries.has(failure.registry)) ?? [])],
  };
}

function matchesSearch(plugin: MarketPlugin, terms: string[]): boolean {
  if (terms.length === 0) return true;
  const fields = [plugin.name, plugin.id, plugin.author, plugin.description, plugin.license, plugin.registryName, plugin.registry]
    .join('\n').normalize('NFKC').toLowerCase();
  return terms.every((term) => fields.includes(term));
}

export const PluginMarket: React.FC<PluginMarketProps> = ({ search, onSearchChange, onOpenInstalled }) => {
  const [feeds, setFeeds] = useState<Record<MarketScope, MarketFeed>>({ catalog: EMPTY_FEED, full: EMPTY_FEED });
  const requests = useRef<Record<MarketScope, number> | null>(null);
  const [url, setUrl] = useState('');
  const searchInput = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState<Record<MarketScope, string | null>>({ catalog: null, full: null });
  const [actionError, setActionError] = useState<string | null>(null);
  const [notice, setNotice] = useState<MarketPlugin | null>(null);
  const listing = mergeListings(feeds.catalog.listing, feeds.full.listing);
  const loading = feeds.catalog.loading || feeds.full.loading;
  const error = actionError ?? feeds.catalog.error ?? feeds.full.error;
  const terms = search.normalize('NFKC').toLowerCase().trim().split(/\s+/).filter(Boolean);
  const matches = listing?.plugins.filter((plugin) => matchesSearch(plugin, terms)) ?? [];

  const load = useCallback(async (scope: MarketScope) => {
    const generation = requests.current;
    if (!generation) return;
    const request = ++generation[scope];
    const isCurrent = () => requests.current === generation && generation[scope] === request;
    setFeeds((previous) => ({ ...previous, [scope]: { ...previous[scope], loading: true, error: null } }));
    try {
      const result = await (scope === 'full' ? window.electron.plugins.marketList() : window.electron.plugins.marketList(scope));
      if (isCurrent()) setFeeds((previous) => ({ ...previous, [scope]: { listing: result, loading: false, error: null } }));
    } catch (failure) {
      if (isCurrent()) setFeeds((previous) => ({
        ...previous, [scope]: { ...previous[scope], loading: false, error: errorMessage(failure) },
      }));
    }
  }, []);

  const refresh = useCallback(() => {
    setActionError(null);
    void load('catalog');
    void load('full');
  }, [load]);

  useEffect(() => {
    requests.current = { catalog: 0, full: 0 };
    refresh();
    return () => { requests.current = null; };
  }, [refresh]);

  const run = async (scope: MarketScope, key: string, action: () => Promise<void>) => {
    setBusy((previous) => ({ ...previous, [scope]: key }));
    setActionError(null);
    try {
      await action();
    } catch (failure) {
      setActionError(errorMessage(failure));
    } finally {
      setBusy((previous) => ({ ...previous, [scope]: null }));
    }
  };

  const addRegistry = () =>
    run('full', 'add', async () => {
      await window.electron.plugins.marketAddRegistry(url);
      setUrl((current) => current === url ? '' : current);
      refresh();
    });

  const removeRegistry = (registry: string) =>
    run('full', `remove:${registry}`, async () => {
      await window.electron.plugins.marketRemoveRegistry(registry);
      refresh();
    });

  const install = (plugin: MarketPlugin, scope: MarketScope, key: string) =>
    run(scope, key, async () => {
      await pluginService.installFromMarket(plugin.registry, plugin.id, { version: plugin.version, sha256: plugin.sha256 });
      setNotice(plugin);
      setFeeds((previous) => {
        const feed = previous[scope];
        const full = previous.full.listing;
        const current = feed.listing ?? (full && {
          ...full,
          errors: full.errors.filter((failure) => !full.registries.includes(failure.registry)),
        });
        if (!current) return previous;
        const plugins = current.plugins.map((entry): MarketPlugin => {
          const curated = entry.registry === CATALOG_REGISTRY;
          if (entry.id !== plugin.id || curated !== (scope === 'catalog')) return entry;
          return {
            ...entry,
            installedVersion: plugin.version,
            installedSource: curated ? 'catalog' : 'user',
            updateAvailable: !curated && compareVersions(entry.version, plugin.version) > 0,
          };
        });
        return { ...previous, [scope]: { ...feed, listing: { ...current, plugins } } };
      });
      void load(scope);
    });

  return (
    <div className={styles.section}>
      <div className={styles.sectionHeader}>
        <h3 className={styles.sectionTitle}>插件市场</h3>
        <button className={`${styles.actionButton} ${styles.testBtn}`} onClick={refresh}>
          <RefreshCw size={14} />
          <span>刷新</span>
        </button>
      </div>
      <p className={styles.sectionDescription}>浏览本机精选插件，或添加你选定的插件市场。安装时会校验文件哈希，并执行签名策略。</p>

      <div className={pluginStyles.marketSearch}>
        <Search size={16} aria-hidden="true" />
        <input
          ref={searchInput}
          type="search"
          className={styles.settingInput}
          value={search}
          placeholder="按名称、ID、作者、简介或来源搜索"
          aria-label="搜索插件"
          onChange={(event) => onSearchChange(event.target.value)}
        />
      </div>

      <div className={pluginStyles.formRow}>
        <input
          className={styles.settingInput}
          value={url}
          placeholder="https://example.com/plugins/registry.json"
          aria-label="市场地址"
          onChange={(event) => setUrl(event.target.value)}
        />
        <button className={styles.addBtn} disabled={!url.trim() || busy.full !== null} onClick={() => void addRegistry()}>
          <Plus size={14} />
          <span>添加市场</span>
        </button>
      </div>
      {listing && listing.registries.length > 0 && (
        <ul className={pluginStyles.registryList} aria-label="已添加的市场">
          {listing.registries.map((registry) => (
            <li key={registry}>
              <code>{registry}</code>
              <button
                className={`${styles.actionButton} ${styles.deleteBtn}`}
                disabled={busy.full !== null}
                aria-label={`移除市场 ${registry}`}
                onClick={() => void removeRegistry(registry)}
              >
                <Trash2 size={12} />
              </button>
            </li>
          ))}
        </ul>
      )}

      {error && (
        <div className={styles.errorBanner} role="alert">
          <AlertCircle size={14} />
          <span>{error}</span>
        </div>
      )}
      {notice && (
        <div className={pluginStyles.marketNotice}>
          <span role="status">已安装「{notice.name}」v{notice.version}</span>
          <button type="button" className={styles.addBtn} onClick={() => onOpenInstalled(notice.id)}>
            前往已安装 <ArrowRight size={14} aria-hidden="true" />
          </button>
        </div>
      )}
      {listing?.errors.map((failure) => (
        <div key={failure.registry} className={styles.errorBanner} role="alert">
          <AlertCircle size={14} />
          <span>
            {failure.registry}：{failure.error}
          </span>
        </div>
      ))}

      {(loading || listing) && (matches.length === 0 ? (
        <div className={styles.emptyState}>
          <p role="status">{loading ? '正在读取插件市场…' : terms.length > 0 ? '没有匹配的插件' : '市场中没有插件'}</p>
          {terms.length > 0 && (
            <button type="button" className={styles.addBtn} onClick={() => {
              onSearchChange('');
              searchInput.current?.focus();
            }}>清除搜索</button>
          )}
        </div>
      ) : (
        <div className={styles.settingsList}>
          {matches.map((plugin) => {
            const action = installAction(plugin);
            const source = normalizePluginSource(plugin.source);
            const legacyInstalled = hasLegacyInstallation(plugin);
            const scope = plugin.registry === CATALOG_REGISTRY ? 'catalog' : 'full';
            const key = `install:${plugin.registry}:${plugin.id}`;
            return (
              <div key={`${plugin.registry}:${plugin.id}`} className={`${styles.settingItem} ${pluginStyles.card}`}>
                <div className={pluginStyles.header}>
                  <div className={styles.settingInfo}>
                    <span className={styles.settingLabel}>
                      {plugin.name}
                      <span className={pluginStyles.version}>v{plugin.version}</span>
                    </span>
                    <span className={pluginStyles.meta}>
                      <span className={pluginStyles.badge}>{plugin.registryName}</span>
                      {plugin.author && <span>作者：{plugin.author}</span>}
                      {plugin.license && <span>许可证：{plugin.license}</span>}
                      {source && (
                        <a className={pluginStyles.sourceLink} href={source} rel="noopener noreferrer" onClick={(event) => {
                          event.preventDefault();
                          openExternal(source);
                        }}>查看源码</a>
                      )}
                      <code>{plugin.id}</code>
                      {legacyInstalled && <span>同 ID 已安装</span>}
                      {plugin.installedVersion && <span>{legacyInstalled ? 'v' : '已安装 v'}{plugin.installedVersion}</span>}
                    </span>
                  </div>
                  {action ? (
                    <button className={styles.addBtn} disabled={busy[scope] !== null} onClick={() => void install(plugin, scope, key)}>
                      <Download size={14} />
                      <span>{busy[scope] === key ? '安装中…' : action}</span>
                    </button>
                  ) : (
                    <button type="button" className={styles.addBtn} aria-label={'管理 ' + plugin.name}
                      onClick={() => onOpenInstalled(plugin.id)}>
                      管理 <ArrowRight size={14} aria-hidden="true" />
                    </button>
                  )}
                </div>
                {plugin.description && <p className={pluginStyles.description}>{plugin.description}</p>}
                {plugin.permissions.length > 0 && (
                  <div className={pluginStyles.group}>
                    <span className={pluginStyles.groupLabel}>申请权限</span>
                    <ul className={pluginStyles.chips}>
                      {plugin.permissions.map((permission) => (
                        <li key={permission} className={pluginStyles.chip}>
                          {permission}
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      ))}
    </div>
  );
};
