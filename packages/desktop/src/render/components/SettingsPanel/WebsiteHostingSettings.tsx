import React, { useState } from 'react';
import {
  parseSiteAccessPassword, parseSiteHostTarget, sitePublicUrl, WEBSITE_REVISION_CHANGED,
  type SiteAccessPassword, type SiteHostTarget, type SitePublicationRevision, type SiteRouteMode,
} from '../../../shared/site-host-target';
import { emptyWebsitePassword, WebsiteAccessSettings, WebsitePasswordFields } from './WebsiteAccessSettings';
import { WebsitePublisherSettings } from './WebsitePublisherSettings';
import { WebsiteHostingAccounts } from './WebsiteHostingAccounts';
import styles from './WebsitePublicationSettings.module.scss';
import settingsStyles from './SettingsPanel.module.scss';
import dataStyles from './DataSettings.module.scss';

interface Props {
  disabled: boolean;
  target: SiteHostTarget;
  setTarget: (target: SiteHostTarget) => void;
  run: (action: () => Promise<void>) => Promise<void>;
  preparePublication?: (routeMode: SiteRouteMode | undefined) => Promise<PreparedPublication>;
  unpublish: (target: SiteHostTarget) => Promise<void>;
}

interface PreparedPublication {
  pagePaths: readonly string[];
  publish: (target: SiteHostTarget, initialPassword?: SiteAccessPassword, expectedRevisionId?: string | null) => Promise<void>;
}

type Confirmation =
  | { action: 'publish'; target: SiteHostTarget; initialPassword?: SiteAccessPassword; review: PublicationReview | null; publish: PreparedPublication['publish'] }
  | { action: 'unpublish'; target: SiteHostTarget };

type PublicationReview = Pick<SitePublicationRevision, 'role' | 'revisionId'> & { added: number; removed: number };

const secondary = `${settingsStyles.actionButton} ${settingsStyles.testBtn}`;
const primary = `${settingsStyles.actionButton} ${settingsStyles.saveBtn}`;
const danger = `${settingsStyles.actionButton} ${settingsStyles.deleteBtn}`;

export function WebsiteHostingSettings({ disabled, target, setTarget, run, preparePublication, unpublish }: Props) {
  const [confirmation, setConfirmation] = useState<Confirmation | null>(null);
  const [initialPassword, setInitialPassword] = useState<SiteAccessPassword | null>(null);

  const updateTarget = (field: keyof SiteHostTarget, value: string) => {
    if (target[field] === value) return;
    if (field !== 'token') setInitialPassword(null);
    if (field === 'origin') {
      setTarget({ ...target, origin: value, token: '' });
      return;
    }
    setTarget({ ...target, [field]: value });
  };

  const confirmTarget = (action: Confirmation['action']) => void run(async () => {
    const destination = parseSiteHostTarget(target);
    if (action === 'unpublish') {
      setConfirmation({ action, target: destination });
      return;
    }
    if (!preparePublication) return;
    const credential = initialPassword ? parseSiteAccessPassword(initialPassword, destination.token) : undefined;
    const revision = await window.electron.transfer.getHostedWebsiteRevision(destination);
    if (credential && revision?.revisionId) throw new Error('该站点已经上线。可以在自建站点管理中设置访问密码。');
    const { pagePaths, publish } = await preparePublication(revision?.routeMode);
    const selected = new Set(pagePaths);
    const current = new Set(revision?.pages);
    const review = revision ? {
      role: revision.role,
      revisionId: revision.revisionId,
      added: pagePaths.filter((path) => !current.has(path)).length,
      removed: revision.pages.filter((path) => !selected.has(path)).length,
    } : null;
    setConfirmation({ action, target: destination, initialPassword: credential, review, publish });
  });

  const submit = () => {
    if (!confirmation) return;
    void run(async () => {
      if (confirmation.action === 'publish') {
        try {
          await confirmation.publish(confirmation.target, confirmation.initialPassword, confirmation.review?.revisionId);
        } catch (error) {
          if (error instanceof Error && error.message.includes(WEBSITE_REVISION_CHANGED)) setConfirmation(null);
          throw error;
        }
        setInitialPassword(null);
      } else {
        await unpublish(confirmation.target);
      }
      setConfirmation(null);
    });
  };

  if (confirmation) {
    const uploading = confirmation.action === 'publish';
    const protectedRelease = uploading && Boolean(confirmation.initialPassword);
    const heading = uploading
      ? (protectedRelease ? '确认受保护发布' : '确认站点发布')
      : '确认站点下线';
    return (
      <section
        className={styles.hosting}
        aria-label={heading}
        aria-busy={disabled}
      >
        <strong>{heading}</strong>
        <p className={styles.address}>{sitePublicUrl(confirmation.target)}</p>
        {uploading ? (
          <>
            <p>{protectedRelease
              ? '站点首次上线即要求访问密码，页面和附件均受保护。'
              : '此次发布沿用已有的访问设置。新站点默认公开，任何知道网址的人都可以访问。'}</p>
            <p>此次选中的内容将替换站点当前版本，未选中的页面会下线。</p>
            {confirmation.review?.revisionId && (
              <>
                <p>已核对站点的当前版本。{confirmation.review.role === 'publisher' && '本次以协作者身份发布。'}</p>
                <p>新增 {confirmation.review.added} 个页面，下线 {confirmation.review.removed} 个现有页面。</p>
              </>
            )}
          </>
        ) : <p>下线后，此地址下的页面和附件将停止对外提供。</p>}
        <div className={dataStyles.actions}>
          <button className={uploading ? primary : danger} disabled={disabled} onClick={submit}>
            {uploading ? (disabled ? '正在发布…' : '确认发布') : (disabled ? '正在下线…' : '确认下线')}
          </button>
          <button className={secondary} disabled={disabled} onClick={() => setConfirmation(null)}>取消</button>
        </div>
      </section>
    );
  }

  return (
    <fieldset className={styles.hosting} disabled={disabled}>
      <legend>自建托管</legend>
      <label className={styles.field}>
        <span>托管服务器地址</span>
        <input type="url" value={target.origin} maxLength={2048} spellCheck={false} placeholder="https://notes.example.com"
          onChange={(event) => updateTarget('origin', event.target.value)} />
      </label>
      <label className={styles.field}>
        <span>站点标识</span>
        <input value={target.site} maxLength={63} spellCheck={false} autoCapitalize="none" placeholder="handbook"
          onChange={(event) => updateTarget('site', event.target.value)} />
      </label>
      <label className={styles.field}>
        <span>发布令牌</span>
        <input type="password" value={target.token} maxLength={256} autoComplete="off"
          onChange={(event) => updateTarget('token', event.target.value)} />
      </label>
      <WebsiteHostingAccounts target={target} selectSite={(site) => updateTarget('site', site)} run={run} />
      {preparePublication && (
        <label className={styles.note}>
          <input type="checkbox" checked={initialPassword !== null}
            onChange={(event) => setInitialPassword(event.target.checked ? emptyWebsitePassword : null)} />
          首次发布即启用密码
        </label>
      )}
      {initialPassword && <WebsitePasswordFields value={initialPassword} setValue={setInitialPassword} />}
      <div className={dataStyles.actions}>
        {preparePublication && <button className={primary} onClick={() => confirmTarget('publish')}>发布到服务器</button>}
        <button className={secondary} onClick={() => confirmTarget('unpublish')}>下线站点</button>
      </div>
      {!preparePublication && (
        <>
          <WebsiteAccessSettings target={target} run={run} />
          <WebsitePublisherSettings target={target} run={run} />
        </>
      )}
    </fieldset>
  );
}
