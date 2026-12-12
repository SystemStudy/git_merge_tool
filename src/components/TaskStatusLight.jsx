import React from 'react';
import { Tooltip } from 'antd';
import './TaskStatusLight.css';

/** 任务状态文案与颜色（左侧工作区与批量合并请求视图共用） */
export const TASK_STATUS_META = {
  running: { label: '执行中', color: '#faad14' },
  success: { label: '已完成', color: '#52c41a' },
  error: { label: '执行异常', color: '#ff4d4f' },
};

/**
 * 任务状态灯：黄色闪烁=执行中，绿色=完成，红色=异常。
 * 没有状态时不渲染任何节点。
 */
const TaskStatusLight = ({ status, detail, showLabel = false, className = '' }) => {
  const meta = TASK_STATUS_META[status];
  if (!meta) return null;

  const tooltip = detail ? `${meta.label}：${detail}` : meta.label;

  return (
    <Tooltip title={tooltip} mouseEnterDelay={0.3}>
      <span className={`task-status ${className}`.trim()}>
        <span className={`task-status-dot task-status-dot-${status}`} />
        {showLabel && <span className="task-status-label">{meta.label}</span>}
      </span>
    </Tooltip>
  );
};

export default TaskStatusLight;
