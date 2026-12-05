// ================================
// 多设备同步设置：共享文件夹、加密网络中继、设备与定时同步
// ================================

import React, { useCallback, useEffect, useState } from 'react';
import { AlertCircle, FolderOpen, Lock, Network, RefreshCw, Unplug } from 'lucide-react';
import { parseVaultSyncScope, vaultSyncAttachmentKinds, vaultSyncAttachmentLabels,
  type VaultSyncAttachmentKind } from '@code-reader/vault-sync/scope';
import type { SyncFolderInspection, SyncStatus } from '../../types/electron';
import { refreshAfterSync } from '../../lib/sync/refresh';
import { ConfirmDialog } from '../InputDialog';
import { SettingSelect, SettingToggle } from './SettingControls';
import { SyncHubSettings } from './SyncHubSettings';
import { AutomaticPreferenceStatus } from './AutomaticPreferenceStatus';
import { SyncHistory } from './SyncHistory';
import { BookmarkSyncPanel } from '@code-reader/vault-views/bookmark-panel';
import bookmarkStyles from '@code-reader/vault-views/bookmarks.module.scss';
import { synchronizeBookmarkShelf } from '@code-reader/vault-sync/bookmark-sync';
import { managedVaultConnection } from '@code-reader/vault-sync/hub';
import styles from './SettingsPanel.module.scss';
import dataStyles from './DataSettings.module.scss';

const INTERVAL_OPTIONS = [
  { value: '5', label: '每 5 分钟' },
  { value: '15', label: '每 15 分钟' },
  { value: '30', label: '每 30 分钟' },
  { value: '60', label: '每小时' },
];

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function formatTime(iso: string | null): string {
  return iso ? new Date(iso).toLocaleString('zh-CN', { hour12: false }) : '从未';
}

/** 上次同步结果的说明 */
export function describeLastSync(status: SyncStatus): string {
  if (status.lastError) return `上次同步失败（${formatTime(status.lastSyncAt)}）：${status.lastError}`;
  if (!status.lastResult) return `上次同步：${formatTime(status.lastSyncAt)}`;
  const { exported, applied, conflicts, merged = 0, deferred, blockedPaths } = status.lastResult;
  const parts = [`发出 ${exported} 项修改`, `收到 ${applied} 项修改`];
  if (merged > 0) parts.push(`自动合并了 ${merged} 篇 Markdown`);
  if (conflicts > 0) parts.push(`${conflicts} 处冲突已另存为“冲突副本”`);
  if (deferred > 0) parts.push(status.sourceFolder ? `${deferred} 项修改等待下一次同步` : `${deferred} 批修改等待附件同步完成`);
  if (blockedPaths?.length) parts.push(`${blockedPaths.length} 项路径被同名文件或目录占用（${blockedPaths.slice(0, 3).join('、')}）`);
  return `上次同步：${formatTime(status.lastSyncAt)}，${parts.join('，')}`;
}

export const SyncSettings: React.FC = () => {
  const [status, setStatus] = useState<SyncStatus | null>(null);
  const [networkEditing, setNetworkEditing] = useState(false);
  const [networkAddress, setNetworkAddress] = useState('');
  const [networkToken, setNetworkToken] = useState('');
  const [networkPassphrase, setNetworkPassphrase] = useState('');
  const [hubOpen, setHubOpen] = useState(false);
  const [managedGrantAddress, setManagedGrantAddress] = useState<string>();
  const [scopeFolders, setScopeFolders] = useState<string | null>(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [excludedAttachments, setExcludedAttachments] = useState<readonly VaultSyncAttachmentKind[]>([]);
  const [inspection, setInspection] = useState<SyncFolderInspection | null>(null);
  const [passphrase, setPassphrase] = useState('');
  const [confirmPassphrase, setConfirmPassphrase] = useState('');
  const [deviceName, setDeviceName] = useState('');
  const [busy, setBusy] = useState(false);
  const [confirmDisconnect, setConfirmDisconnect] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const reload = useCallback(async () => {
    const next = await window.electron.sync.getStatus();
    setStatus(next);
    setDeviceName(next.deviceName);
  }, []);

  useEffect(() => {
    reload().catch((e: unknown) => setError(errorMessage(e)));
  }, [reload]);

  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
      await reload().catch(() => undefined);
    }
  };

  const chooseFolder = () =>
    run(async () => {
      setNetworkEditing(false);
      setNetworkToken('');
      setNetworkPassphrase('');
      setManagedGrantAddress(undefined);
      setPassphrase('');
      setConfirmPassphrase('');
      setInspection(await window.electron.sync.chooseFolder());
    });

  const connect = () =>
    run(async () => {
      if (!inspection) return;
      if (!inspection.exists && passphrase && passphrase !== confirmPassphrase) throw new Error('两次输入的口令不一致');
      const result = await window.electron.sync.connect({ folder: inspection.folder, passphrase: passphrase || undefined });
      setInspection(null);
      setPassphrase('');
      setConfirmPassphrase('');
      if (!status?.sourceFolder && result.changedItemIds.length > 0) await refreshAfterSync(result.changedItemIds);
    });

  const syncNow = () =>
    run(async () => {
      const result = await window.electron.sync.runNow();
      if (!status?.sourceFolder && result.changedItemIds.length > 0) await refreshAfterSync(result.changedItemIds);
    });

  const saveDeviceName = () => {
    if (!status || !deviceName.trim() || deviceName.trim() === status.deviceName) return;
    void run(() => window.electron.sync.update({ deviceName }));
  };

  const networkEndpoint = status?.networkEndpoint;
  const hubAddress = networkEndpoint?.replace(/\/vaults\/[0-9a-f-]{36}$/u, '');
  const connected = !!(status?.folder || networkEndpoint);
  const showNetworkCredentials = networkEditing || !!status?.needsNetworkCredentials;
  const canConnectNetwork = !busy && !status?.running && Boolean((networkEndpoint ?? networkAddress).trim() &&
    networkToken.trim() && networkPassphrase.trim() && (!managedGrantAddress || managedGrantAddress === (networkEndpoint ?? networkAddress)));
  const canUseNetwork = Boolean(status?.networkAvailable && !status.folder);
  const canUseHub = (endpoint: string) => canUseNetwork && (!networkEndpoint || endpoint === networkEndpoint);
  const useHub = (endpoint: string, token: string) => {
    if (!canUseHub(endpoint)) return;
    setInspection(null);
    setNetworkEditing(true);
    setNetworkAddress(endpoint);
    setNetworkToken(token);
    setManagedGrantAddress(endpoint);
    setNetworkPassphrase('');
  };
  const connectNetwork = () => run(async () => {
    try {
      await window.electron.sync.connectNetwork({ endpoint: networkEndpoint ?? networkAddress,
        token: networkToken, passphrase: networkPassphrase });
      setNetworkEditing(false);
      setNetworkAddress('');
    } finally {
      setNetworkToken('');
      setNetworkPassphrase('');
      setManagedGrantAddress(undefined);
    }
  });

  const saveScope = () => run(async () => {
    if (scopeFolders === null) return;
    const scope = parseVaultSyncScope({ excludedFolders: scopeFolders.split(/\r?\n/u), excludedAttachments });
    await window.electron.sync.update({ scope });
    setScopeFolders(scope.excludedFolders.join('\n'));
    setExcludedAttachments(scope.excludedAttachments);
  });

  return (
    <div className={styles.settingsTab}>
      <div className={styles.section}>
        <h3 className={styles.sectionTitle}>{status?.sourceFolder ? '原目录同步' : '多设备同步'}</h3>
        <p className={styles.sectionDescription}>
          {status?.sourceFolder
            ? '各设备打开自己的知识库目录，再连接同一个共享文件夹或加密中继。Markdown 中互不重叠的改动可自动合并，其余冲突保留副本。'
            : '选择由 iCloud Drive、Dropbox、Syncthing 或 NAS 等工具共享的文件夹，在各设备连接同一个文件夹。同步条目、标签、文件夹和附件，并发改稿会保留冲突副本。'}
        </p>
        {status?.sourceFolder && <p className={styles.sectionDescription}>{status.sourceFolder}</p>}
        {error && (
          <div className={styles.errorBanner} role="alert">
            <AlertCircle size={14} />
            <span>{error}</span>
          </div>
        )}

        {status && (
          <div className={styles.settingsList}>
            <div className={styles.settingItem}>
              <div className={styles.settingInfo}>
                <span className={styles.settingLabel}>本机名称</span>
                <span className={styles.settingDescription}>显示在其他设备的设备列表与冲突副本标题中</span>
              </div>
              <input
                className={styles.settingInput}
                value={deviceName}
                aria-label="本机名称"
                onChange={(event) => setDeviceName(event.target.value)}
                onBlur={saveDeviceName}
              />
            </div>
          </div>
        )}
      </div>

      <AutomaticPreferenceStatus />

      {status?.sourceFolder && <div className={styles.section}>
        <button type="button" className={styles.actionButton} aria-expanded={scopeFolders !== null} disabled={busy || status.running}
          onClick={() => {
            if (scopeFolders !== null) { setScopeFolders(null); return; }
            setScopeFolders(status.scope.excludedFolders.join('\n'));
            setExcludedAttachments(status.scope.excludedAttachments);
          }}>同步范围</button>
        {scopeFolders !== null && <form className={`${dataStyles.preview} ${styles.syncScope}`} onSubmit={(event) => {
          event.preventDefault();
          if (!busy && !status.running) void saveScope();
        }}>
          <p className={styles.sectionDescription}>设置只影响此设备，从下次同步开始生效。已同步的文件会保留。</p>
          <label>
            排除的目录
            <textarea className={styles.settingInput} aria-label="排除的目录" rows={3} spellCheck={false} value={scopeFolders}
              placeholder="每行一个库内目录，如 资料/原件" disabled={busy || status.running}
              onChange={(event) => setScopeFolders(event.target.value)} />
          </label>
          <div className={styles.syncScopeTypes} role="group" aria-label="同步的附件类型">
            {vaultSyncAttachmentKinds.map((kind) => <label key={kind}>
              <input type="checkbox" aria-label={`同步${vaultSyncAttachmentLabels[kind]}`} checked={!excludedAttachments.includes(kind)}
                disabled={busy || status.running} onChange={(event) => {
                  const included = event.target.checked;
                  setExcludedAttachments((current) => included ? current.filter((value) => value !== kind) : [...current, kind]);
                }} />{vaultSyncAttachmentLabels[kind]}
            </label>)}
          </div>
          <div className={dataStyles.actions}>
            <button type="submit" className={`${styles.actionButton} ${styles.saveBtn}`} disabled={busy || status.running}>保存同步范围</button>
          </div>
        </form>}
      </div>}

      {status?.sourceFolder && connected && <div className={styles.section}>
        <button type="button" className={styles.actionButton} aria-expanded={historyOpen}
          onClick={() => setHistoryOpen(!historyOpen)}>同步历史</button>
        {historyOpen && <SyncHistory key={status.folderId} devices={status.devices} />}
      </div>}
      {status?.sourceFolder && networkEndpoint && managedVaultConnection(networkEndpoint) && <div className={styles.section}>
        <BookmarkSyncPanel className={bookmarkStyles.sync} key={networkEndpoint} synchronize={async (passphrase, choice) => {
          const { id } = await window.electron.workspace.getCurrent();
          return synchronizeBookmarkShelf(id, passphrase, {
            read: () => window.electron.sync.readPrivateBookmarks(id),
            write: (binding, revision, payload) => window.electron.sync.savePrivateBookmarks(id, binding, revision, payload),
          }, choice);
        }} />
      </div>}

      {status && !connected && (
        <div className={styles.section}>
          <h3 className={styles.sectionTitle}>连接同步文件夹</h3>
          <div className={dataStyles.actions}>
            <button className={styles.addBtn} disabled={busy} onClick={() => void chooseFolder()}>
              <FolderOpen size={14} />
              <span>选择同步文件夹…</span>
            </button>
          </div>
          {inspection && (
            <div className={dataStyles.preview} aria-label="同步文件夹">
              <p>{inspection.folder}</p>
              <p>
                {inspection.exists
                  ? `已有同步数据（${inspection.devices} 台设备）${inspection.encrypted ? '，已加密' : ''}，连接后会合并本机与文件夹中的内容`
                  : status.sourceFolder ? '新的同步文件夹，连接后上传本机纳入同步范围的文件' : '新的同步文件夹，连接后上传本机的全部内容'}
              </p>
              {(inspection.encrypted || !inspection.exists) && (
                <input
                  type="password"
                  className={styles.settingInput}
                  value={passphrase}
                  placeholder={inspection.exists ? '同步口令' : '同步口令（可选，填写即启用加密）'}
                  aria-label="同步口令"
                  onChange={(event) => setPassphrase(event.target.value)}
                />
              )}
              {!inspection.exists && passphrase && (
                <input
                  type="password"
                  className={styles.settingInput}
                  value={confirmPassphrase}
                  placeholder="再次输入口令"
                  aria-label="确认同步口令"
                  onChange={(event) => setConfirmPassphrase(event.target.value)}
                />
              )}
              {!inspection.exists && passphrase && (
                <p>口令无法找回：忘记后其他设备将无法加入，已同步的数据仍保留在各设备上。</p>
              )}
              <div className={dataStyles.actions}>
                <button
                  className={`${styles.actionButton} ${styles.saveBtn}`}
                  disabled={busy || (inspection.encrypted && !passphrase)}
                  onClick={() => void connect()}
                >
                  <span>{busy ? '正在同步…' : inspection.exists ? '加入并同步' : '创建并同步'}</span>
                </button>
                <button className={`${styles.actionButton} ${styles.testBtn}`} disabled={busy} onClick={() => setInspection(null)}>
                  <span>取消</span>
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {status && (
        <div className={styles.section}>
          {canUseNetwork && <h3 className={styles.sectionTitle}>网络同步</h3>}
          {canUseNetwork && !networkEndpoint && <p className={styles.sectionDescription}>各设备连接同一个中继，使用同一个同步口令解密内容。</p>}
          {!hubOpen ? <div className={dataStyles.actions}>
            <button type="button" className={styles.addBtn} disabled={busy} onClick={() => setHubOpen(true)}>账号同步…</button>
          </div> : <SyncHubSettings endpoint={hubAddress !== networkEndpoint ? hubAddress ?? '' : ''}
            deviceName={status.deviceName} disabled={busy} canUse={canUseHub} onUse={useHub} onClose={() => setHubOpen(false)} />}
          {canUseNetwork && !showNetworkCredentials && <div className={dataStyles.actions}>
            <button className={styles.addBtn} disabled={busy || status.running} onClick={() => {
              setError(null);
              setInspection(null);
              setPassphrase('');
              setConfirmPassphrase('');
              setNetworkEditing(true);
            }}>
              <Network size={14} />
              <span>{networkEndpoint ? '更新网络凭据' : '连接网络同步…'}</span>
            </button>
          </div>}
          {canUseNetwork && showNetworkCredentials && <form className={dataStyles.preview} onSubmit={(event) => {
            event.preventDefault();
            if (canConnectNetwork) void connectNetwork();
          }}>
            {status.needsNetworkCredentials && <p>本次会话需要重新输入连接令牌和同步口令。</p>}
            {!networkEndpoint && <input className={styles.settingInput} aria-label="中继地址" placeholder="https://relay.example.com"
              autoComplete="off" disabled={busy} value={networkAddress} onChange={(event) => {
                setNetworkAddress(event.target.value);
                if (managedGrantAddress) { setNetworkToken(''); setManagedGrantAddress(undefined); }
              }} />}
            <input type="password" className={styles.settingInput} aria-label="连接令牌" placeholder="连接令牌"
              autoComplete="off" disabled={busy} value={networkToken} onChange={(event) => setNetworkToken(event.target.value)} />
            <input type="password" className={styles.settingInput} aria-label="网络同步口令" placeholder="网络同步口令"
              autoComplete="off" disabled={busy} value={networkPassphrase} onChange={(event) => setNetworkPassphrase(event.target.value)} />
            <div className={dataStyles.actions}>
              <button type="submit" className={`${styles.actionButton} ${styles.saveBtn}`} disabled={!canConnectNetwork}>
                {networkEndpoint ? '更新并同步' : '连接并同步'}
              </button>
              {!status.needsNetworkCredentials && <button type="button" className={`${styles.actionButton} ${styles.testBtn}`} disabled={busy} onClick={() => {
                setNetworkEditing(false);
                setNetworkToken('');
                setNetworkPassphrase('');
                setManagedGrantAddress(undefined);
              }}>取消</button>}
            </div>
          </form>}
        </div>
      )}

      {status && connected && (
        <div className={styles.section}>
          <h3 className={styles.sectionTitle}>
            {networkEndpoint ? '同步中继' : '同步文件夹'} {status.encrypted && <Lock size={13} aria-label="已加密" />}
          </h3>
          <p className={styles.workspacePath}>{networkEndpoint ?? status.folder}</p>
          {status.needsPassphrase && (
            <div className={dataStyles.preview}>
              <p>同步文件夹已加密，本机需要输入口令后才能同步。</p>
              <input
                type="password"
                className={styles.settingInput}
                value={passphrase}
                placeholder="同步口令"
                aria-label="同步口令"
                onChange={(event) => setPassphrase(event.target.value)}
              />
              <div className={dataStyles.actions}>
                <button
                  className={`${styles.actionButton} ${styles.saveBtn}`}
                  disabled={busy || !passphrase}
                  onClick={() =>
                    void run(async () => {
                      await window.electron.sync.providePassphrase(passphrase);
                      setPassphrase('');
                    })
                  }
                >
                  <span>解锁</span>
                </button>
              </div>
            </div>
          )}
          <div className={styles.settingsList}>
            <SettingToggle
              label="自动同步"
              description="启动后约半分钟同步一次，之后按间隔定时同步"
              checked={status.enabled}
              onChange={(enabled) => void run(() => window.electron.sync.update({ enabled }))}
            />
            <SettingSelect
              label="同步间隔"
              value={String(status.intervalMinutes)}
              options={INTERVAL_OPTIONS}
              disabled={!status.enabled}
              onChange={(value) => void run(() => window.electron.sync.update({ intervalMinutes: Number(value) }))}
            />
          </div>
          <p className={styles.sectionDescription} aria-label="上次同步">
            {describeLastSync(status)}
          </p>
          <div className={dataStyles.actions}>
            <button
              className={`${styles.actionButton} ${styles.saveBtn}`}
              disabled={busy || status.running || status.needsPassphrase || status.needsNetworkCredentials}
              onClick={() => void syncNow()}
            >
              <RefreshCw size={14} />
              <span>{busy || status.running ? '正在同步…' : '立即同步'}</span>
            </button>
            <button className={`${styles.actionButton} ${styles.deleteBtn}`} disabled={busy} onClick={() => setConfirmDisconnect(true)}>
              <Unplug size={14} />
              <span>断开</span>
            </button>
          </div>

          <h4 className={styles.sectionTitle}>设备</h4>
          {status.devices.length === 0 ? (
            <p className={styles.sectionDescription}>{networkEndpoint ? '本次会话尚未读取到同步设备' : '同步文件夹中还没有设备'}</p>
          ) : (
            <ul className={dataStyles.backupList} aria-label="同步设备">
              {status.devices.map((device) => (
                <li key={device.deviceId} className={dataStyles.backupRow}>
                  <span className={dataStyles.backupName}>
                    {device.name}
                    {device.deviceId === status.deviceId && '（本机）'}
                  </span>
                  <span className={dataStyles.backupMeta}>
                    {device.lastSeq} 批修改 · 最近 {formatTime(device.updatedAt)}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      <ConfirmDialog
        isOpen={confirmDisconnect}
        title="断开同步"
        message={networkEndpoint ? '断开后本机不再与中继交换修改，本机和中继中的数据都保留。之后可以重新连接。'
          : '断开后本机不再与同步文件夹交换修改，本机与文件夹中的数据都保留；之后可以重新连接。'}
        onConfirm={() => {
          setConfirmDisconnect(false);
          void run(() => window.electron.sync.disconnect());
        }}
        onCancel={() => setConfirmDisconnect(false)}
      />
    </div>
  );
};
