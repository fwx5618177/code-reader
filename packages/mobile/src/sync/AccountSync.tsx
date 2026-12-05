import { useEffect, useRef, useState, type FormEvent } from 'react';
import { SyncHubClient, type SyncHubDevice, type SyncHubDeviceGrant, type SyncHubInvitation, type SyncHubMember,
  type SyncHubVault } from '@code-reader/vault-sync/hub';
import workspace from '../Workspace.module.scss';
import styles from './SyncPanel.module.scss';
import { PersonalPreferences } from './PersonalPreferences';

interface SignedIn {
  client: SyncHubClient;
  account: string;
  session: string;
}

interface AccountSyncProps {
  initialEndpoint: string;
  canUseDevice: boolean;
  useDevice(endpoint: string, token: string): void;
}

export function AccountSync({ initialEndpoint, canUseDevice, useDevice }: AccountSyncProps) {
  const [endpoint, setEndpoint] = useState(initialEndpoint);
  const [account, setAccount] = useState('');
  const [password, setPassword] = useState('');
  const [invite, setInvite] = useState('');
  const [registering, setRegistering] = useState(false);
  const [signedIn, setSignedIn] = useState<SignedIn | null>(null);
  const [vaults, setVaults] = useState<SyncHubVault[] | null>(null);
  const [vault, setVault] = useState<SyncHubVault | null>(null);
  const [vaultName, setVaultName] = useState('');
  const [deviceName, setDeviceName] = useState('');
  const [devices, setDevices] = useState<SyncHubDevice[] | null>(null);
  const [grant, setGrant] = useState<SyncHubDeviceGrant | null>(null);
  const [revoking, setRevoking] = useState<SyncHubDevice | null>(null);
  const [invitations, setInvitations] = useState<SyncHubInvitation[] | null>(null);
  const [preferencesOpen, setPreferencesOpen] = useState(false);
  const [members, setMembers] = useState<SyncHubMember[] | null>(null);
  const [invitee, setInvitee] = useState('');
  const [removal, setRemoval] = useState('');
  const [status, setStatus] = useState('');
  const [error, setError] = useState('');
  const scope = useRef<AbortController | null>(null);
  const running = useRef(false);

  useEffect(() => {
    const controller = new AbortController();
    scope.current = controller;
    return () => controller.abort();
  }, []);

  async function task(label: string, action: (signal: AbortSignal) => Promise<void>) {
    const signal = scope.current?.signal;
    if (!signal || signal.aborted || running.current) return;
    running.current = true;
    setStatus(label);
    setError('');
    try { await action(signal); }
    catch (failure) { if (!signal.aborted) setError(failure instanceof Error ? failure.message : '帐号同步请求未完成。'); }
    finally {
      running.current = false;
      if (!signal.aborted) setStatus('');
    }
  }

  function authenticate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const credentials = { account: account.trim(), password };
    void task(registering ? '正在注册帐号' : '正在登录帐号', async (signal) => {
      const client = new SyncHubClient(endpoint, { signal });
      setPassword('');
      const result = registering
        ? await client.register({ ...credentials, invite: invite.trim() })
        : await client.login(credentials);
      if (signal.aborted) return;
      setInvite('');
      setSignedIn({ client, ...result });
      setVaults(await client.listVaults(result.session));
    });
  }

  function logOut() {
    if (!signedIn) return;
    void task('正在退出帐号', async () => {
      try { await signedIn.client.logout(signedIn.session); }
      finally {
        // 即使网络中断，本机也结束帐号会话。
        setSignedIn(null);
        setVaults(null);
        setVault(null);
        setDevices(null);
        setGrant(null);
        setRevoking(null);
        setInvitations(null);
        setPreferencesOpen(false);
        setMembers(null);
        setInvitee('');
        setRemoval('');
        setVaultName('');
        setDeviceName('');
        setRegistering(false);
      }
    });
  }

  async function selectVault(value: SyncHubVault, connection: SignedIn) {
    setVault(value);
    setDevices(null);
    setDeviceName('');
    setGrant(null);
    setRevoking(null);
    if (value.id !== vault?.id) {
      setMembers(null);
      setInvitee('');
      setRemoval('');
    }
    setDevices(await connection.client.listDevices(connection.session, value.id));
  }

  function createVault(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const name = vaultName.trim();
    if (!signedIn || !name) return;
    void task('正在创建知识库', async (signal) => {
      const created = await signedIn.client.createVault(signedIn.session, { name });
      if (signal.aborted) return;
      setVaults([...(vaults ?? []), created]);
      setVaultName('');
      await selectVault(created, signedIn);
    });
  }

  function createDevice(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const name = deviceName.trim();
    if (!signedIn || !vault || !devices || !name) return;
    void task('正在授权设备', async (signal) => {
      const issued = await signedIn.client.createDevice(signedIn.session, vault.id, { name });
      if (signal.aborted) return;
      setDevices([...devices, issued.device]);
      setDeviceName('');
      setGrant(issued);
    });
  }

  function revokeDevice() {
    if (!signedIn || !vault || !revoking) return;
    void task('正在撤销设备', async (signal) => {
      await signedIn.client.revokeDevice(signedIn.session, vault.id, revoking.id);
      if (signal.aborted) return;
      setDevices((current) => current?.filter((device) => device.id !== revoking.id) ?? null);
      setGrant((current) => current?.device.id === revoking.id ? null : current);
      setRevoking(null);
    });
  }

  function answerInvitation(invitation: SyncHubInvitation, accept: boolean) {
    if (!signedIn) return;
    void task(accept ? '正在接受邀请' : '正在拒绝邀请', async (signal) => {
      if (accept) await signedIn.client.acceptInvitation(signedIn.session, invitation.id);
      else await signedIn.client.declineInvitation(signedIn.session, invitation.id);
      if (signal.aborted) return;
      setInvitations((current) => current?.filter(({ id }) => id !== invitation.id) ?? null);
      if (accept) {
        setVaults((current) => [...(current ?? []).filter(({ id }) => id !== invitation.id), invitation]);
        await selectVault(invitation, signedIn);
      }
    });
  }

  function inviteMember(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!signedIn || !vault || vault.owner || !invitee.trim()) return;
    void task('正在发出共享邀请', async (signal) => {
      const member = await signedIn.client.inviteMember(signedIn.session, vault.id, { account: invitee });
      if (signal.aborted) return;
      setMembers((current) => [...(current ?? []), member]);
      setInvitee('');
    });
  }

  function removeMember(account: string) {
    if (!signedIn || !vault || removal !== account) return;
    void task(account === signedIn.account ? '正在退出共享' : '正在撤销共享', async (signal) => {
      await signedIn.client.removeMember(signedIn.session, vault.id, account);
      if (signal.aborted) return;
      setRemoval('');
      if (account === signedIn.account) {
        setVaults((current) => current?.filter(({ id }) => id !== vault.id) ?? null);
        setVault(null);
        setGrant(null);
        setDevices(null);
        setRevoking(null);
      } else {
        setMembers((current) => current?.filter((member) => member.account !== account) ?? null);
        setDevices((current) => current?.filter((device) => device.account !== account) ?? null);
      }
    });
  }

  const busy = Boolean(status);
  return <section aria-label="同步帐号" className={styles.account}>
    {error && <p className={styles.error} role="alert">{error}</p>}
    {status && <p className={styles.description} role="status">{status}</p>}
    {!signedIn ? <form className={styles.form} onSubmit={authenticate}>
      <label className={styles.password}>帐号服务地址
        <input type="url" autoCapitalize="none" autoComplete="off" spellCheck={false} required disabled={busy}
          placeholder="https://同步服务地址" value={endpoint} onChange={(event) => setEndpoint(event.currentTarget.value)} />
      </label>
      <label className={styles.password}>帐号
        <input autoCapitalize="none" autoComplete="off" spellCheck={false} required minLength={3} maxLength={64}
          disabled={busy} value={account} onChange={(event) => setAccount(event.currentTarget.value)} />
      </label>
      <label className={styles.password}>帐号密码
        <input type="password" autoComplete="off" required minLength={12} maxLength={256}
          disabled={busy} value={password} onChange={(event) => setPassword(event.currentTarget.value)} />
      </label>
      {registering && <label className={styles.password}>邀请码
        <input type="password" autoComplete="off" required maxLength={4096}
          disabled={busy} value={invite} onChange={(event) => setInvite(event.currentTarget.value)} />
      </label>}
      <div className={styles.actions}>
        <button type="submit" className={workspace.primary} disabled={busy}>
          {registering ? '使用邀请码注册' : '登录帐号'}
        </button>
        <button type="button" className={workspace.secondary} disabled={busy} onClick={() => {
          setError('');
          setRegistering(!registering);
        }}>{registering ? '返回登录' : '注册帐号'}</button>
      </div>
    </form> : <>
      <div className={styles.heading}>
        <p className={styles.accountName}>{signedIn.account}</p>
        <button type="button" className={workspace.secondary} disabled={busy} onClick={logOut}>退出帐号</button>
      </div>
      <button type="button" className={workspace.secondary} disabled={busy} aria-expanded={preferencesOpen}
        onClick={() => setPreferencesOpen(!preferencesOpen)}>个人偏好同步</button>
      {preferencesOpen && <PersonalPreferences client={signedIn.client} account={signedIn.account} session={signedIn.session} disabled={busy} />}
      <button type="button" className={workspace.secondary} disabled={busy} onClick={() => void task('正在读取共享邀请', async () => {
        setInvitations(await signedIn.client.listInvitations(signedIn.session));
      })}>共享邀请</button>
      {invitations?.length === 0 && <p className={styles.description}>暂无共享邀请。</p>}
      {Boolean(invitations?.length) && <ul className={styles.accountList} aria-label="收到的共享邀请">
        {invitations?.map((invitation) => <li key={invitation.id}>
          <p className={styles.description}>{invitation.owner} 邀请你加入「{invitation.name}」</p>
          <div className={styles.actions}>
            <button type="button" className={workspace.secondary} disabled={busy} aria-label={`接受邀请 ${invitation.name}`}
              onClick={() => answerInvitation(invitation, true)}>接受</button>
            <button type="button" className={workspace.secondary} disabled={busy} aria-label={`拒绝邀请 ${invitation.name}`}
              onClick={() => answerInvitation(invitation, false)}>拒绝</button>
          </div>
        </li>)}
      </ul>}
      <h3>云端知识库</h3>
      {vaults?.length === 0 && <p className={styles.description}>此帐号还没有云端知识库。</p>}
      {vaults && vaults.length > 0 && <ul className={styles.accountList}>
        {vaults.map((entry) => <li key={entry.id}>
          <button type="button" className={workspace.secondary} disabled={busy} aria-pressed={vault?.id === entry.id}
            onClick={() => void task('正在读取设备', () => selectVault(entry, signedIn))}>
            {entry.owner ? `${entry.name} · ${entry.owner} 共享` : entry.name}</button>
        </li>)}
      </ul>}
      {vaults === null ? <button type="button" className={workspace.secondary} disabled={busy} onClick={() =>
        void task('正在读取知识库', async () => setVaults(await signedIn.client.listVaults(signedIn.session)))}>
        重新读取知识库
      </button> : <form className={styles.form} onSubmit={createVault}>
        <label className={styles.password}>新知识库名称
          <input required maxLength={80} disabled={busy} value={vaultName} onChange={(event) => setVaultName(event.currentTarget.value)} />
        </label>
        <button type="submit" className={workspace.secondary} disabled={busy || !vaultName.trim()}>创建知识库</button>
      </form>}
      {vault && <>
        <h3>同步设备</h3>
        {devices === null ? <button type="button" className={workspace.secondary} disabled={busy} onClick={() =>
          void task('正在读取设备', () => selectVault(vault, signedIn))}>重新读取设备</button> : <>
          {devices.length === 0 && <p className={styles.description}>此知识库还没有授权设备。</p>}
          {devices.length > 0 && <ul className={styles.accountList}>
            {devices.map((device) => <li key={device.id} className={styles.device}>
              <span>{device.account ? `${device.name} · ${device.account}` : device.name}</span>
              <button type="button" className={workspace.secondary} disabled={busy} aria-label={`撤销设备 ${device.name}`}
                onClick={() => setRevoking(device)}>撤销设备</button>
            </li>)}
          </ul>}
          {revoking && <div className={styles.form} role="group" aria-label="确认撤销设备">
            <p className={styles.description}>撤销「{revoking.name}」后，此设备将无法继续连接该知识库。</p>
            <div className={styles.actions}>
              <button type="button" className={workspace.secondary} disabled={busy} onClick={revokeDevice}>确认撤销</button>
              <button type="button" className={workspace.secondary} disabled={busy} onClick={() => setRevoking(null)}>取消</button>
            </div>
          </div>}
          <form className={styles.form} onSubmit={createDevice}>
            <label className={styles.password}>设备名称
              <input required maxLength={80} disabled={busy || !canUseDevice} value={deviceName}
                onChange={(event) => setDeviceName(event.currentTarget.value)} />
            </label>
            <button type="submit" className={workspace.secondary} disabled={busy || !canUseDevice || !deviceName.trim()}>授权同步设备</button>
          </form>
          {!canUseDevice && <p className={styles.description}>暂停当前同步后，可以授权设备并连接此知识库。</p>}
          {grant && <button type="button" className={workspace.primary} disabled={busy || !canUseDevice}
            onClick={() => useDevice(signedIn.client.vaultEndpoint(vault.id), grant.token)}>使用此设备连接</button>}
        </>}
        {vault.owner ? <div className={styles.actions}>
          <button type="button" className={workspace.secondary} disabled={busy} onClick={() => {
            if (removal === signedIn.account) removeMember(signedIn.account);
            else setRemoval(signedIn.account);
          }}>{removal === signedIn.account ? '确认退出共享' : '退出共享'}</button>
          {removal && <button type="button" className={workspace.secondary} disabled={busy} onClick={() => setRemoval('')}>取消</button>}
        </div> : <>
          <button type="button" className={workspace.secondary} disabled={busy} onClick={() => void task('正在读取共享成员', async () => {
            setMembers(await signedIn.client.listMembers(signedIn.session, vault.id));
          })}>管理共享</button>
          {members && <>
            <form className={styles.form} onSubmit={inviteMember}>
              <label className={styles.password}>协作者帐号
                <input autoCapitalize="none" autoComplete="off" spellCheck={false} required maxLength={64} disabled={busy}
                  value={invitee} onChange={(event) => setInvitee(event.currentTarget.value)} />
              </label>
              <button type="submit" className={workspace.secondary} disabled={busy || !invitee.trim()}>发出邀请</button>
            </form>
            {members.length > 0 && <ul className={styles.accountList} aria-label="共享成员">
              {members.map((member) => <li key={member.account} className={styles.device}>
                <span>{member.account} · {member.status === 'pending' ? '等待接受' : '已加入'}</span>
                <button type="button" className={workspace.secondary} disabled={busy} onClick={() => {
                  if (removal === member.account) removeMember(member.account);
                  else setRemoval(member.account);
                }}>{removal === member.account ? (member.status === 'pending' ? '确认撤销邀请' : '确认移除成员')
                  : (member.status === 'pending' ? '撤销邀请' : '移除成员')}</button>
                {removal === member.account && <button type="button" className={workspace.secondary} disabled={busy}
                  onClick={() => setRemoval('')}>取消</button>}
              </li>)}
            </ul>}
          </>}
        </>}
      </>}
    </>}
  </section>;
}
