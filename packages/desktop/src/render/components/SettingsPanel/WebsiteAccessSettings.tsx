import React, { useState } from 'react';
import {
  parseSiteAccessPassword, parseSiteHostTarget, sitePublicUrl,
  type SiteAccessPassword, type SiteAccessStatus, type SiteHostTarget,
} from '../../../shared/site-host-target';
import dataStyles from './DataSettings.module.scss';
import settingsStyles from './SettingsPanel.module.scss';
import styles from './WebsitePublicationSettings.module.scss';

const secondary = `${settingsStyles.actionButton} ${settingsStyles.testBtn}`;
const primary = `${settingsStyles.actionButton} ${settingsStyles.saveBtn}`;
const danger = `${settingsStyles.actionButton} ${settingsStyles.deleteBtn}`;
export const emptyWebsitePassword: SiteAccessPassword = { name: '', password: '' };

export function WebsitePasswordFields({ value, setValue }: {
  value: SiteAccessPassword;
  setValue: (next: SiteAccessPassword) => void;
}) {
  return (
    <>
      <label className={styles.field}>
        <span>密码名称</span>
        <input value={value.name} maxLength={64} placeholder="团队或读者名称"
          onChange={(event) => setValue({ ...value, name: event.target.value })} />
      </label>
      <label className={styles.field}>
        <span>访问密码</span>
        <input type="password" autoComplete="new-password" value={value.password} minLength={12} maxLength={128}
          placeholder="12–128 个字符"
          onChange={(event) => setValue({ ...value, password: event.target.value })} />
      </label>
    </>
  );
}

interface AccessProps {
  target: SiteHostTarget;
  run: (action: () => Promise<void>) => Promise<void>;
}

interface LoadedAccess {
  input: SiteHostTarget;
  destination: SiteHostTarget;
  status: SiteAccessStatus;
}

export function WebsiteAccessSettings({ target, run }: AccessProps) {
  const [loaded, setLoaded] = useState<LoadedAccess | null>(null);
  const read = () => void run(async () => {
    setLoaded(null);
    const destination = parseSiteHostTarget(target);
    const status = await window.electron.transfer.getHostedWebsiteAccess(destination);
    setLoaded({ input: target, destination, status });
  });

  return (
    <section className={styles.access} aria-label="站点访问设置">
      <div className={dataStyles.actions}>
        <button className={secondary} onClick={read}>读取访问设置</button>
      </div>
      {loaded && loaded.input === target && (
        <WebsiteAccessManager
          target={loaded.destination}
          status={loaded.status}
          setStatus={(status) => setLoaded({ ...loaded, status })}
          run={run}
        />
      )}
    </section>
  );
}

type AccessConfirmation = { action: 'revoke'; password: SiteAccessStatus['passwords'][number] } | { action: 'open' };

function WebsiteAccessManager({ target, status, setStatus, run }: AccessProps & {
  status: SiteAccessStatus;
  setStatus: (status: SiteAccessStatus) => void;
}) {
  const [password, setPassword] = useState(emptyWebsitePassword);
  const [confirmation, setConfirmation] = useState<AccessConfirmation | null>(null);
  const restricted = status.mode === 'password';

  const addPassword = () => void run(async () => {
    const credential = parseSiteAccessPassword(password, target.token);
    const next = await window.electron.transfer.addHostedWebsitePassword(target, credential);
    setStatus(next);
    setPassword(emptyWebsitePassword);
  });

  const submit = (request: AccessConfirmation) => void run(async () => {
    const transfer = window.electron.transfer;
    const next = request.action === 'revoke'
      ? await transfer.removeHostedWebsitePassword(target, request.password.id)
      : await transfer.makeHostedWebsitePublic(target);
    setStatus(next);
    setConfirmation(null);
  });

  if (confirmation) {
    const revoking = confirmation.action === 'revoke';
    return (
      <section className={styles.access} aria-label={revoking ? '确认撤销访问密码' : '确认改为公开'}>
        <p className={styles.address}>{sitePublicUrl(target)}</p>
        <p>{revoking
          ? `撤销「${confirmation.password.name}」后，使用这个密码的读者将失去访问权限。`
          : '改为公开后，任何知道网址的人都可以访问。现有访问密码将一并移除。'}</p>
        <div className={dataStyles.actions}>
          <button className={danger} onClick={() => submit(confirmation)}>{revoking ? '确认撤销' : '确认公开'}</button>
          <button className={secondary} onClick={() => setConfirmation(null)}>取消</button>
        </div>
      </section>
    );
  }

  return (
    <>
      <p role="status">{restricted ? '访问状态：密码保护' : '访问状态：公开'}</p>
      {restricted ? (
        <>
          <ul className={styles.passwordList} aria-label="站点访问密码">
            {status.passwords.map((entry) => (
              <li key={entry.id}>
                <span>{entry.name}</span>
                <button className={secondary} aria-label={`撤销 ${entry.name}`} disabled={status.passwords.length === 1}
                  onClick={() => setConfirmation({ action: 'revoke', password: entry })}>撤销</button>
              </li>
            ))}
          </ul>
          {status.passwords.length === 1 && <p>保留最后一个密码可维持保护。开放访问请使用「改为公开」。</p>}
        </>
      ) : <p>添加第一个密码后，读者需要输入密码才能访问。</p>}
      <WebsitePasswordFields value={password} setValue={setPassword} />
      <div className={dataStyles.actions}>
        <button className={primary} disabled={!password.name.trim() || !password.password} onClick={addPassword}>添加密码</button>
        {restricted && <button className={secondary} onClick={() => setConfirmation({ action: 'open' })}>改为公开</button>}
      </div>
    </>
  );
}
