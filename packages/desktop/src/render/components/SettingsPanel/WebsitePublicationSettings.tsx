import React, { useMemo, useState } from 'react';
import { Globe } from 'lucide-react';
import { sitePublicUrl, type SiteAccessPassword, type SiteHostTarget, type SiteRouteMode } from '../../../shared/site-host-target';
import { folderPathResolver } from '../../lib/transfer/exporter';
import { isWebsiteNote } from '../../lib/transfer/website';
import {
  exportWebsite, prepareWebsiteRoutes, previewWebsite, publishHostedWebsite,
  readWebsiteCatalog, WebsitePreviewChangedError, type WebsiteCatalog,
} from '../../lib/transfer/website-actions';
import { openExternal } from '../ReadingWorkspace/system';
import { WebsiteHostingSettings } from './WebsiteHostingSettings';
import styles from './WebsitePublicationSettings.module.scss';
import settingsStyles from './SettingsPanel.module.scss';
import dataStyles from './DataSettings.module.scss';

interface Props {
  disabled: boolean;
  run: (action: () => Promise<void>) => Promise<void>;
}

const PAGE_SIZE = 80;
type Result = { type: 'local' | 'published' | 'unpublished'; address: string };

export const WebsitePublicationSettings: React.FC<Props> = ({ disabled, run }) => {
  const [catalog, setCatalog] = useState<WebsiteCatalog | null>(null);
  const [title, setTitle] = useState('');
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [limit, setLimit] = useState(PAGE_SIZE);
  const [preview, setPreview] = useState<Awaited<ReturnType<typeof previewWebsite>> | null>(null);
  const [result, setResult] = useState<Result | null>(null);
  const [exporting, setExporting] = useState(false);
  const [managing, setManaging] = useState(false);
  const [target, setTarget] = useState<SiteHostTarget>({ origin: '', site: '', token: '' });

  const candidates = useMemo(() => {
    if (!catalog) return [];
    const folderPath = folderPathResolver(catalog.folders);
    return catalog.items.filter(isWebsiteNote).map((item) => ({
      id: item.id, path: item.relativeFilePath ?? [...folderPath(item.folderId), item.title].join('/'),
    })).sort((a, b) => a.path.localeCompare(b.path, 'zh-CN'));
  }, [catalog]);
  const needle = query.trim().toLocaleLowerCase();
  const matching = candidates.filter(({ path }) => path.toLocaleLowerCase().includes(needle));

  const open = () => run(async () => {
    const next = await readWebsiteCatalog();
    setCatalog(next);
    setTitle(next.workspace.name);
    setQuery('');
    setLimit(PAGE_SIZE);
    setSelected(new Set());
    setPreview(null);
    setManaging(false);
    setResult(null);
  });

  const prepare = () => {
    if (!catalog || !title.trim() || !selected.size) return;
    void run(async () => {
      const latest = await readWebsiteCatalog(catalog.workspace.id);
      const available = new Set(latest.items.filter(isWebsiteNote).map(({ id }) => id));
      const currentSelection = new Set([...selected].filter((id) => available.has(id)));
      setCatalog(latest);
      setSelected(currentSelection);
      if (currentSelection.size !== selected.size) throw new Error('部分笔记已无法发布，已更新可选范围。');
      setPreview(await previewWebsite(latest, title.trim(), currentSelection));
    });
  };

  const exportLocal = () => {
    if (!catalog || !preview) return;
    void run(async () => {
      setResult(null);
      setExporting(true);
      try {
        const path = await exportWebsite(catalog.workspace.id, title.trim(), selected, preview);
        if (!path) return;
        setCatalog(null);
        setPreview(null);
        setResult({ type: 'local', address: path });
      } catch (error) {
        if (error instanceof WebsitePreviewChangedError) setPreview(null);
        throw error;
      } finally {
        setExporting(false);
      }
    });
  };

  const prepareOnline = async (routeMode: SiteRouteMode | undefined) => {
    if (!catalog || !preview) throw new WebsitePreviewChangedError();
    const workspaceId = catalog.workspace.id;
    const siteTitle = title.trim();
    const resetPreview = (error: unknown): never => {
      if (error instanceof WebsitePreviewChangedError) setPreview(null);
      throw error;
    };
    const prepared = await prepareWebsiteRoutes(catalog, siteTitle, selected, preview, routeMode ?? 'legacy').catch(resetPreview);
    return {
      pagePaths: prepared.plan.pages.filter(({ path }) => path.startsWith('pages/')).map(({ path }) => path),
      publish: async (destination: SiteHostTarget, initialPassword?: SiteAccessPassword, expectedRevisionId?: string | null) => {
        setResult(null);
        const address = await publishHostedWebsite(
          workspaceId, siteTitle, selected, prepared, destination, initialPassword, expectedRevisionId, routeMode,
        ).catch(resetPreview);
        setResult({ type: 'published', address });
      },
    };
  };

  const unpublishOnline = async (destination: SiteHostTarget) => {
    setResult(null);
    await window.electron.transfer.unpublishHostedWebsite(destination);
    setResult({ type: 'unpublished', address: sitePublicUrl(destination) });
  };

  const action = `${settingsStyles.actionButton} ${settingsStyles.testBtn}`;
  const primary = `${settingsStyles.actionButton} ${settingsStyles.saveBtn}`;

  return (
    <section className={settingsStyles.section} aria-label="网站发布">
      <h3 className={settingsStyles.sectionTitle}>网站发布</h3>
      <p className={settingsStyles.sectionDescription}>选择已保存的笔记，生成静态网站或发布到自建服务器。</p>
      {!catalog && !managing && (
        <div className={dataStyles.actions}>
          <button className={action} disabled={disabled} onClick={() => void open()}>
            <Globe size={14} />
            <span>发布为网站</span>
          </button>
          <button className={action} disabled={disabled} onClick={() => setManaging(true)}>自建站点管理</button>
        </div>
      )}
      {managing && (
        <div className={dataStyles.preview}>
          <WebsiteHostingSettings {...{ disabled, target, setTarget, run }} unpublish={unpublishOnline} />
          <div className={dataStyles.actions}>
            <button className={action} disabled={disabled} onClick={() => setManaging(false)}>关闭站点管理</button>
          </div>
        </div>
      )}
      {catalog && !preview && (
        <div className={dataStyles.preview}>
          <label className={styles.field}>
            <span>网站名称</span>
            <input value={title} maxLength={120} disabled={disabled} onChange={(event) => setTitle(event.target.value)} />
          </label>
          <label className={styles.field}>
            <span>查找可发布笔记</span>
            <input type="search" value={query} disabled={disabled} onChange={(event) => {
              setQuery(event.target.value);
              setLimit(PAGE_SIZE);
            }} />
          </label>
          <fieldset className={styles.notes} disabled={disabled}>
            <legend>已选 {selected.size} 篇</legend>
            {matching.length === 0 && <p>{candidates.length ? '没有匹配的笔记。' : '知识库里没有可发布的笔记。'}</p>}
            <ul className={styles.noteList}>
              {matching.slice(0, limit).map(({ id, path }) => (
                <li key={id}>
                  <label className={styles.note}>
                    <input type="checkbox" checked={selected.has(id)} onChange={(event) => {
                      const checked = event.target.checked;
                      setSelected((ids) => {
                        const next = new Set(ids);
                        if (checked) next.add(id);
                        else next.delete(id);
                        return next;
                      });
                    }} />
                    {path}
                  </label>
                </li>
              ))}
            </ul>
            {matching.length > limit && (
              <button className={action} onClick={() => setLimit((count) => count + PAGE_SIZE)}>显示更多</button>
            )}
          </fieldset>
          <div className={dataStyles.actions}>
            <button className={primary} disabled={disabled || !selected.size || !title.trim()} onClick={prepare}>预览发布范围</button>
            <button className={action} disabled={disabled} onClick={() => setCatalog(null)}>关闭发布设置</button>
          </div>
        </div>
      )}
      {catalog && preview && (
        <section className={dataStyles.preview} aria-label="发布范围预览" aria-busy={disabled}>
          <p>将生成 {preview.plan.noteCount} 篇笔记及 {preview.plan.attachments.length} 个引用附件。</p>
          <div className={styles.scope}>
            <ul aria-label="将发布的笔记">
              {candidates.filter(({ id }) => selected.has(id)).map(({ id, path }) => <li key={id}>{path}</li>)}
            </ul>
            {preview.plan.attachments.length > 0 && (
              <ul aria-label="将发布的附件">
                {preview.plan.attachments.map(({ itemId, title: filename }) => <li key={itemId}>{filename}</li>)}
              </ul>
            )}
          </div>
          {preview.plan.warnings.length > 0 && (
            <ul className={dataStyles.warnings} aria-label="发布范围提示">
              {preview.plan.warnings.map((warning, index) => <li key={`${index}-${warning}`}>{warning}</li>)}
            </ul>
          )}
          <WebsiteHostingSettings {...{ disabled, target, setTarget, run }} preparePublication={prepareOnline} unpublish={unpublishOnline} />
          <div className={dataStyles.actions}>
            <button className={action} disabled={disabled} onClick={exportLocal}>{exporting ? '正在生成网站…' : '生成网站'}</button>
            <button className={action} disabled={disabled} onClick={() => setPreview(null)}>返回选择</button>
          </div>
        </section>
      )}
      {result && (
        <div className={dataStyles.result} role="status">
          {result.type === 'local' && (
            <>
              <p>已生成网站，保存于 {result.address}。</p>
              <p>打开目录中的 index.html 浏览。</p>
            </>
          )}
          {result.type === 'published' && (
            <>
              <p>站点已发布。</p>
              <a className={styles.address} aria-label="打开站点" href={result.address} onClick={(event) => {
                event.preventDefault();
                openExternal(result.address);
              }}>{result.address}</a>
            </>
          )}
          {result.type === 'unpublished' && (
            <>
              <p>站点已下线。</p>
              <p className={styles.address}>{result.address}</p>
            </>
          )}
        </div>
      )}
    </section>
  );
};
