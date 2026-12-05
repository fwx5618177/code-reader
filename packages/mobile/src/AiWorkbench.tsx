import { useEffect, useRef, useState, type FormEvent } from 'react';
import { ArrowRight, Settings2, X } from 'lucide-react';
import type { SubscribeQuery } from '@code-reader/vault-search/react';
import type { SearchLocation } from '@code-reader/vault-search/text';
import { buildAiMessages, retrieveAiSources, saveAiResult, summarizeSource, type AiSource } from './ai';
import { AiServiceSettings } from './AiServiceSettings';
import { mobileAi, type MobileAiConfig } from './native-ai';
import type { VaultFolder } from './native-vault';
import { VaultDialog } from './organize/VaultDialog';
import { runVaultOperation } from './vault-operation';
import { noteTitle } from './vault-paths';
import workspace from './Workspace.module.scss';
import styles from './AiWorkbench.module.scss';

export type AiIntent = { kind: 'ask' } | { kind: 'summary'; path: string; text: string; location?: SearchLocation };

interface Props {
  folder: VaultFolder;
  directory: string;
  intent: AiIntent;
  active: boolean;
  subscribe?: SubscribeQuery;
  searchError?: string;
  progress?: { completed: number; total: number; unreadable: number };
  close(): void;
  openSource(source: AiSource): void;
  saved(path: string): Promise<void>;
}

type Operation = 'search' | 'generate' | 'save';
interface Running { kind: Operation; controller: AbortController; requestId?: string }
interface Generated { text: string; sources: AiSource[]; question?: string }

function requestUuid(): string {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  const random = crypto.getRandomValues(new Uint8Array(16));
  random[6] = (random[6]! & 0x0f) | 0x40;
  random[8] = (random[8]! & 0x3f) | 0x80;
  const hex = Array.from(random, (byte) => byte.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function stop(job?: Running) {
  job?.controller.abort();
  if (job?.requestId) void mobileAi.cancel({ requestId: job.requestId }).catch(() => {});
}

export function AiWorkbench({ folder, directory, intent, active, subscribe, searchError, progress, close, openSource, saved }: Props) {
  const summary = intent.kind === 'summary';
  const heading = summary ? '笔记摘要' : '知识库问答';
  const [config, setConfig] = useState<MobileAiConfig | null>();
  const [settings, setSettings] = useState(false);
  const [settingBusy, setSettingBusy] = useState(false);
  const [question, setQuestion] = useState('');
  const [sources, setSources] = useState<AiSource[] | undefined>(() => {
    if (intent.kind !== 'summary') return undefined;
    const source = summarizeSource(intent.path, intent.text, intent.location);
    return source ? [source] : [];
  });
  const [selected, setSelected] = useState(new Set<string>());
  const [result, setResult] = useState<Generated>();
  const [operation, setOperation] = useState<Operation>();
  const [error, setError] = useState('');
  const running = useRef<Running>();
  const chosen = sources?.filter(({ path }) => summary || selected.has(path)) ?? [];

  useEffect(() => {
    let active = true;
    void mobileAi.getConfig().then(({ config: stored }) => {
      if (active) setConfig(stored);
    }, (failure: unknown) => {
      if (active) { setConfig(null); setError(failure instanceof Error ? failure.message : String(failure)); }
    });
    return () => { active = false; stop(running.current); running.current = undefined; };
  }, []);

  function interrupt() {
    stop(running.current);
    running.current = undefined;
    setOperation(undefined);
  }

  useEffect(() => {
    const job = running.current;
    if (!searchError || job?.kind !== 'search') return;
    stop(job);
    running.current = undefined;
    setOperation(undefined);
    setError(searchError);
  }, [searchError]);

  function run(kind: Operation, action: (job: Running) => Promise<void>) {
    if (running.current) return;
    const job: Running = { kind, controller: new AbortController() };
    running.current = job;
    setOperation(kind);
    setError('');
    void action(job).catch((failure: unknown) => {
      if (running.current === job) setError(failure instanceof Error ? failure.message : String(failure));
    }).finally(() => {
      if (running.current !== job) return;
      running.current = undefined;
      setOperation(undefined);
    });
  }

  function find(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const query = question.trim();
    if (!subscribe || !query || searchError || operation) return;
    setSources(undefined);
    setResult(undefined);
    setSelected(new Set());
    run('search', async (job) => {
      const found = await retrieveAiSources(query, subscribe, job.controller.signal);
      if (running.current !== job) return;
      setSources(found);
      setSelected(new Set(found.slice(0, 1).map(({ path }) => path)));
    });
  }

  function generate() {
    if (!config?.model || !chosen.length || operation) return;
    setResult(undefined);
    run('generate', async (job) => {
      const prompt = summary ? undefined : question.trim();
      const messages = buildAiMessages({ kind: intent.kind, question: prompt, sources: chosen });
      job.requestId = requestUuid();
      const { text } = await mobileAi.complete({ requestId: job.requestId, messages });
      if (running.current === job) setResult({ text, sources: chosen, question: prompt });
    });
  }

  function store() {
    if (!result || operation) return;
    const title = summary && intent.kind === 'summary' ? `AI 摘要 - ${noteTitle(intent.path)}` : `AI 问答 - ${result.question ?? ''}`;
    run('save', async (job) => {
      const outcome = await runVaultOperation(folder.id, () => saveAiResult({
        folderId: folder.id, directory, title, question: result.question, text: result.text, sources: result.sources,
      }));
      if (running.current === job) await saved(outcome.path);
    });
  }

  function closePanel() {
    interrupt();
    close();
  }

  if (!active) return null;
  return <VaultDialog title={heading} busy={operation === 'save' || settingBusy} close={closePanel} initialFocus="button[aria-label='关闭 AI 工作台']">
    <div className={`${workspace.create} ${styles.panel}`}>
      <div className={workspace.createHeader}>
        <h2>{settings ? 'AI 服务设置' : heading}</h2>
        <button type="button" className={workspace.iconButton} aria-label="关闭 AI 工作台" disabled={operation === 'save' || settingBusy}
          onClick={closePanel}><X size={20} aria-hidden="true" /></button>
      </div>
      {settings ? <AiServiceSettings current={config ?? null} setBusy={setSettingBusy} back={() => setSettings(false)}
        done={(next) => { setConfig(next); setSettings(false); setError(''); }} /> : <>
        <div className={styles.service}>
          <span>{config === undefined ? '正在读取设置' : config?.model || '请配置对话模型'}</span>
          <button type="button" className={workspace.secondary} disabled={Boolean(operation) || config === undefined} onClick={() => setSettings(true)}>
            <Settings2 size={16} aria-hidden="true" />设置 AI 服务
          </button>
        </div>
        {!summary && <form className={styles.form} onSubmit={find}>
          <label>问题<textarea rows={2} aria-label="问题" value={question} maxLength={500} disabled={Boolean(operation)}
            onChange={(event) => { setQuestion(event.currentTarget.value); setSources(undefined); setResult(undefined); setError(''); }} /></label>
          <button type="submit" className={workspace.secondary} disabled={!subscribe || Boolean(operation) || !question.trim() || Boolean(searchError)}>查找来源</button>
        </form>}
        {sources && !result && (sources.length ? <section className={styles.sources} aria-label="待发送的来源">
          <h3>{summary && intent.location ? '笔记选区' : '来源片段'}</h3>
          {config?.model && <p className={styles.hint}>生成时会将{summary ? '下面的笔记内容' : '问题与勾选的片段'}发送到 {config.baseUrl}。</p>}
          {sources.map((source, index) => <details key={source.path} open={index === 0 ? true : undefined}>
            <summary>{source.path}{source.location && ` · 第 ${source.location.line} 行`}{selected.has(source.path) && ' · 已选'}</summary>
            {!summary && <label className={styles.check}><input type="checkbox" checked={selected.has(source.path)}
              aria-label={`使用来源 ${source.path}`} disabled={Boolean(operation)} onChange={(event) => {
                const use = event.currentTarget.checked;
                setSelected((previous) => {
                  const next = new Set(previous);
                  if (use) next.add(source.path);
                  else next.delete(source.path);
                  return next;
                });
              }} />使用此来源</label>}
            <pre>{source.text}</pre>
            {source.truncated && <p className={styles.hint}>本次使用开头的内容。可以在编辑器选中其他段落分别总结。</p>}
          </details>)}
          <button type="button" className={workspace.primary} disabled={!config?.model || !chosen.length || Boolean(operation)} onClick={generate}>
            {summary ? '生成摘要' : '生成回答'}
          </button>
        </section> : <p className={styles.hint}>{summary ? '这条笔记还没有可总结的内容。' : '找不到相关笔记，可以调整问题或关键词再试。'}</p>)}
        {operation && <div className={styles.actions}>
          <span role="status" className={styles.hint}>{operation === 'search' ? progress && progress.completed < progress.total
            ? `正在索引 ${progress.completed}/${progress.total}` : '正在查找本地笔记' : operation === 'generate' ? '正在生成' : '正在保存笔记'}</span>
          {operation !== 'save' && <button type="button" className={workspace.secondary} onClick={interrupt}>停止</button>}
        </div>}
        {!summary && Boolean(progress?.unreadable) && <p className={styles.hint}>{progress?.unreadable} 个文件的正文暂时无法读取。</p>}
        {result && <section className={styles.sources}>
          <h3>{summary ? '摘要' : '回答'}</h3>
          <pre aria-label="回答正文">{result.text}</pre>
          <ul className={styles.references} aria-label="回答来源">{result.sources.map((source, index) => <li key={source.path}>
            <button className={workspace.secondary} type="button" aria-label={`打开来源 ${source.path}`} disabled={Boolean(operation)}
              onClick={() => openSource(source)}><span>{index + 1}. {source.path}{source.location && ` · 第 ${source.location.line} 行`}</span>
              <ArrowRight size={15} aria-hidden="true" /></button>
          </li>)}</ul>
          <button type="button" className={workspace.primary} disabled={Boolean(operation)} onClick={store}>另存为笔记</button>
        </section>}
        {(error || searchError && !summary) && <p className={workspace.formError} role="alert">{error || searchError}</p>}
      </>}
    </div>
  </VaultDialog>;
}
