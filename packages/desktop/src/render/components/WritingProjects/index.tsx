import React, { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import type { DocumentListItem } from '../../lib/documents';
import {
  readWritingProjects, updateWritingProjects, writingProjectsKey, writingStages, type WritingProject, type WritingStage,
} from '../../lib/documents/writing-projects';
import styles from './WritingProjects.module.scss';

interface Props {
  workspace: string;
  documents: readonly DocumentListItem[];
  initialDocument?: string;
  createDocument(name: string, type: 'markdown' | 'latex'): Promise<string>;
  open(id: string): void;
  close(): void;
}

export function WritingProjects({ workspace, documents, initialDocument, createDocument, open, close }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [projects, setProjects] = useState<WritingProject[]>([]);
  const [projectId, selectProject] = useState('');
  const [newName, setNewName] = useState('');
  const [rename, setRename] = useState('');
  const [adding, setAdding] = useState(() => documents.some(({ id }) => id === initialDocument) ? initialDocument ?? '' : '');
  const [newTitle, setNewTitle] = useState('');
  const [type, setType] = useState<'markdown' | 'latex'>('markdown');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const creating = useRef(false);
  const available = useMemo(() => new Map(documents.map((document) => [document.id, document])), [documents]);
  const project = projects.find(({ id }) => id === projectId) ?? projects[0];

  useEffect(() => {
    const modal = dialog.current;
    modal?.showModal();
    function reload() {
      try { setProjects(readWritingProjects(workspace)); }
      catch { setError('无法读取本机写作项目'); }
    }
    function sync(event: StorageEvent) {
      if (event.key === null || event.key === writingProjectsKey(workspace)) reload();
    }
    reload();
    window.addEventListener('storage', sync);
    return () => { modal?.close(); window.removeEventListener('storage', sync); };
  }, [workspace]);

  function edit(change: (current: WritingProject[]) => WritingProject[]): boolean {
    setError('');
    try {
      setProjects(updateWritingProjects(workspace, change));
      return true;
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : '无法保存写作项目');
      return false;
    }
  }

  function changeProject(id: string, update: (current: WritingProject) => WritingProject) {
    edit((stored) => {
      if (!stored.some((current) => current.id === id)) throw new Error('此写作项目已经移除');
      return stored.map((current) => current.id === id ? update(current) : current);
    });
  }

  function nameFor(stored: readonly WritingProject[], name: string, skip?: string): string {
    const title = name.trim();
    if (!title) throw new Error('请输入写作项目名称');
    if (stored.some((entry) => entry.id !== skip && entry.name.normalize('NFC').toLowerCase() === title.normalize('NFC').toLowerCase())) {
      throw new Error('已存在同名写作项目');
    }
    return title;
  }

  function addProject(event: FormEvent) {
    event.preventDefault();
    const id = crypto.randomUUID();
    if (edit((stored) => [...stored, { id, name: nameFor(stored, newName), chapters: [] }])) {
      selectProject(id);
      setNewName('');
    }
  }

  function addChapter(projectId: string, documentId: string) {
    changeProject(projectId, (current) => current.chapters.some((chapter) => chapter.documentId === documentId) ? current
      : { ...current, chapters: [...current.chapters, { documentId, stage: 'draft' }] });
  }

  async function addDocument(event: FormEvent) {
    event.preventDefault();
    if (!project || !newTitle.trim() || creating.current) return;
    creating.current = true;
    setPending(true);
    setError('');
    try {
      addChapter(project.id, await createDocument(newTitle.trim(), type));
      setNewTitle('');
    } catch (failure) { setError(failure instanceof Error ? failure.message : '无法创建章节文档'); }
    finally { creating.current = false; setPending(false); }
  }

  function reorder(documentId: string, shift: -1 | 1) {
    if (!project) return;
    changeProject(project.id, (current) => {
      const index = current.chapters.findIndex((chapter) => chapter.documentId === documentId);
      const other = index + shift;
      if (index < 0 || other < 0 || other >= current.chapters.length) return current;
      const chapters = [...current.chapters];
      const [moving] = chapters.splice(index, 1);
      if (!moving) return current;
      chapters.splice(other, 0, moving);
      return { ...current, chapters };
    });
  }

  return <dialog ref={dialog} className={styles.dialog} aria-label="写作项目" onCancel={(event) => {
    event.preventDefault();
    if (!pending) close();
  }}>
    <header><h2>写作项目</h2><button type="button" disabled={pending} onClick={close}>关闭</button></header>
    <form onSubmit={addProject}>
      <label>新项目<input required maxLength={100} value={newName} onChange={(event) => setNewName(event.currentTarget.value)} /></label>
      <button type="submit" disabled={pending}>创建项目</button>
    </form>
    {error && <p role="alert">{error}</p>}
    {project && <section>
      <form onSubmit={(event) => {
        event.preventDefault();
        if (edit((stored) => stored.map((entry) =>
          entry.id === project.id ? { ...entry, name: nameFor(stored, rename, entry.id) } : entry))) setRename('');
      }}>
        <label>当前项目<select aria-label="当前写作项目" value={project.id} disabled={pending}
          onChange={(event) => { selectProject(event.currentTarget.value); setRename(''); }}>
          {projects.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
        </select></label>
        <label>新名称<input maxLength={100} value={rename} onChange={(event) => setRename(event.currentTarget.value)} /></label>
        <button type="submit" disabled={!rename.trim() || pending}>改名</button>
        <button type="button" disabled={pending} onClick={() => {
          if (window.confirm(`移除「${project.name}」的项目记录？章节文档将保留。`)) edit((stored) => stored.filter(({ id }) => id !== project.id));
        }}>移除项目</button>
      </form>
      <p>{project.chapters.filter(({ stage }) => stage === 'done').length} / {project.chapters.length} 章完成</p>
      <ol>{project.chapters.map(({ documentId, stage }, index) => {
        const document = available.get(documentId);
        return <li key={documentId}>
          <button type="button" className={styles.chapter} disabled={!document || pending} onClick={() => { close(); open(documentId); }}>
            {document?.title ?? '文档已移除'}
          </button>
          <select aria-label={`${document?.title ?? '章节'}进度`} value={stage} disabled={pending} onChange={(event) => {
            const stage = event.currentTarget.value as WritingStage;
            if (writingStages.some(([value]) => stage === value)) changeProject(project.id, (current) => ({
              ...current, chapters: current.chapters.map((chapter) => chapter.documentId === documentId ? { ...chapter, stage } : chapter),
            }));
          }}>{writingStages.map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select>
          <button type="button" aria-label="上移章节" disabled={pending || index === 0} onClick={() => reorder(documentId, -1)}>↑</button>
          <button type="button" aria-label="下移章节" disabled={pending || index === project.chapters.length - 1} onClick={() => reorder(documentId, 1)}>↓</button>
          <button type="button" disabled={pending} onClick={() => changeProject(project.id, (current) => ({
            ...current, chapters: current.chapters.filter((chapter) => chapter.documentId !== documentId),
          }))}>移出</button>
        </li>;
      })}</ol>
      <form onSubmit={(event) => {
        event.preventDefault();
        if (adding && available.has(adding)) { addChapter(project.id, adding); setAdding(''); }
      }}>
        <label>已有文档<select value={adding} onChange={(event) => setAdding(event.currentTarget.value)}>
          <option value="">选择 Markdown、纯文本或 LaTeX</option>
          {documents.filter(({ id }) => !project.chapters.some((chapter) => chapter.documentId === id))
            .map(({ id, title }) => <option key={id} value={id}>{title}</option>)}
        </select></label>
        <button type="submit" disabled={!adding || pending}>加入章节</button>
      </form>
      <form onSubmit={(event) => void addDocument(event)}>
        <label>新章节<input value={newTitle} maxLength={160} onChange={(event) => setNewTitle(event.currentTarget.value)} /></label>
        <select aria-label="章节文件类型" value={type} onChange={(event) => setType(event.currentTarget.value === 'latex' ? 'latex' : 'markdown')}>
          <option value="markdown">Markdown</option><option value="latex">LaTeX</option>
        </select>
        <button type="submit" disabled={pending || !newTitle.trim()}>{pending ? '正在创建…' : '创建章节'}</button>
      </form>
    </section>}
  </dialog>;
}
