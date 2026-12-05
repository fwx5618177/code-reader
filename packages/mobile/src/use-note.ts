import { useCallback, useEffect, useRef, useState } from 'react';
import { persistDraft, readDraft } from './drafts';
import { mobileVault, type VaultDocument, type VaultFolder } from './native-vault';

export interface OpenNote {
  id: number;
  folderId: string;
  path: string;
  saved: string;
  text: string;
  revision: string;
  conflict?: VaultDocument | null;
}

const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);

export function useNote(onSaved: (path: string, size: number) => void) {
  const [note, setNote] = useState<OpenNote | null>(null);
  const [busy, setBusy] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [draftError, setDraftError] = useState('');
  const current = useRef<OpenNote | null>(null);
  const request = useRef(0);
  const writing = useRef<Promise<boolean> | null>(null);
  const copying = useRef(false);
  const failedSave = useRef<OpenNote | null>(null);

  const publish = useCallback((value: OpenNote | null) => {
    current.current = value;
    setNote(value);
  }, []);

  const journal = useCallback(async (value: OpenNote): Promise<boolean> => {
    const draft = value.saved === value.text ? null : {
      folderId: value.folderId, path: value.path, content: value.text, revision: value.revision,
    };
    try {
      await persistDraft(value.folderId, value.path, draft);
      if (current.current?.id === value.id) setDraftError('');
      return true;
    } catch (failure) {
      if (current.current?.id === value.id) setDraftError(`本机草稿未能保存。${errorText(failure)}`);
      return false;
    }
  }, []);

  const save = useCallback((): Promise<boolean> => {
    if (writing.current) return writing.current;
    const base = current.current;
    if (!base || base.text === base.saved) return Promise.resolve(true);
    if (base.conflict !== undefined) return Promise.resolve(false);
    failedSave.current = null;
    setSaving(true);
    setError('');
    const persist = async () => {
      try {
        const result = await mobileVault.write({ folderId: base.folderId, path: base.path, content: base.text, expected: base.revision });
        const latest = current.current;
        if (latest?.id !== base.id) return false;
        if (result.outcome === 'conflict') {
          publish({ ...latest, conflict: result.current });
          return false;
        }
        const next = { ...latest, saved: base.text, revision: result.revision };
        publish(next);
        await journal(next);
        onSaved(next.path, new TextEncoder().encode(next.saved).length);
        return true;
      } catch (failure) {
        failedSave.current = base;
        if (current.current?.id === base.id) setError(errorText(failure));
        return false;
      }
    };
    writing.current = persist().finally(() => {
      writing.current = null;
      setSaving(false);
    });
    return writing.current;
  }, [journal, onSaved, publish]);

  const finish = useCallback(async () => {
    await save();
    const latest = current.current;
    return !latest || latest.saved === latest.text || await journal(latest);
  }, [journal, save]);

  const open = useCallback(async (folder: VaultFolder, path: string, signal?: AbortSignal): Promise<boolean> => {
    if (signal?.aborted) return false;
    const previous = current.current;
    if (previous?.folderId === folder.id && previous.path === path && (previous.text !== previous.saved || previous.conflict !== undefined)) return true;
    const id = ++request.current;
    setBusy(true);
    setError('');
    const cancel = () => { if (id === request.current) setBusy(false); };
    signal?.addEventListener('abort', cancel, { once: true });
    try {
      if (!(await finish()) || signal?.aborted) return false;
      let cache;
      try { cache = await readDraft(folder.id, path); } catch { /* 仍允许读磁盘上的原文件。 */ }
      if (signal?.aborted) return false;
      let document: VaultDocument | null;
      try {
        document = await mobileVault.read({ folderId: folder.id, path });
      } catch (failure) {
        if (!cache) throw failure;
        document = null;
      }
      if (id !== request.current || signal?.aborted || (!document && !cache)) return false;
      const restored = cache && document?.content !== cache.content ? cache : undefined;
      const revision = restored?.revision ?? document!.revision;
      const next: OpenNote = {
        id, folderId: folder.id, path, revision, saved: document?.content ?? '',
        text: restored?.content ?? document!.content,
        conflict: restored && restored.revision !== document?.revision ? document : undefined,
      };
      if (cache && !restored) await journal(next);
      if (id !== request.current || signal?.aborted) return false;
      publish(next);
      setDraftError('');
      return true;
    } catch (failure) {
      if (id === request.current && !signal?.aborted) setError(errorText(failure));
      return false;
    } finally {
      signal?.removeEventListener('abort', cancel);
      if (id === request.current) setBusy(false);
    }
  }, [finish, journal, publish]);

  const input = useCallback((text: string) => {
    const previous = current.current;
    if (!previous) return;
    const next = { ...previous, text };
    publish(next);
    void journal(next);
  }, [journal, publish]);

  const saveCopy = useCallback(async () => {
    const previous = current.current;
    if (!previous || previous.conflict === undefined || writing.current || copying.current) return;
    copying.current = true;
    const dot = previous.path.lastIndexOf('.');
    const tag = new Date().toISOString().replace(/[:.]/g, '-');
    const path = `${previous.path.slice(0, dot)}（冲突副本 ${tag}）${previous.path.slice(dot)}`;
    setSaving(true);
    setError('');
    try {
      const result = await mobileVault.write({ folderId: previous.folderId, path, content: previous.text, expected: null });
      if (result.outcome === 'conflict') throw new Error('同名副本已存在，请重试');
      const latest = current.current;
      if (latest?.id !== previous.id) return;
      const copy = { ...latest, id: ++request.current, path, saved: previous.text, revision: result.revision, conflict: undefined };
      publish(copy);
      await journal(copy);
      await persistDraft(previous.folderId, previous.path, null);
      onSaved(path, new TextEncoder().encode(previous.text).length);
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      copying.current = false;
      setSaving(false);
    }
  }, [journal, onSaved, publish]);

  const forget = useCallback(() => {
    request.current += 1;
    publish(null);
    setError('');
    setDraftError('');
    setBusy(false);
  }, [publish]);

  useEffect(() => {
    if (!note || note.saved === note.text || note.conflict !== undefined || saving) return;
    if (failedSave.current?.id === note.id && failedSave.current.text === note.text) return;
    const timeout = window.setTimeout(() => { void save(); }, 900);
    return () => window.clearTimeout(timeout);
  }, [note, save, saving]);

  useEffect(() => {
    const saveOnHide = () => { if (document.visibilityState === 'hidden') void save(); };
    document.addEventListener('visibilitychange', saveOnHide);
    return () => document.removeEventListener('visibilitychange', saveOnHide);
  }, [save]);

  return { note, busy, saving, error, draftError, open, input, finish, forget, save, saveCopy };
}
