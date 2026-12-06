// ================================
// “从这里开始”卡片
// 第一次启动时显示一次（任意模式），之后从写作侧栏的 ?、菜单栏 帮助 → 从这里开始 打开。
// 讲清三种模式和第一次使用的步骤，细节交给完整的使用指南。
// ================================

import React, { useCallback, useEffect } from 'react';
import { BookOpen, Compass, Inbox, PenLine, BookOpenText, X } from 'lucide-react';
import styles from './WelcomeGuide.module.scss';

const STORAGE_KEY = 'welcomeGuideDismissed';

export interface WelcomeGuideProps {
  isOpen: boolean;
  onClose: () => void;
  /** 打开完整的使用指南 */
  onOpenGuide: () => void;
}

export function wasWelcomeGuideDismissed(): boolean {
  try {
    return localStorage.getItem(STORAGE_KEY) === 'true';
  } catch {
    return false;
  }
}

function dismissWelcomeGuide(): void {
  try {
    localStorage.setItem(STORAGE_KEY, 'true');
  } catch {
    console.warn('[WelcomeGuide] 无法记住已关闭');
  }
}

const MODES = [
  {
    icon: <Inbox size={18} />,
    name: '知识库',
    text: '收集笔记、课件和网页，再用文件夹、标签或搜索找回它们。',
  },
  {
    icon: <PenLine size={18} />,
    name: '写作',
    text: '编辑 Markdown 笔记和 LaTeX 文稿。输入 [[ 可以链接另一篇笔记。',
  },
  { icon: <BookOpenText size={18} />, name: '阅读', text: '打开网页、PDF 和 EPUB。选中文字可高亮或保存为摘录。' },
];

const FIRST_STEPS: React.ReactNode[] = [
  <>
    点左侧的 <strong>快速笔记</strong>，写几句话，再点保存。
  </>,
  <>
    有课件要读时，在快速输入中选 <strong>文件</strong>，添加后在「阅读」里打开 PDF。
  </>,
  <>
    已有 Markdown 笔记时，从左上角的知识库菜单选 <strong>打开文件夹知识库</strong>。
  </>,
  <>
    资料多了以后，用顶部搜索框找笔记、文件和正文。
  </>,
];

const WelcomeGuide: React.FC<WelcomeGuideProps> = ({ isOpen, onClose, onOpenGuide }) => {
  const handleClose = useCallback(() => {
    dismissWelcomeGuide();
    onClose();
  }, [onClose]);

  const handleOpenGuide = useCallback(() => {
    handleClose();
    onOpenGuide();
  }, [handleClose, onOpenGuide]);

  useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') handleClose();
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, handleClose]);

  if (!isOpen) return null;

  return (
    <div className={styles.welcomeGuideOverlay} onClick={handleClose}>
      <div
        className={styles.welcomeGuideModal}
        role="dialog"
        aria-modal="true"
        aria-label="从这里开始"
        onClick={(event) => event.stopPropagation()}
      >
        <div className={styles.welcomeGuideHeader}>
          <div className={styles.headerTitle}>
            <Compass size={20} />
            <h2>从这里开始</h2>
          </div>
          <button className={styles.closeButton} onClick={handleClose} title="关闭 (Esc)" aria-label="关闭">
            <X size={18} />
          </button>
        </div>

        <div className={styles.welcomeGuideContent}>
          <p className={styles.intro}>Code Reader 是一个本地优先的笔记与资料工具。用顶部的三个标签切换工作区。</p>

          <section className={styles.guideSection}>
            <ul className={styles.modeList}>
              {MODES.map((mode) => (
                <li key={mode.name} className={styles.modeItem}>
                  <span className={styles.modeIcon}>{mode.icon}</span>
                  <div>
                    <div className={styles.modeName}>{mode.name}</div>
                    <p className={styles.guideSectionText}>{mode.text}</p>
                  </div>
                </li>
              ))}
            </ul>
          </section>

          <section className={styles.guideSection}>
            <h3 className={styles.guideSectionTitle}>第一次怎么用</h3>
            <ol className={styles.stepList}>
              {FIRST_STEPS.map((step, index) => (
                <li key={index}>{step}</li>
              ))}
            </ol>
          </section>
        </div>

        <div className={styles.welcomeGuideFooter}>
          <button className={styles.secondaryButton} onClick={handleOpenGuide}>
            <BookOpen size={14} />
            打开完整使用指南
          </button>
          <button className={styles.startButton} onClick={handleClose}>
            开始使用
          </button>
        </div>
      </div>
    </div>
  );
};

export default WelcomeGuide;
