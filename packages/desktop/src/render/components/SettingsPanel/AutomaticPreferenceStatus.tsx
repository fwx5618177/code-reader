import React, { useState, useSyncExternalStore } from 'react';
import { preferenceConflictLabel } from '@code-reader/vault-sync/preference-auto';
import { automaticPreferences } from '../../services/automaticPreferences';
import styles from './SettingsPanel.module.scss';
import dataStyles from './DataSettings.module.scss';

export function AutomaticPreferenceStatus() {
  const status = useSyncExternalStore(automaticPreferences.subscribe, automaticPreferences.snapshot);
  const [stopError, setStopError] = useState('');
  const [stopping, setStopping] = useState(false);
  if (!status.binding && !stopError) return null;
  return <div className={dataStyles.preview} aria-label="自动偏好同步状态">
    {status.binding && <>
      <p>{status.binding.account} · {status.running ? '正在同步偏好' : '已开启自动偏好同步'}</p>
      {status.lastSyncAt && <p>上次同步 {new Date(status.lastSyncAt).toLocaleString()}</p>}
      {status.conflicts.length > 0 && <p role="alert">两端都修改了{status.conflicts.map(preferenceConflictLabel).join('、')}。</p>}
      {status.error && <p role="alert">{status.error}</p>}
      <div className={dataStyles.actions}>
        {status.conflicts.length ? <>
          <button type="button" className={styles.actionButton} disabled={status.running || stopping} onClick={() => void automaticPreferences.sync('local')}>保留本机冲突项</button>
          <button type="button" className={styles.actionButton} disabled={status.running || stopping} onClick={() => void automaticPreferences.sync('remote')}>采用远端冲突项</button>
        </> : <button type="button" className={styles.actionButton} disabled={status.running || stopping} onClick={() => void automaticPreferences.sync()}>立即同步偏好</button>}
        <button type="button" className={styles.actionButton} disabled={stopping} onClick={() => {
          setStopping(true);
          setStopError('');
          void automaticPreferences.disable().catch((error: unknown) => setStopError(error instanceof Error ? error.message : '暂时无法清理偏好同步授权'))
            .finally(() => setStopping(false));
        }}>停止自动偏好同步</button>
      </div>
    </>}
    {stopError && <p role="alert">{stopError}</p>}
  </div>;
}
