import React from 'react';
import { MergeCellsOutlined } from '@ant-design/icons';
import BatchMergeRequestsPanel from './BatchMergeRequestsPanel';
import TaskStatusLight from './TaskStatusLight';
import './BatchMergeRequestsView.css';

/**
 * 合并请求批量通过（画布视图）。
 *
 * 与旧的弹窗版本相比：
 * - 直接占据中间画布，不再遮挡项目内容；
 * - 组件一旦挂载就保持存活，切换到其它项目/功能时任务继续在后台执行，
 *   左侧功能区的状态灯同步显示执行中 / 完成 / 异常。
 */
const BatchMergeRequestsView = ({ settings, onStatusChange, status }) => {
  return (
    <div className="batch-mr-view">
      <div className="batch-mr-view-header">
        <div className="batch-mr-view-heading">
          <span className="batch-mr-view-icon">
            <MergeCellsOutlined />
          </span>
          <div>
            <h2 className="batch-mr-view-title">合并请求批量通过</h2>
            <p className="batch-mr-view-desc">
              粘贴包含 GitLab 合并请求地址的文本，自动检查状态并依次合并。执行过程中可以切换到其它项目，任务会在后台继续运行。
            </p>
          </div>
        </div>
        <TaskStatusLight
          status={status?.state}
          detail={status?.message}
          showLabel
          className="batch-mr-view-status"
        />
      </div>
      <div className="batch-mr-view-body">
        <BatchMergeRequestsPanel
          settings={settings}
          onStatusChange={onStatusChange}
        />
      </div>
    </div>
  );
};

export default BatchMergeRequestsView;
