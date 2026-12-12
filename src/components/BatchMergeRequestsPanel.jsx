import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Button, Input, List, Tag, Typography } from 'antd';
import { message } from '../utils/feedback';

import { MergeCellsOutlined } from '@ant-design/icons';
import {
  getMergeableState,
  isRetryableMergeError,
  parseMergeRequestUrls,
} from '../utils/mergeRequestBatch';
import './BatchMergeRequestsPanel.css';

const { Text } = Typography;

// 渐进式等待：1s -> 3s -> 5s -> 10s -> 30s；最后一次 30 秒后仍不可合并即判定失败
const WAIT_STEPS_MS = [1000, 3000, 5000, 10000, 30000];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const formatSeconds = (ms) => `${Math.round(ms / 1000)} 秒`;

const describeTarget = (target) => (target ? `${target.projectPath} !${target.iid}` : '');

/** 合并请求批量通过：粘贴合并信息 -> 识别其中的合并请求地址 -> 逐个同意合并 */
const BatchMergeRequestsPanel = ({ settings, onStatusChange }) => {
  const [text, setText] = useState('');
  const [running, setRunning] = useState(false);
  const [progress, setProgress] = useState(null);
  const [results, setResults] = useState([]);
  const mountedRef = useRef(true);

  // StrictMode 下 effect 会先挂载->卸载->再挂载，这里在 setup 时重置标记，
  // 否则第二次挂载后 mountedRef 仍是 false，进度与结果都不会更新
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const safeSet = (setter, value) => {
    if (mountedRef.current) setter(value);
  };

  // 通知外层任务状态（左侧工作区/功能区的状态灯）：running / success / error
  const reportStatus = (state, detail) => {
    if (mountedRef.current && onStatusChange) onStatusChange(state, detail);
  };

  // 处理单个合并请求：检查状态 -> 可合并则合并；仍在检查中则按渐进间隔重试
  const approveOne = useCallback(async (target, token, onProgress) => {
    let lastError = '合并请求仍不可合并';
    const serverUrl = target.origin;

    for (let attempt = 0; attempt <= WAIT_STEPS_MS.length; attempt += 1) {
      if (attempt > 0) {
        const waitMs = WAIT_STEPS_MS[attempt - 1];
        onProgress({ phase: 'wait', attempt, waitMs, target });
        await sleep(waitMs);
      } else {
        onProgress({ phase: 'check', attempt, target });
      }

      let detail;
      try {
        detail = await window.electronAPI.gitlab.getMergeRequest(serverUrl, token, target.projectPath, target.iid);
      } catch (error) {
        lastError = error.message || '获取合并请求失败';
        continue;
      }
      if (!detail || !detail.success) {
        return { target, ok: false, message: detail?.error || '获取合并请求失败' };
      }

      const state = getMergeableState(detail.mergeRequest);
      if (state.status === 'checking') {
        lastError = '合并请求仍在检查中';
        continue;
      }
      if (state.status === 'blocked') {
        return { target, ok: false, message: state.reason || '合并请求当前不可合并' };
      }

      onProgress({ phase: 'merge', attempt, target });
      let merged;
      try {
        merged = await window.electronAPI.gitlab.mergeMergeRequest(serverUrl, token, target.projectPath, target.iid);
      } catch (error) {
        lastError = error.message || '合并请求失败';
        continue;
      }
      if (merged && merged.success) {
        return { target, ok: true, message: '合并成功' };
      }
      lastError = merged?.error || '合并失败';
      // 405 等“暂不可合并”继续等待，其余错误直接失败
      if (isRetryableMergeError(merged)) continue;
      return { target, ok: false, message: lastError };
    }

    return { target, ok: false, message: `等待超时：${lastError}` };
  }, []);

  const handleApprove = async () => {
    const token = (settings?.gitlabAccessToken || '').trim();
    if (!token) {
      message.warning('请先在「应用设置」中配置 GitLab 访问令牌');
      return;
    }
    if (!window.electronAPI?.gitlab?.getMergeRequest) {
      message.error('当前环境不支持 GitLab 操作');
      return;
    }

    const targets = parseMergeRequestUrls(text);
    if (targets.length === 0) {
      message.warning('未识别到合并请求地址');
      return;
    }

    setRunning(true);
    setResults([]);
    reportStatus('running', `正在处理 ${targets.length} 个合并请求`);
    const finalResults = [];

    try {
      for (let index = 0; index < targets.length; index += 1) {
        safeSet(setProgress, { total: targets.length, index, target: targets[index], phase: 'check', attempt: 0 });
        const result = await approveOne(targets[index], token, (info) => {
          safeSet(setProgress, { total: targets.length, index, ...info });
        });
        finalResults.push(result);
        safeSet(setResults, [...finalResults]);
      }
    } catch (error) {
      safeSet(setRunning, false);
      safeSet(setProgress, null);
      reportStatus('error', error.message || '批量合并执行异常');
      message.error('批量合并执行异常: ' + (error.message || error));
      return;
    }

    safeSet(setRunning, false);
    safeSet(setProgress, null);

    const okCount = finalResults.filter((item) => item.ok).length;
    const failCount = finalResults.length - okCount;
    reportStatus(
      failCount === 0 ? 'success' : 'error',
      `成功 ${okCount} 个${failCount > 0 ? `，失败 ${failCount} 个` : ''}`
    );
    if (failCount === 0) {
      message.success(`已合并 ${okCount} 个合并请求`);
    } else {
      message.warning(`处理完成：成功 ${okCount} 个，失败 ${failCount} 个`);
    }
  };

  const renderProgress = () => {
    if (!progress) return null;
    const index = `（${progress.index + 1}/${progress.total}）`;
    let action = '正在检查';
    if (progress.phase === 'wait') action = `等待 ${formatSeconds(progress.waitMs)}后重试`;
    if (progress.phase === 'merge') action = '正在合并';
    return (
      <div className="batch-mr-progress">
        {action}
        {index}：{describeTarget(progress.target)}
        {progress.phase === 'wait' && progress.attempt > 0 ? `（第 ${progress.attempt} 次重试）` : ''}
      </div>
    );
  };

  return (
    <div className="batch-mr-panel">
      <Input.TextArea
        className="batch-mr-input"
        value={text}
        onChange={(event) => setText(event.target.value)}
        placeholder={
          '粘贴包含 GitLab 合并请求地址的合并信息，例如：\n' +
          'https://git.example.com/group/project/-/merge_requests/123'
        }
        autoSize={{ minRows: 5, maxRows: 10 }}
        disabled={running}
      />
      <Button
        type="primary"
        icon={<MergeCellsOutlined />}
        onClick={handleApprove}
        loading={running}
        disabled={running || !text.trim()}
        block
      >
        同意合并
      </Button>
      {renderProgress()}
      {results.length > 0 && (
        <List
          className="batch-mr-results"
          size="small"
          dataSource={results}
          renderItem={(item) => (
            <List.Item>
              <div className="batch-mr-result">
                <Tag color={item.ok ? 'success' : 'error'}>{item.ok ? '成功' : '失败'}</Tag>
                <a
                  href={item.target.url}
                  onClick={(event) => {
                    event.preventDefault();
                    window.electronAPI?.system?.openExternal?.(item.target.url);
                  }}
                >
                  {describeTarget(item.target)}
                </a>
                <Text type="secondary">{item.message}</Text>
              </div>
            </List.Item>
          )}
        />
      )}
    </div>
  );
};

export default BatchMergeRequestsPanel;
