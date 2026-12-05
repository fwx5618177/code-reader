import React from 'react';
import type { SearchHit } from '@code-reader/vault-search/engine';
import type { QueryResults } from '@code-reader/vault-search/react';
import type { KnowledgeItemType } from '../../types/knowledge';
import { ITEM_TYPE_ICONS } from '../ReadingWorkspace/item-type';
import styles from './SearchPanel.module.scss';

interface Props {
  result: QueryResults;
  collapsed?: boolean;
  describe: (identity: string) => { title: string; type: KnowledgeItemType } | undefined;
  selected: number;
  select: (index: number) => void;
  open: (hit: SearchHit) => void;
  showMore: () => void;
}

function Excerpt({ text, from, to }: NonNullable<SearchHit['excerpt']>) {
  const start = Math.min(Math.max(0, from), text.length);
  const end = Math.min(Math.max(start, to), text.length);
  return <div className={styles.queryExcerpt}>
    {text.slice(0, start)}
    {end > start ? <mark>{text.slice(start, end)}</mark>
      : <mark className={styles.queryCursor} aria-label="零宽匹配" />}
    {text.slice(end)}
  </div>;
}

export function VaultQueryResults({ result, collapsed, describe, selected, select, open, showMore }: Props) {
  return <>
    <div className={styles.resultsHeader}>
      知识库查询结果 <span className={styles.groupCount}>{result.hits.length} / {result.total}</span>
    </div>
    <div className={styles.resultsList} role="listbox" aria-label="知识库查询结果">
      {result.hits.map((hit, index) => {
        const identity = hit.key ?? hit.path;
        const item = describe(identity);
        const Icon = ITEM_TYPE_ICONS[item?.type ?? 'file'];
        const focused = index === selected;
        return <div key={identity} role="option" aria-selected={focused}
          className={`${styles.resultItem} ${focused ? styles.resultItemSelected : ''}`}
          onClick={() => open(hit)} onMouseEnter={() => select(index)}>
          <div className={styles.resultIcon}><Icon size={14} /></div>
          <div className={styles.resultContent}>
            <div className={styles.resultTitle}>{item?.title || hit.path.slice(hit.path.lastIndexOf('/') + 1)}</div>
            <div className={styles.queryMeta}>
              <span title={hit.path}>{hit.path}</span>
              {hit.location && <span>第 {hit.location.line} 行</span>}
            </div>
            {!collapsed && hit.excerpt && <Excerpt {...hit.excerpt} />}
          </div>
        </div>;
      })}
    </div>
    {result.hits.length < result.total && <div className={styles.queryMore}>
      <button type="button" onClick={showMore}>显示更多</button>
    </div>}
  </>;
}

export function VaultQueryHelp() {
  return <details className={styles.queryHelp}>
    <summary>查询语法</summary>
    <div>
      <span><code>tag:#研究</code> 标签</span>
      <span><code>[状态:进行中]</code> YAML 属性</span>
      <span><code>task-todo:复核</code> 未完成任务</span>
      <span><code>content:/TODO/i</code> 正文正则</span>
      <span>空格同时匹配，<code>OR</code> 匹配任一，<code>-</code> 排除</span>
    </div>
  </details>;
}
