import { useState, useSyncExternalStore } from 'react';
import { preferenceConflictLabel } from '@code-reader/vault-sync/preference-auto';
import { automaticPreferences } from './automatic-preferences';
import workspace from '../Workspace.module.scss';
import styles from './SyncPanel.module.scss';

export function AutomaticPreferenceStatus() {
  const status = useSyncExternalStore(automaticPreferences.subscribe, automaticPreferences.snapshot);
  const [stopError, setStopError] = useState('');
  const [stopping, setStopping] = useState(false);
  if (!status.binding && !stopError) return null;
  return <section className={styles.account} aria-label="自动偏好同步状态">
    {status.binding && <>
      <p className={styles.description}>{status.binding.account} · {status.running ? '正在同步偏好' : '已开启自动偏好同步'}</p>
      {status.lastSyncAt && <p className={styles.description}>上次同步 {new Date(status.lastSyncAt).toLocaleString()}</p>}
      {status.conflicts.length > 0 && <p className={styles.error} role="alert">两端都修改了{status.conflicts.map(preferenceConflictLabel).join('、')}。</p>}
      {status.error && <p className={styles.error} role="alert">{status.error}</p>}
      <div className={styles.actions}>
        {status.conflicts.length ? <>
          <button type="button" className={workspace.secondary} disabled={status.running || stopping} onClick={() => void automaticPreferences.sync('local')}>保留本机冲突项</button>
          <button type="button" className={workspace.secondary} disabled={status.running || stopping} onClick={() => void automaticPreferences.sync('remote')}>采用远端冲突项</button>
        </> : <button type="button" className={workspace.secondary} disabled={status.running || stopping} onClick={() => void automaticPreferences.sync()}>立即同步偏好</button>}
        <button type="button" className={workspace.secondary} disabled={stopping} onClick={() => {
          setStopping(true);
          setStopError('');
          void automaticPreferences.disable().catch((error: unknown) => setStopError(error instanceof Error ? error.message : '暂时无法清理偏好同步授权'))
            .finally(() => setStopping(false));
        }}>停止自动偏好同步</button>
      </div>
    </>}
    {stopError && <p className={styles.error} role="alert">{stopError}</p>}
  </section>;
}
