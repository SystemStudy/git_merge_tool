import React from 'react';
import { Modal, Button, Space, Alert, Tag } from 'antd';

/**
 * 前端向下合并兼容检查未通过时的处理弹窗（交互与冲突处理弹窗一致）：
 * - 手动处理：在外部编辑器修改文件，所有问题文件标记为「已处理」后点「确认」，
 *   工具会把修复改动并入当前提交并重新检查；
 * - AI 处理：选择本机可用的 AI 工具自动修复，修复后同样重新检查；
 * - 取消：终止当前合并操作（该分支不推送、不创建 MR）。
 *
 * 检查未通过时不会直接推送/建 MR；必须修复并通过重新检查（或终止操作）。
 */
export function FrontendCompatModal({
  frontendCompatModal,
  aiTools = [],
  aiResolving = false,
  onOpenFile,
  onMarkResolved,
  onConfirmManual,
  onAiResolve,
  onCancel,
}) {
  const visible = Boolean(frontendCompatModal?.visible);
  const result = frontendCompatModal?.result || {};
  const findings = (result.findings || []).filter((item) => item.severity === 'error');
  const availableTools = (aiTools || []).filter((tool) => tool.available);
  const markedFiles = frontendCompatModal?.markedFiles || {};
  const errorFiles = Array.from(new Set(
    findings.map((item) => (typeof item.file === 'string' ? item.file : '')).filter(Boolean)
  ));
  // 没有具体文件路径的问题（如检查内部错误）允许直接点确认重新检查
  const allMarked = errorFiles.length === 0 || errorFiles.every((file) => markedFiles[file]);

  return (
    <Modal
      title="前端向下合并兼容检查未通过"
      open={visible}
      closable={false}
      maskClosable={false}
      zIndex={2200}
      width={760}
      footer={[
        <Button key="cancel" danger disabled={aiResolving} onClick={onCancel}>
          取消合并
        </Button>,
        <Button
          key="confirm"
          type="primary"
          disabled={aiResolving || !allMarked}
          onClick={onConfirmManual}
        >
          确认已手动处理，重新检查
        </Button>,
      ]}
    >
      <div style={{ padding: '6px 0' }}>
        <Alert
          type="error"
          showIcon
          message={`分支 ${frontendCompatModal?.branch || result.targetBranch || ''} 存在 ${findings.length} 项前端兼容问题`}
          description="当前是从新栈（V5.5）向旧栈分支的向下合并，检查发现会导致目标旧栈构建/运行失败的问题。可在外部编辑器手动修复，或让 AI 自动分析并写回修复结果；修复后需重新检查通过才会继续合并与推送。"
          style={{ marginBottom: 16 }}
        />

        <div
          style={{
            fontSize: 12,
            color: 'var(--app-text-secondary)',
            marginBottom: 12,
            lineHeight: 1.7,
          }}
        >
          {result.profile && (
            <div>
              目标基线：{result.profile.packageManager || 'unknown'}
              {result.profile.react ? ` · React ${result.profile.react}` : ''}
              {result.profile.reactRouterDom ? ` · react-router-dom ${result.profile.reactRouterDom}` : ''}
              {result.profile.antd ? ` · antd ${result.profile.antd}` : ''}
              {result.profile.typescript ? ` · TypeScript ${result.profile.typescript}` : ''}
            </div>
          )}
        </div>

        {availableTools.length > 0 && (
          <div
            style={{
              padding: '12px 14px',
              marginBottom: 16,
              borderRadius: 8,
              border: '1px dashed var(--app-border-strong)',
              background: 'var(--app-accent-soft)',
            }}
          >
            <div style={{ fontSize: 13, color: 'var(--app-text-secondary)', marginBottom: 10 }}>
              让 AI 分析兼容问题并自动修复文件（按目标旧栈版本与依赖基线修复，修改会并入当前提交）
            </div>
            <Space wrap>
              {availableTools.map((tool) => (
                <Button
                  key={tool.id}
                  type="primary"
                  ghost
                  disabled={aiResolving}
                  loading={aiResolving}
                  onClick={() => onAiResolve?.(tool)}
                >
                  {tool.label} 智能修复
                </Button>
              ))}
            </Space>
          </div>
        )}

        <div style={{ fontSize: 13, fontWeight: 500, marginBottom: 8, color: 'var(--app-text)' }}>
          兼容问题（错误 {findings.length} 项）：
        </div>

        {findings.map((finding, index) => {
          const file = typeof finding.file === 'string' ? finding.file : '';
          const isMarked = Boolean(file && markedFiles[file]);
          return (
            <div
              key={`${finding.ruleId || 'compat'}-${index}`}
              style={{
                padding: '8px 12px',
                marginBottom: 6,
                border: '1px solid var(--app-border)',
                borderRadius: 6,
                background: isMarked ? '#f6ffed' : 'var(--app-surface-solid)',
              }}
            >
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 12 }}>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ fontSize: 13, fontWeight: 500, color: 'var(--app-text)' }}>
                    {finding.title || finding.message}
                  </div>
                  {file && (
                    <div style={{ fontSize: 12, fontFamily: 'Monaco, Consolas, monospace', marginTop: 4, wordBreak: 'break-all' }}>
                      {file}{finding.line ? `:${finding.line}` : ''}
                    </div>
                  )}
                  {finding.message && finding.message !== finding.title && (
                    <div style={{ fontSize: 12, marginTop: 4, lineHeight: 1.6, color: 'var(--app-text-secondary)' }}>
                      {finding.message}
                    </div>
                  )}
                  {finding.snippet && (
                    <pre
                      style={{
                        margin: '6px 0 0',
                        padding: '6px 8px',
                        fontSize: 12,
                        whiteSpace: 'pre-wrap',
                        wordBreak: 'break-all',
                        background: 'rgba(127, 127, 127, 0.12)',
                        borderRadius: 4,
                        fontFamily: 'Monaco, Consolas, monospace',
                      }}
                    >
                      {finding.snippet}
                    </pre>
                  )}
                  {finding.suggestion && (
                    <div style={{ fontSize: 12, marginTop: 4, lineHeight: 1.6, color: 'var(--app-text-tertiary)' }}>
                      建议：{finding.suggestion}
                    </div>
                  )}
                </div>
                <div style={{ flexShrink: 0 }}>
                  <Space direction="vertical" size={4}>
                    {file && (
                      <Button size="small" onClick={() => onOpenFile?.(file)}>
                        解决
                      </Button>
                    )}
                    {file && (
                      <Button
                        size="small"
                        type={isMarked ? 'default' : 'primary'}
                        disabled={isMarked}
                        onClick={() => onMarkResolved?.(file)}
                      >
                        已处理
                      </Button>
                    )}
                  </Space>
                </div>
              </div>
            </div>
          );
        })}

        {errorFiles.length > 0 && (
          <div style={{ marginTop: 10, fontSize: 12, color: 'var(--app-text-tertiary)' }}>
            <Tag>{`已处理 ${errorFiles.filter((file) => markedFiles[file]).length}/${errorFiles.length} 个文件`}</Tag>
            手动修复后请在每个文件上点击「已处理」，全部标记后再点下方「确认已手动处理，重新检查」。
          </div>
        )}
      </div>
    </Modal>
  );
}

export default FrontendCompatModal;
