import React, { useState } from 'react';
import {
  parseSiteHostTarget, parseSitePublisherName, sitePublicUrl,
  type SiteHostTarget, type SitePublisher, type SitePublisherGrant,
} from '../../../shared/site-host-target';
import dataStyles from './DataSettings.module.scss';
import settingsStyles from './SettingsPanel.module.scss';
import styles from './WebsitePublicationSettings.module.scss';

const secondary = `${settingsStyles.actionButton} ${settingsStyles.testBtn}`;
const primary = `${settingsStyles.actionButton} ${settingsStyles.saveBtn}`;
const danger = `${settingsStyles.actionButton} ${settingsStyles.deleteBtn}`;

interface Props {
  target: SiteHostTarget;
  run: (action: () => Promise<void>) => Promise<void>;
}

interface PublisherSnapshot {
  input: SiteHostTarget;
  destination: SiteHostTarget;
  publishers: SitePublisher[];
}

export function WebsitePublisherSettings({ target, run }: Props) {
  const [snapshot, setSnapshot] = useState<PublisherSnapshot | null>(null);
  const read = () => void run(async () => {
    setSnapshot(null);
    const destination = parseSiteHostTarget(target);
    const publishers = await window.electron.transfer.getHostedWebsitePublishers(destination);
    setSnapshot({ input: target, destination, publishers });
  });

  return (
    <section className={styles.access} aria-label="协作发布">
      {snapshot?.input === target ? (
        <WebsitePublisherRoster
          target={snapshot.destination}
          publishers={snapshot.publishers}
          setPublishers={(publishers) => setSnapshot({ ...snapshot, publishers })}
          refresh={read}
          run={run}
        />
      ) : (
        <div className={dataStyles.actions}>
          <button className={secondary} onClick={read}>读取协作者</button>
        </div>
      )}
    </section>
  );
}

function WebsitePublisherRoster({ target, publishers, setPublishers, refresh, run }: Props & {
  publishers: SitePublisher[];
  setPublishers: (publishers: SitePublisher[]) => void;
  refresh: () => void;
}) {
  const [name, setName] = useState('');
  const [issued, setIssued] = useState<SitePublisherGrant | null>(null);
  const [copied, setCopied] = useState(false);
  const [revoking, setRevoking] = useState<SitePublisher | null>(null);

  const create = () => void run(async () => {
    const grant = await window.electron.transfer.addHostedWebsitePublisher(target, parseSitePublisherName(name));
    setPublishers([...publishers, grant.publisher]);
    setIssued(grant);
    setCopied(false);
    setName('');
  });

  const revoke = (publisher: SitePublisher) => void run(async () => {
    const remaining = await window.electron.transfer.removeHostedWebsitePublisher(target, publisher.id);
    setPublishers(remaining);
    setRevoking(null);
  });

  if (issued) {
    const copy = () => void run(async () => {
      try {
        await navigator.clipboard.writeText(issued.token);
      } catch {
        throw new Error('无法复制令牌。可选中文本框中的内容后复制。');
      }
      setCopied(true);
    });
    return (
      <section className={styles.publisherDetail} aria-label="新建协作令牌">
        <strong>{issued.publisher.name}的协作令牌</strong>
        <p>令牌仅在此处显示。协作者使用相同的托管服务器地址和站点标识，将此令牌填入「发布令牌」。</p>
        <label className={styles.field}>
          <span>协作令牌</span>
          <input value={issued.token} readOnly spellCheck={false} autoComplete="off"
            onFocus={(event) => event.currentTarget.select()} />
        </label>
        <div className={dataStyles.actions}>
          <button className={primary} onClick={copy}>复制令牌</button>
          <button className={secondary} onClick={() => setIssued(null)}>关闭令牌</button>
        </div>
        {copied && <p role="status">已复制令牌。</p>}
      </section>
    );
  }

  if (revoking) {
    return (
      <section className={styles.publisherDetail} aria-label="确认撤销协作者">
        <p className={styles.address}>{sitePublicUrl(target)}</p>
        <p>撤销「{revoking.name}」后，该令牌将失去此站点的发布权限，未提交的版本会取消。</p>
        <div className={dataStyles.actions}>
          <button className={danger} onClick={() => revoke(revoking)}>确认撤销</button>
          <button className={secondary} onClick={() => setRevoking(null)}>取消</button>
        </div>
      </section>
    );
  }

  return (
    <>
      <strong>协作发布</strong>
      {publishers.length > 0 ? (
        <ul className={styles.passwordList} aria-label="站点协作者">
          {publishers.map((publisher) => (
            <li key={publisher.id}>
              <span>{publisher.name}</span>
              <button className={secondary} aria-label={`撤销 ${publisher.name}`} onClick={() => setRevoking(publisher)}>撤销</button>
            </li>
          ))}
        </ul>
      ) : <p>暂无协作者。</p>}
      <label className={styles.field}>
        <span>协作者名称</span>
        <input value={name} maxLength={64} onChange={(event) => setName(event.target.value)} />
      </label>
      <div className={dataStyles.actions}>
        <button className={primary} disabled={!name.trim()} onClick={create}>创建协作令牌</button>
        <button className={secondary} onClick={refresh}>读取协作者</button>
      </div>
    </>
  );
}
