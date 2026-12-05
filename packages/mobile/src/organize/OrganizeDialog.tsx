import { useState, type FormEvent } from 'react';
import { X } from 'lucide-react';
import { directoryPath, fileName, folderName, isAtOrBelow, relocatedDirectoryPath, relocatedPath } from '../vault-paths';
import workspace from '../Workspace.module.scss';
import { VaultDialog } from './VaultDialog';
import styles from './organize.module.scss';

export type OrganizeIntent = { kind: 'directory'; parent: string } | { kind: 'file' | 'folder'; path: string };

interface Props {
  intent: OrganizeIntent;
  directories: readonly string[];
  busy: boolean;
  error: string;
  close(): void;
  submit(target: string): void;
  trash(): void;
  resetError(): void;
}

export function OrganizeDialog({ intent, directories, busy, error, close, submit, trash, resetError }: Props) {
  const filename = intent.kind === 'directory' ? '' : fileName(intent.path);
  const extensionStart = filename.lastIndexOf('.');
  const [name, setName] = useState(intent.kind === 'file' && extensionStart > 0 ? filename.slice(0, extensionStart) : filename);
  const [destination, setDestination] = useState(intent.kind === 'directory' ? intent.parent : folderName(intent.path));
  const [mode, setMode] = useState<'rename' | 'move' | 'trash'>('rename');
  const [validation, setValidation] = useState('');
  const heading = intent.kind === 'directory' ? '新建文件夹' : intent.kind === 'folder' ? '整理文件夹' : '整理文件';
  const availableDirectories = intent.kind === 'folder' ? directories.filter((path) => !isAtOrBelow(path, intent.path)) : directories;
  const choose = (value: typeof mode) => {
    setMode(value);
    setValidation('');
    resetError();
  };

  function apply(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    if (mode === 'trash') { trash(); return; }
    const action = mode === 'rename' ? { rename: name } : { directory: destination };
    const target = intent.kind === 'directory' ? directoryPath(intent.parent, name)
      : intent.kind === 'folder' ? relocatedDirectoryPath(intent.path, action) : relocatedPath(intent.path, action);
    if (!target || (intent.kind !== 'directory' && target === intent.path)) {
      setValidation(target ? '请选择不同的名称或目录' : '请输入有效的名称');
      return;
    }
    setValidation('');
    submit(target);
  }

  return <VaultDialog title={heading} busy={busy} close={close} initialFocus="input:not(:disabled), select:not(:disabled)">
    <form className={`${workspace.create} ${styles.form}`} onSubmit={apply}>
      <div className={workspace.createHeader}>
        <h2>{heading}</h2>
        <button type="button" className={workspace.iconButton} aria-label="关闭整理窗口" disabled={busy} onClick={close}><X size={20} /></button>
      </div>
      {intent.kind !== 'directory' && <>
        <p className={styles.path}>{intent.path}</p>
        <div className={styles.modes} role="group" aria-label={intent.kind === 'folder' ? '目录操作' : '文件操作'}>
          <button type="button" className={workspace.secondary} disabled={busy} aria-pressed={mode === 'rename'}
            onClick={() => choose('rename')}>重命名</button>
          <button type="button" className={workspace.secondary} disabled={busy} aria-pressed={mode === 'move'}
            onClick={() => choose('move')}>移动</button>
          <button type="button" className={workspace.secondary} disabled={busy} aria-pressed={mode === 'trash'}
            onClick={() => choose('trash')}>回收</button>
        </div>
      </>}
      {mode === 'trash' ? <p className={styles.path}>{intent.kind === 'folder' ? '文件夹和其中的内容将移入回收站。' : '文件将移入回收站。'}</p> :
        intent.kind !== 'directory' && mode === 'move' ? <label>目标文件夹
        <select aria-label="目标文件夹" disabled={busy} value={destination} onChange={(event) => { setDestination(event.currentTarget.value); setValidation(''); }}>
          <option value="">根目录</option>
          {availableDirectories.map((directory) => <option key={directory} value={directory}>{directory}</option>)}
        </select>
      </label> : <label>{intent.kind === 'directory' ? '文件夹名称' : '新名称'}
        <input aria-label={intent.kind === 'directory' ? '文件夹名称' : '新名称'} disabled={busy} value={name}
          onChange={(event) => { setName(event.currentTarget.value); setValidation(''); }} />
      </label>}
      {(validation || error) && <p className={workspace.formError} role="alert">{validation || error}</p>}
      <button className={workspace.primary} type="submit" disabled={busy}>
        {busy ? '正在整理' : intent.kind === 'directory' ? '创建文件夹' : mode === 'trash' ? '移至回收站' :
          mode === 'rename' ? '保存名称' : intent.kind === 'folder' ? '移动文件夹' : '移动文件'}
      </button>
    </form>
  </VaultDialog>;
}
