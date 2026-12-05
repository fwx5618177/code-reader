import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { FolderOpen, RefreshCw, X } from 'lucide-react';
import type { VaultSyncResult } from '@code-reader/vault-sync/engine';
import type { SyncFolderInfo } from '@code-reader/vault-sync/protocol';
import { defaultVaultSyncScope, parseVaultSyncScope, vaultSyncAttachmentKinds, vaultSyncAttachmentLabels,
  type VaultSyncAttachmentKind, type VaultSyncScope } from '@code-reader/vault-sync/scope';
import { mobileVault, type SyncCredentials, type SyncCredentialTarget, type SyncTransport, type VaultFolder } from '../native-vault';
import { runVaultOperation } from '../vault-operation';
import { AccountSync } from './AccountSync';
import { AutomaticPreferenceStatus } from './AutomaticPreferenceStatus';
import { SyncHistory } from './SyncHistory';
import { BookmarkSyncPanel } from '@code-reader/vault-views/bookmark-panel';
import bookmarkStyles from '@code-reader/vault-views/bookmarks.module.scss';
import { synchronizeBookmarkShelf } from '@code-reader/vault-sync/bookmark-sync';
import type { MobileSyncSession } from './mobile-session';
import workspace from '../Workspace.module.scss';
import styles from './SyncPanel.module.scss';

interface Connection {
  remoteId: string;
  automatic: boolean;
  remembered?: boolean;
}

interface RelayConnection extends Connection { endpoint: string }
interface Preferences {
  active: SyncTransport | null;
  folder?: Connection;
  relay?: RelayConnection;
  scope?: VaultSyncScope;
}

interface Selection {
  folder: VaultFolder;
  info: SyncFolderInfo | null | undefined;
}

interface SyncPanelProps {
  vault: VaultFolder;
  open: boolean;
  available: boolean;
  close(): void;
  refresh(vault: VaultFolder): void;
}

function key(vaultId: string): string {
  return 'code-reader.sync.' + vaultId;
}

function connection(value: unknown): Connection | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const { remoteId, automatic, remembered } = value as Partial<Connection>;
  if (typeof remoteId !== 'string' || typeof automatic !== 'boolean') return undefined;
  return { remoteId, automatic, remembered: typeof remembered === 'boolean' ? remembered : undefined };
}

function preference(vaultId: string): Preferences {
  try {
    const raw = localStorage.getItem(key(vaultId));
    const value = raw ? JSON.parse(raw) as Partial<Preferences> | null : null;
    if (!value) return { active: null };
    // 旧版本只保存已连接共享目录的 ID 和自动同步开关。
    const legacy = connection(value);
    if (legacy) return { active: 'folder', folder: legacy };
    const folder = connection(value.folder);
    const relayProfile = connection(value.relay);
    const relay = relayProfile && typeof value.relay?.endpoint === 'string'
      ? { ...relayProfile, endpoint: value.relay.endpoint } : undefined;
    const active = value.active === 'folder' && folder ? 'folder' : value.active === 'relay' && relay ? 'relay' : null;
    return { active, folder, relay, scope: parseVaultSyncScope(value.scope) };
  } catch { /* 同步仍可手动运行。 */ }
  return { active: null };
}

function remember(vaultId: string, value: Preferences): boolean {
  try {
    const { active, folder, relay, scope } = value;
    localStorage.setItem(key(vaultId), JSON.stringify({
      active, scope,
      folder: folder && { remoteId: folder.remoteId, automatic: folder.automatic, remembered: folder.remembered },
      relay: relay && { remoteId: relay.remoteId, automatic: relay.automatic, endpoint: relay.endpoint, remembered: relay.remembered },
    }));
    return true;
  } catch { return false; }
}

const message = (failure: unknown): string => failure instanceof Error ? failure.message : String(failure);
const hubVaultSuffix = /\/vaults\/[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;

interface ResumeSelection {
  target: SyncCredentialTarget;
  encrypted: boolean;
}

export function SyncPanel({ vault, open, available, close, refresh }: SyncPanelProps) {
  const vaultId = vault.id;
  const [preferences, setPreferences] = useState(() => preference(vaultId));
  const [mode, setMode] = useState<SyncTransport>(() => preferences.active ?? (preferences.relay ? 'relay' : 'folder'));
  const [selection, setSelection] = useState<Selection | null>(null);
  const [session, setSession] = useState<MobileSyncSession | null>(null);
  const [checking, setChecking] = useState(mode === 'folder');
  const [status, setStatus] = useState('');
  const [error, setError] = useState('');
  const [report, setReport] = useState<VaultSyncResult | null>(null);
  const [passphrase, setPassphrase] = useState('');
  const [endpoint, setEndpoint] = useState(preferences.relay?.endpoint ?? '');
  const [token, setToken] = useState('');
  const [accountOpen, setAccountOpen] = useState(false);
  const [accountEndpoint, setAccountEndpoint] = useState<string | null>(null);
  const [scopeFolders, setScopeFolders] = useState<string | null>(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [excludedAttachments, setExcludedAttachments] = useState<readonly VaultSyncAttachmentKind[]>([]);
  const [rememberCredentials, setRememberCredentials] = useState(() => preferences[mode]?.remembered ?? true);
  const [credentialNotice, setCredentialNotice] = useState('');
  const active = useRef<MobileSyncSession | null>(null);
  const mounted = useRef(false);
  const working = useRef(false);
  const lastAttempt = useRef(0);
  const lastResumeAttempt = useRef(0);
  const automatic = preferences[mode]?.automatic ?? true;
  const scope = preferences.scope ?? defaultVaultSyncScope;
  const resumeSelection = useMemo<ResumeSelection | null>(() => {
    if (mode === 'relay') {
      const relay = preferences.relay;
      return relay?.remembered ? { target: { folderId: vaultId, transport: 'relay', remoteId: relay.remoteId, endpoint: relay.endpoint }, encrypted: true } : null;
    }
    const info = selection?.info;
    const profile = preferences.folder;
    if (!info || !profile || info.id !== profile.remoteId || (info.encryption && !profile.remembered)) return null;
    return { target: { folderId: vaultId, transport: 'folder', remoteId: info.id }, encrypted: Boolean(info.encryption) };
  }, [mode, preferences.folder, preferences.relay, selection?.info, vaultId]);

  function savePreferences(next: Preferences) {
    setPreferences(next);
    remember(vaultId, next);
  }

  function clearCredentials() {
    setPassphrase('');
    setToken('');
    setAccountEndpoint(null);
  }

  const attach = useCallback((value: MobileSyncSession) => {
    if (!mounted.current) { value.lock(); return false; }
    active.current = value;
    setSession(value);
    setPassphrase('');
    setToken('');
    setAccountEndpoint(null);
    return true;
  }, []);

  const resume = useCallback(async ({ target, encrypted }: ResumeSelection): Promise<MobileSyncSession | null> => {
    const credentials: SyncCredentials | null = encrypted ? (await mobileVault.readSyncCredentials(target)).credentials : { passphrase: '' };
    if (!mounted.current) return null;
    if (!credentials || (encrypted && !credentials.passphrase)) {
      setCredentialNotice('找不到已保存的同步凭据，请重新输入。');
      return null;
    }
    const { connectSyncFolder, connectSyncRelay } = await import('./mobile-session');
    if (!mounted.current) return null;
    const { endpoint, remoteId } = target;
    let value: MobileSyncSession;
    if (target.transport === 'relay') {
      if (!endpoint || !credentials.token) { setCredentialNotice('找不到已保存的访问令牌，请重新输入。'); return null; }
      value = await connectSyncRelay(vaultId, endpoint, credentials.token, credentials.passphrase, { endpoint, remoteId });
    } else {
      value = await connectSyncFolder(vaultId, credentials.passphrase, remoteId);
    }
    if (!attach(value)) return null;
    setCredentialNotice('');
    return value;
  }, [attach, vaultId]);

  const syncNow = useCallback(async (value: MobileSyncSession) => {
    lastAttempt.current = Date.now();
    await runVaultOperation(vaultId, async () => {
      if (!mounted.current || active.current !== value) return;
      setStatus('正在同步文件');
      const result = await value.run(scope);
      if (!mounted.current) return;
      setReport(result);
      if (result.applied || result.conflicts) refresh(vault);
    });
  }, [refresh, scope, vault, vaultId]);

  const task = useCallback(async (label: string, fn: () => Promise<void>) => {
    if (working.current || !mounted.current) return;
    working.current = true;
    setError('');
    setStatus(label);
    try { await fn(); }
    catch (failure) { if (mounted.current) setError(message(failure)); }
    finally {
      working.current = false;
      if (mounted.current) setStatus('');
      else active.current?.lock();
    }
  }, []);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      if (!working.current) active.current?.lock();
    };
  }, [vaultId]);

  useEffect(() => {
    if (mode !== 'folder') return;
    setChecking(true);
    let current = true;
    void (async () => {
      try {
        const other = (await mobileVault.currentSyncFolder({ folderId: vaultId })).folder;
        if (!current) return;
        if (!other) { setSelection(null); return; }
        setSelection({ folder: other, info: undefined });
        const { inspectSyncFolder } = await import('./mobile-session');
        const info = await inspectSyncFolder(vaultId);
        if (!current) return;
        setSelection({ folder: other, info });
      } catch (failure) {
        if (current) setError(message(failure));
      } finally {
        if (current) setChecking(false);
      }
    })();
    return () => { current = false; };
  }, [mode, vaultId]);

  const editingCredentials = Boolean((accountOpen && open) || token || passphrase ||
    (mode === 'relay' && preferences.relay && endpoint !== preferences.relay.endpoint));
  useEffect(() => {
    if (!available || session || mode !== preferences.active || !resumeSelection || editingCredentials) return;
    const reconnect = () => {
      if (document.visibilityState !== 'visible' || working.current || active.current || Date.now() - lastResumeAttempt.current < 55_000) return;
      lastResumeAttempt.current = Date.now();
      void task('正在恢复同步连接', async () => { await resume(resumeSelection); });
    };
    reconnect();
    if (!automatic) return;
    const timer = window.setInterval(reconnect, 60_000);
    window.addEventListener('online', reconnect);
    document.addEventListener('visibilitychange', reconnect);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('online', reconnect);
      document.removeEventListener('visibilitychange', reconnect);
    };
  }, [automatic, available, editingCredentials, mode, preferences.active, resume, resumeSelection, session, task]);

  useEffect(() => {
    if (!available || !session || !automatic) return;
    const syncIfDue = () => {
      if (document.visibilityState === 'visible' && Date.now() - lastAttempt.current >= 55_000) {
        void task('正在同步文件', () => syncNow(session));
      }
    };
    syncIfDue();
    const timer = window.setInterval(syncIfDue, 60_000);
    document.addEventListener('visibilitychange', syncIfDue);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', syncIfDue);
    };
  }, [automatic, available, session, syncNow, task]);

  function choose() {
    void task('正在选择同步文件夹', async () => {
      const picked = (await mobileVault.selectSyncFolder({ folderId: vaultId })).folder;
      if (!picked || !mounted.current) return;
      active.current?.lock();
      active.current = null;
      setSession(null);
      savePreferences({ ...preferences, active: null, folder: undefined });
      setReport(null);
      setPassphrase('');
      setRememberCredentials(true);
      setSelection({ folder: picked, info: undefined });
      if (preferences.folder?.remembered) {
        await mobileVault.clearSyncCredentials({ folderId: vaultId, transport: 'folder' }).catch(() => {
          if (mounted.current) setCredentialNotice('之前保存的同步凭据暂时无法移除。');
        });
      }
      const { inspectSyncFolder } = await import('./mobile-session');
      const info = await inspectSyncFolder(vaultId);
      if (mounted.current) setSelection({ folder: picked, info });
    });
  }

  async function storeCredentials(target: SyncCredentialTarget, credentials: SyncCredentials): Promise<boolean> {
    setCredentialNotice('');
    try {
      if (rememberCredentials) {
        await mobileVault.saveSyncCredentials({ ...target, ...credentials });
        return true;
      }
      await mobileVault.clearSyncCredentials({ folderId: vaultId, transport: target.transport });
    } catch {
      if (mounted.current) setCredentialNotice(rememberCredentials
        ? '系统暂时无法保存凭据，重启后需要重新输入。' : '之前保存的同步凭据暂时无法移除。');
    }
    return false;
  }

  function connect(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!selection || selection.info === undefined) return;
    const expectedId = selection.info?.id ?? null;
    void task('正在连接同步目录', async () => {
      const credentials = { passphrase };
      const { connectSyncFolder } = await import('./mobile-session');
      const value = await connectSyncFolder(vaultId, credentials.passphrase, expectedId);
      if (!mounted.current) { value.lock(); return; }
      const remembered = value.encrypted ? await storeCredentials({ folderId: vaultId, transport: 'folder', remoteId: value.id }, credentials) : undefined;
      if (!attach(value)) return;
      savePreferences({ ...preferences, active: 'folder', folder: { remoteId: value.id, automatic, remembered } });
      await syncNow(value);
    });
  }

  function selectMode(next: SyncTransport) {
    if (working.current || session || next === mode) return;
    clearCredentials();
    setCredentialNotice('');
    setRememberCredentials(preferences[next]?.remembered ?? true);
    setError('');
    setReport(null);
    setAccountOpen(false);
    setMode(next);
  }

  function useAccountDevice(address: string, issued: string) {
    if (active.current || working.current) return;
    if (mode !== 'relay') {
      setMode('relay');
      setRememberCredentials(preferences.relay?.remembered ?? true);
    }
    setPassphrase('');
    setEndpoint(address);
    setToken(issued);
    setAccountEndpoint(address);
    setAccountOpen(false);
    setError('');
    setCredentialNotice('');
  }

  function connectRelay(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!endpoint.trim() || !token.trim() || !passphrase.trim()) return;
    void task('正在连接中转服务', async () => {
      const credentials = { token: token.trim(), passphrase };
      const { connectSyncRelay } = await import('./mobile-session');
      const previous = preferences.relay && { endpoint: preferences.relay.endpoint, remoteId: preferences.relay.remoteId };
      const value = await connectSyncRelay(vaultId, endpoint, credentials.token, credentials.passphrase, previous);
      if (!mounted.current) { value.lock(); return; }
      const remembered = await storeCredentials({ folderId: vaultId, transport: 'relay', remoteId: value.id, endpoint: value.endpoint }, credentials);
      if (!attach(value)) return;
      setEndpoint(value.endpoint);
      savePreferences({ ...preferences, active: 'relay', relay: { remoteId: value.id, automatic, endpoint: value.endpoint, remembered } });
      await syncNow(value);
    });
  }

  function forgetRelay() {
    void task('正在移除同步凭据', async () => {
      await mobileVault.clearSyncCredentials({ folderId: vaultId, transport: 'relay' });
      if (!mounted.current) return;
      clearCredentials();
      setEndpoint('');
      setCredentialNotice('');
      setRememberCredentials(true);
      savePreferences({ ...preferences, active: preferences.active === 'relay' ? null : preferences.active, relay: undefined });
    });
  }

  function removeSavedCredentials() {
    void task('正在移除同步凭据', async () => {
      await mobileVault.clearSyncCredentials({ folderId: vaultId, transport: mode });
      if (!mounted.current) return;
      const { folder, relay } = preferences;
      const next = mode === 'folder' && folder ? { ...preferences, folder: { ...folder, remembered: false } }
        : mode === 'relay' && relay ? { ...preferences, relay: { ...relay, remembered: false } } : preferences;
      savePreferences(next);
      setRememberCredentials(false);
      setCredentialNotice(session ? '已移除保存的凭据，本次会话仍可同步。' : '已移除保存的凭据。');
    });
  }

  function reconnectSaved() {
    if (!resumeSelection) return;
    void task('正在恢复同步连接', async () => {
      const value = await resume(resumeSelection);
      if (!value) return;
      savePreferences({ ...preferences, active: mode });
      await syncNow(value);
    });
  }

  function pause() {
    if (working.current) return;
    active.current?.lock();
    active.current = null;
    setSession(null);
    setReport(null);
    clearCredentials();
    savePreferences({ ...preferences, active: null });
    if (mode !== 'folder') return;
    // 连接动作可能初始化了目录，此时从磁盘读取新建的加密记录。
    void task('正在检查同步目录', async () => {
      if (!selection) return;
      const { inspectSyncFolder } = await import('./mobile-session');
      const info = await inspectSyncFolder(vaultId);
      if (mounted.current) setSelection({ ...selection, info });
    });
  }

  function saveScope(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (working.current || scopeFolders === null) return;
    try {
      const next = parseVaultSyncScope({ excludedFolders: scopeFolders.split(/\r?\n/u), excludedAttachments });
      const saved = { ...preferences, scope: next };
      if (!remember(vaultId, saved)) throw new Error('无法在这台设备保存同步范围');
      setPreferences(saved);
      setScopeFolders(null);
      setError('');
    } catch (failure) { setError(message(failure)); }
  }

  if (!open) return null;
  const busy = (mode === 'folder' && checking) || Boolean(status);
  const bookmarkTransport = session?.bookmarkTransport;
  if (historyOpen && session) return (
    <div className={workspace.overlay}>
      <section role="dialog" aria-modal="true" aria-label="同步历史" className={styles.panel}>
        <div className={styles.heading}>
          <h2>同步历史</h2>
          <button type="button" aria-label="返回同步设置" className={workspace.iconButton} onClick={() => setHistoryOpen(false)}><X size={20} /></button>
        </div>
        <SyncHistory session={session} scope={scope} devices={report?.devices ?? []} canRestore={available}
          restore={(ticket) => runVaultOperation(vaultId, async () => {
            if (!mounted.current || active.current !== session || !available) throw new Error('请返回当前知识库后重试');
            const changed = await session.restoreHistory(ticket, scope);
            if (changed && mounted.current) refresh(vault);
            return changed;
          })} />
      </section>
    </div>
  );
  const needsPassword = selection?.info?.encryption != null;
  const canUseSaved = Boolean(resumeSelection && !editingCredentials && !session && (resumeSelection.encrypted || preferences.active === null));
  const rememberInput = <label className={styles.toggle}><input type="checkbox" checked={rememberCredentials} disabled={busy}
    onChange={(event) => setRememberCredentials(event.currentTarget.checked)} />在此设备保存同步凭据</label>;
  return <div className={workspace.overlay}>
    <section role="dialog" aria-modal="true" aria-label="知识库同步" className={styles.panel}>
      <div className={styles.heading}>
        <h2>知识库同步</h2>
        <button type="button" aria-label="关闭同步" className={workspace.iconButton} onClick={() => {
          clearCredentials();
          setAccountOpen(false);
          close();
        }}><X size={20} /></button>
      </div>
      <div className={styles.modes} role="group" aria-label="同步方式">
        <button type="button" className={workspace.secondary} aria-pressed={mode === 'folder'}
          disabled={Boolean(status || session)} onClick={() => selectMode('folder')}>共享文件夹</button>
        <button type="button" className={workspace.secondary} aria-pressed={mode === 'relay'}
          disabled={Boolean(status || session)} onClick={() => selectMode('relay')}>网络同步</button>
      </div>
      <p className={styles.description}>{mode === 'folder'
        ? '选择桌面端使用的共享同步目录。知识库和同步目录需要分开。'
        : '使用与桌面端相同的中转服务。保存凭据后可在此设备上自动续连。'}</p>
      <button type="button" className={workspace.secondary} aria-expanded={scopeFolders !== null} disabled={busy}
        onClick={() => {
          if (scopeFolders !== null) { setScopeFolders(null); return; }
          setScopeFolders(scope.excludedFolders.join('\n'));
          setExcludedAttachments(scope.excludedAttachments);
        }}>同步范围</button>
      {scopeFolders !== null && <form className={styles.form} onSubmit={saveScope}>
        <p className={styles.description}>设置只影响此设备，从下次同步开始生效。已同步的文件会保留。</p>
        <label className={styles.password}>排除的目录
          <textarea className={styles.scopeFolders} aria-label="排除的目录" autoCapitalize="none" spellCheck={false} rows={3}
            placeholder="每行一个库内目录，如 资料/原件" value={scopeFolders} disabled={busy}
            onChange={(event) => setScopeFolders(event.currentTarget.value)} />
        </label>
        <div className={styles.actions} role="group" aria-label="同步的附件类型">
          {vaultSyncAttachmentKinds.map((kind) => <label key={kind} className={styles.toggle}>
            <input type="checkbox" aria-label={`同步${vaultSyncAttachmentLabels[kind]}`} checked={!excludedAttachments.includes(kind)}
              disabled={busy} onChange={(event) => {
                const included = event.currentTarget.checked;
                setExcludedAttachments((current) => included ? current.filter((value) => value !== kind) : [...current, kind]);
              }} />{vaultSyncAttachmentLabels[kind]}
          </label>)}
        </div>
        <button type="submit" className={workspace.secondary} disabled={busy}>保存同步范围</button>
      </form>}
      <button type="button" className={workspace.secondary} aria-expanded={accountOpen}
        onClick={() => setAccountOpen(!accountOpen)}>{accountOpen ? '关闭帐号管理' : '帐号同步'}</button>
      {accountOpen && <AccountSync
        initialEndpoint={hubVaultSuffix.test(endpoint) ? endpoint.replace(hubVaultSuffix, '') : ''}
        canUseDevice={!session && !status} useDevice={useAccountDevice} />}
      <AutomaticPreferenceStatus />
      {error && <p className={styles.error} role="alert">{error}</p>}
      {credentialNotice && <p className={styles.description} role="status">{credentialNotice}</p>}
      {status && <p className={styles.description} role="status">{status}</p>}
      {mode === 'folder' && selection && <dl className={styles.folder}>
        <dt>同步目录</dt><dd>{selection.folder.name}</dd>
        {session && <><dt>交换文件</dt><dd>{session.encrypted ? '已加密' : '未加密'}</dd></>}
      </dl>}
      {mode === 'folder' && <button type="button" className={workspace.secondary} disabled={busy} onClick={choose}>
        <FolderOpen size={18} />{selection ? '更换同步文件夹' : '选择同步文件夹'}
      </button>}
      {mode === 'folder' && selection && selection.info !== undefined && !session && <form className={styles.form} onSubmit={connect}>
        {(selection.info === null || needsPassword) && <label className={styles.password}>同步口令
          <input value={passphrase} type="password" autoComplete="off" onChange={(event) => setPassphrase(event.currentTarget.value)}
            placeholder={needsPassword ? '输入已有口令' : '留空则不加密'} />
        </label>}
        {(selection.info === null || needsPassword) && rememberInput}
        <button type="submit" className={workspace.primary} disabled={busy || (needsPassword && !passphrase)}>
          {needsPassword ? '解锁并同步' : selection.info ? '连接并同步' : '创建并同步'}
        </button>
      </form>}
      {mode === 'relay' && (session ? <dl className={styles.folder}>
        <dt>中转服务</dt><dd>{endpoint}</dd>
        <dt>交换文件</dt><dd>已加密</dd>
      </dl> : !accountOpen && <form className={styles.form} onSubmit={connectRelay}>
        <label className={styles.password}>中转服务地址
          <input type="url" autoCapitalize="none" autoComplete="off" spellCheck={false} required disabled={busy}
            value={endpoint} onChange={(event) => {
              const address = event.currentTarget.value;
              if (accountEndpoint !== null && address !== accountEndpoint) {
                // 帐号下发的设备令牌仅用于授权的知识库地址。
                setAccountEndpoint(null);
                setToken('');
              }
              setEndpoint(address);
            }} placeholder="https://同步服务地址" />
        </label>
        <label className={styles.password}>访问令牌
          <input type="password" autoComplete="off" required disabled={busy}
            value={token} onChange={(event) => setToken(event.currentTarget.value)} />
        </label>
        <label className={styles.password}>同步口令
          <input type="password" autoComplete="off" required disabled={busy}
            value={passphrase} onChange={(event) => setPassphrase(event.currentTarget.value)} />
        </label>
        {rememberInput}
        <div className={styles.actions}>
          <button type="submit" className={workspace.primary} disabled={busy || !endpoint.trim() || !token.trim() || !passphrase.trim()}>连接并同步</button>
          {preferences.relay && <button type="button" className={workspace.secondary} disabled={busy}
            onClick={forgetRelay}>忘记中转服务</button>}
        </div>
      </form>)}
      {!session && canUseSaved && <button type="button" className={workspace.secondary} disabled={busy}
        onClick={reconnectSaved}>{resumeSelection?.encrypted ? '使用已保存凭据连接' : '恢复同步'}</button>}
      {preferences[mode]?.remembered && <button type="button" className={workspace.secondary} disabled={busy}
        onClick={removeSavedCredentials}>移除保存的凭据</button>}
      {session && <div className={styles.form}>
        <label className={styles.toggle}><input type="checkbox" checked={automatic} disabled={busy} onChange={(event) => {
          const setting = { remoteId: session.id, automatic: event.currentTarget.checked, remembered: preferences[mode]?.remembered };
          if (mode === 'folder') savePreferences({ ...preferences, folder: setting });
          else if (preferences.relay) savePreferences({ ...preferences, relay: { ...setting, endpoint: preferences.relay.endpoint } });
        }} />知识库在前台时自动同步</label>
        <div className={styles.actions}>
          <button type="button" className={workspace.primary} disabled={busy} onClick={() => void task('正在同步文件', () => syncNow(session))}>
            <RefreshCw size={17} />立即同步
          </button>
          <button type="button" className={workspace.secondary} disabled={busy} onClick={() => setHistoryOpen(true)}>同步历史</button>
          <button type="button" className={workspace.secondary} disabled={busy} onClick={pause}>暂停同步</button>
        </div>
      </div>}
      {bookmarkTransport && <BookmarkSyncPanel className={bookmarkStyles.sync}
        synchronize={(passphrase, choice) => runVaultOperation(vaultId,
          () => synchronizeBookmarkShelf(vaultId, passphrase, bookmarkTransport, choice))} />}
      {report && <div className={styles.report} role="status">
        <p>已发送 {report.exported} 项，已接收 {report.applied} 项</p>
        {report.merged > 0 && <p>已自动合并 {report.merged} 篇 Markdown</p>}
        {report.conflicts > 0 && <p>已保留 {report.conflicts} 个冲突副本</p>}
        {report.deferred > 0 && <p>{report.deferred} 项等待文件到达或下次重试</p>}
        {report.blockedPaths.length > 0 && <details><summary>{report.blockedPaths.length} 个路径被同名文件或目录占用</summary>
          <ul>{report.blockedPaths.map((path) => <li key={path}>{path}</li>)}</ul>
        </details>}
      </div>}
    </section>
  </div>;
}
