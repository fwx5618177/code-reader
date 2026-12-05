// ================================
// 全局搜索（⌘P）
// - 全文：同时搜索写作文档与知识库条目，按组展示
// - 精确：在全部条目正文中逐行查找（区分大小写 / 全词 / 正则），列出命中行，打开后定位到该行
// - 知识库查询：通过原目录索引搜索标签、属性、正文及其位置
// 检索见 useGlobalSearch
// ================================

import React, { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowDown, ArrowUp, BookmarkPlus, Clock, Filter, Search, X } from 'lucide-react';
import type { SearchHit as VaultSearchHit } from '@code-reader/vault-search/engine';
import type { BookmarkSearchDisplay } from '@code-reader/vault-views/bookmarks';
import { BookmarkSearchControls } from '@code-reader/vault-views/bookmark-panel';
import { VaultQueryContext } from '../../lib/vault-query/context';
import type { KnowledgeItemType } from '../../types/knowledge';
import { ITEM_TYPE_ICONS, ITEM_TYPE_LABELS } from '../ReadingWorkspace/item-type';
import { SEARCH_GROUPS, type SearchHit } from './search-results';
import { useExactSearch, useGlobalSearch } from './useGlobalSearch';
import type { SourceLocation } from '../../lib/markdown';
import { lineSegments, type ExactItemHit, type ExactLineHit, type ExactSearchOptions } from './exact-search';
import { Snippet } from './Snippet';
import { VaultQueryHelp, VaultQueryResults } from './VaultQueryResults';
import { useVaultPanelQuery } from './useVaultPanelQuery';
import styles from './SearchPanel.module.scss';

interface SearchPanelProps {
  isOpen: boolean;
  onClose: () => void;
  /** 打开命中的条目：由调用方按条目类型决定进入写作、阅读还是知识库；精确查找带上命中行的位置 */
  onOpenItem: (id: string, location?: SourceLocation) => void;
  savedQuery?: { query: string; display?: BookmarkSearchDisplay };
  onBookmarkQuery?: (query: string, display?: BookmarkSearchDisplay) => void;
}

type SearchMode = 'fulltext' | 'exact' | 'vault';

const SEARCH_MODES = [
  { value: 'fulltext', title: '全文' },
  { value: 'exact', title: '精确' },
  { value: 'vault', title: '知识库查询' },
] as const;

/** 精确查找的选项开关 */
const EXACT_OPTIONS: ReadonlyArray<{ key: keyof ExactSearchOptions; label: string; title: string }> = [
  { key: 'caseSensitive', label: 'Aa', title: '区分大小写' },
  { key: 'wholeWord', label: 'ab', title: '全词匹配' },
  { key: 'useRegex', label: '.*', title: '正则表达式' },
];

/** 精确查找的可选中项：一行命中及其所属条目 */
interface ExactEntry {
  item: ExactItemHit;
  line: ExactLineHit;
}

/** 保留的最近搜索词数 */
const HISTORY_LIMIT = 10;

const ITEM_TYPES = Object.keys(ITEM_TYPE_LABELS) as KnowledgeItemType[];

const SearchPanel: React.FC<SearchPanelProps> = ({ isOpen, onClose, onOpenItem, savedQuery, onBookmarkQuery }) => {
  const [query, setQuery] = useState('');
  const [showFilters, setShowFilters] = useState(false);
  const [typeFilter, setTypeFilter] = useState<KnowledgeItemType[]>([]);
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [searchHistory, setSearchHistory] = useState<string[]>([]);
  const [vaultHistory, setVaultHistory] = useState<string[]>([]);
  const [mode, setMode] = useState<SearchMode>('fulltext');
  const [display, setDisplay] = useState<BookmarkSearchDisplay>({});
  const [composing, setComposing] = useState(false);
  const [exactOptions, setExactOptions] = useState<ExactSearchOptions>({
    caseSensitive: false,
    wholeWord: false,
    useRegex: false,
  });
  useEffect(() => {
    if (savedQuery) { setMode('vault'); setQuery(savedQuery.query); setTypeFilter([]); setDisplay(savedQuery.display ?? {}); }
  }, [savedQuery]);

  const inputRef = useRef<HTMLInputElement>(null);
  const resultsRef = useRef<HTMLDivElement>(null);
  const composingRef = useRef(false);

  const exactMode = mode === 'exact';
  const vaultMode = mode === 'vault';
  const vault = useContext(VaultQueryContext);
  const text = query.trim();
  const vaultQuery = useVaultPanelQuery(isOpen && vaultMode && !composing ? vault?.subscribe : undefined, text, display);
  const { groups, isLoading: fulltextLoading } = useGlobalSearch(mode === 'fulltext' ? query : '');
  const exact = useExactSearch(query, exactOptions, exactMode);
  const isLoading = vaultMode ? vaultQuery.pending || (composing && Boolean(text)) : exactMode ? exact.isLoading : fulltextLoading;
  const history = vaultMode ? vaultHistory : searchHistory;
  const queryError = vaultMode && text && !composing ? vaultQuery.result?.error || vault?.error : undefined;

  // 打开时聚焦并选中输入框
  useEffect(() => {
    if (isOpen) {
      inputRef.current?.focus();
      inputRef.current?.select();
    } else {
      composingRef.current = false;
      setComposing(false);
    }
  }, [isOpen]);

  // 按类型筛选后的分组，以及键盘导航用的扁平列表
  const visibleGroups = useMemo(() => {
    const keep = (hit: SearchHit) => typeFilter.length === 0 || typeFilter.includes(hit.type);
    return SEARCH_GROUPS.map(({ key, label }) => ({ key, label, hits: groups[key].filter(keep) })).filter(
      (group) => group.hits.length > 0
    );
  }, [groups, typeFilter]);
  const flatHits = useMemo(() => visibleGroups.flatMap((group) => group.hits), [visibleGroups]);

  const exactItems = useMemo(
    () => exact.result.items.filter((item) => typeFilter.length === 0 || typeFilter.includes(item.type)),
    [exact.result.items, typeFilter]
  );
  const exactEntries = useMemo<ExactEntry[]>(
    () => exactItems.flatMap((item) => item.lines.map((line) => ({ item, line }))),
    [exactItems]
  );
  const vaultHits = vaultQuery.result?.hits;
  const optionCount = vaultMode ? vaultHits?.length ?? 0 : exactMode ? exactEntries.length : flatHits.length;
  const selected = Math.min(selectedIndex, Math.max(0, optionCount - 1));

  useEffect(() => {
    if (!vaultMode) setSelectedIndex(0);
  }, [flatHits, exactEntries, vaultMode]);

  useEffect(() => {
    setSelectedIndex(0);
  }, [isOpen, mode, query]);

  // 选中项滚动到可见区域
  useEffect(() => {
    resultsRef.current
      ?.querySelector('[aria-selected="true"]')
      ?.scrollIntoView({ block: 'nearest' });
  }, [selected, flatHits, exactEntries, vaultHits]);

  const remember = useCallback(() => {
    if (!text) return;
    const update = (previous: string[]) => [text, ...previous.filter((term) => term !== text)].slice(0, HISTORY_LIMIT);
    if (vaultMode) setVaultHistory(update);
    else setSearchHistory(update);
  }, [text, vaultMode]);

  const open = useCallback(
    (id: string, location?: SourceLocation) => {
      remember();
      onOpenItem(id, location);
      onClose();
    },
    [remember, onOpenItem, onClose]
  );
  const openHit = useCallback((hit: SearchHit) => open(hit.id), [open]);
  const openEntry = useCallback((entry: ExactEntry) => open(entry.item.id, entry.line.location), [open]);
  const openVaultHit = useCallback((hit: VaultSearchHit) => {
    if (!vault) return;
    remember();
    vault.open(hit.key ?? hit.path, hit.location);
    onClose();
  }, [vault, remember, onClose]);

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (composingRef.current || e.nativeEvent.isComposing || e.keyCode === 229) return;
    switch (e.key) {
      case 'ArrowDown':
        e.preventDefault();
        if (optionCount > 0) setSelectedIndex(Math.min(selected + 1, optionCount - 1));
        break;
      case 'ArrowUp':
        e.preventDefault();
        setSelectedIndex(Math.max(selected - 1, 0));
        break;
      case 'Enter':
        e.preventDefault();
        if (vaultMode) {
          const hit = vaultHits?.[selected];
          if (hit && !queryError) openVaultHit(hit);
        } else if (exactMode) {
          if (exactEntries[selected]) openEntry(exactEntries[selected]);
        } else if (flatHits[selected]) {
          openHit(flatHits[selected]);
        }
        break;
      case 'Escape':
        e.preventDefault();
        onClose();
        break;
    }
  };

  const toggleExactOption = (key: keyof ExactSearchOptions) => {
    setExactOptions((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  const toggleTypeFilter = (type: KnowledgeItemType) => {
    setTypeFilter((prev) => (prev.includes(type) ? prev.filter((t) => t !== type) : [...prev, type]));
  };

  if (!isOpen) return null;

  const renderResults = () => {
    const searchError = queryError || (exactMode ? exact.error : undefined);
    if (searchError) {
      return (
        <div className={styles.searchError} role="alert">
          {searchError}
        </div>
      );
    }

    if (isLoading && optionCount === 0) {
      return (
        <div className={styles.searchLoading}>
          <div className={styles.loadingSpinner} />
          <span>搜索中...</span>
        </div>
      );
    }

    if (!text) {
      return (
        <div className={styles.searchEmpty}>
          {history.length > 0 ? (
            <>
              <div className={styles.sectionTitle}>
                <Clock size={14} />
                <span>最近搜索</span>
              </div>
              <div className={styles.historyList}>
                {history.map((term) => (
                  <button key={term} type="button" className={styles.historyItem} onClick={() => {
                    setQuery(term);
                    inputRef.current?.focus();
                  }}>
                    <Clock size={14} />
                    <span>{term}</span>
                  </button>
                ))}
              </div>
            </>
          ) : (
            <div className={styles.emptyState}>
              <Search size={32} />
              <p>输入关键词开始搜索</p>
              <span className={styles.hintText}>
                {vaultMode ? '查询原目录文件的标签、属性和正文'
                  : exactMode ? '在全部条目正文中逐行查找，可区分大小写、全词或使用正则' : '同时搜索写作文档与知识库条目'}
              </span>
            </div>
          )}
        </div>
      );
    }

    if (vaultMode && !vault) return <p className={styles.truncatedHint}>打开原目录知识库后即可查询文件</p>;

    if (optionCount === 0) {
      return (
        <div className={styles.searchEmpty}>
          <div className={styles.emptyState}>
            <Search size={32} />
            <p>未找到匹配结果</p>
            <span className={styles.hintText}>
              {!vaultMode && typeFilter.length > 0 ? '尝试清除类型筛选' : '尝试使用其他关键词'}
            </span>
          </div>
        </div>
      );
    }

    if (vaultMode && vault && vaultQuery.result) return <VaultQueryResults result={vaultQuery.result} collapsed={display.collapsed}
      describe={vault.describe} selected={selected} select={setSelectedIndex} open={openVaultHit} showMore={() => {
        vaultQuery.showMore();
        inputRef.current?.focus();
      }} />;
    if (exactMode) return renderExactResults();

    let offset = 0;
    return (
      <div className={styles.resultsList} role="listbox" aria-label="搜索结果">
        {visibleGroups.map((group) => {
          const start = offset;
          offset += group.hits.length;
          return (
            <div key={group.key} role="group" aria-label={group.label}>
              <div className={styles.resultsHeader}>
                {group.label}
                <span className={styles.groupCount}>{group.hits.length}</span>
              </div>
              {group.hits.map((hit, i) => {
                const index = start + i;
                const Icon = ITEM_TYPE_ICONS[hit.type];
                const focused = index === selected;
                return (
                  <div
                    key={hit.id}
                    role="option"
                    data-page-preview-item={hit.id}
                    aria-selected={focused}
                    className={`${styles.resultItem} ${focused ? styles.resultItemSelected : ''}`}
                    onClick={() => openHit(hit)}
                    onMouseEnter={() => setSelectedIndex(index)}
                  >
                    <div className={styles.resultIcon}>
                      <Icon size={14} />
                    </div>
                    <div className={styles.resultContent}>
                      <div className={styles.resultTitle}>{hit.title}</div>
                      {hit.snippet && <Snippet snippet={hit.snippet} />}
                      {hit.group === 'knowledge' && (
                        <div className={styles.resultMeta}>
                          <span className={styles.metaItem}>{ITEM_TYPE_LABELS[hit.type]}</span>
                        </div>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          );
        })}
      </div>
    );
  };

  const renderExactResults = () => {
    let index = 0;
    return (
      <div className={styles.resultsList} role="listbox" aria-label="精确查找结果">
        {exactItems.map((item) => {
          const Icon = ITEM_TYPE_ICONS[item.type];
          return (
            <div key={item.id} role="group" aria-label={item.title}>
              <div className={styles.exactItemHeader}>
                <Icon size={14} />
                <span>{item.title}</span>
                <span className={styles.groupCount}>{item.matchCount}</span>
              </div>
              {item.lines.map((line) => {
                const entryIndex = index++;
                const focused = entryIndex === selected;
                return (
                  <div
                    key={line.lineNumber}
                    role="option"
                    data-page-preview-item={item.id}
                    aria-selected={focused}
                    className={`${styles.lineHit} ${focused ? styles.resultItemSelected : ''}`}
                    onClick={() => openEntry({ item, line })}
                    onMouseEnter={() => setSelectedIndex(entryIndex)}
                  >
                    <span className={styles.lineNumber}>{line.lineNumber}</span>
                    <span className={styles.lineText}>
                      {lineSegments(line.text, line.positions).map((segment, i) =>
                        segment.highlight ? <mark key={i}>{segment.text}</mark> : <span key={i}>{segment.text}</span>
                      )}
                    </span>
                  </div>
                );
              })}
            </div>
          );
        })}
        {exact.result.truncated && <div className={styles.truncatedHint}>结果较多，只列出前 100 个条目</div>}
      </div>
    );
  };

  return (
    <div className={styles.overlay} onClick={onClose}>
      <div className={styles.searchPanel} onClick={(e) => e.stopPropagation()}>
        <div className={styles.searchHeader}>
          <div className={styles.searchInputWrapper}>
            <Search className={styles.searchIcon} size={18} />
            <input
              ref={inputRef}
              type="text"
              className={styles.searchInput}
              placeholder={vaultMode ? '查询文本、标签或属性' : exactMode ? '在条目正文中精确查找...' : '搜索写作文档与知识库...'}
              aria-label="搜索"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onCompositionStart={() => {
                composingRef.current = true;
                setComposing(true);
              }}
              onCompositionEnd={(e) => {
                composingRef.current = false;
                setQuery(e.currentTarget.value);
                setComposing(false);
              }}
              onKeyDown={handleKeyDown}
            />
            {query && (
              <button type="button" className={styles.clearBtn} aria-label="清空" onClick={() => setQuery('')}>
                <X size={14} />
              </button>
            )}
            {vaultMode && text && onBookmarkQuery && <button type="button" className={styles.filterBtn}
              aria-label="收藏本次知识库查询" onClick={() => onBookmarkQuery(text, display)}><BookmarkPlus size={16} /></button>}
            {!vaultMode && <button
              type="button"
              className={`${styles.filterBtn} ${showFilters || typeFilter.length > 0 ? styles.filterBtnActive : ''}`}
              onClick={() => setShowFilters(!showFilters)}
              title="按类型筛选"
            >
              <Filter size={16} />
            </button>}
          </div>

          <div className={styles.modeBar}>
            <div className={styles.modeTabs} role="tablist" aria-label="搜索模式">
              {SEARCH_MODES.map(({ value, title }) => (
                <button
                  key={value}
                  type="button"
                  role="tab"
                  aria-selected={mode === value}
                  className={`${styles.modeTab} ${mode === value ? styles.modeTabActive : ''}`}
                  onClick={() => {
                    setMode(value);
                    inputRef.current?.focus();
                  }}
                >
                  {title}
                </button>
              ))}
            </div>
            {exactMode &&
              EXACT_OPTIONS.map((option) => (
                <button
                  key={option.key}
                  type="button"
                  title={option.title}
                  aria-label={option.title}
                  aria-pressed={exactOptions[option.key]}
                  className={`${styles.optionToggle} ${exactOptions[option.key] ? styles.optionToggleActive : ''}`}
                  onClick={() => {
                    toggleExactOption(option.key);
                    inputRef.current?.focus();
                  }}
                >
                  {option.label}
                </button>
              ))}
          </div>

          {vaultMode && <><VaultQueryHelp />
            {text && <BookmarkSearchControls className={styles.queryHelp} display={display} update={(next) => { setDisplay(next); setSelectedIndex(0); }} />}
          </>}
          <div className={styles.keyboardHints}>
            <span className={styles.hint}>
              <ArrowUp size={12} />
              <ArrowDown size={12} />
              导航
            </span>
            <span className={styles.hint}>
              <kbd>↵</kbd> 打开
            </span>
            <span className={styles.hint}>
              <kbd>esc</kbd> 关闭
            </span>
          </div>
        </div>

        {!vaultMode && showFilters && (
          <div className={styles.searchFilters}>
            <div className={styles.filterSection}>
              <label className={styles.filterLabel}>类型</label>
              <div className={styles.filterChips}>
                {ITEM_TYPES.map((type) => {
                  const Icon = ITEM_TYPE_ICONS[type];
                  return (
                    <button
                      key={type}
                      type="button"
                      className={`${styles.filterChip} ${typeFilter.includes(type) ? styles.filterChipActive : ''}`}
                      onClick={() => toggleTypeFilter(type)}
                    >
                      <Icon size={14} />
                      <span>{ITEM_TYPE_LABELS[type]}</span>
                    </button>
                  );
                })}
              </div>
            </div>

            {typeFilter.length > 0 && (
              <div className={styles.filterActions}>
                <button type="button" className={styles.clearFiltersBtn} onClick={() => setTypeFilter([])}>
                  清除筛选
                </button>
              </div>
            )}
          </div>
        )}

        {vaultMode && vault?.progress && (vault.progress.completed < vault.progress.total
          || vault.progress.unreadable > 0 || !vault.progress.persistent) && (
          <div className={styles.queryStatus} role="status">
            <span>已索引 {vault.progress.completed} / {vault.progress.total}</span>
            {vault.progress.unreadable > 0 && <span>{vault.progress.unreadable} 个文件无法读取</span>}
            {!vault.progress.persistent && <span>索引暂未持久化</span>}
          </div>
        )}

        <div className={styles.searchResults} ref={resultsRef}>
          {renderResults()}
        </div>

      </div>
    </div>
  );
};

export default SearchPanel;
