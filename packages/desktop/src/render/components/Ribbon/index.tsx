// ================================
// Ribbon Component
// Compact icon-based left sidebar with navigation and quick actions
// Mode switching is handled by TitleBar
// ================================

import React, { useSyncExternalStore } from 'react';
import {
  Files,
  Tag,
  Settings,
  PlusCircle,
  Mic,
  Calendar,
  Network,
  Search,
  Clock,
  List,
  Bookmark,
  BookMarked,
  Link2,
  Puzzle,
  BookOpen,
  PanelsTopLeft,
  FileSearch,
} from 'lucide-react';
import { AppMode, MODE_SIDEBAR_PANELS, SidebarPanel } from '../../types/app-modes';
import { pluginService } from '../../services/pluginService';
import { useShortcutLabels } from '../../hooks/useShortcutLabels';
import Tooltip from '../Tooltip';
import styles from './Ribbon.module.scss';

// ================================
// 类型定义
// ================================

interface RibbonProps {
  activePanel: SidebarPanel | null;
  onPanelChange: (panel: SidebarPanel) => void;
  onQuickNote?: () => void;
  onStartRecording?: () => void;
  currentMode?: AppMode;
  onOpenSettings?: () => void;
  onOpenGuide?: () => void;
  onOpenSearch?: () => void;
  onOpenBookmarks?: () => void;
  onOpenWorkspaceLayouts?: () => void;
  onOpenQuickSwitcher?: () => void;
  quickSwitcherAvailable?: boolean;
}

interface RibbonButtonProps {
  icon: React.ReactNode;
  label: string;
  shortcut?: string;
  isActive?: boolean;
  onClick: () => void;
  badge?: string | number;
  disabled?: boolean;
  className?: string;
}

// ================================
// RibbonButton 组件（带 Tooltip）
// ================================

const RibbonButton: React.FC<RibbonButtonProps> = ({
  icon,
  label,
  shortcut,
  isActive,
  onClick,
  badge,
  disabled,
  className = '',
}) => {
  const buttonClasses = [
    styles.button,
    isActive ? styles.active : '',
    disabled ? styles.disabled : '',
    className,
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <Tooltip content={label} shortcut={shortcut} position="right" delay={300}>
      <button className={buttonClasses} onClick={onClick} disabled={disabled} aria-label={label}>
        {icon}
        {badge !== undefined && <span className={styles.badge}>{badge}</span>}
      </button>
    </Tooltip>
  );
};

// ================================
// 导航按钮图标（面板列表与文案见 MODE_SIDEBAR_PANELS）
// ================================

const PANEL_ICONS: Record<SidebarPanel, React.ReactNode> = {
  chapters: <BookMarked size={20} />,
  bookmarks: <Bookmark size={20} />,
  files: <Files size={20} />,
  search: <Search size={20} />,
  recent: <Clock size={20} />,
  tags: <Tag size={20} />,
  recordings: <Mic size={20} />,
  graph: <Network size={20} />,
  calendar: <Calendar size={20} />,
  outline: <List size={20} />,
  references: <Link2 size={20} />,
  plugins: <Puzzle size={20} />,
};

const hasPluginViews = () => pluginService.getSnapshot().contributions.views.length > 0;

// ================================
// Ribbon 组件
// ================================

const Ribbon: React.FC<RibbonProps> = ({
  activePanel,
  onPanelChange,
  onQuickNote,
  onStartRecording,
  currentMode = 'knowledge',
  onOpenSettings,
  onOpenGuide,
  onOpenBookmarks,
  onOpenWorkspaceLayouts,
  onOpenQuickSwitcher,
  quickSwitcherAvailable,
}) => {
  const showPluginViews = useSyncExternalStore(pluginService.subscribe, hasPluginViews);
  const shortcuts = useShortcutLabels();
  // 「插件视图」只在有插件贡献视图时显示
  const navigationButtons = MODE_SIDEBAR_PANELS[currentMode].filter(
    (button) => button.id !== 'plugins' || showPluginViews
  );

  return (
    <div className={styles.ribbon}>
      {/* 顶部区域 - 快捷操作和导航 */}
      <div className={styles.top}>
        {/* 快捷操作 */}
        <div className={styles.section}>
          <RibbonButton
            icon={<PlusCircle size={20} />}
            label="快速笔记"
            shortcut={shortcuts.quickNote}
            onClick={onQuickNote || (() => {})}
          />
          {onOpenBookmarks && <RibbonButton icon={<Bookmark size={20} />} label="知识库书签" onClick={onOpenBookmarks} />}
          {onOpenWorkspaceLayouts && <RibbonButton icon={<PanelsTopLeft size={20} />} label="工作区布局" onClick={onOpenWorkspaceLayouts} />}
          {onOpenQuickSwitcher && <RibbonButton icon={<FileSearch size={20} />} label="快速切换笔记"
            shortcut={shortcuts.quickSwitcher} disabled={!quickSwitcherAvailable} onClick={onOpenQuickSwitcher} />}
          {currentMode === 'knowledge' && (
            <RibbonButton
              icon={<Mic size={20} />}
              label="快速录音"
              shortcut={shortcuts.quickRecording}
              onClick={onStartRecording || (() => {})}
            />
          )}
        </div>

        <div className={styles.divider} />

        {/* 导航 */}
        <div className={styles.section}>
          {navigationButtons.map((button) => (
            <RibbonButton
              key={button.id}
              icon={PANEL_ICONS[button.id]}
              label={button.label}
              isActive={activePanel === button.id}
              onClick={() => onPanelChange(button.id)}
            />
          ))}
        </div>
      </div>

      {/* 底部区域 - 使用指南与设置 */}
      <div className={styles.bottom}>
        <RibbonButton
          icon={<BookOpen size={20} />}
          label="使用指南"
          shortcut="F1"
          onClick={() => onOpenGuide?.()}
        />
        <RibbonButton
          icon={<Settings size={20} />}
          label="设置"
          shortcut={shortcuts.settings}
          onClick={() => onOpenSettings?.()}
        />
      </div>
    </div>
  );
};

export default Ribbon;
