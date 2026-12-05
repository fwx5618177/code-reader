import { useEffect, useState, type FormEvent } from 'react';
import { File, Folder, RefreshCw, X } from 'lucide-react';
import { mobileVault, type VaultTrashItem } from '../native-vault';
import { folderName } from '../vault-paths';
import { VaultDialog } from './VaultDialog';
import workspace from '../Workspace.module.scss';
import styles from './organize.module.scss';

const deletedDate = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' });
const ORIGINAL = 'original';
const folderOption = (path: string) => `folder:${path}`;

interface Props {
  folderId: string;
  directories: readonly string[];
  busy: boolean;
  error: string;
  close(): void;
  clearError(): void;
  restore(item: VaultTrashItem, directory?: string): Promise<boolean>;
}

export function TrashDialog({ folderId, directories, busy, error, close, clearError, restore }: Props) {
  const [items, setItems] = useState<VaultTrashItem[]>([]);
  const [reading, setReading] = useState(true);
  const [readError, setReadError] = useState('');
  const [revision, setRevision] = useState(0);
  const [selected, setSelected] = useState<VaultTrashItem | null>(null);
  const [destination, setDestination] = useState(ORIGINAL);
  const originalParent = selected?.originalPath ? folderName(selected.originalPath) : undefined;
  const canUseOriginal = originalParent === '' || (originalParent !== undefined && directories.includes(originalParent));
  const selection = destination === ORIGINAL && !canUseOriginal ? null : destination;

  useEffect(() => {
    let current = true;
    setReading(true);
    setReadError('');
    void mobileVault.listTrash({ folderId }).then(({ items: entries }) => {
      if (!current) return;
      setItems(entries.sort((left, right) => right.deletedAt - left.deletedAt || left.name.localeCompare(right.name, 'zh-CN')));
    }, (failure: unknown) => {
      if (current) setReadError(failure instanceof Error ? failure.message : String(failure));
    }).finally(() => { if (current) setReading(false); });
    return () => { current = false; };
  }, [folderId, revision]);

  function choose(entry: VaultTrashItem) {
    clearError();
    setSelected(entry);
    setDestination(ORIGINAL);
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!selected || selection === null || busy) return;
    if (await restore(selected, selection === ORIGINAL ? undefined : selection.slice('folder:'.length))) {
      setItems((current) => current.filter(({ id }) => id !== selected.id));
      setSelected(null);
      setRevision((current) => current + 1);
    }
  }

  return <VaultDialog title="回收站" busy={busy} close={close} initialFocus="button[aria-label='关闭回收站']">
    <div className={`${workspace.create} ${styles.form} ${styles.trashPanel}`}>
      <div className={workspace.createHeader}>
        <h2>{selected ? '恢复项目' : '回收站'}</h2>
        <div className={styles.trashActions}>
          {!selected && <button type="button" className={workspace.iconButton} aria-label="刷新回收站" disabled={busy || reading}
            onClick={() => setRevision((current) => current + 1)}><RefreshCw size={18} /></button>}
          <button type="button" className={workspace.iconButton} aria-label="关闭回收站" disabled={busy} onClick={close}><X size={20} /></button>
        </div>
      </div>
      {selected ? <form className={styles.trashRestore} onSubmit={(event) => void submit(event)}>
        <p className={styles.restoreName}>{selected.name}</p>
        <p className={styles.path}>{selected.originalPath ?? '这条记录未保存原路径。'}</p>
        <label>恢复位置
          <select value={selection ?? ORIGINAL} aria-label="恢复位置" disabled={busy} onChange={(event) => { setDestination(event.currentTarget.value); clearError(); }}>
            <option value={ORIGINAL} disabled={!canUseOriginal}>
              {canUseOriginal ? '原位置' : originalParent === undefined ? '请选择恢复位置' : '原目录已不存在，请选择恢复位置'}
            </option>
            <option value={folderOption('')}>根目录</option>
            {directories.map((directory) => <option key={directory} value={folderOption(directory)}>{directory}</option>)}
          </select>
        </label>
        {error && <p className={workspace.formError} role="alert">{error}</p>}
        <div className={styles.modes}>
          <button type="button" className={workspace.secondary} disabled={busy} onClick={() => { setSelected(null); clearError(); }}>返回</button>
          <button type="submit" className={workspace.primary} disabled={busy || selection === null}>{busy ? '正在恢复' : '确认恢复'}</button>
        </div>
      </form> : <>
        {reading && <p className={styles.path} role="status">正在读取回收站</p>}
        {readError && <p className={workspace.formError} role="alert">{readError}</p>}
        {!reading && !readError && items.length === 0 && <p className={styles.path}>回收站为空</p>}
        {items.length > 0 && <ul className={styles.trashItems} aria-label="已回收项目">{items.map((item) => {
          const Icon = item.kind === 'directory' ? Folder : File;
          return <li key={item.id}>
            <Icon size={20} aria-hidden="true" />
            <div>
              <strong>{item.name}</strong>
              <span>{item.originalPath ?? '原位置未知'}</span>
              {item.deletedAt > 0 && item.deletedAt <= 8.64e15 && <time>{deletedDate.format(item.deletedAt)}</time>}
            </div>
            <button type="button" className={workspace.secondary} aria-label={`恢复 ${item.originalPath ?? item.name}`} disabled={busy || reading}
              onClick={() => choose(item)}>恢复</button>
          </li>;
        })}</ul>}
      </>}
    </div>
  </VaultDialog>;
}
