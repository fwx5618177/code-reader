import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { displayTitle } from '../../lib/links';
import { PAGE_PREVIEW_TARGET, pagePreviewBody, type PagePreviewMode, type PreviewReference } from '../../lib/links/page-preview';
import { currentPlatform } from '../../lib/plugins/keybindings';
import readingStyles from '../ReadingWorkspace/ReadingView.module.scss';
import styles from './PagePreview.module.scss';

interface PagePreviewProps {
  mode: PagePreviewMode;
  resolve(anchor: HTMLElement): PreviewReference | undefined;
  readLiveContent(id: string): string | undefined;
  open(reference: PreviewReference): void;
}

interface OpenPreview extends PreviewReference {
  anchor: HTMLElement;
  html: string;
  detail: string;
}

const OPEN_DELAY = 280;
const LEAVE_DELAY = 180;

function anchorFrom(target: EventTarget | null) {
  return target instanceof Element ? target.closest<HTMLElement>(PAGE_PREVIEW_TARGET) : null;
}

export function PagePreview(props: PagePreviewProps) {
  const { mode } = props;
  const services = useRef(props);
  services.current = props;
  const ref = useRef<HTMLElement>(null);
  const close = useRef<() => void>(() => {});
  const [shown, setShown] = useState<OpenPreview | null>(null);

  useEffect(() => {
    if (mode === 'off') return;
    const isMac = currentPlatform() === 'mac';
    const held = (event: MouseEvent | KeyboardEvent) => isMac ? event.metaKey : event.ctrlKey;
    let hovered: HTMLElement | null = null;
    let visible: HTMLElement | null = null;
    let opening: number | undefined;
    let leaving: number | undefined;

    function cancelOpen() { window.clearTimeout(opening); opening = undefined; }
    function cancelLeave() { window.clearTimeout(leaving); leaving = undefined; }

    function hide() {
      cancelLeave();
      visible = null;
      setShown(null);
    }

    function dismiss() {
      hovered = null;
      cancelOpen();
      hide();
    }
    close.current = dismiss;

    function deferHide() {
      if (visible && leaving === undefined) leaving = window.setTimeout(hide, LEAVE_DELAY);
    }

    function queue(anchor: HTMLElement, modifier: boolean) {
      const needsModifier = mode === 'modifier' || Boolean(anchor.closest('.ProseMirror[contenteditable="true"]'));
      if ((needsModifier && !modifier) || visible === anchor || opening !== undefined) return;
      opening = window.setTimeout(() => {
        opening = undefined;
        if (hovered !== anchor || !anchor.isConnected || document.querySelector('dialog[open]')) return;
        const reference = services.current.resolve(anchor);
        if (!reference) { hide(); return; }
        const body = pagePreviewBody(reference, services.current.readLiveContent(reference.item.id));
        cancelLeave();
        visible = anchor;
        setShown({ ...reference, ...body, anchor });
      }, OPEN_DELAY);
    }

    function track(target: EventTarget | null, modifier: boolean) {
      if (target instanceof Node && ref.current?.contains(target)) { cancelLeave(); cancelOpen(); return; }
      const anchor = anchorFrom(target);
      if (anchor !== hovered) {
        hovered = anchor;
        cancelOpen();
      }
      if (anchor === visible) cancelLeave();
      else deferHide();
      if (anchor) queue(anchor, modifier);
    }

    function pointerOver(event: PointerEvent) {
      if (event.pointerType !== 'touch' && event.buttons === 0) track(event.target, held(event));
    }
    function pointerOut(event: PointerEvent) {
      if (event.relatedTarget === null) dismiss();
    }
    function focusIn(event: FocusEvent) {
      if (event.target instanceof Element && event.target.matches(':focus-visible')) track(event.target, false);
    }
    function keyDown(event: KeyboardEvent) {
      if (event.key === 'Escape' && visible) {
        event.preventDefault();
        event.stopImmediatePropagation();
        dismiss();
      } else if (event.key === (isMac ? 'Meta' : 'Control') && hovered) queue(hovered, true);
    }
    function keyUp(event: KeyboardEvent) {
      if (event.key === (isMac ? 'Meta' : 'Control')) cancelOpen();
    }
    function outside(event: Event) {
      if (event.target instanceof Node && ref.current?.contains(event.target)) return;
      if (visible || opening !== undefined) dismiss();
    }

    window.addEventListener('pointerover', pointerOver);
    window.addEventListener('pointerout', pointerOut);
    window.addEventListener('pointerdown', outside, true);
    window.addEventListener('focusin', focusIn);
    window.addEventListener('keydown', keyDown, true);
    window.addEventListener('keyup', keyUp, true);
    window.addEventListener('scroll', outside, true);
    window.addEventListener('blur', dismiss);
    return () => {
      cancelOpen();
      cancelLeave();
      window.removeEventListener('pointerover', pointerOver);
      window.removeEventListener('pointerout', pointerOut);
      window.removeEventListener('pointerdown', outside, true);
      window.removeEventListener('focusin', focusIn);
      window.removeEventListener('keydown', keyDown, true);
      window.removeEventListener('keyup', keyUp, true);
      window.removeEventListener('scroll', outside, true);
      window.removeEventListener('blur', dismiss);
    };
  }, [mode]);

  useLayoutEffect(() => {
    const card = ref.current;
    if (!shown || !card) return;
    function place() {
      if (!shown?.anchor.isConnected || !card) { close.current(); return; }
      const gap = 8;
      const rect = shown.anchor.getBoundingClientRect();
      const below = window.innerHeight - rect.bottom - gap * 2;
      const above = rect.top - gap * 2;
      const useBelow = below >= 240 || below >= above;
      const alongside = rect.right + card.offsetWidth + gap * 2 <= window.innerWidth;
      const left = alongside ? rect.right + gap : Math.max(gap, Math.min(rect.left, window.innerWidth - card.offsetWidth - gap));
      card.style.setProperty('--preview-limit', `${Math.max(0, alongside ? window.innerHeight - gap * 2 : useBelow ? below : above)}px`);
      const top = Math.min(Math.max(gap, rect.top), Math.max(gap, window.innerHeight - card.offsetHeight - gap));
      card.style.setProperty('--preview-left', `${left}px`);
      card.style.setProperty('--preview-top', alongside ? `${top}px` : useBelow ? `${Math.max(gap, rect.bottom + gap)}px` : 'auto');
      card.style.setProperty('--preview-bottom', alongside || useBelow ? 'auto' : `${Math.max(gap, window.innerHeight - rect.top + gap)}px`);
    }
    place();
    window.addEventListener('resize', place);
    return () => window.removeEventListener('resize', place);
  }, [shown]);

  if (mode === 'off' || !shown) return null;
  return createPortal(<section className={styles.card} role="region" aria-label="链接预览" ref={ref}>
    <header className={styles.heading}>
      <div><strong>{displayTitle(shown.item.title)}</strong>{shown.heading && <span>{shown.heading}</span>}</div>
      <button type="button" onClick={() => { close.current(); props.open(shown); }}>打开原文</button>
    </header>
    <div className={styles.body} key={`${shown.item.id}#${shown.heading ?? ''}`}>
      {shown.html && <div className={`${readingStyles.article} ${styles.article}`} dangerouslySetInnerHTML={{ __html: shown.html }} />}
      {shown.detail && <p className={styles.detail}>{shown.detail}</p>}
    </div>
  </section>, document.body);
}
