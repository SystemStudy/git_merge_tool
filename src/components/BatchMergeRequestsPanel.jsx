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

// 解析地址的 origin（协议 + 主机 + 端口），忽略大小写与尾部斜杠；无效地址返回空串。
// 与主进程 ipc-gitlab.js 的同源校验（new URL(a).origin.toLowerCase()）保持一致。
const parseOrigin = (value) => {
  try {
    return new URL(String(value || '').trim()).origin.toLowerCase();
  } catch {
    return '';
  }
};

// 取地址的主机名（含端口）：在进度/结果/错误信息里标注主机，便于用户识别来源
const getHost = (value) => {
  try {
    return new URL(String(value || '').trim()).host.toLowerCase();
  } catch {
    return '';
  }
};

const describeTarget = (target) => {
  if (!target) return '';
  const host = getHost(target.origin || target.url);
  const label = `${target.projectPath} !${target.iid}`;
  return host ? `${host} ${label}` : label;
};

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

    // P1-11：渲染层提前按「已配置 GitLab 服务器同源」过滤，避免把 token 发往任意链接主机
    // （主进程 gitlab IPC 已加固为同源校验，这里提前提示用户，而不是等晦涩的拒绝错误）
    const configuredUrl = String(settings?.gitlabServerUrl || '').trim();
    const configuredOrigin = parseOrigin(configuredUrl);
    const accepted = [];
    const skipped = [];
    targets.forEach((target) => {
      const targetOrigin = parseOrigin(target.origin || target.url);
      if (configuredOrigin && targetOrigin === configuredOrigin) {
        accepted.push(target);
      } else {
        skipped.push(target);
      }
    });

    // 配置为空 / 地址无法解析 / 不同源，都给出可定位的提示，并跳过对应链接
    const serverLabel = configuredOrigin
      || (configuredUrl ? `配置的服务器地址无法解析：${configuredUrl}` : '未配置的 GitLab 服务器');
    if (skipped.length > 0) {
      const hosts = [...new Set(skipped.map((target) => getHost(target.origin || target.url)).filter(Boolean))];
      message.warning(
        `${skipped.length} 条链接不属于已配置的 GitLab 服务器（${serverLabel}${hosts.length > 0 ? `，链接主机：${hosts.join('、')}` : ''}），已跳过`
      );
    }

    const skippedResults = skipped.map((target) => ({
      target,
      ok: false,
      skipped: true,
      message: `不属于已配置的 GitLab 服务器（${serverLabel}），已跳过`,
    }));

    // 全部链接都不同源：不发起任何请求，直接把跳过的原因展示在结果列表里
    if (accepted.length === 0) {
      safeSet(setResults, skippedResults);
      safeSet(setRunning, false);
      safeSet(setProgress, null);
      reportStatus('error', `跳过 ${skipped.length} 个不属于已配置服务器的合并请求`);
      return;
    }

    setRunning(true);
    setResults(skippedResults);
    reportStatus(
      'running',
      `正在处理 ${accepted.length} 个合并请求${skipped.length > 0 ? `（已跳过 ${skipped.length} 个）` : ''}`
    );
    const finalResults = [...skippedResults];

    try {
      for (let index = 0; index < accepted.length; index += 1) {
        safeSet(setProgress, { total: accepted.length, index, target: accepted[index], phase: 'check', attempt: 0 });
        const result = await approveOne(accepted[index], token, (info) => {
          safeSet(setProgress, { total: accepted.length, index, ...info });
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

    const mergedResults = finalResults.filter((item) => !item.skipped);
    const okCount = mergedResults.filter((item) => item.ok).length;
    const failCount = mergedResults.length - okCount;
    const skippedCount = skipped.length;
    const summary = `成功 ${okCount} 个${failCount > 0 ? `，失败 ${failCount} 个` : ''}${skippedCount > 0 ? `，跳过 ${skippedCount} 个` : ''}`;
    reportStatus(failCount === 0 && skippedCount === 0 ? 'success' : 'error', summary);
    if (failCount === 0 && skippedCount === 0) {
      message.success(`已合并 ${okCount} 个合并请求`);
    } else {
      message.warning(`处理完成：${summary}`);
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
