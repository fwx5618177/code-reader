import { useEffect, useId, useMemo, useRef, useState, type FormEvent } from 'react';
import { CalendarDays, ChevronLeft, ChevronRight, Settings2, X } from 'lucide-react';
import { createDailyNoteLookup, dailyNoteLocaleNames, DEFAULT_DAILY_NOTE_SETTINGS, localDayKey, type DailyNoteLocale,
  type DailyNoteOptions, type DailyNoteSettings } from '@code-reader/vault-views/daily-notes';
import { planDailyFile } from './daily-note-files';
import { VaultDialog } from './organize/VaultDialog';
import { pathKey } from './vault-paths';
import workspace from './Workspace.module.scss';
import styles from './DailyNoteDialog.module.scss';

interface Props {
  settings: DailyNoteSettings;
  directories: readonly string[];
  notes: readonly string[];
  close(): void;
  save(options: DailyNoteOptions): void;
  listObsidianProfiles?(): Promise<string[]>;
  readObsidian(profile?: string, locale?: DailyNoteLocale): Promise<DailyNoteOptions>;
  open(day: string): Promise<void>;
}

const message = (failure: unknown) => failure instanceof Error ? failure.message : String(failure);
const weekdays = ['一', '二', '三', '四', '五', '六', '日'];

function dateInMonth(month: string, day: number, offset = 0): Date {
  const date = new Date(0);
  date.setHours(12, 0, 0, 0);
  date.setFullYear(Number(month.slice(0, 4)), Number(month.slice(5, 7)) - 1 + offset, day);
  return date;
}

export function DailyNoteDialog({ settings, directories, notes, close, save, listObsidianProfiles, readObsidian, open }: Props) {
  const today = localDayKey(new Date());
  const [day, setDay] = useState(today);
  const [month, setMonth] = useState(() => today.slice(0, 7));
  const [options, setOptions] = useState<DailyNoteOptions>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [reading, setReading] = useState(false);
  const [review, setReview] = useState(false);
  const [profiles, setProfiles] = useState<string[]>([]);
  const [profile, setProfile] = useState<string>();
  const opening = useRef(false);
  const readRequest = useRef(0);
  const directoryChoices = useId();
  const templateChoices = useId();
  const findNote = useMemo(() => createDailyNoteLookup(notes), [notes]);
  const calendar = useMemo(() => {
    const start = dateInMonth(month, 1);
    const count = dateInMonth(month, 0, 1).getDate();
    const days = Array.from({ length: count }, (_, index) => {
      const key = localDayKey(dateInMonth(month, index + 1));
      try { return { key, path: findNote(key, settings, { strictLegacy: true }), conflict: false }; }
      catch { return { key, path: undefined, conflict: true }; }
    });
    return { offset: (start.getDay() + 6) % 7, days };
  }, [findNote, month, settings]);
  const hint = useMemo(() => {
    if (!day) return '';
    try { return planDailyFile(day, settings, notes, directories).path; }
    catch (failure) { return message(failure); }
  }, [day, directories, notes, settings]);

  useEffect(() => () => { readRequest.current += 1; }, []);

  function cancelRead() {
    readRequest.current += 1;
    setReading(false);
    setReview(false);
  }

  function changeOptions(next?: DailyNoteOptions) {
    cancelRead();
    setError('');
    setOptions(next);
  }

  function closeDialog() {
    readRequest.current += 1;
    close();
  }

  async function fillFromObsidian() {
    if (reading) return;
    const request = ++readRequest.current;
    setReading(true);
    setReview(false);
    setError('');
    try {
      if (!profiles.length && listObsidianProfiles) {
        const names = await listObsidianProfiles();
        if (request !== readRequest.current) return;
        if (names.length > 1) { setProfiles(names); return; }
      }
      const imported = await readObsidian(profile, options?.locale);
      if (request !== readRequest.current) return;
      setOptions(imported);
      setReview(true);
    } catch (failure) {
      if (request === readRequest.current) setError(message(failure));
    } finally {
      if (request === readRequest.current) setReading(false);
    }
  }

  async function openDay(value: string) {
    if (!value || opening.current) return;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
      setError('日记日期无效。');
      return;
    }
    opening.current = true;
    setDay(value);
    setMonth(value.slice(0, 7));
    setBusy(true);
    setError('');
    try { await open(value); close(); }
    catch (failure) { setError(message(failure)); }
    finally { opening.current = false; setBusy(false); }
  }

  function selectDay(value: string) {
    setDay(value);
    if (/^\d{4}-\d{2}-\d{2}$/.test(value)) setMonth(value.slice(0, 7));
    setError('');
  }

  function changeMonth(offset: number) {
    setMonth(localDayKey(dateInMonth(month, 1, offset)).slice(0, 7));
  }

  function saveOptions(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!options) return;
    cancelRead();
    try {
      save({ ...options, format: options.format.trim() || DEFAULT_DAILY_NOTE_SETTINGS.format });
      setError('');
      setOptions(undefined);
    } catch (failure) { setError(message(failure)); }
  }

  return <VaultDialog title="日记" busy={busy} close={closeDialog} initialFocus="[aria-label='关闭日记']">
    <section className={`${workspace.create} ${styles.panel}`}>
      <div className={workspace.createHeader}>
        <h2>{options ? '日记设置' : '日记'}</h2>
        <button className={workspace.iconButton} type="button" aria-label="关闭日记" disabled={busy} onClick={closeDialog}><X size={20} aria-hidden="true" /></button>
      </div>
      {error && <p className={workspace.formError} role="alert">{error}</p>}
      {options ? <form className={styles.fields} onSubmit={saveOptions}>
        <label>日记目录<input aria-label="日记目录" list={directoryChoices} value={options.directory} placeholder="知识库根目录"
          onChange={(event) => changeOptions({ ...options, directory: event.currentTarget.value })} /></label>
        <datalist id={directoryChoices}>{suggestions(directories, options.directory).map((path) => <option key={path} value={path} />)}</datalist>
        <label>日期格式<input aria-label="日期格式" value={options.format} placeholder={DEFAULT_DAILY_NOTE_SETTINGS.format}
          onChange={(event) => changeOptions({ ...options, format: event.currentTarget.value })} /></label>
        <p className={styles.path}>可以使用 YYYY/MM/YYYY-MM-DD、区域日期 L，或 ISO 周年日期 GGGG-[W]WW-E。</p>
        <label>日期区域<select value={options.locale ?? ''} disabled={reading} onChange={(event) => {
          const locale = event.currentTarget.value as DailyNoteLocale | '';
          changeOptions({ ...options, locale: locale || undefined });
        }}>
          <option value="">默认（读取 Obsidian 设置，否则使用美国英语）</option>
          {Object.entries(dailyNoteLocaleNames).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </select></label>
        <label>模板笔记路径<input aria-label="模板笔记路径" list={templateChoices} placeholder="可选的 Markdown 文件" value={options.template}
          onChange={(event) => changeOptions({ ...options, template: event.currentTarget.value })} /></label>
        <datalist id={templateChoices}>{suggestions(notes, options.template).map((path) => <option key={path} value={path} />)}</datalist>
        <p className={styles.path}>模板可用 <code>{'{{date}}'}</code>、<code>{'{{time}}'}</code>、<code>{'{{title}}'}</code>。</p>
        {profiles.length > 1 && <label>Obsidian 配置目录<select value={profile ?? ''} disabled={reading}
          onChange={(event) => { setProfile(event.currentTarget.value || undefined); setReview(false); }}>
          <option value="" disabled>请选择配置目录</option>
          {profiles.map((name) => <option key={name}>{name}</option>)}
        </select></label>}
        <button className={`${workspace.secondary} ${styles.settings}`} type="button" disabled={reading || (profiles.length > 1 && !profile)}
          onClick={() => void fillFromObsidian()}>{reading ? '正在读取 Obsidian 日记设置' : '读取 Obsidian 日记设置'}</button>
        {review && <p className={styles.path} role="status">已读取 Obsidian 设置，请核对后保存。</p>}
        <div className={styles.actions}>
          <button className={workspace.secondary} type="button" onClick={() => changeOptions()}>返回日记</button>
          <button className={workspace.primary} type="submit">保存日记设置</button>
        </div>
      </form> : <form className={styles.fields} onSubmit={(event) => { event.preventDefault(); void openDay(day); }}>
        <section aria-label="日记月历" className={styles.calendar}>
          <div className={styles.calendarHeader}>
            <button type="button" className={workspace.iconButton} aria-label="上个月" disabled={busy || month === '0001-01'}
              onClick={() => changeMonth(-1)}><ChevronLeft size={19} aria-hidden="true" /></button>
            <strong aria-live="polite">{Number(month.slice(0, 4))} 年 {Number(month.slice(5, 7))} 月</strong>
            <button type="button" className={workspace.iconButton} aria-label="下个月" disabled={busy || month === '9999-12'}
              onClick={() => changeMonth(1)}><ChevronRight size={19} aria-hidden="true" /></button>
          </div>
          <div className={styles.calendarDays}>
            {weekdays.map((name) => <span className={styles.weekday} key={name}>{name}</span>)}
            {Array.from({ length: calendar.offset }, (_, index) => <span aria-hidden="true" key={`empty-${index}`} />)}
            {calendar.days.map(({ key, path, conflict }, index) => <button type="button" key={key} className={styles.calendarDay}
              aria-label={`${key}${conflict ? '，有多篇日记' : path ? '，有日记' : ''}`}
              aria-current={key === today ? 'date' : undefined} aria-pressed={day === key} disabled={busy} onClick={() => selectDay(key)}>
              {index + 1}{(path || conflict) && <span className={conflict ? styles.conflictDot : styles.dayDot} aria-hidden="true" />}
            </button>)}
          </div>
        </section>
        <label>日记日期<input aria-label="日记日期" type="date" min="0001-01-01" max="9999-12-31" value={day} required disabled={busy}
          onChange={(event) => selectDay(event.currentTarget.value)} /></label>
        {hint && <p className={styles.path}>{hint}</p>}
        <div className={styles.actions}>
          <button className={workspace.secondary} type="button" disabled={busy} onClick={() => void openDay(today)}>
            <CalendarDays size={17} aria-hidden="true" />打开今日日记
          </button>
          <button className={workspace.primary} type="submit" disabled={busy || !day}>打开日记</button>
        </div>
        {calendar.days.some(({ path }) => Boolean(path)) && <details className={styles.history} open>
          <summary>本月日记</summary>
          <ul>{calendar.days.slice().reverse().map(({ key, path }) => path && <li key={key}>
            <button type="button" className={workspace.secondary} disabled={busy} onClick={() => void openDay(key)}>
              <time dateTime={key}>{key}</time><span>{path}</span>
            </button>
          </li>)}</ul>
        </details>}
        <button className={`${workspace.secondary} ${styles.settings}`} type="button" disabled={busy}
          onClick={() => changeOptions({ directory: settings.directory, format: settings.format, locale: settings.locale, template: settings.template })}>
          <Settings2 size={17} aria-hidden="true" />日记设置
        </button>
      </form>}
    </section>
  </VaultDialog>;
}

function suggestions(paths: readonly string[], query: string): string[] {
  const hint = pathKey(query.trim());
  const choices: string[] = [];
  for (const path of paths) {
    if (pathKey(path).includes(hint)) choices.push(path);
    if (choices.length === 50) break;
  }
  return choices;
}
