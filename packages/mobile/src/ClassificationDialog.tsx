import { useEffect, useMemo, useRef, useState } from 'react';
import { Settings2, X } from 'lucide-react';
import { AiServiceSettings } from './AiServiceSettings';
import { classificationBatchSize, classificationDirectories, classificationTags, generateClassification, readClassificationProposals,
  readClassificationSource, replaceClassificationProposal, type ClassificationProposal, type ClassificationRequest,
  type ClassificationSource } from './ai/classification';
import { readClassificationSchedule, setClassificationSchedule, type ScheduleInterval } from './ai/classification-schedule';
import { mobileAi, type MobileAiConfig } from './native-ai';
import { VaultDialog } from './organize/VaultDialog';
import { folderName } from './vault-paths';
import workspace from './Workspace.module.scss';
import ai from './AiWorkbench.module.scss';
import styles from './ClassificationDialog.module.scss';

interface Props {
  folderId: string;
  directories: readonly string[];
  notes: readonly string[];
  initialPath?: string;
  close(): void;
  writeTags(proposal: ClassificationProposal): Promise<string>;
  move(proposal: ClassificationProposal, directory: string): Promise<void>;
}

const pageSize = 40;
const messageOf = (failure: unknown) => failure instanceof Error ? failure.message : String(failure);
type Operation = 'read' | 'generate' | 'apply';

export default function ClassificationDialog({ folderId, directories, notes, initialPath, close, writeTags, move }: Props) {
  const [config, setConfig] = useState<MobileAiConfig | null>();
  const [settings, setSettings] = useState(false);
  const [savingSettings, setSavingSettings] = useState(false);
  const [operation, setOperation] = useState<Operation>();
  const [selected, setSelected] = useState(() => new Set(initialPath ? [initialPath] : []));
  const [filter, setFilter] = useState('');
  const [limit, setLimit] = useState(pageSize);
  const [sources, setSources] = useState<ClassificationSource[]>();
  const [proposals, setProposals] = useState<ClassificationProposal[]>([]);
  const [issues, setIssues] = useState<string[]>([]);
  const [status, setStatus] = useState('');
  const [schedule, setSchedule] = useState<ReturnType<typeof readClassificationSchedule>>();
  const [interval, setInterval] = useState<ScheduleInterval | 0>(0);
  const job = useRef<ClassificationRequest & { controller: AbortController }>();
  const choices = useMemo(() => classificationDirectories(directories), [directories]);
  const shown = useMemo(() => {
    const term = filter.trim().toLocaleLowerCase();
    return term ? notes.filter((path) => path.toLocaleLowerCase().includes(term)) : notes;
  }, [filter, notes]);

  function stopRequest() {
    const current = job.current;
    if (!current) return;
    current.controller.abort();
    if (current.requestId) void mobileAi.cancel({ requestId: current.requestId }).catch(() => undefined);
    job.current = undefined;
  }

  useEffect(() => {
    let active = true;
    try { setProposals(readClassificationProposals(folderId)); }
    catch (failure) { setIssues([messageOf(failure)]); }
    try {
      const current = readClassificationSchedule(folderId);
      setSchedule(current);
      setInterval(current?.days ?? 0);
    } catch (failure) { setIssues((previous) => [...previous, messageOf(failure)]); }
    void mobileAi.getConfig().then(({ config: current }) => {
      if (active) setConfig(current);
    }, (failure: unknown) => {
      if (active) {
        setConfig(null);
        setIssues((previous) => [...previous, messageOf(failure)]);
      }
    });
    return () => { active = false; stopRequest(); };
  }, [folderId]);

  function run(kind: Operation, action: (request: ClassificationRequest) => Promise<void>) {
    if (job.current) return;
    const controller = new AbortController();
    const current = { controller, signal: controller.signal };
    job.current = current;
    setOperation(kind);
    setStatus('');
    setIssues([]);
    void action(current).catch((failure: unknown) => {
      if (!current.signal.aborted) setIssues((previous) => [...previous, messageOf(failure)]);
    }).finally(() => {
      if (job.current !== current) return;
      job.current = undefined;
      setOperation(undefined);
    });
  }

  function prepare() {
    run('read', async (request) => {
      const found: ClassificationSource[] = [];
      const failures: string[] = [];
      for (const path of selected) {
        if (request.signal.aborted) return;
        try { found.push(await readClassificationSource(folderId, path)); }
        catch (failure) { failures.push(`${path} · ${messageOf(failure)}`); }
      }
      if (request.signal.aborted) return;
      setSources(found.length ? found : undefined);
      setIssues(failures);
    });
  }

  function generate() {
    if (!config?.model || !sources?.length) return;
    run('generate', async (request) => {
      readClassificationProposals(folderId);
      let count = 0;
      for (const [index, entry] of sources.entries()) {
        if (request.signal.aborted) return;
        setStatus(`正在生成 ${index + 1} / ${sources.length}`);
        try {
          const proposal = await generateClassification(entry, choices, config, request);
          if (request.signal.aborted) return;
          if (proposal.tags.length || proposal.directory !== null) {
            setProposals(replaceClassificationProposal(folderId, entry.path, proposal));
            count += 1;
          }
        } catch (failure) {
          if (!request.signal.aborted) setIssues((previous) => [...previous, `${entry.path} · ${messageOf(failure)}`]);
        }
      }
      if (request.signal.aborted) return;
      setSources(undefined);
      setStatus(count ? `生成了 ${count} 条待审阅建议。` : '本次没有生成待审阅建议。');
    });
  }

  function apply(original: ClassificationProposal, text: string, directory: string | null) {
    run('apply', async () => {
      const tags = classificationTags(text.split(/[，,\n]/u));
      const proposed = { ...original, tags, directory };
      let revision = proposed.revision;
      if (tags.length) {
        revision = await writeTags(proposed);
        setProposals(replaceClassificationProposal(folderId, original.path, { ...proposed, revision, tags: [] }));
      }
      if (directory !== null && directory !== folderName(original.path)) await move({ ...proposed, revision }, directory);
      setProposals(replaceClassificationProposal(folderId, original.path));
      setStatus(`已整理「${original.path}」。`);
    });
  }

  function discard(path: string) {
    try {
      setProposals(replaceClassificationProposal(folderId, path));
      setStatus('已忽略这条建议。');
      setIssues([]);
    } catch (failure) { setIssues([messageOf(failure)]); }
  }

  function cancel() {
    stopRequest();
    setOperation(undefined);
    setStatus('已停止生成。');
  }

  function saveSchedule() {
    try {
      setSchedule(setClassificationSchedule(folderId, interval, config));
      setStatus(interval ? '已开启定期整理。' : '已关闭定期整理。');
      setIssues([]);
    } catch (failure) { setIssues([messageOf(failure)]); }
  }

  const locked = Boolean(operation);
  return <VaultDialog title="AI 整理" busy={operation === 'apply' || savingSettings}
    close={() => { stopRequest(); close(); }} initialFocus="button[aria-label='关闭 AI 整理']">
    <div className={`${workspace.create} ${ai.panel}`}>
      <div className={workspace.createHeader}>
        <h2>{settings ? 'AI 服务设置' : 'AI 整理'}</h2>
        <button className={workspace.iconButton} type="button" aria-label="关闭 AI 整理" disabled={operation === 'apply' || savingSettings}
          onClick={() => { stopRequest(); close(); }}><X size={20} aria-hidden="true" /></button>
      </div>
      {settings ? <AiServiceSettings current={config ?? null} setBusy={setSavingSettings} back={() => setSettings(false)}
        done={(next) => { setConfig(next); setSettings(false); setIssues([]); }} /> : <>
        <div className={ai.service}>
          <span>{config === undefined ? '正在读取设置' : config?.model || '请配置对话模型'}</span>
          <button type="button" className={workspace.secondary} disabled={locked || config === undefined} onClick={() => setSettings(true)}>
            <Settings2 size={16} aria-hidden="true" />设置 AI 服务
          </button>
        </div>
        {proposals.length > 0 && <section className={ai.sources} aria-labelledby="classification-proposals">
          <h3 id="classification-proposals">待审阅建议</h3>
          {proposals.map((proposal) => <ProposalEditor key={JSON.stringify(proposal)} proposal={proposal} directories={directories}
            disabled={locked} apply={apply} discard={discard} />)}
        </section>}
        {sources ? <section className={ai.sources} aria-label="待发送笔记">
          <h3>待发送笔记</h3>
          {config?.model && <p className={ai.hint}>将笔记路径、下列正文片段及候选目录发送到 {config.baseUrl}。</p>}
          {sources.map(({ path, text, truncated }) => <details key={path}>
            <summary>{path}</summary><pre>{text}</pre>
            {truncated && <p className={ai.hint}>发送正文开头的 4000 个字符。</p>}
          </details>)}
          <details><summary>候选目录（{choices.length}）</summary><pre>{choices.map((path) => path || '知识库根目录').join('\n')}</pre></details>
          <div className={ai.actions}>
            <button className={workspace.secondary} type="button" disabled={locked} onClick={() => setSources(undefined)}>返回选择</button>
            <button className={workspace.primary} type="button" disabled={locked || !config?.model} onClick={generate}>发送并生成建议</button>
          </div>
        </section> : <section className={ai.sources} aria-label="选择整理笔记">
          <h3>选择 Markdown 笔记</h3>
          <label>筛选笔记<input type="search" value={filter} disabled={locked}
            onChange={(event) => { setFilter(event.currentTarget.value); setLimit(pageSize); }} /></label>
          <div className={styles.files}>
            {shown.slice(0, limit).map((path) => <label className={ai.check} key={path}>
              <input type="checkbox" checked={selected.has(path)} disabled={locked || !selected.has(path) && selected.size >= classificationBatchSize}
                onChange={(event) => {
                  const checked = event.currentTarget.checked;
                  setSelected((previous) => {
                    const next = new Set(previous);
                    if (checked && next.size < classificationBatchSize) next.add(path);
                    if (!checked) next.delete(path);
                    return next;
                  });
                }} />{path}
            </label>)}
            {!shown.length && <p className={ai.hint}>没有匹配的 Markdown 笔记。</p>}
          </div>
          {shown.length > limit && <button className={workspace.secondary} type="button" onClick={() => setLimit((value) => value + pageSize)}>显示更多</button>}
          <div className={ai.actions}>
            <span className={ai.hint}>已选 {selected.size} / {classificationBatchSize}</span>
            <button className={workspace.secondary} type="button" disabled={locked || !selected.size} onClick={() => setSelected(new Set())}>清空选择</button>
            <button className={workspace.primary} type="button" disabled={locked || !selected.size} onClick={prepare}>核对发送内容</button>
          </div>
        </section>}
        <details className={styles.schedule}>
          <summary>定期整理</summary>
          <div className={styles.proposal}>
            <label>整理间隔<select value={interval} disabled={locked}
              onChange={(event) => setInterval(Number(event.currentTarget.value) as ScheduleInterval | 0)}>
              <option value={0}>关闭</option>
              <option value={1}>每天</option>
              <option value={7}>每周</option>
              <option value={30}>每 30 天</option>
            </select></label>
            {interval !== 0 && <p className={ai.hint}>到期时，App 会在知识库首页空闲期间，将设置后有更新的 Markdown 笔记路径、正文开头和候选目录发送到 {config?.baseUrl || '已配置的 AI 服务'}，每批最多 {classificationBatchSize} 篇。生成的建议等待审阅。</p>}
            {schedule && <p className={ai.hint}>下次检查 {new Date(schedule.due).toLocaleString('zh-CN')} · {schedule.model}</p>}
            {schedule?.report && <p className={ai.hint}>{schedule.report}</p>}
            <button className={workspace.secondary} type="button" disabled={locked || interval !== 0 && !config?.model}
              onClick={saveSchedule}>{interval ? '允许定期发送并整理' : '关闭定期整理'}</button>
          </div>
        </details>
        {(operation || status) && <div className={ai.actions}>
          <span role="status" className={ai.hint}>{status || (operation === 'apply' ? '正在应用建议' : '正在读取原文件')}</span>
          {operation === 'generate' && <button className={workspace.secondary} type="button" onClick={cancel}>停止</button>}
        </div>}
        {issues.length > 0 && <ul className={styles.issues} role="alert">
          {issues.map((issue, index) => <li key={index}>{issue}</li>)}
        </ul>}
      </>}
    </div>
  </VaultDialog>;
}

function ProposalEditor({ proposal, directories, disabled, apply, discard }: {
  proposal: ClassificationProposal;
  directories: readonly string[];
  disabled: boolean;
  apply(proposal: ClassificationProposal, text: string, directory: string | null): void;
  discard(path: string): void;
}) {
  const [tags, setTags] = useState(proposal.tags.join('，'));
  const [directory, setDirectory] = useState(proposal.directory);
  const missing = directory !== null && directory !== '' && !directories.includes(directory);
  return <details open>
    <summary>{proposal.path}</summary>
    <div className={styles.proposal}>
      <label>追加标签<input value={tags} disabled={disabled} placeholder="多个标签用逗号分隔" onChange={(event) => setTags(event.currentTarget.value)} /></label>
      <label>移动到<select value={directory === null ? 'stay' : `path:${directory}`} disabled={disabled} onChange={(event) => {
        const value = event.currentTarget.value;
        setDirectory(value === 'stay' ? null : value.slice(5));
      }}>
        <option value="stay">保留原目录</option>
        {folderName(proposal.path) && <option value="path:">知识库根目录</option>}
        {missing && <option value={`path:${directory}`} disabled>{directory}（已不可用）</option>}
        {directories.filter((path) => path !== folderName(proposal.path)).map((path) => <option key={path} value={`path:${path}`}>{path}</option>)}
      </select></label>
      <div className={ai.actions}>
        <button className={workspace.secondary} type="button" disabled={disabled} onClick={() => discard(proposal.path)}>忽略</button>
        <button className={workspace.primary} type="button" disabled={disabled || missing || !tags.trim() && directory === null}
          onClick={() => apply(proposal, tags, directory)}>应用建议</button>
      </div>
    </div>
  </details>;
}
