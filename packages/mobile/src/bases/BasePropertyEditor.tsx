import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { formatBasePropertyInput, parseBasePropertyValue } from '@code-reader/vault-views/base-properties';
import { X } from 'lucide-react';
import styles from './MobileBase.module.scss';

export interface BaseCell {
  path: string;
  property: string;
  label: string;
  present: boolean;
  original: unknown;
}

export function BasePropertyEditor({ cell, save, close }: {
  cell: BaseCell;
  save: (value: unknown) => Promise<void>;
  close: () => void;
}) {
  const heading = useId();
  const [input, setInput] = useState(() => formatBasePropertyInput(cell.original));
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const text = useRef<HTMLTextAreaElement>(null);
  const writing = useRef(false);
  useEffect(() => {
    text.current?.focus();
    text.current?.select();
  }, []);

  async function submit(event?: FormEvent<HTMLFormElement>, remove = false) {
    event?.preventDefault();
    if (writing.current) return;
    writing.current = true;
    setPending(true);
    setError('');
    try {
      await save(remove ? undefined : parseBasePropertyValue(input));
      close();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      writing.current = false;
      setPending(false);
    }
  }

  return <div className={styles.overlay} onKeyDown={(event) => {
    if (!pending && event.key === 'Escape') { event.stopPropagation(); close(); }
  }}>
    <form className={styles.propertyEditor} role="dialog" aria-modal="true" aria-labelledby={heading} onSubmit={(event) => void submit(event)}>
      <div className={styles.controls}>
        <h2 id={heading}>{cell.label}</h2>
        <button type="button" className={styles.icon} aria-label="关闭属性编辑" disabled={pending} onClick={close}><X size={18} /></button>
      </div>
      <p className={styles.path}>{cell.path}</p>
      <label>属性值（YAML）<textarea ref={text} rows={4} value={input} spellCheck={false} autoCapitalize="off" disabled={pending}
        onChange={(event) => setInput(event.currentTarget.value)} /></label>
      {error && <p className={styles.error} role="alert">{error}</p>}
      <div className={styles.controls}>
        <button type="submit" className={styles.primary} disabled={pending}>{pending ? '正在保存' : '保存属性'}</button>
        <button type="button" disabled={pending || !cell.present} onClick={() => void submit(undefined, true)}>清除属性</button>
      </div>
    </form>
  </div>;
}
