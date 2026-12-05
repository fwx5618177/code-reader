import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { SyncHubClient } from '@code-reader/vault-sync/hub';
import { openUserPreferences, sealUserPreferences, type PreferenceAppearance, type UserPreferences } from '@code-reader/vault-sync/preferences';
import { canRenewAutomaticPreferences } from '@code-reader/vault-sync/preference-auto';
import { appearanceEvent, loadAppearance, saveAppearance } from '../appearance';
import { automaticPreferences } from './automatic-preferences';
import workspace from '../Workspace.module.scss';
import styles from './SyncPanel.module.scss';

interface LoadedPreferences { revision: string | null; data: UserPreferences; updatedAt?: number }
const labels = { system: '跟随系统', light: '浅色', dark: '深色' };

export function PersonalPreferences({ client, account, session, disabled }:
{ client: SyncHubClient; account: string; session: string; disabled: boolean }) {
  const [local, setLocal] = useState(loadAppearance);
  const automatic = useSyncExternalStore(automaticPreferences.subscribe, automaticPreferences.snapshot);
  const [passphrase, setPassphrase] = useState('');
  const [loaded, setLoaded] = useState<LoadedPreferences | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const working = useRef(false);
  const locked = disabled || busy;

  useEffect(() => {
    const refresh = () => setLocal(loadAppearance());
    window.addEventListener(appearanceEvent, refresh);
    return () => window.removeEventListener(appearanceEvent, refresh);
  }, []);

  async function run(operation: () => void | Promise<void>) {
    if (working.current || disabled) return;
    working.current = true;
    setBusy(true);
    setMessage('');
    setError('');
    try { await operation(); }
    catch (failure) { setError(failure instanceof Error ? failure.message : '偏好同步操作失败'); }
    finally { working.current = false; setBusy(false); }
  }

  function load() {
    void run(async () => {
      setLoaded(null);
      const saved = await client.readPreferences(session);
      setLoaded(saved ? { revision: saved.revision, updatedAt: saved.updatedAt,
        data: await openUserPreferences(account, passphrase, saved.payload) } : { revision: null, data: {} });
    });
  }

  function updateLocal(value: PreferenceAppearance) {
    saveAppearance(value);
    setLocal(value);
  }

  function publish() {
    if (!loaded) return;
    void run(async () => {
      // 手机更新外观时保留账号里的桌面排版。
      const data = { ...loaded.data, appearance: loadAppearance() };
      const payload = await sealUserPreferences(account, passphrase, data);
      const result = await client.savePreferences(session, loaded.revision, payload);
      setLoaded({ revision: result.revision, updatedAt: result.updatedAt, data });
      setMessage('本机外观已保存到帐号。');
    });
  }

  const remote = loaded?.data.appearance;
  const renewing = automatic.binding && canRenewAutomaticPreferences(automatic.binding, client.endpoint, account);
  return <div className={styles.account} aria-label="个人偏好同步">
    <div className={styles.actions} role="group" aria-label="本机外观">
      <label className={styles.password}>主题
        <select className={styles.appearanceSelect} value={local.mode} disabled={locked} onChange={(event) => {
          const mode = event.currentTarget.value as PreferenceAppearance['mode'];
          void run(() => updateLocal({ ...local, mode }));
        }}>{Object.entries(labels).map(([mode, label]) => <option key={mode} value={mode}>{label}</option>)}</select>
      </label>
      <label className={styles.password}>强调色
        <input type="color" value={local.accent} disabled={locked} onChange={(event) => {
          const accent = event.currentTarget.value;
          void run(() => updateLocal({ ...local, accent }));
        }} />
      </label>
      <label className={styles.toggle}><input type="checkbox" checked={local.reduceMotion} disabled={locked} onChange={(event) => {
        const reduceMotion = event.currentTarget.checked;
        void run(() => updateLocal({ ...local, reduceMotion }));
      }} />减少动画</label>
    </div>
    <label className={styles.password}>偏好加密口令
      <input type="password" autoComplete="off" maxLength={256} disabled={locked} value={passphrase}
        placeholder="至少 12 个字符" onChange={(event) => {
          setPassphrase(event.currentTarget.value); setLoaded(null); setMessage(''); setError('');
        }} />
    </label>
    <button className={workspace.secondary} type="button" disabled={locked || passphrase.trim().length < 12} onClick={load}>读取远端偏好</button>
    {loaded && <>
      <p className={styles.description}>{remote ? `${labels[remote.mode]} · ${remote.accent}` : '帐号暂无远端外观。'}</p>
      <div className={styles.actions}>
        <button className={workspace.secondary} type="button" disabled={locked} onClick={publish}>保存本机偏好</button>
        <button className={workspace.primary} type="button" disabled={locked || !remote} onClick={() => void run(() => {
          if (!remote) return;
          updateLocal(remote);
          setMessage('外观已应用到本机。');
        })}>应用远端偏好</button>
      </div>
      {(!automatic.binding || renewing) && <>
        <p className={styles.description}>{renewing ? '继续合并上次同步后的外观改动。' : '首次以远端已有外观为准，之后在应用打开时自动同步。'}</p>
        <button className={workspace.secondary} type="button" disabled={locked}
          onClick={() => void run(() => automaticPreferences.enable(client.endpoint, account, session, passphrase, ['appearance']))}>
          {renewing ? '重新授权自动偏好同步' : '开启自动偏好同步'}
        </button>
      </>}
    </>}
    {busy && <p className={styles.description} role="status">正在处理偏好档案…</p>}
    {message && <p className={styles.description} role="status">{message}</p>}
    {error && <p className={styles.error} role="alert">{error}</p>}
  </div>;
}
