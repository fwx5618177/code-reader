// ================================
// 条目流的空状态：加载骨架、首次使用引导、范围为空、筛选无结果、加载错误
// ================================

import React, { useState } from 'react';
import { AlertCircle, ArrowRight, BookOpen, FileUp, FilterX, FolderOpen, PenLine, Plus, RefreshCw } from 'lucide-react';
import { ipcErrorMessage } from '../../lib/utils/ipc-error';
import { workspaceService } from '../../services/workspaceService';
import styles from './ItemStream.module.scss';

const SKELETON_ROWS = 6;

export const StreamSkeleton: React.FC = () => (
  <div className={styles.skeleton} aria-busy="true" aria-label="正在加载条目">
    {Array.from({ length: SKELETON_ROWS }, (_, index) => (
      <div key={index} className={styles.skeletonRow}>
        <span />
        <span />
      </div>
    ))}
  </div>
);

export const Onboarding: React.FC<{
  onQuickCapture: () => void;
  onImportFiles: () => void;
  onOpenGuide: () => void;
}> = ({ onQuickCapture, onImportFiles, onOpenGuide }) => {
  const [openingFolder, setOpeningFolder] = useState(false);
  const [error, setError] = useState('');

  const openFolder = async () => {
    setError('');
    setOpeningFolder(true);
    try {
      await workspaceService.openFolder();
    } catch (failure) {
      setError(`打开文件夹失败：${ipcErrorMessage(failure)}`);
    } finally {
      setOpeningFolder(false);
    }
  };

  return (
    <div className={styles.onboarding}>
      <section className={styles.onboardingContent} aria-labelledby="empty-library-heading">
        <header>
          <h3 id="empty-library-heading">把笔记和资料放在一起</h3>
          <p>Code Reader 可以写笔记、整理课件和网页，也能在 PDF 上画重点并保存摘录。</p>
        </header>

        <div className={styles.onboardingActions}>
          <button type="button" className={styles.onboardingAction} data-primary="true" onClick={onQuickCapture}>
            <PenLine size={20} aria-hidden="true" />
            <span><strong>写第一篇笔记</strong><span>记下一个想法，保存后可到「写作」继续编辑。</span></span>
            <ArrowRight size={16} aria-hidden="true" />
          </button>
          <button type="button" className={styles.onboardingAction} onClick={onImportFiles}>
            <FileUp size={20} aria-hidden="true" />
            <span><strong>导入 PDF 或文件</strong><span>添加课件或资料，PDF 可在「阅读」里高亮和摘录。</span></span>
            <ArrowRight size={16} aria-hidden="true" />
          </button>
          <button type="button" className={styles.onboardingAction} onClick={() => void openFolder()} disabled={openingFolder}>
            <FolderOpen size={20} aria-hidden="true" />
            <span>
              <strong>{openingFolder ? '正在打开笔记文件夹…' : '打开已有笔记文件夹'}</strong>
              <span>选择 Markdown 笔记目录或 Obsidian 库，编辑直接写回原文件。</span>
            </span>
            <ArrowRight size={16} aria-hidden="true" />
          </button>
        </div>

        {error && <p className={styles.onboardingError} role="alert">{error}</p>}
        <button type="button" className={styles.secondaryButton} onClick={onOpenGuide}>
          <BookOpen size={14} aria-hidden="true" /> 查看使用指南
        </button>
      </section>
    </div>
  );
};

export const EmptyScope: React.FC<{ label: string; onQuickCapture: () => void }> = ({
  label,
  onQuickCapture,
}) => (
  <div className={styles.placeholder}>
    <h3 className={styles.placeholderTitle}>「{label}」中还没有条目</h3>
    <button type="button" className={styles.primaryButton} onClick={onQuickCapture}>
      <Plus size={14} />
      快速收集
    </button>
  </div>
);

export const NoMatches: React.FC<{ onClearFilters: () => void }> = ({ onClearFilters }) => (
  <div className={styles.placeholder}>
    <h3 className={styles.placeholderTitle}>没有匹配的条目</h3>
    <p className={styles.placeholderText}>换个关键词，或减少类型与标签筛选条件</p>
    <button type="button" className={styles.secondaryButton} onClick={onClearFilters}>
      <FilterX size={14} />
      清除筛选
    </button>
  </div>
);

export const LoadError: React.FC<{ message: string; onRetry: () => void }> = ({ message, onRetry }) => (
  <div className={styles.errorBanner} role="alert">
    <AlertCircle size={14} />
    <span>知识库加载失败：{message}</span>
    <button type="button" className={styles.secondaryButton} onClick={onRetry}>
      <RefreshCw size={12} />
      重试
    </button>
  </div>
);
