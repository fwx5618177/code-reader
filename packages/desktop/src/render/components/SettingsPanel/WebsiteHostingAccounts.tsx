import React, { useEffect, useState } from 'react';
import {
  parseSiteHostCredentials, SITE_HOST_ACCOUNT_TOKEN_PREFIX,
  type SiteHostTarget, type SiteHostingAccount, type SiteHostingAccountChange,
  type SiteHostingAccountReceipt, type SiteHostingAccountSites,
} from '../../../shared/site-host-target';
import styles from './WebsitePublicationSettings.module.scss';
import settingsStyles from './SettingsPanel.module.scss';
import dataStyles from './DataSettings.module.scss';

const secondary = `${settingsStyles.actionButton} ${settingsStyles.testBtn}`;
const primary = `${settingsStyles.actionButton} ${settingsStyles.saveBtn}`;

interface Props {
  target: SiteHostTarget;
  selectSite: (site: string) => void;
  run: (operation: () => Promise<void>) => Promise<void>;
}

export function WebsiteHostingAccounts({ target, selectSite, run }: Props) {
  const [snapshot, setSnapshot] = useState<SiteHostingAccountSites>();
  const [accounts, setAccounts] = useState<SiteHostingAccount[]>();
  const [name, setName] = useState('');
  const [receipt, setReceipt] = useState<SiteHostingAccountReceipt>();
  const [confirmation, setConfirmation] = useState<{ account: SiteHostingAccount; type: 'rotate' | 'revoke' }>();
  useEffect(() => {
    setSnapshot(undefined);
    setAccounts(undefined);
    setReceipt(undefined);
    setConfirmation(undefined);
  }, [target.origin, target.token]);

  if (!target.origin.trim() || !target.token) return null;
  if (target.token.startsWith(SITE_HOST_ACCOUNT_TOKEN_PREFIX)) {
    return <div className={styles.publisherDetail}>
      <div className={dataStyles.actions}>
        <button className={secondary} type="button" onClick={() => void run(async () => {
          setSnapshot(await window.electron.transfer.getHostedWebsiteAccountSites(parseSiteHostCredentials(target)));
        })}>{snapshot ? '刷新账号站点' : '连接托管账号'}</button>
      </div>
      {snapshot && <>
        <strong>{snapshot.account.name}</strong>
        <label className={styles.field}>
          <span>选择账号站点</span>
          <select value={snapshot.sites.includes(target.site) ? target.site : ''} onChange={(event) => selectSite(event.currentTarget.value)}>
            <option value="">填写新站点标识</option>
            {snapshot.sites.map((site) => <option key={site} value={site}>{site}</option>)}
          </select>
        </label>
      </>}
    </div>;
  }

  const change = (input: SiteHostingAccountChange) => void run(async () => {
    const result = await window.electron.transfer.changeHostedWebsiteAccount(parseSiteHostCredentials(target), input);
    setAccounts((before) => [...(before ?? []).filter(({ id }) => id !== result.account.id), result.account]
      .sort((a, b) => a.name.localeCompare(b.name)));
    setReceipt(result);
    setConfirmation(undefined);
    setName('');
  });

  return <details className={styles.publisherDetail}>
    <summary>托管账号管理</summary>
    <div className={dataStyles.actions}>
      <button className={secondary} type="button" onClick={() => void run(async () => {
        setAccounts(await window.electron.transfer.getHostedWebsiteAccounts(parseSiteHostCredentials(target)));
      })}>读取托管账号</button>
    </div>
    {accounts && <>
      <label className={styles.field}>
        <span>新账号名称</span><input value={name} maxLength={64} onChange={(event) => setName(event.currentTarget.value)} />
      </label>
      <button className={primary} type="button" disabled={!name.trim()} onClick={() => change({ type: 'create', name })}>创建托管账号</button>
      <ul className={styles.passwordList}>{accounts.map((account) => <li key={account.id}>
        <span>{account.name}{account.enabled ? '' : '（已停用令牌）'}</span>
        <div className={dataStyles.actions}>
          <button className={secondary} type="button" onClick={() => setConfirmation({ account, type: 'rotate' })}>签发新令牌</button>
          <button className={secondary} type="button" disabled={!account.enabled} onClick={() => setConfirmation({ account, type: 'revoke' })}>停用令牌</button>
        </div>
      </li>)}</ul>
    </>}
    {confirmation && <div className={styles.publisherDetail}>
      <p>{confirmation.account.name}的现有令牌将失效，正在上传的版本将取消。</p>
      <div className={dataStyles.actions}>
        <button className={primary} type="button" onClick={() => change({ type: confirmation.type, id: confirmation.account.id })}>确认</button>
        <button className={secondary} type="button" onClick={() => setConfirmation(undefined)}>取消</button>
      </div>
    </div>}
    {receipt?.token && <div className={styles.publisherDetail}>
      <label className={styles.field}>
        <span>{receipt.account.name}的令牌（仅本次显示）</span>
        <input readOnly value={receipt.token} spellCheck={false} autoComplete="off" onFocus={(event) => event.currentTarget.select()} />
      </label>
      <button className={secondary} type="button" onClick={() => setReceipt(undefined)}>收起令牌</button>
    </div>}
  </details>;
}
