import { useState } from 'react';
import { X } from 'lucide-react';
import { parseObsidianAppearance } from '@code-reader/vault-views/obsidian-appearance';
import { loadAppearance, saveAppearance } from './appearance';
import { mobileVault } from './native-vault';
import { VaultDialog } from './organize/VaultDialog';
import styles from './Workspace.module.scss';
import fields from './DailyNoteDialog.module.scss';

const modeLabels = { system: '跟随系统', light: '浅色', dark: '深色' };

export function ObsidianAppearanceDialog({ scope, close }: { scope: string; close(): void }) {
  const [profiles, setProfiles] = useState<string[]>([]);
  const [profile, setProfile] = useState('');
  const [preview, setPreview] = useState<ReturnType<typeof parseObsidianAppearance>>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  async function read() {
    setBusy(true); setError(''); setPreview(undefined);
    try {
      let selected = profile;
      if (!profiles.length) {
        const { profiles: names } = await mobileVault.listObsidianProfiles({ folderId: scope });
        if (names.length > 1) { setProfiles(names); return; }
        if (!names[0]) throw new Error('此知识库未找到 Obsidian 配置目录。');
        selected = names[0];
      }
      const { text } = await mobileVault.readObsidianAppearance({ folderId: scope, profile: selected });
      if (text === null) throw new Error('此配置目录没有 Obsidian 外观设置。');
      setPreview(parseObsidianAppearance(text));
    } catch (failure) { setError(failure instanceof Error ? failure.message : String(failure)); }
    finally { setBusy(false); }
  }

  function apply() {
    if (!preview || busy) return;
    try { saveAppearance({ ...loadAppearance(), ...preview.appearance }); close(); }
    catch (failure) { setError(failure instanceof Error ? failure.message : String(failure)); }
  }

  const { mode, accent } = preview?.appearance ?? {};
  return <VaultDialog title="迁移 Obsidian 外观" close={close} busy={busy} initialFocus="[aria-label='关闭外观迁移']">
    <section className={styles.create}>
      <header className={styles.createHeader}><h2>迁移 Obsidian 外观</h2>
        <button className={styles.iconButton} type="button" aria-label="关闭外观迁移" disabled={busy} onClick={close}><X size={20} /></button>
      </header>
      <div className={fields.fields}>
        {profiles.length > 1 && <label>Obsidian 配置目录<select value={profile} disabled={busy} onChange={(event) => {
          setProfile(event.currentTarget.value); setPreview(undefined); setError('');
        }}>
          <option value="" disabled>请选择配置目录</option>
          {profiles.map((name) => <option key={name}>{name}</option>)}
        </select></label>}
        {error && <p className={styles.formError} role="alert">{error}</p>}
        {preview && <p role="status">{mode || accent ? [mode && modeLabels[mode], accent].filter(Boolean).join(' · ') : '此配置没有可应用的外观设置。'}</p>}
        {!!preview?.issues.length && <ul>{preview.issues.map((issue) => <li key={issue}>{issue}</li>)}</ul>}
        <div className={fields.actions}>
          <button className={styles.secondary} type="button" disabled={busy || (!!profiles.length && !profile)} onClick={() => void read()}>
            {busy ? '正在读取…' : '读取 Obsidian 外观'}
          </button>
          {(mode || accent) && <button className={styles.primary} type="button" disabled={busy} onClick={apply}>应用外观</button>}
        </div>
      </div>
    </section>
  </VaultDialog>;
}
