// ================================
// TitleBar 组件
// 标题栏，包含知识库选择器、模式标签、专注模式按钮和窗口控制
// ================================

import React, { useEffect, useState } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  Minus,
  Square,
  X,
  Copy,
  Search,
  BookOpen,
  Brain,
  PenTool,
  Focus,
} from 'lucide-react';
import { AppMode, APP_MODE_CONFIGS } from '../../types/app-modes';
import Tooltip from '../Tooltip';
import WorkspaceSelector from '../WorkspaceSelector';
import { useShortcutLabels } from '../../hooks/useShortcutLabels';
import type { NavigationControls } from '../../hooks/useNavigationHistory';
import styles from './TitleBar.module.scss';

// ================================
// 类型定义
// ================================

interface TitleBarProps {
  /** 窗口标题 */
  title?: string;
  /** 副标题（如文件夹名） */
  subtitle?: string;
  /** 打开搜索的回调 */
  onOpenSearch?: () => void;
  /** 当前应用模式 */
  currentMode?: AppMode;
  /** 模式变更时的回调 */
  onModeChange?: (mode: AppMode) => void;
  /** 进入专注模式的回调 */
  onEnterFocusMode?: () => void;
  /** 是否处于专注模式 */
  isInFocusMode?: boolean;
  navigation?: NavigationControls;
}

// ================================
// 模式标签配置
// ================================

interface ModeTabConfig {
  mode: AppMode;
  label: string;
  icon: React.ReactNode;
}

const MODE_TABS: ModeTabConfig[] = [
  {
    mode: 'knowledge',
    label: '知识库',
    icon: <Brain size={14} />,
  },
  {
    mode: 'writing',
    label: '写作',
    icon: <PenTool size={14} />,
  },
  {
    mode: 'reading',
    label: '阅读',
    icon: <BookOpen size={14} />,
  },
];

// ================================
// TitleBar 组件
// ================================

const TitleBar: React.FC<TitleBarProps> = ({
  title = 'Code Reader',
  subtitle,
  onOpenSearch,
  currentMode = 'knowledge',
  onModeChange,
  onEnterFocusMode,
  isInFocusMode = false,
  navigation,
}) => {
  const shortcuts = useShortcutLabels();
  const [isMaximized, setIsMaximized] = useState(false);
  const [isFocused, setIsFocused] = useState(true);
  const platform = window.electron?.platform || 'darwin';
  const isMac = platform === 'darwin';

  // 检查窗口是否最大化
  useEffect(() => {
    const checkMaximized = async () => {
      try {
        const maximized = await window.electron?.window?.isMaximized();
        setIsMaximized(maximized || false);
      } catch (e) {
        console.error('检查最大化状态失败:', e);
      }
    };

    checkMaximized();

    // 监听窗口焦点/失焦
    const handleFocus = () => setIsFocused(true);
    const handleBlur = () => setIsFocused(false);

    window.addEventListener('focus', handleFocus);
    window.addEventListener('blur', handleBlur);

    return () => {
      window.removeEventListener('focus', handleFocus);
      window.removeEventListener('blur', handleBlur);
    };
  }, []);

  // 窗口控制
  const handleMinimize = () => {
    window.electron?.window?.minimize();
  };

  const handleMaximize = async () => {
    await window.electron?.window?.maximize();
    const maximized = await window.electron?.window?.isMaximized();
    setIsMaximized(maximized || false);
  };

  const handleClose = () => {
    window.electron?.window?.close();
  };

  // 处理模式标签点击
  const handleModeClick = (mode: AppMode) => {
    onModeChange?.(mode);
  };

  // 构建标题栏类名
  const titlebarClasses = [
    styles.titlebar,
    isFocused ? styles.focused : styles.blurred,
    isMac ? styles.mac : styles.windows,
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <header className={titlebarClasses}>
      {/* macOS 红绿灯占位区域 */}
      {isMac && <div className={styles.trafficLights} />}

      {/* 左侧区域 - 知识库选择与搜索 */}
      <div className={styles.left}>
        <WorkspaceSelector />
        {navigation && <div className={styles.navigation} role="group" aria-label="导航历史">
          <button type="button" className={styles.navButton} aria-label="导航后退" disabled={!navigation.back}
            title={navigation.back ? `后退到 ${navigation.back}` : '导航后退'} onClick={() => navigation.go(-1)}><ArrowLeft /></button>
          <button type="button" className={styles.navButton} aria-label="导航前进" disabled={!navigation.forward}
            title={navigation.forward ? `前进到 ${navigation.forward}` : '导航前进'} onClick={() => navigation.go(1)}><ArrowRight /></button>
        </div>}
        {onOpenSearch && (
          <Tooltip content="搜索" shortcut={shortcuts.search} position="bottom">
            <button className={`${styles.button} ${styles.searchBtn}`} onClick={onOpenSearch}>
              <Search size={14} />
            </button>
          </Tooltip>
        )}
      </div>

      {/* 中间区域 - 模式标签（可拖拽区域） */}
      <div className={`${styles.center} app-drag`}>
        {onModeChange ? (
          <div className={`${styles.tabs} app-no-drag`}>
            {MODE_TABS.map((tab) => (
              <Tooltip
                key={tab.mode}
                content={APP_MODE_CONFIGS[tab.mode].nameCN}
                shortcut={shortcuts[tab.mode]}
                position="bottom"
                delay={400}
              >
                <button
                  className={`${styles.tab} ${currentMode === tab.mode ? styles.active : ''}`}
                  onClick={() => handleModeClick(tab.mode)}
                >
                  <span className={styles.tabIcon}>{tab.icon}</span>
                  <span className={styles.tabLabel}>{tab.label}</span>
                </button>
              </Tooltip>
            ))}
          </div>
        ) : (
          <div className={styles.titleGroup}>
            <span className={styles.title}>{title}</span>
            {subtitle && (
              <>
                <span className={styles.separator}>—</span>
                <span className={styles.subtitle}>{subtitle}</span>
              </>
            )}
          </div>
        )}
      </div>

      {/* 右侧区域 - 专注模式、副标题和窗口控制 */}
      <div className={styles.right}>
        {/* 专注模式按钮 */}
        {onEnterFocusMode && currentMode === 'writing' && !isInFocusMode && (
          <Tooltip content="专注模式" shortcut={shortcuts.focus} position="bottom">
            <button
              className={`${styles.button} ${styles.focusBtn}`}
              onClick={onEnterFocusMode}
              aria-label="进入专注模式"
            >
              <Focus size={14} />
            </button>
          </Tooltip>
        )}

        {/* 副标题徽章 */}
        {subtitle && <span className={styles.subtitleBadge}>{subtitle}</span>}

        {/* Windows 窗口控制按钮 */}
        {!isMac && (
          <div className={styles.windowControls}>
            <button className={styles.windowControl} onClick={handleMinimize} title="最小化">
              <Minus size={12} />
            </button>
            <button
              className={styles.windowControl}
              onClick={handleMaximize}
              title={isMaximized ? '还原' : '最大化'}
            >
              {isMaximized ? <Copy size={10} /> : <Square size={10} />}
            </button>
            <button
              className={`${styles.windowControl} ${styles.close}`}
              onClick={handleClose}
              title="关闭"
            >
              <X size={12} />
            </button>
          </div>
        )}
      </div>
    </header>
  );
};

export default TitleBar;
