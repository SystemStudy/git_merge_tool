import React from 'react';
import {
  BranchesOutlined,
  LoadingOutlined,
  MergeCellsOutlined,
  SettingOutlined,
  FolderOpenOutlined,
} from '@ant-design/icons';
import TaskStatusLight from './TaskStatusLight';
import WorkspaceTree from './WorkspaceTree';
import './AppSidebar.css';

/** 批量合并请求在画布 / 状态表里的固定 key */
export const BATCH_MR_VIEW_KEY = '__batch_mr__';

/**
 * 左侧边栏：
 * 1. 品牌
 * 2. 选择项目目录（与原有选择目录行为一致）
 * 3. 额外功能区（当前仅「合并请求批量」，支持后台运行与状态灯）
 * 4. 工作区（文件夹树 + 最近项目）
 * 5. 应用设置
 */
const AppSidebar = ({
  activeView,
  recentProjects,
  projectsLoading,
  layout,
  onLayoutChange,
  onReorderProjects,
  statuses,
  onSelectProject,
  onSelectBatchMr,
  onSelectDirectory,
  selectingDirectory,
  onOpenSettings,
  onRemoveProject,
}) => {
  const activeProjectPath = activeView?.kind === 'project' ? activeView.path : null;
  const batchActive = activeView?.kind === 'batch-mr';
  const batchStatus = statuses?.[BATCH_MR_VIEW_KEY];

  return (
    <aside className="app-sidebar">
      <div className="sidebar-brand">
        <span className="sidebar-logo">
          <BranchesOutlined />
        </span>
        <span className="sidebar-brand-text">
          <span className="sidebar-brand-name">Git合并辅助</span>
          <span className="sidebar-brand-sub">MERGE STUDIO</span>
        </span>
      </div>

      <button
        type="button"
        className="sidebar-primary-btn"
        onClick={onSelectDirectory}
        disabled={selectingDirectory}
      >
        {selectingDirectory ? <LoadingOutlined /> : <FolderOpenOutlined />}
        <span>选择项目目录</span>
      </button>

      <div className="sidebar-section">
        <button
          type="button"
          className={`sidebar-item ${batchActive ? 'is-active' : ''}`}
          onClick={onSelectBatchMr}
          title="合并请求批量通过"
        >
          <span className="sidebar-item-icon">
            <MergeCellsOutlined />
          </span>
          <span className="sidebar-item-label">合并请求批量</span>
          <TaskStatusLight
            status={batchStatus?.state}
            detail={batchStatus?.message}
          />
        </button>
      </div>

      <WorkspaceTree
        projects={recentProjects}
        layout={layout}
        onLayoutChange={onLayoutChange}
        onReorderProjects={onReorderProjects}
        statuses={statuses}
        activePath={activeProjectPath}
        onSelectProject={onSelectProject}
        onRemoveProject={onRemoveProject}
        loading={projectsLoading}
      />

      <div className="sidebar-footer">
        <button
          type="button"
          className={`sidebar-item ${activeView?.kind === 'settings' ? 'is-active' : ''}`}
          onClick={onOpenSettings}
        >
          <span className="sidebar-item-icon">
            <SettingOutlined />
          </span>
          <span className="sidebar-item-label">应用设置</span>
        </button>
      </div>
    </aside>
  );
};

export default AppSidebar;
