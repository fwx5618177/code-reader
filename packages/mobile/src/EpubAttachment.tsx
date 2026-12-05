import { useEffect, useMemo, useRef, useState, type MouseEvent } from 'react';
import { EPUB_ID_PREFIX, EpubRenderer, openEpub, splitEpubTarget, type EpubBook } from '@code-reader/reading-formats/epub';
import { mobileVault } from './native-vault';
import type { ActiveAttachment } from './use-attachment';
import { readerIndex, storeReaderIndex } from './reader-position';
import { ReaderControls } from './ReaderControls';
import { HighlightList, highlightChapter, useReaderHighlights, useReaderSelection } from './reader-highlights';
import styles from './Reader.module.scss';

export default function EpubAttachment({ asset, positionKey, anchor, excerpt }: {
  asset: ActiveAttachment; positionKey: string; anchor: string | null; excerpt: (text: string, location: string) => void;
}) {
  const [book, setBook] = useState<EpubBook>();
  const [renderer, setRenderer] = useState<EpubRenderer>();
  const [index, setIndex] = useState(1);
  const [fragment, setFragment] = useState('');
  const [chapter, setChapter] = useState('');
  const [pending, setPending] = useState(true);
  const [error, setError] = useState('');
  const [selected, setSelected] = useState('');
  const scroll = useRef<HTMLDivElement>(null);
  const body = useRef<HTMLElement>(null);
  const version = useMemo(() => book ? JSON.stringify([asset.size, book.pkg.title, book.pkg.spine]) : undefined, [asset.size, book]);
  const highlights = useReaderHighlights(positionKey, version);
  const chosen = useReaderSelection(body, index);
  const markedChapter = useMemo(() => highlightChapter(chapter, highlights.marks.filter((mark) => mark.index === index)),
    [chapter, highlights.marks, index]);

  useEffect(() => {
    const control = new AbortController();
    let opened: EpubRenderer | undefined;
    const load = async () => {
      const response = await fetch(asset.url, { signal: control.signal });
      if (!response.ok) throw new Error('无法读取 EPUB 附件');
      const document = await openEpub(await response.arrayBuffer());
      if (control.signal.aborted) return;
      setBook(document);
      opened = new EpubRenderer(document);
      setIndex(readerIndex(positionKey, anchor, 'chapter', opened.chapterCount));
      setRenderer(opened);
    };
    void load().catch((failure: unknown) => {
      if (!control.signal.aborted) setError(failure instanceof Error ? failure.message : String(failure));
    });
    return () => { control.abort(); opened?.dispose(); };
  }, [anchor, asset, positionKey]);

  useEffect(() => {
    if (!renderer) return;
    let current = true;
    setPending(true);
    setError('');
    setSelected('');
    setChapter('');
    void renderer.renderChapter(index - 1).then((html) => {
      if (!current) return;
      setChapter(html);
      setPending(false);
    }).catch((failure: unknown) => {
      if (!current) return;
      setError(failure instanceof Error ? failure.message : String(failure));
      setPending(false);
    });
    return () => { current = false; };
  }, [index, renderer]);

  useEffect(() => {
    if (!chapter) return;
    let key = fragment;
    try { key = decodeURIComponent(fragment); } catch { /* 原始片段仍可用于匹配。 */ }
    const target = key && [...(body.current?.querySelectorAll('[id]') ?? [])].find((element) => element.id === `${EPUB_ID_PREFIX}${key}`);
    if (target) target.scrollIntoView({ block: 'start' });
    else scroll.current?.scrollTo({ top: 0 });
  }, [chapter, fragment]);

  useEffect(() => {
    const onSelection = () => {
      const range = window.getSelection();
      if (range?.anchorNode && body.current?.contains(range.anchorNode) && body.current.contains(range.focusNode)) {
        setSelected(range.toString().trim());
      }
    };
    document.addEventListener('selectionchange', onSelection);
    return () => document.removeEventListener('selectionchange', onSelection);
  }, []);

  function jump(next: number, section = '') {
    setIndex(next);
    setFragment(section);
    storeReaderIndex(positionKey, next);
  }

  function target(href: string) {
    if (!renderer) return;
    const location = splitEpubTarget(href);
    const match = renderer.chapterIndexOf(location.path);
    if (match >= 0) jump(match + 1, location.fragment);
  }

  function click(event: MouseEvent<HTMLElement>) {
    const link = (event.target as Element).closest<HTMLAnchorElement>('a');
    if (!link) return;
    event.preventDefault();
    if (link.dataset.epubTarget) target(link.dataset.epubTarget);
    else if (/^https?:\/\//i.test(link.href)) void mobileVault.openExternal({ url: link.href }).catch((failure: unknown) => setError(String(failure)));
  }

  return <div className={styles.reader}>
    {book && <div className={styles.readerTools}>
      {book.toc.length > 0 && <select aria-label="EPUB 目录" value="" onChange={(event) => target(event.currentTarget.value)}>
        <option value="" disabled>目录</option>
        {book.toc.map((entry, key) => <option value={entry.target} key={key}>{'　'.repeat(entry.depth)}{entry.label}</option>)}
      </select>}
      <span className={styles.bookTitle}>{book.pkg.title}</span>
    </div>}
    <div ref={scroll} className={styles.epubViewport}>
      {error ? <p role="alert" className={styles.mediaStatus}>{error}</p> : pending ? <p className={styles.mediaStatus}>正在打开 EPUB</p> : null}
      {!pending && <article ref={body} aria-label="EPUB 章节" className={styles.chapter} onClick={click} dangerouslySetInnerHTML={{ __html: markedChapter }} />}
    </div>
    {book && <HighlightList marks={highlights.marks} unit="章" error={highlights.error} open={jump} remove={highlights.remove} />}
    {renderer && <ReaderControls index={index} count={renderer.chapterCount} unit="章" setIndex={jump}>
      <button type="button" disabled={!selected} onMouseDown={(event) => event.preventDefault()}
        onClick={() => { if (selected) excerpt(selected, `chapter=${index}`); }}>摘录到笔记</button>
      <button type="button" disabled={!chosen.selection || pending} onMouseDown={(event) => event.preventDefault()} onClick={() => {
        if (!chosen.selection) return;
        highlights.add(index, chosen.selection);
        chosen.clear();
      }}>保存高亮</button>
    </ReaderControls>}
  </div>;
}
