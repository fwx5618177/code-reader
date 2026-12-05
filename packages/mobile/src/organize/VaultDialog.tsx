import { useLayoutEffect, useRef, type ReactNode } from 'react';
import styles from './organize.module.scss';

export function VaultDialog({ title, busy, close, initialFocus, children }: {
  title: string;
  busy: boolean;
  close(): void;
  initialFocus: string;
  children: ReactNode;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const element = dialog.current;
    if (!element) return;
    const previous = document.activeElement;
    if (typeof element.showModal === 'function') {
      element.showModal();
      element.querySelector<HTMLElement>(initialFocus)?.focus();
      return () => element.close();
    }
    // 兼容没有模态 dialog API 的早期 iOS 15 WebKit。
    element.dataset.fallback = '';
    element.setAttribute('open', '');
    const inside = () => (element.querySelector<HTMLElement>(initialFocus)
      ?? element.querySelector<HTMLElement>('button:not(:disabled)'))?.focus();
    const restore = (event: FocusEvent) => {
      if (!element.contains(event.target as Node)) inside();
    };
    document.addEventListener('focusin', restore);
    inside();
    return () => {
      document.removeEventListener('focusin', restore);
      if (previous instanceof HTMLElement) previous.focus();
    };
  }, [initialFocus]);

  return <dialog ref={dialog} className={styles.dialog} aria-label={title} aria-modal="true" aria-busy={busy} onCancel={(event) => {
    event.preventDefault();
    if (!busy) close();
  }} onKeyDown={(event) => {
    if (event.currentTarget.dataset.fallback === undefined) return;
    if (event.key === 'Escape' && !busy) close();
    if (event.key !== 'Tab') return;
    const focusable = [...event.currentTarget.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), summary')];
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (event.shiftKey ? event.target === first : event.target === last) {
      event.preventDefault();
      (event.shiftKey ? last : first)?.focus();
    }
  }}>{children}</dialog>;
}
