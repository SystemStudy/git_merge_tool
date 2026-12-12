/**
 * 应用设置 - Agent 代理面板
 *
 * 诊断本机是否安装了 Claude Code / Codex 命令行工具，以及是否真正可用：
 * - 「安装检测」只执行 --version，不联网、不产生费用，进入页签时自动执行；
 * - 「连通测试」会真实发起一次极小的 AI 对话，用于验证登录状态与网络可达性，
 *   因为装了不等于能用（未登录、令牌过期、内网不可达都会失败）。
 */
import React, { useState, useEffect, useCallback } from 'react';
import { Button, Tag, Space, Alert, Spin, Typography, Divider, Input, InputNumber } from 'antd';
import { message } from '../utils/feedback';

import { ReloadOutlined, ApiOutlined, CheckCircleOutlined, UndoOutlined } from '@ant-design/icons';
import { formatAiIpcError } from '../utils/aiHelpers';

const { Text, Paragraph } = Typography;

/** 未安装时给出的安装指引 */
const INSTALL_HINTS = {
  'claude-code': {
    command: 'npm install -g @anthropic-ai/claude-code',
    login: '安装后在终端运行一次 claude 完成登录',
  },
  codex: {
    command: 'npm install -g @openai/codex',
    login: '安装后在终端运行一次 codex 完成登录（ChatGPT 账号或 API Key）',
  },
  dsh: {
    command: 'npm install -g @deepseek-ai/dsh',
    login: '安装后在终端运行一次 dsh 配置模型与凭证（也可沿用 DSH Desktop 的 headless profile）',
  },
};

/**
 * @param {Object} props
 * @param {string} props.aiPrompt - 用户附加要求（受控，由 SettingsForm 持有，随「保存设置」一起提交）
 * @param {Function} props.onAiPromptChange - 修改附加要求
 * @param {number} props.concurrency - 多分支冲突并行处理的并发数
 * @param {Function} props.onConcurrencyChange - 修改并发数
 */
const AgentSettingsPanel = ({ aiPrompt = '', onAiPromptChange, concurrency = 2, onConcurrencyChange }) => {
  const [tools, setTools] = useState([]);
  const [detecting, setDetecting] = useState(false);
  const [detectError, setDetectError] = useState('');
  // 每个工具的连通性状态：{ [id]: { status: 'idle'|'testing'|'ok'|'fail', message, durationMs } }
  const [conn, setConn] = useState({});
  const [builtinRules, setBuiltinRules] = useState('');

  // 读取内置规则（只展示，用户不能改）
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const info = await window.electronAPI.ai.getPromptTemplate();
        if (!cancelled && info?.success) {
          setBuiltinRules(info.builtin || '');
        }
      } catch (e) {
        console.warn('[AgentSettingsPanel] 读取内置规则失败:', e.message);
      }
    })();
    return () => { cancelled = true; };
  }, []);

  const detect = useCallback(async () => {
    setDetecting(true);
    setDetectError('');
    try {
      // preload 未更新的旧运行时里可能根本没有 ai 这一段
      if (!window.electronAPI?.ai?.detectTools) {
        throw new Error("No handler registered for 'ai-detect-tools'");
      }
      const result = await window.electronAPI.ai.detectTools();
      if (result?.success) {
        setTools(result.tools || []);
      } else {
        setDetectError(result?.error || '检测失败');
        setTools([]);
      }
    } catch (e) {
      setDetectError(formatAiIpcError(e, '检测失败'));
      setTools([]);
    } finally {
      setDetecting(false);
    }
  }, []);

  // 进入页签即做一次安装检测（无网络、无费用）
  useEffect(() => {
    detect();
  }, [detect]);

  const handleTest = async (tool) => {
    setConn((prev) => ({ ...prev, [tool.id]: { status: 'testing' } }));
    try {
      const response = await window.electronAPI.ai.testConnectivity(tool.id);
      const result = response?.result;
      if (response?.success && result) {
        setConn((prev) => ({
          ...prev,
          [tool.id]: {
            status: result.ok ? 'ok' : 'fail',
            message: result.message || '',
            durationMs: result.durationMs,
          },
        }));
        if (result.ok) {
          message.success(`${tool.label} 连接正常`);
        } else {
          message.warning(`${tool.label} 不可用：${result.message || '未知原因'}`);
        }
      } else {
        setConn((prev) => ({
          ...prev,
          [tool.id]: { status: 'fail', message: response?.error || '测试失败' },
        }));
      }
    } catch (e) {
      setConn((prev) => ({ ...prev, [tool.id]: { status: 'fail', message: e.message } }));
    }
  };

  const renderConnState = (tool) => {
    const state = conn[tool.id] || { status: 'idle' };
    if (state.status === 'testing') {
      return (
        <Space size={6}>
          <Spin size="small" />
          <Text type="secondary">正在真实调用一次 AI 验证连通性...</Text>
        </Space>
      );
    }
    if (state.status === 'ok') {
      return (
        <Space size={6}>
          <CheckCircleOutlined style={{ color: '#52c41a' }} />
          <Text style={{ color: '#52c41a' }}>可用</Text>
          {typeof state.durationMs === 'number' && (
            <Text type="secondary">（{(state.durationMs / 1000).toFixed(1)} 秒）</Text>
          )}
        </Space>
      );
    }
    if (state.status === 'fail') {
      return (
        <Text type="danger" style={{ wordBreak: 'break-all' }}>
          不可用：{state.message}
        </Text>
      );
    }
    return <Text type="secondary">未测试</Text>;
  };

  return (
    <div>
      <Paragraph type="secondary" style={{ marginBottom: 16 }}>
        解决合并冲突时可调用本机的 AI 命令行工具自动分析并合并冲突代码。
        这里用于确认工具是否已安装、以及登录与网络是否正常。
      </Paragraph>

      {detectError && (
        <Alert type="error" showIcon message={`检测失败：${detectError}`} style={{ marginBottom: 16 }} />
      )}

      <Space style={{ marginBottom: 16 }}>
        <Button icon={<ReloadOutlined />} loading={detecting} onClick={detect}>
          重新检测安装
        </Button>
      </Space>

      <Spin spinning={detecting && tools.length === 0}>
        {tools.map((tool, index) => (
          <div
            key={tool.id}
            style={{
              border: '1px solid var(--app-border)',
              borderRadius: 10,
              padding: 16,
              marginBottom: index === tools.length - 1 ? 0 : 12,
              background: tool.available ? 'var(--app-card-bg)' : 'var(--app-surface-solid)',
            }}
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 12 }}>
              <div style={{ minWidth: 0 }}>
                <Space size={8} wrap>
                  <Text strong style={{ fontSize: 15 }}>{tool.label}</Text>
                  {tool.available ? (
                    <Tag color="success" icon={<CheckCircleOutlined />}>已安装</Tag>
                  ) : (
                    <Tag>未安装</Tag>
                  )}
                </Space>

                {tool.available ? (
                  <div style={{ marginTop: 8, fontSize: 12 }}>
                    <div><Text type="secondary">版本：</Text><Text code>{tool.version || '未知'}</Text></div>
                    <div style={{ marginTop: 4, wordBreak: 'break-all' }}>
                      <Text type="secondary">路径：</Text>
                      <Text code>{tool.command}</Text>
                      {tool.hosted === 'desktop' && <Text type="secondary">（Desktop 内置）</Text>}
                      {tool.hosted === 'standalone' && (
                        <Text type="warning">（独立安装，与 Desktop 版本可能不一致）</Text>
                      )}
                      {!tool.hosted && tool.fromPath && <Text type="secondary">（来自 PATH）</Text>}
                    </div>
                    <div style={{ marginTop: 8 }}>{renderConnState(tool)}</div>
                  </div>
                ) : (
                  <div style={{ marginTop: 8, fontSize: 12 }}>
                    <div>
                      <Text type="secondary">安装命令：</Text>
                      <Text code copyable>{INSTALL_HINTS[tool.id]?.command || ''}</Text>
                    </div>
                    <div style={{ marginTop: 4 }}>
                      <Text type="secondary">{INSTALL_HINTS[tool.id]?.login}</Text>
                    </div>
                  </div>
                )}
              </div>

              {tool.available && (
                <Button
                  icon={<ApiOutlined />}
                  loading={conn[tool.id]?.status === 'testing'}
                  onClick={() => handleTest(tool)}
                >
                  测试连通
                </Button>
              )}
            </div>
          </div>
        ))}
      </Spin>

      <Divider />
      <Alert
        type="info"
        showIcon
        message="关于「测试连通」"
        description={
          <div style={{ fontSize: 12 }}>
            「已安装」只说明命令存在；「测试连通」会真实发起一次极小的 AI 对话，
            用于确认登录状态和网络可达，因此会产生极少量调用费用。
            解决冲突时也会消耗调用额度，调用完成后会在结果弹窗中显示本次花费。
          </div>
        }
      />

      <Divider />

      {/* 多分支冲突并行处理的并发数 */}
      <div>
        <Space size={8} style={{ marginBottom: 6 }}>
          <Text strong style={{ fontSize: 15 }}>多分支并行处理</Text>
          {Number(concurrency) > 1
            ? <Tag color="blue">并行 {concurrency} 个分支</Tag>
            : <Tag>串行处理</Tag>}
        </Space>

        <Paragraph type="secondary" style={{ fontSize: 12, marginBottom: 8 }}>
          多个目标分支同时存在冲突时，每个分支会在独立的临时工作区（git worktree）里由 AI 并行处理，
          互不影响，总耗时从「逐个累加」变为「取最慢分支」。
          并发数越高越快，但同时运行的 AI 实例也越多，可能触发接口限流；推荐保持 2。
        </Paragraph>

        <Space>
          <Text>同时处理的分支数</Text>
          <InputNumber
            min={1}
            max={4}
            value={Math.max(1, Math.min(Number(concurrency) || 2, 4))}
            onChange={(value) => onConcurrencyChange?.(value || 1)}
          />
          <Text type="secondary">（1 = 串行，建议 2，最大 4）</Text>
        </Space>
        <div style={{ marginTop: 8, fontSize: 12, color: 'var(--app-text-tertiary)' }}>
          修改后点下方「保存设置」生效。
        </div>
      </div>

      <Divider />

      {/* 内置规则（只读）+ 用户附加要求 */}
      <div>
        <Space size={8} style={{ marginBottom: 6 }}>
          <Text strong style={{ fontSize: 15 }}>冲突解决提示词</Text>
          {aiPrompt.trim() ? <Tag color="blue">已添加额外要求</Tag> : <Tag>仅内置规则</Tag>}
        </Space>

        <Paragraph type="secondary" style={{ fontSize: 12, marginBottom: 8 }}>
          最终发给 AI 的提示词由两部分拼接而成：<Text strong>内置规则</Text>（固定，保证工具能正确处理）+{' '}
          <Text strong>你的额外要求</Text>（可选，追加在最后）。冲突文件清单等运行时信息由工具自动附加，不需要你填写变量。
        </Paragraph>

        <div style={{ marginBottom: 8 }}>
          <div style={{ fontSize: 13, marginBottom: 4, color: 'var(--app-text-secondary)' }}>① 内置规则（不可修改）</div>
          <div
            style={{
              maxHeight: 160,
              overflow: 'auto',
              background: 'var(--app-hover-bg)',
              border: '1px solid var(--app-border)',
              borderRadius: 8,
              padding: '10px 12px',
              fontSize: 12,
              whiteSpace: 'pre-wrap',
              fontFamily: 'Monaco, Consolas, monospace',
              color: 'var(--app-text-secondary)',
            }}
          >
            {builtinRules || '（正在读取内置规则...）'}
          </div>
        </div>

        <div style={{ fontSize: 13, marginBottom: 4, color: 'var(--app-text-secondary)' }}>② 你的额外要求（可选）</div>
        <Input.TextArea
          value={aiPrompt}
          onChange={(e) => onAiPromptChange?.(e.target.value)}
          rows={6}
          placeholder={'例如：\n- 冲突双方都合理时，优先保留目标分支（HEAD）侧的写法\n- 注释和日志文案统一用中文\n- 合并后保持代码缩进与周围一致'}
          style={{ fontFamily: 'Monaco, Consolas, monospace', fontSize: 12 }}
        />
        <div style={{ marginTop: 8, fontSize: 12, color: 'var(--app-text-tertiary)' }}>
          修改后点下方「保存设置」生效。
          {aiPrompt.trim() && (
            <Button
              type="link"
              size="small"
              icon={<UndoOutlined />}
              onClick={() => onAiPromptChange?.('')}
              style={{ paddingLeft: 6 }}
            >
              清空（只用内置规则）
            </Button>
          )}
        </div>
      </div>
    </div>
  );
};

export default AgentSettingsPanel;
