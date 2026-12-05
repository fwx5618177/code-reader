import { ArrowUp, ChevronRight, Ellipsis, Folder } from 'lucide-react';
import { fileName, folderName } from '../vault-paths';
import workspace from '../Workspace.module.scss';
import styles from './organize.module.scss';

interface Props {
  current: string | null;
  folders: readonly string[];
  browse(path: string | null): void;
  organize(path: string): void;
  busy: boolean;
}

export function FolderBrowser({ current, folders, browse, organize, busy }: Props) {
  const children = current === null ? [] : folders.filter((folder) => folderName(folder) === current);
  const menu = (path: string) => <button type="button" className={workspace.iconButton} disabled={busy}
    aria-label={`整理文件夹 ${path}`} onClick={() => organize(path)}><Ellipsis size={19} aria-hidden="true" /></button>;
  return <>
    <nav className={styles.viewBar} aria-label="浏览目录">
      <button type="button" aria-pressed={current === null} onClick={() => browse(null)}>全部文件</button>
      <button type="button" aria-pressed={current !== null} onClick={() => browse('')}>根目录</button>
    </nav>
    {current && <div className={`${styles.folderRow} ${styles.currentFolder}`}>
      <button type="button" className={`${workspace.secondary} ${styles.parent}`} onClick={() => browse(folderName(current))} aria-label="返回上一级文件夹">
        <ArrowUp size={17} aria-hidden="true" /><span>{current}</span>
      </button>
      {menu(current)}
    </div>}
    {children.length > 0 && <ul className={styles.folders} aria-label="子文件夹">
      {children.map((folder) => <li key={folder} className={styles.folderRow}><button type="button" className={styles.folderEntry} onClick={() => browse(folder)} aria-label={`打开文件夹 ${folder}`}>
        <Folder size={19} aria-hidden="true" /><span>{fileName(folder)}</span><ChevronRight size={15} aria-hidden="true" />
      </button>{menu(folder)}</li>)}
    </ul>}
  </>;
}
