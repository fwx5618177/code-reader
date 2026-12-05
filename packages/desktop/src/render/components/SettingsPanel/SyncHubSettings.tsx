import React, { useEffect, useRef, useState } from 'react';
import { normalizeRelayEndpoint } from '@code-reader/vault-sync/http';
import { syncHubVaultEndpoint, type SyncHubAccount, type SyncHubDevice, type SyncHubInvitation, type SyncHubMember,
  type SyncHubVault } from '@code-reader/vault-sync/hub';
import styles from './SettingsPanel.module.scss';
import dataStyles from './DataSettings.module.scss';
import { PersonalPreferences } from './PersonalPreferences';

interface HubSettingsProps {
  endpoint: string;
  deviceName: string;
  disabled: boolean;
  canUse(endpoint: string): boolean;
  onUse(endpoint: string, token: string): void;
  onClose(): void;
}

export function SyncHubSettings({ endpoint, deviceName, disabled, canUse, onUse, onClose }: HubSettingsProps) {
  const [address, setAddress] = useState(endpoint);
  const [account, setAccount] = useState('');
  const [password, setPassword] = useState('');
  const [invite, setInvite] = useState('');
  const [registering, setRegistering] = useState(false);
  const [login, setLogin] = useState<SyncHubAccount | null>(null);
  const [vaults, setVaults] = useState<SyncHubVault[]>([]);
  const [vaultId, setVaultId] = useState('');
  const [vaultName, setVaultName] = useState('');
  const [devices, setDevices] = useState<SyncHubDevice[]>([]);
  const [revokeId, setRevokeId] = useState('');
  const [invitations, setInvitations] = useState<SyncHubInvitation[] | null>(null);
  const [preferencesOpen, setPreferencesOpen] = useState(false);
  const [members, setMembers] = useState<SyncHubMember[] | null>(null);
  const [invitee, setInvitee] = useState('');
  const [removal, setRemoval] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const working = useRef(false);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);
  const locked = disabled || busy;
  const selected = vaults.find(({ id }) => id === vaultId);
  const remoteEndpoint = vaultId ? syncHubVaultEndpoint(address, vaultId) : '';

  async function run(operation: () => Promise<void>) {
    if (working.current || disabled) return;
    working.current = true;
    setBusy(true);
    setError('');
    setNotice('');
    try { await operation(); }
    catch (failure) { if (alive.current) setError(failure instanceof Error ? failure.message : '同步账号操作失败'); }
    finally {
      working.current = false;
      if (alive.current) setBusy(false);
    }
  }

  async function selectVault(endpoint: string, session: string, id: string) {
    setVaultId(id);
    setDevices([]);
    setRevokeId('');
    if (id !== vaultId) {
      setMembers(null);
      setInvitee('');
      setRemoval('');
    }
    if (id) setDevices(await window.electron.sync.requestHub(endpoint, { action: 'listDevices', session, vaultId: id }));
  }

  const signIn = () => run(async () => {
    try {
      const addressValue = normalizeRelayEndpoint(address);
      const next = await window.electron.sync.requestHub(addressValue, registering
        ? { action: 'register', account, password, invite } : { action: 'login', account, password });
      if (!alive.current) return;
      setAddress(addressValue);
      setLogin(next);
      const list = await window.electron.sync.requestHub(addressValue, { action: 'listVaults', session: next.session });
      setVaults(list);
      await selectVault(addressValue, next.session, list[0]?.id ?? '');
    } finally {
      setPassword('');
      setInvite('');
    }
  });

  const signOut = () => run(async () => {
    if (!login) return;
    setLogin(null);
    setVaults([]);
    setVaultId('');
    setDevices([]);
    setRevokeId('');
    setInvitations(null);
    setPreferencesOpen(false);
    setMembers(null);
    setInvitee('');
    setRemoval('');
    await window.electron.sync.requestHub(address, { action: 'logout', session: login.session });
  });

  const createVault = () => run(async () => {
    if (!login) return;
    const created = await window.electron.sync.requestHub(address, { action: 'createVault', session: login.session, name: vaultName });
    setVaults((existing) => [...existing, created]);
    setVaultName('');
    await selectVault(address, login.session, created.id);
  });

  const useVault = () => run(async () => {
    if (!login || !remoteEndpoint || !canUse(remoteEndpoint)) return;
    const { device, token } = await window.electron.sync.requestHub(address, {
      action: 'createDevice', session: login.session, vaultId, name: deviceName,
    });
    if (!alive.current) return;
    setDevices((current) => [...current, device]);
    onUse(remoteEndpoint, token);
    setNotice('设备已授权，请在下方输入同步口令并连接。');
  });

  const revokeDevice = (deviceId: string) => run(async () => {
    if (!login || revokeId !== deviceId) return;
    await window.electron.sync.requestHub(address, { action: 'revokeDevice', session: login.session, vaultId, deviceId });
    setDevices((current) => current.filter(({ id }) => id !== deviceId));
    setRevokeId('');
    setNotice('设备的同步授权已撤销。');
  });

  const answerInvitation = (invitation: SyncHubInvitation, accept: boolean) => run(async () => {
    if (!login) return;
    await window.electron.sync.requestHub(address, { action: accept ? 'acceptInvitation' : 'declineInvitation',
      session: login.session, vaultId: invitation.id });
    setInvitations((current) => current?.filter(({ id }) => id !== invitation.id) ?? null);
    if (accept) {
      setVaults((current) => [...current.filter(({ id }) => id !== invitation.id), invitation]);
      await selectVault(address, login.session, invitation.id);
    }
  });

  const inviteMember = () => run(async () => {
    if (!login || !selected || selected.owner || !invitee.trim()) return;
    const member = await window.electron.sync.requestHub(address, {
      action: 'inviteMember', session: login.session, vaultId, account: invitee,
    });
    setMembers((current) => [...(current ?? []), member]);
    setInvitee('');
  });

  const removeMember = (account: string) => run(async () => {
    if (!login || !selected || account !== removal) return;
    await window.electron.sync.requestHub(address, { action: 'removeMember', session: login.session, vaultId, account });
    setRemoval('');
    if (account === login.account) {
      const remaining = vaults.filter(({ id }) => id !== vaultId);
      setVaults(remaining);
      setNotice('已退出共享。本地文件仍可打开。');
      await selectVault(address, login.session, remaining[0]?.id ?? '');
    } else {
      setMembers((current) => current?.filter((member) => member.account !== account) ?? null);
      setDevices((current) => current.filter((device) => device.account !== account));
    }
  });

  return <div className={dataStyles.preview}>
    <div className={dataStyles.actions}>
      <button type="button" className={styles.actionButton} disabled={locked} onClick={onClose}>关闭账号管理</button>
      {login && <button type="button" className={styles.actionButton} disabled={locked} onClick={() => void signOut()}>退出账号</button>}
    </div>
    {error && <p role="alert">{error}</p>}
    {notice && <p role="status">{notice}</p>}
    {!login ? <form onSubmit={(event) => { event.preventDefault(); if (!locked) void signIn(); }}>
      <input className={styles.settingInput} type="url" required disabled={locked} value={address}
        onChange={(event) => setAddress(event.target.value)} aria-label="同步账号服务地址" placeholder="https://sync.example.com" />
      <input className={styles.settingInput} required disabled={locked} value={account}
        onChange={(event) => setAccount(event.target.value)} aria-label="同步账号" placeholder="同步账号" autoComplete="username" />
      <input className={styles.settingInput} type="password" required disabled={locked} value={password}
        onChange={(event) => setPassword(event.target.value)} aria-label="账号密码" placeholder="账号密码"
        autoComplete={registering ? 'new-password' : 'current-password'} />
      {registering && <input className={styles.settingInput} type="password" required disabled={locked} value={invite}
        onChange={(event) => setInvite(event.target.value)} aria-label="注册邀请" placeholder="注册邀请" autoComplete="off" />}
      <div className={dataStyles.actions}>
        <button type="submit" className={`${styles.actionButton} ${styles.saveBtn}`} disabled={locked}>{registering ? '注册并登录' : '登录'}</button>
        <button type="button" className={styles.actionButton} disabled={locked} onClick={() => {
          setRegistering(!registering); setInvite(''); setPassword(''); setError('');
        }}>{registering ? '返回登录' : '使用邀请注册'}</button>
      </div>
    </form> : <>
      <p>已登录 {login.account}</p>
      <button type="button" className={styles.actionButton} disabled={locked} aria-expanded={preferencesOpen}
        onClick={() => setPreferencesOpen(!preferencesOpen)}>个人偏好同步</button>
      {preferencesOpen && <PersonalPreferences endpoint={address} login={login} disabled={locked} />}
      <button type="button" className={styles.actionButton} disabled={locked} onClick={() => void run(async () => {
        setInvitations(await window.electron.sync.requestHub(address, { action: 'listInvitations', session: login.session }));
      })}>共享邀请</button>
      {invitations?.length === 0 && <p>暂无共享邀请。</p>}
      {Boolean(invitations?.length) && <ul aria-label="收到的共享邀请">
        {invitations?.map((invitation) => <li key={invitation.id}>
          <span>{invitation.owner} 邀请你加入「{invitation.name}」</span>{' '}
          <button type="button" className={styles.actionButton} disabled={locked} aria-label={`接受邀请 ${invitation.name}`}
            onClick={() => void answerInvitation(invitation, true)}>接受</button>{' '}
          <button type="button" className={styles.actionButton} disabled={locked} aria-label={`拒绝邀请 ${invitation.name}`}
            onClick={() => void answerInvitation(invitation, false)}>拒绝</button>
        </li>)}
      </ul>}
      <form onSubmit={(event) => { event.preventDefault(); if (!locked) void createVault(); }}>
        <input className={styles.settingInput} maxLength={80} required disabled={locked} value={vaultName}
          onChange={(event) => setVaultName(event.target.value)} aria-label="新远程知识库名称" placeholder="新远程知识库名称" />
        <button type="submit" className={styles.actionButton} disabled={locked}>创建远程知识库</button>
      </form>
      {vaults.length > 0 && <>
        <select className={styles.settingInput} aria-label="远程知识库" value={vaultId} disabled={locked}
          onChange={(event) => { const id = event.target.value; void run(() => selectVault(address, login.session, id)); }}>
          {vaults.map(({ id, name, owner }) => <option value={id} key={id}>{owner ? `${name} · ${owner} 共享` : name}</option>)}
        </select>
        <div className={dataStyles.actions}>
          <button type="button" className={`${styles.actionButton} ${styles.saveBtn}`} disabled={locked || !remoteEndpoint || !canUse(remoteEndpoint)}
            onClick={() => void useVault()}>使用此知识库同步</button>
          <button type="button" className={styles.actionButton} disabled={locked}
            onClick={() => void run(() => selectVault(address, login.session, vaultId))}>刷新设备</button>
        </div>
        {remoteEndpoint && !canUse(remoteEndpoint) && <p>连接前请打开一个可使用网络同步的文件夹知识库，并断开现有同步连接。</p>}
        {devices.length > 0 && <ul aria-label="已授权设备">
          {devices.map(({ id, name, account }) => <li key={id}>
            {account ? `${name} · ${account}` : name}{' '}
            <button type="button" className={styles.actionButton} disabled={locked}
              onClick={() => revokeId === id ? void revokeDevice(id) : setRevokeId(id)}>
              {revokeId === id ? `确认撤销 ${name}` : `撤销 ${name}`}
            </button>
            {revokeId === id && <button type="button" className={styles.actionButton} onClick={() => setRevokeId('')}>取消</button>}
          </li>)}
        </ul>}
        {selected && (selected.owner ? <div className={dataStyles.actions}>
          <button type="button" className={styles.actionButton} disabled={locked} onClick={() => {
            if (removal === login.account) void removeMember(login.account);
            else setRemoval(login.account);
          }}>{removal === login.account ? '确认退出共享' : '退出共享'}</button>
          {removal && <button type="button" className={styles.actionButton} disabled={locked} onClick={() => setRemoval('')}>取消</button>}
        </div> : <>
          <button type="button" className={styles.actionButton} disabled={locked} onClick={() => void run(async () => {
            setMembers(await window.electron.sync.requestHub(address, { action: 'listMembers', session: login.session, vaultId }));
          })}>管理共享</button>
          {members && <>
            <form onSubmit={(event) => { event.preventDefault(); if (!locked) void inviteMember(); }}>
              <input className={styles.settingInput} required maxLength={64} value={invitee} disabled={locked}
                onChange={(event) => setInvitee(event.target.value)} aria-label="协作者账号" placeholder="协作者账号" />
              <button type="submit" className={styles.actionButton} disabled={locked || !invitee.trim()}>发出邀请</button>
            </form>
            {members.length > 0 && <ul aria-label="共享成员">{members.map((member) => <li key={member.account}>
              {member.account} · {member.status === 'pending' ? '等待接受' : '已加入'}{' '}
              <button type="button" className={styles.actionButton} disabled={locked} onClick={() => {
                if (removal === member.account) void removeMember(member.account);
                else setRemoval(member.account);
              }}>{removal === member.account ? (member.status === 'pending' ? '确认撤销邀请' : '确认移除成员')
                : (member.status === 'pending' ? '撤销邀请' : '移除成员')}</button>{' '}
              {removal === member.account && <button type="button" className={styles.actionButton} disabled={locked}
                onClick={() => setRemoval('')}>取消</button>}
            </li>)}</ul>}
          </>}
        </>)}
      </>}
    </>}
  </div>;
}
