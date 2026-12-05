import { useEffect, useRef } from 'react';
import { classificationBatchSize, classificationDirectories, generateClassification, readClassificationProposals,
  readClassificationSource, replaceClassificationProposal, type ClassificationRequest } from './classification';
import { mobileAi, type MobileAiConfig } from '../native-ai';
import type { VaultEntry } from '../native-vault';
import { isMarkdown } from '../vault-paths';

export type ScheduleInterval = 1 | 7 | 30;
interface Marker { modified: number; path: string }
interface Schedule {
  days: ScheduleInterval;
  baseUrl: string;
  model: string;
  marker: Marker;
  due: number;
  report?: string;
}

const day = 24 * 60 * 60 * 1000;
const key = (folderId: string) => `code-reader:classification-schedule:${folderId}`;
const changed = 'code-reader:classification-schedule-changed';

export function readClassificationSchedule(folderId: string): Schedule | undefined {
  const raw = localStorage.getItem(key(folderId));
  if (!raw) return undefined;
  const value = JSON.parse(raw) as Schedule | null;
  if (!value || ![1, 7, 30].includes(value.days) || typeof value.baseUrl !== 'string' || typeof value.model !== 'string'
    || !Number.isFinite(value.due) || !Number.isFinite(value.marker?.modified) || typeof value.marker?.path !== 'string') {
    throw new Error('无法读取定期整理设置。');
  }
  return value;
}

function save(folderId: string, value: Schedule) {
  localStorage.setItem(key(folderId), JSON.stringify(value));
}

export function setClassificationSchedule(folderId: string, days: ScheduleInterval | 0, config?: MobileAiConfig | null): Schedule | undefined {
  let value: Schedule | undefined;
  if (days) {
    if (!config?.model) throw new Error('请先配置 AI 对话模型。');
    const now = Date.now();
    const existing = readClassificationSchedule(folderId);
    value = {
      days, baseUrl: config.baseUrl, model: config.model, due: now + days * day,
      marker: existing?.marker ?? { modified: now, path: '' },
    };
    save(folderId, value);
  } else localStorage.removeItem(key(folderId));
  window.dispatchEvent(new CustomEvent(changed, { detail: folderId }));
  return value;
}

function compare(a: Marker, b: Marker): number {
  return a.modified - b.modified || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
}

async function runSchedule(folderId: string, schedule: Schedule, files: readonly VaultEntry[], folders: readonly string[], request: ClassificationRequest) {
  const candidates = files.filter((file) => isMarkdown(file.path) && compare(file, schedule.marker) > 0).sort(compare);
  const pending = new Set(readClassificationProposals(folderId).map(({ path }) => path));
  const directories = classificationDirectories(folders);
  let generated = 0;
  let unreadable = 0;
  for (const file of candidates.slice(0, classificationBatchSize)) {
    if (request.signal.aborted) return;
    if (!pending.has(file.path)) {
      const source = await readClassificationSource(folderId, file.path).catch(() => undefined);
      if (request.signal.aborted) return;
      if (source) {
        const proposal = await generateClassification(source, directories, schedule, request);
        if (request.signal.aborted) return;
        if (proposal.tags.length || proposal.directory !== null) {
          replaceClassificationProposal(folderId, source.path, proposal);
          generated += 1;
        }
      } else unreadable += 1;
    }
    schedule = { ...schedule, marker: { modified: file.modified, path: file.path } };
    save(folderId, schedule);
  }
  if (request.signal.aborted) return;
  const remaining = candidates.length - classificationBatchSize;
  const report = [`上次定期整理生成 ${generated} 条建议。`,
    ...(unreadable ? [`${unreadable} 篇笔记为空或暂时无法读取。`] : []),
    ...(remaining > 0 ? [`其余 ${remaining} 篇将在后续批次处理。`] : []),
  ].join('');
  save(folderId, { ...schedule, due: Date.now() + schedule.days * day, report });
}

/** 定期整理只在知识库首页空闲且 App 可见时运行。切库、隐藏或打开其他面板会停止正在发送的请求。 */
export function useClassificationSchedule(folderId: string | undefined, available: boolean, files: readonly VaultEntry[], folders: readonly string[]) {
  const catalog = useRef({ files, folders });
  catalog.current = { files, folders };

  useEffect(() => {
    if (!folderId || !available) return;
    const scope = folderId;
    let job: (ClassificationRequest & { controller: AbortController }) | undefined;
    function stop() {
      if (!job) return;
      job.controller.abort();
      if (job.requestId) void mobileAi.cancel({ requestId: job.requestId }).catch(() => undefined);
    }
    function check() {
      if (document.visibilityState !== 'visible') { stop(); return; }
      if (job) return;
      let schedule: Schedule | undefined;
      try { schedule = readClassificationSchedule(scope); }
      catch { return; }
      if (!schedule || schedule.due > Date.now()) return;
      const controller = new AbortController();
      const request = { controller, signal: controller.signal };
      job = request;
      const { files, folders } = catalog.current;
      void runSchedule(scope, schedule, files, folders, request).catch((failure: unknown) => {
        if (request.signal.aborted) return;
        const current = readClassificationSchedule(scope);
        if (current) save(scope, { ...current, due: Date.now() + day / 24,
          report: `定期整理暂停，将在一小时后重试。 ${failure instanceof Error ? failure.message : String(failure)}` });
      }).catch(() => undefined).finally(() => { job = undefined; });
    }
    const timer = window.setInterval(check, 60 * 1000);
    check();
    document.addEventListener('visibilitychange', check);
    const preferenceChanged = (event: Event) => {
      if ((event as CustomEvent<string>).detail === scope) { stop(); check(); }
    };
    window.addEventListener(changed, preferenceChanged);
    return () => {
      stop();
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', check);
      window.removeEventListener(changed, preferenceChanged);
    };
  }, [available, folderId]);
}
