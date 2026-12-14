/**
 * 操作面板组件 - 从 MainWorkspace.js 中抽取
 * 包含合并类型选择、目标分支配置、操作按钮组
 */
import React from 'react';
import {
  Card,
  Button,
  Radio,
  Checkbox,
  Select,
} from 'antd';
import {
  WarningOutlined,
  SearchOutlined,
  TagOutlined,
  ReloadOutlined,
} from '@ant-design/icons';
import { MERGE_TYPES } from './CommitList';
import {
  getTargetBranches,
  getActionButtons,
} from '../utils/workspaceHelpers';

const OperationPanel = ({
  mergeType,
  setMergeType,
  selectedTargetBranches,
  setSelectedTargetBranches,
  // 指定分支合并：目标仓库（默认 origin）+ 只来自该仓库的多选目标分支
  targetRemote,
  remotes,
  remotesLoading,
  remoteBranches,
  remoteBranchesLoading,
  remoteBranchesSource,
  remoteBranchesError,
  onTargetRemoteChange,
  onRequireCustomTargets,
  onRefreshCustomTargets,
  settings,
  loading,
  // 任务互斥标记：遴选推送 / 创建合并分支 / 三种检测中任一进行中即为 true
  // （由 MainWorkspace 的 isTaskRunning 传入；未传时按本组件可见状态兜底）
  operationBusy,
  handleCherryPickAndPush,
  handleCreateMergeBranch,
  handleCreateMergeBranchAppendVersion,
  handleDetectConflicts,
  handleDetectChanges,
  handleDetectVersion,
  conflictDetecting,
  changeDetecting,
  versionDetecting,
  selectedCommitsCount,
  isDetectConflictDisabled,
  handleCrossRepoPlaceholder,
}) => {
  const detectBusy = Boolean(conflictDetecting || changeDetecting || versionDetecting);
  // 任务互斥：外部传入的 operationBusy 优先（含遴选/创建合并分支的 loading），
  // 未传入时用本组件可见的状态兜底，保证任何一个任务进行中都不重复触发其它任务
  const operationLocked = operationBusy !== undefined
    ? Boolean(operationBusy)
    : Boolean(loading || detectBusy);
  // 批量操作按钮由 workspaceHelpers.getActionButtons 生成（该文件不改）：
  // loading 时按钮自身已显示 loading 并阻止点击，这里只需在检测进行中额外禁用
  const batchButtonsLocked = operationLocked && !loading;
  const actionButtons = getActionButtons({
    mergeType,
    loading,
    handleCherryPickAndPush,
    handleCreateMergeBranch,
    handleCreateMergeBranchAppendVersion,
    handleCrossRepoPlaceholder,
  });

  // 目标仓库候选项：默认 origin，其它远程仓库按名称排列（主进程已排好序）
  const remoteOptions = (remotes || []).map((remote) => ({
    value: remote.name,
    label: remote.name,
    // 鼠标悬浮时显示远程地址，便于区分同名/不熟悉的仓库
    title: remote.url || remote.name,
  }));

  const customBranchPlaceholder = !targetRemote
    ? (remotesLoading ? '正在读取远程仓库…' : '请先选择目标仓库')
    : (remoteBranchesLoading ? '正在读取分支…' : '请选择目标分支');

  return (
    <div className="operations-panel">
      <Card title="合并操作" size="small">
        <div className="merge-type-section">
          <label className="section-label">合并类型:</label>
          <Radio.Group 
            value={mergeType} 
            onChange={(e) => {
              setMergeType(e.target.value);
              setSelectedTargetBranches([]);
              if (e.target.value === 'custom') {
                // 指定分支合并：加载目标仓库与所选仓库的分支列表
                onRequireCustomTargets?.();
              }
            }}
            className="merge-type-radio-group"
          >
            {MERGE_TYPES.filter(type => !type.hidden).map(type => (
              <Radio.Button key={type.value} value={type.value}>
                {type.label}
              </Radio.Button>
            ))}
          </Radio.Group>
        </div>

        {mergeType !== 'crossRepo' && (
          <div className="target-branches-section">
            {mergeType === 'custom' ? (
              <div className="custom-target-section">
                <div className="target-select-row">
                  <label className="section-label">目标仓库:</label>
                  <Select
                    className="target-remote-select"
                    value={targetRemote || undefined}
                    placeholder={remotesLoading ? '正在读取远程仓库…' : '请选择目标仓库'}
                    loading={remotesLoading}
                    options={remoteOptions}
                    onChange={onTargetRemoteChange}
                    showSearch
                    optionFilterProp="label"
                    notFoundContent={remotesLoading ? '正在读取远程仓库…' : '当前项目未配置远程仓库'}
                  />
                  <Button
                    size="small"
                    icon={<ReloadOutlined />}
                    onClick={onRefreshCustomTargets}
                    loading={remoteBranchesLoading}
                    disabled={!targetRemote}
                    title="重新读取远程仓库与分支列表"
                  >
                    刷新
                  </Button>
                </div>
                <div className="target-select-row">
                  <label className="section-label">目标分支:</label>
                  <Select
                    className="target-branch-select"
                    mode="multiple"
                    allowClear
                    value={selectedTargetBranches}
                    placeholder={customBranchPlaceholder}
                    loading={remoteBranchesLoading}
                    options={(remoteBranches || []).map((branch) => ({ label: branch, value: branch }))}
                    onChange={setSelectedTargetBranches}
                    disabled={!targetRemote}
                    showSearch
                    optionFilterProp="label"
                    maxTagCount="responsive"
                    onOpenChange={(open) => {
                      // 分支列表还没读到时（例如首次读取失败）在下拉时补一次
                      if (open && !remoteBranchesLoading && (remoteBranches || []).length === 0) {
                        onRequireCustomTargets?.();
                      }
                    }}
                    notFoundContent={remoteBranchesLoading ? '正在读取分支…' : '所选仓库暂无分支'}
                  />
                </div>
                {remoteBranchesSource === 'local' && (
                  <div className="target-select-hint">
                    实时查询远程仓库失败，已使用本地缓存的远程分支列表，可能不是最新
                  </div>
                )}
                {remoteBranchesError && (
                  <div className="target-select-hint is-error">{remoteBranchesError}</div>
                )}
              </div>
            ) : (
              <>
                <label className="section-label">目标分支:</label>
                <Checkbox.Group
                  className="branches-checkbox-group"
                  options={getTargetBranches(mergeType, settings).map(b => ({ label: b, value: b }))}
                  value={selectedTargetBranches}
                  onChange={setSelectedTargetBranches}
                />
              </>
            )}
          </div>
        )}

        <div className="action-buttons">
          {actionButtons.map((button) => (
            button && batchButtonsLocked ? React.cloneElement(button, { disabled: true }) : button
          ))}
          {mergeType !== 'crossRepo' && (
            <>
              <Button
                type="default"
                icon={<WarningOutlined />}
                onClick={handleDetectConflicts}
                loading={conflictDetecting}
                disabled={isDetectConflictDisabled || operationLocked}
                style={{ marginLeft: 8 }}
              >
                检测冲突
              </Button>
              <Button
                type="default"
                icon={<SearchOutlined />}
                onClick={handleDetectChanges}
                loading={changeDetecting}
                disabled={selectedCommitsCount === 0 || selectedTargetBranches.length === 0 || operationLocked}
                style={{ marginLeft: 8 }}
              >
                检测变更
              </Button>
              {mergeType === 'release' && (
                <Button
                  type="default"
                  icon={<TagOutlined />}
                  onClick={handleDetectVersion}
                  loading={versionDetecting}
                  disabled={selectedCommitsCount !== 1 || selectedTargetBranches.length === 0 || operationLocked}
                  style={{ marginLeft: 8 }}
                >
                  检测版本
                </Button>
              )}
            </>
          )}
        </div>
      </Card>
    </div>
  );
};

export default OperationPanel;
