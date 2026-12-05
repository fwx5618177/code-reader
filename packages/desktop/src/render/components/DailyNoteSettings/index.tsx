import React, { useId, useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { dailyNoteLocaleNames, dailyNotePath, localDayKey, readDailyNoteSettings, saveDailyNoteSettings,
  type DailyNoteLocale, type DailyNoteOptions } from '@code-reader/vault-views/daily-notes';
import { ipcErrorMessage } from '../../lib/utils/ipc-error';
import styles from './DailyNoteSettings.module.scss';

interface Props {
  scope: string;
  folders: readonly { id: string; relativePath: string }[];
  notes: readonly { id: string; path: string }[];
  folderBacked: boolean;
  close(): void;
}

export function DailyNoteSettings({ scope, folders, notes, folderBacked, close }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const request = useRef(0);
  const folderList = useId();
  const noteList = useId();
  const [fields, setFields] = useState<DailyNoteOptions>(() => readDailyNoteSettings(scope));
  const [error, setError] = useState('');
  const [reading, setReading] = useState(false);
  const [imported, setImported] = useState(false);
  const [profiles, setProfiles] = useState<string[]>([]);
  const [profile, setProfile] = useState<string>();
  let preview: string | undefined;
  try { preview = dailyNotePath(localDayKey(new Date()), fields); } catch { /* 提交时显示格式错误。 */ }

  useLayoutEffect(() => {
    const modal = dialog.current;
    modal?.showModal();
    return () => { request.current += 1; modal?.close(); };
  }, []);

  function update(field: 'directory' | 'format' | 'template', value: string) {
    setFields((current) => ({ ...current, [field]: value }));
    setError('');
  }

  function save(event: FormEvent) {
    event.preventDefault();
    if (reading) return;
    try {
      saveDailyNoteSettings(scope, fields);
      close();
    } catch (failure) { setError(failure instanceof Error ? failure.message : '无法保存日记设置'); }
  }

  async function readObsidian() {
    const sequence = ++request.current;
    setReading(true);
    setImported(false);
    setError('');
    try {
      if (!profiles.length && typeof window.electron.workspace.listObsidianProfiles === 'function') {
        const names = await window.electron.workspace.listObsidianProfiles(scope);
        if (sequence !== request.current) return;
        if (names.length > 1) { setProfiles(names); return; }
      }
      const text = await window.electron.workspace.readObsidianDailyNotes(scope, profile);
      if (text === null) throw new Error('当前文件夹没有 Obsidian 配置目录。');
      const { parseObsidianDailyNoteSettings } = await import('@code-reader/vault-views/obsidian-daily-notes');
      if (sequence !== request.current) return;
      setFields(parseObsidianDailyNoteSettings(text, notes.map((note) => note.path), fields.locale));
      setImported(true);
    } catch (failure) {
      if (sequence === request.current) setError(ipcErrorMessage(failure));
    } finally {
      if (sequence === request.current) setReading(false);
    }
  }

  return <dialog ref={dialog} className={styles.dialog} aria-label="日记设置" onClose={close} onCancel={(event) => {
    event.preventDefault();
    close();
  }}>
    <form onSubmit={save}>
      <header><h2>日记设置</h2><button type="button" onClick={close}>取消</button></header>
      <label>日记目录<input aria-label="日记目录" list={folderList} value={fields.directory} disabled={reading}
        placeholder="留空使用知识库根目录" onChange={(event) => update('directory', event.currentTarget.value)} /></label>
      <datalist id={folderList}>{folders.map(({ id, relativePath }) => <option key={id} value={relativePath} />)}</datalist>
      <label>日期格式<input required aria-label="日期格式" value={fields.format} disabled={reading}
        onChange={(event) => update('format', event.currentTarget.value)} /></label>
      <p>可以使用 YYYY/MM/YYYY-MM-DD、区域日期 L，或 ISO 周年日期 GGGG-[W]WW-E。</p>
      <label>日期区域<select value={fields.locale ?? ''} disabled={reading} onChange={(event) => {
        const locale = event.currentTarget.value as DailyNoteLocale | '';
        setFields((current) => ({ ...current, locale: locale || undefined }));
      }}>
        <option value="">默认（读取 Obsidian 设置，否则使用美国英语）</option>
        {Object.entries(dailyNoteLocaleNames).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
      </select></label>
      <label>模板笔记路径<input aria-label="模板笔记路径" list={noteList} value={fields.template} disabled={reading}
        placeholder="例如 模板/日记.md" onChange={(event) => update('template', event.currentTarget.value)} /></label>
      <datalist id={noteList}>{notes.map(({ id, path }) => <option key={id} value={path} />)}</datalist>
      {preview && <p>今日路径 <output>{preview}</output></p>}
      {imported && <p role="status">已读取 Obsidian 日记设置，请核对后保存。</p>}
      {error && <p role="alert">{error}</p>}
      {folderBacked && profiles.length > 1 && <label>Obsidian 配置目录<select value={profile ?? ''} disabled={reading}
        onChange={(event) => { setProfile(event.currentTarget.value || undefined); setImported(false); }}>
        <option value="" disabled>请选择配置目录</option>
        {profiles.map((name) => <option key={name}>{name}</option>)}
      </select></label>}
      <footer>
        {folderBacked && <button type="button" disabled={reading || (profiles.length > 1 && !profile)} aria-label="读取 Obsidian 日记设置" onClick={() => void readObsidian()}>
          {reading ? '正在读取…' : '读取 Obsidian 日记设置'}
        </button>}
        <button type="submit" disabled={reading} aria-label="保存日记设置">保存日记设置</button>
      </footer>
    </form>
  </dialog>;
}
