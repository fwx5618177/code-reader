import { useEffect, useMemo, useRef, useState } from 'react';
import { getDocument, GlobalWorkerOptions, PDFDataRangeTransport, type PDFDocumentProxy } from 'pdfjs-dist/legacy/build/pdf.mjs';
import worker from 'pdfjs-dist/legacy/build/pdf.worker.min.mjs?url';
import { loadPdfOutline, pageText, type PdfOutlineEntry } from '@code-reader/reading-formats/pdf-navigation';
import { readAttachmentRange, type ActiveAttachment } from './use-attachment';
import { readerIndex, storeReaderIndex } from './reader-position';
import { ReaderControls } from './ReaderControls';
import { HighlightList, TextHighlights, useReaderHighlights, useReaderSelection } from './reader-highlights';
import { mobileOcr, supportsPageOcr } from './mobile-ocr';
import { readPdfOcr, storePdfOcr } from './pdf-ocr-cache';
import styles from './Reader.module.scss';

GlobalWorkerOptions.workerSrc = worker;

export default function PdfAttachment({ asset, positionKey, anchor, excerpt }: {
  asset: ActiveAttachment; positionKey: string; anchor: string | null; excerpt: (text: string, location: string) => void;
}) {
  const [pdf, setPdf] = useState<PDFDocumentProxy>();
  const [index, setIndex] = useState(1);
  const [outline, setOutline] = useState<PdfOutlineEntry[]>([]);
  const [error, setError] = useState('');
  const [pageError, setPageError] = useState('');
  const [width, setWidth] = useState(0);
  const [readingText, setReadingText] = useState(false);
  const [text, setText] = useState('');
  const [ocr, setOcr] = useState<{ source: PDFDocumentProxy; pages: Map<number, string> }>();
  const [recognizing, setRecognizing] = useState(false);
  const [ocrNotice, setOcrNotice] = useState('');
  const recognizingRef = useRef(false);
  const page = useRef<HTMLDivElement>(null);
  const viewer = useRef<HTMLDivElement>(null);
  const wrap = useRef<HTMLPreElement>(null);
  const fingerprint = pdf?.fingerprints[0] ?? undefined;
  const cachedOcr = useMemo(() => readPdfOcr(positionKey, fingerprint), [positionKey, fingerprint]);
  const freshOcr = ocr?.source === pdf ? ocr?.pages.get(index) : undefined;
  const extracted = text || freshOcr || cachedOcr.get(index) || '';
  const highlights = useReaderHighlights(positionKey, fingerprint);
  const chosen = useReaderSelection(wrap, `${index}:${readingText ? 'text' : 'page'}`);

  useEffect(() => {
    const controller = new AbortController();
    const signal = controller.signal;
    let failed = false;
    class LocalDocument extends PDFDataRangeTransport {
      override requestDataRange(begin: number, end: number): void {
        void readAttachmentRange(asset, begin, end, signal).then((data) => {
          if (!signal.aborted && !failed) this.onDataRange(begin, data);
        }).catch((failure: unknown) => {
          if (!signal.aborted) {
            failed = true;
            setError(failure instanceof Error ? failure.message : String(failure));
            void task.destroy().catch(() => undefined);
          }
        });
      }
      override abort(): void { controller.abort(); }
    }
    const task = getDocument({
      range: new LocalDocument(asset.size, null, true),
      rangeChunkSize: 128 * 1024,
      disableStream: true,
      disableAutoFetch: true,
      cMapUrl: new URL('pdf/cmaps/', document.baseURI).href,
      cMapPacked: true,
      standardFontDataUrl: new URL('pdf/standard_fonts/', document.baseURI).href,
      isEvalSupported: false,
    });
    void task.promise.then((document) => {
      if (signal.aborted) return;
      setIndex(readerIndex(positionKey, anchor, 'page', document.numPages));
      setPdf(document);
      void loadPdfOutline(document).then((entries) => { if (!signal.aborted) setOutline(entries); }).catch(() => undefined);
    }).catch((failure: unknown) => {
      if (!signal.aborted) setError(failure instanceof Error ? failure.message : String(failure));
    });
    return () => { controller.abort(); void task.destroy().catch(() => undefined); };
  }, [anchor, asset, positionKey]);

  useEffect(() => {
    if (!viewer.current) return;
    const observer = new ResizeObserver(([entry]) => {
      if (entry) setWidth(Math.max(0, Math.floor(entry.contentRect.width)));
    });
    observer.observe(viewer.current);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (!pdf || !width || readingText) return;
    let current = true;
    let pending: { cancel: () => void } | undefined;
    page.current?.replaceChildren();
    setPageError('');
    void pdf.getPage(index).then(async (source) => {
      if (!current || !page.current) return;
      const unscaled = source.getViewport({ scale: 1 });
      const viewport = source.getViewport({ scale: width / unscaled.width });
      // 画布清晰度取决于屏幕与页面尺寸，文档与页数保持原状。
      const ratio = Math.min(devicePixelRatio || 1, 2, Math.sqrt(10_000_000 / (viewport.width * viewport.height)));
      const canvas = document.createElement('canvas');
      canvas.className = styles.pdfCanvas ?? '';
      canvas.setAttribute('aria-label', `PDF 第 ${index} 页`);
      canvas.width = Math.ceil(viewport.width * ratio);
      canvas.height = Math.ceil(viewport.height * ratio);
      const context = canvas.getContext('2d');
      if (!context) throw new Error('无法创建 PDF 画布');
      const render = source.render({ canvasContext: context, viewport, transform: [ratio, 0, 0, ratio, 0, 0] });
      pending = render;
      await render.promise;
      if (current) page.current?.replaceChildren(canvas);
    }).catch((failure: unknown) => {
      if (current) setPageError(failure instanceof Error ? failure.message : String(failure));
    });
    return () => { current = false; pending?.cancel(); };
  }, [index, pdf, readingText, width]);

  useEffect(() => {
    if (!pdf || !readingText) return;
    let current = true;
    setText('');
    setPageError('');
    void pdf.getPage(index).then((source) => source.getTextContent()).then(({ items }) => {
      if (current) setText(pageText(items));
    }).catch((failure: unknown) => { if (current) setPageError(failure instanceof Error ? failure.message : String(failure)); });
    return () => { current = false; };
  }, [index, pdf, readingText]);

  const jump = (pageIndex: number) => {
    if (pageIndex === index) return;
    setIndex(pageIndex);
    setText('');
    setOcrNotice('');
    storeReaderIndex(positionKey, pageIndex);
    viewer.current?.scrollTo({ top: 0 });
  };

  async function recognize() {
    if (!pdf || recognizingRef.current) return;
    recognizingRef.current = true;
    setRecognizing(true);
    setOcrNotice('');
    try {
      const source = await pdf.getPage(index);
      const original = source.getViewport({ scale: 1 });
      const scale = Math.min(2.6, Math.sqrt(5_500_000 / (original.width * original.height)),
        7500 / Math.max(original.width, original.height));
      const viewport = source.getViewport({ scale });
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.ceil(viewport.width));
      canvas.height = Math.max(1, Math.ceil(viewport.height));
      try {
        const context = canvas.getContext('2d');
        if (!context) throw new Error('无法创建 PDF 识别图像');
        await source.render({ canvasContext: context, viewport, background: '#fff' }).promise;
        const jpeg = canvas.toDataURL('image/jpeg', .84).split(',')[1] ?? '';
        const recognized = (await mobileOcr.recognize({ jpeg })).text.trim();
        if (!recognized) setOcrNotice(`第 ${index} 页未识别到文字`);
        else {
          storePdfOcr(positionKey, fingerprint, index, recognized);
          setOcr((previous) => {
            const pages = new Map(previous && previous.source === pdf ? previous.pages : []);
            pages.set(index, recognized);
            return { source: pdf, pages };
          });
        }
      } finally {
        canvas.width = 0;
        canvas.height = 0;
      }
    } catch (failure) {
      setOcrNotice(failure instanceof Error ? failure.message : '无法识别本页文字');
    } finally {
      recognizingRef.current = false;
      setRecognizing(false);
    }
  }

  return <div className={styles.reader}>
    {pdf && !error && <div className={styles.readerTools}>
      {outline.length > 0 && <select aria-label="PDF 目录" value="" onChange={(event) => jump(Number(event.currentTarget.value))}>
        <option value="" disabled>目录</option>
        {outline.map((entry, position) => <option key={position} value={entry.page}>{'　'.repeat(entry.depth)}{entry.title}</option>)}
      </select>}
      <button type="button" onClick={() => setReadingText(!readingText)}>{readingText ? '页面' : '本页文字'}</button>
    </div>}
    <div ref={viewer} className={styles.pdfViewport}>
      {error || pageError ? <p role="alert" className={styles.mediaStatus}>{error || pageError}</p> : null}
      {!pdf && !error && <p className={styles.mediaStatus}>正在打开 PDF</p>}
      {readingText ? <pre ref={wrap} className={styles.pdfText}>{extracted
        ? <TextHighlights text={extracted} marks={highlights.marks.filter((mark) => mark.index === index)} />
        : '本页暂无可提取文字'}</pre> : <div ref={page} />}
      {ocrNotice && <p role="status" className={styles.mediaStatus}>{ocrNotice}</p>}
    </div>
    {pdf && <HighlightList marks={highlights.marks} unit="页" error={highlights.error} remove={highlights.remove}
      open={(position) => { jump(position); setReadingText(true); }} />}
    {pdf && !error && <ReaderControls index={index} count={pdf.numPages} unit="页" setIndex={jump}>
      {readingText && supportsPageOcr && !extracted && <button type="button" disabled={recognizing} onClick={() => void recognize()}>
        {recognizing ? '正在识别…' : '识别扫描页'}
      </button>}
      {readingText && extracted && <button type="button" onMouseDown={(event) => event.preventDefault()} onClick={() => {
        const selection = window.getSelection();
        const selected = selection?.anchorNode && wrap.current?.contains(selection.anchorNode) ? selection.toString().trim() : '';
        excerpt(selected || chosen.selection?.quote.trim() || extracted, `page=${index}`);
      }}>摘录到笔记</button>}
      {readingText && extracted && <button type="button" disabled={!chosen.selection || extracted.slice(chosen.selection.start, chosen.selection.end) !== chosen.selection.quote}
        onMouseDown={(event) => event.preventDefault()} onClick={() => {
          if (chosen.selection && extracted.slice(chosen.selection.start, chosen.selection.end) === chosen.selection.quote) {
            highlights.add(index, chosen.selection);
            chosen.clear();
          }
        }}>保存高亮</button>}
    </ReaderControls>}
  </div>;
}
