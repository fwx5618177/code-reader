import React, { useEffect, useMemo, useRef, useState } from 'react';
import type { BibliographySource, PaperPdfRequest } from '../../../shared/paper';
import { bibliographyPreview, readBibliographies, type BibliographyPreview, type BibliographyReferences } from '../../lib/latex/bibliography';
import { requestLatexAnalysis } from '../../lib/latex/analysis-client';
import { IncrementalLatexEngine } from '../../lib/latex/incremental-engine';
import mathStyles from '../../styles/math-rendering.scss?inline';
import printStyles from '../../lib/latex/paper-print.css?inline';
import styles from './PaperActions.module.scss';

async function readSources(documentId: string | undefined, files: readonly string[], manual: readonly BibliographySource[]) {
  if (!files.length) return [...manual];
  const selected = new Map(manual.map((source) => [source.name.toLowerCase(), source]));
  const nameOf = (path: string) => path.split('/').at(-1)!.replace(/(?:\.bib)?$/iu, '.bib').toLowerCase();
  const paths = files.filter((path) => !selected.has(nameOf(path)));
  const fromVault = documentId && paths.length ? await window.electron.paper.readBibliography(documentId, paths) : [];
  return [...fromVault, ...manual];
}

function printMarkup(html: string): string {
  const page = document.createElement('template');
  page.innerHTML = html;
  for (const node of page.content.querySelectorAll('script, iframe, object, embed, meta, base, form')) node.remove();
  for (const link of page.content.querySelectorAll('a[href]')) {
    const href = link.getAttribute('href')?.trim() ?? '';
    if (!/^(?:#|https?:\/\/|mailto:)/iu.test(href)) link.removeAttribute('href');
  }
  return page.innerHTML;
}

interface Props {
  documentId?: string;
  title: string;
  references: BibliographyReferences;
  getSource(): string;
  onBibliography(bibliography: BibliographyPreview): void;
}

export default function PaperActions({ documentId, title, references, getSource, onBibliography }: Props) {
  const [selected, setSelected] = useState<BibliographySource[]>([]);
  const [sources, setSources] = useState<BibliographySource[]>([]);
  const [job, setJob] = useState<'export' | 'choose'>();
  const [paper, setPaper] = useState<PaperPdfRequest['pageSize']>('A4');
  const [refresh, setRefresh] = useState(0);
  const [status, setStatus] = useState('');
  const operation = useRef(false);
  const library = useMemo(() => readBibliographies(sources), [sources]);
  const bibliography = useMemo(() => bibliographyPreview(library, references), [library, references]);
  useEffect(() => onBibliography(bibliography), [bibliography, onBibliography]);

  useEffect(() => {
    let alive = true;
    void readSources(documentId, references.sources, selected).then((files) => {
      if (alive) setSources(files);
    }, (error: unknown) => {
      if (alive) setSources([{ name: '文献库', error: error instanceof Error ? error.message : '无法读取文献库' }, ...selected]);
    });
    return () => { alive = false; };
  }, [documentId, references.sources, selected, refresh]);

  async function choose() {
    if (operation.current) return;
    operation.current = true;
    setJob('choose');
    setStatus('');
    try {
      const files = await window.electron.paper.chooseBibliography();
      if (files) setSelected(files);
    } catch (error) {
      setStatus(error instanceof Error ? error.message : '无法选择文献库');
    } finally {
      operation.current = false;
      setJob(undefined);
    }
  }

  async function exportPaper() {
    if (operation.current) return;
    operation.current = true;
    setJob('export');
    setStatus('');
    const source = getSource();
    const engine = new IncrementalLatexEngine();
    try {
      const analysis = await requestLatexAnalysis(source);
      const input = analysis.bibliography ?? references;
      const preview = bibliographyPreview(readBibliographies(await readSources(documentId, input.sources, selected)), input);
      engine.update(source);
      engine.setBibliography(preview);
      const blocks = engine.getBlocks();
      const parts: string[] = [];
      for (let index = 0; index < blocks.length; index += 60) {
        const batch = blocks.slice(index, index + 60);
        if (engine.canRenderInBackground()) {
          const rendered = await engine.renderInBackground(batch);
          parts.push(...rendered.map(({ html }) => html));
        } else parts.push(...batch.map((block) => engine.renderBlock(block)));
      }
      let html = parts.join('');
      if (preview.entries.length && !html.includes('class="latex-bibliography"')) html += engine.renderBibliography();
      const path = await window.electron.paper.exportPdf({
        title: analysis.info.title || title, html: printMarkup(html), css: printStyles + mathStyles, pageSize: paper,
      });
      if (path) setStatus(`PDF 已保存到 ${path}${preview.issues.length ? '。请查看文献库提示。' : ''}`);
    } catch (error) {
      setStatus(error instanceof Error ? error.message : '无法导出论文预览');
    } finally {
      engine.destroy();
      operation.current = false;
      setJob(undefined);
    }
  }

  return <>
    <div className={styles.actions} aria-label="论文参考文献和导出">
      <button type="button" disabled={Boolean(job)} onClick={() => void choose()}>{job === 'choose' ? '正在选择…' : '选择文献库'}</button>
      {selected.length > 0 && <button type="button" disabled={Boolean(job)} onClick={() => setSelected([])}>移除手动文献库</button>}
      {references.sources.length > 0 && <button type="button" disabled={Boolean(job)} onClick={() => setRefresh((value) => value + 1)}>重新读取文献库</button>}
      <select aria-label="PDF 纸张" value={paper} disabled={Boolean(job)} onChange={(event) => setPaper(event.currentTarget.value === 'Letter' ? 'Letter' : 'A4')}>
        <option value="A4">A4</option>
        <option value="Letter">Letter</option>
      </select>
      <button type="button" disabled={Boolean(job)} onClick={() => void exportPaper()}>{job === 'export' ? '正在导出…' : '导出预览 PDF'}</button>
    </div>
    {(status || bibliography.issues.length > 0) && <div className={styles.status} role="status">
      {status && <p>{status}</p>}
      {bibliography.issues.length > 0 && <ul>{bibliography.issues.map((issue, index) => <li key={index}>{issue}</li>)}</ul>}
    </div>}
  </>;
}
