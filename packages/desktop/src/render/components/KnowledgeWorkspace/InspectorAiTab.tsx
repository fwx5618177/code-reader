// ================================
// 详情面板「AI 解读」：处理进度、摘要、要点，以及重新处理入口
// ================================

import React, { useEffect, useState } from 'react';
import { AlertCircle, FolderTree, Network, Settings, Sparkles } from 'lucide-react';
import type { KnowledgeItem } from '../../types/knowledge';
import { TASK_LABELS, type ItemActivity, type TaskActivity } from '../../lib/agent/agentStore';
import { aiHttpStatus, describeAiError } from '../../../shared/ai-errors';
import {
  requestProcessing,
  type ProcessingRequestResult,
} from '../../lib/knowledge/service';
import { AI_UNAVAILABLE_HINTS, requestItemTask } from '../../lib/agent/actions';
import { TaskProgressList } from '../AgentActivity/TaskProgressList';
import { activeTaskLabel } from '../AgentActivity/activity';
import styles from './Inspector.module.scss';

export interface InspectorAiTabProps {
  item: KnowledgeItem;
  activity?: ItemActivity;
  onOpenSettings: () => void;
}

export const InspectorAiTab: React.FC<InspectorAiTabProps> = ({ item, activity, onOpenSettings }) => {
  const [submitting, setSubmitting] = useState(false);
  const [rejected, setRejected] = useState<Exclude<ProcessingRequestResult, 'submitted'> | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [lastBatch, setLastBatch] = useState<{ itemId: string; tasks: TaskActivity[] }>();

  const status = activity?.status ?? item.status;
  const processing = status === 'processing';
  const keyPoints = item.keyPoints?.filter((point) => point.trim()) ?? [];
  const hasResult = !!item.summary?.trim() || keyPoints.length > 0;
  const hasText = !!(item.content?.trim() || item.transcript?.trim() || item.summary?.trim());

  useEffect(() => {
    if (status !== 'error') {
      setLastBatch(undefined);
      return;
    }
    let cancelled = false;
    const itemId = item.id;
    void window.electron.agent.getTasksForItem(itemId, true).then(tasks => {
      if (cancelled) return;
      setLastBatch({
        itemId,
        tasks: tasks.map(task => ({
          taskId: task.id,
          type: task.type,
          status: task.status,
          progress: task.progress,
          error: task.errorMessage ? describeAiError(task.errorMessage) : undefined,
        })),
      });
    }).catch(() => {
      // 保留正在显示的活动记录，条目状态仍会提示处理失败。
    });
    return () => { cancelled = true; };
  }, [item.id, status]);

  const tasks = status === 'error' && lastBatch?.itemId === item.id ? lastBatch.tasks : activity?.tasks;
  const failedTask = tasks?.find(task => task.status === 'failed' && task.error);
  const failureStatus = aiHttpStatus(failedTask?.error);
  const needsSettings = failureStatus === 401 || failureStatus === 402 || failureStatus === 403 || failureStatus === 404;

  const submit = async (request: () => Promise<ProcessingRequestResult>) => {
    setSubmitting(true);
    setRejected(null);
    setError(null);
    try {
      const result = await request();
      if (result !== 'submitted') setRejected(result);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className={styles.tabBody}>
      {tasks && tasks.length > 0 ? (
        <section className={styles.section}>
          <h4 className={styles.sectionTitle}>处理进度</h4>
          <TaskProgressList tasks={tasks} />
        </section>
      ) : (
        processing && (
          <p className={styles.hint} data-kind="info">
            {activity ? activeTaskLabel(activity) : 'AI 处理中'}…
          </p>
        )
      )}

      {status === 'error' && (
        <div className={styles.hint} data-kind="error" role="alert">
          <AlertCircle size={13} />
          <span>
            {failureStatus === 401
              ? '上次请求认证失败（401）。请检查对应默认服务的 API Key，测试连接成功后点击「重新处理」。'
              : failedTask
                ? `${TASK_LABELS[failedTask.type]}失败。 ${describeAiError(failedTask.error)}`
                : '上次 AI 处理失败，可以重新处理。'}
          </span>
          {needsSettings && (
            <button type="button" className={styles.linkButton} onClick={onOpenSettings}>
              <Settings size={12} />
              检查 AI 服务
            </button>
          )}
        </div>
      )}

      {item.summary?.trim() && (
        <section className={styles.section}>
          <h4 className={styles.sectionTitle}>摘要</h4>
          <p className={styles.summary}>{item.summary}</p>
        </section>
      )}

      {keyPoints.length > 0 && (
        <section className={styles.section}>
          <h4 className={styles.sectionTitle}>要点</h4>
          <ul className={styles.keyPoints}>
            {keyPoints.map((point, index) => (
              <li key={index}>{point}</li>
            ))}
          </ul>
        </section>
      )}

      {!hasResult && !processing && (
        <p className={styles.emptyText}>AI 解读可以生成摘要、要点与标签。配置向量模型后可建立语义索引。</p>
      )}

      {rejected && (
        <div className={styles.hint} data-kind="warning">
          <span>{rejected === 'nothing-to-do' ? '该条目没有可解读的正文或转写内容。' : AI_UNAVAILABLE_HINTS[rejected]}</span>
          {rejected !== 'nothing-to-do' && (
            <button type="button" className={styles.linkButton} onClick={onOpenSettings}>
              <Settings size={12} />
              前往设置
            </button>
          )}
        </div>
      )}
      {error && (
        <p className={styles.hint} data-kind="error" role="alert">
          <AlertCircle size={13} />
          提交失败：{error}
        </p>
      )}

      <div className={styles.tabActions}>
        <button
          type="button"
          className={styles.button}
          disabled={processing || submitting}
          onClick={() => void submit(() => requestProcessing(item, undefined, 'manual'))}
        >
          <Sparkles size={13} />
          {processing ? 'AI 处理中…' : hasResult || status === 'error' ? '重新处理' : '开始 AI 解读'}
        </button>
        <button
          type="button"
          className={styles.button}
          disabled={processing || submitting}
          title="由 AI 建议文件夹与规范化的标签，建议需在「待审阅归类」中接受后才会应用"
          onClick={() => void submit(() => requestItemTask(item, { categorize: true }))}
        >
          <FolderTree size={13} />
          自动归类
        </button>
        <button
          type="button"
          className={styles.button}
          disabled={processing || submitting || !hasText}
          title={hasText ? '抽取人物、组织、概念等实体及其关系，完成后可在「关联 → 实体关系」与「图谱 → 实体图谱」中查看' : '条目没有可分析的文本'}
          onClick={() => void submit(() => requestItemTask(item, { extractEntities: true }))}
        >
          <Network size={13} />
          提取实体
        </button>
      </div>
    </div>
  );
};
