import React from 'react';
import {
  Modal, Progress, Alert, Card, Tag, Button, Space, Table, Tabs, message, Input, Spin, Collapse
} from 'antd';
import { List as VirtualList, useListCallbackRef } from 'react-window';
import {
  BranchesOutlined, CopyOutlined, SearchOutlined, CheckCircleOutlined
} from '@ant-design/icons';
import { parseUnifiedDiff } from '../utils/diffParse';
import { FileDiff } from './DiffView';
import { searchBranches } from '../utils/branchSearch';
import HighlightedText from './HighlightedText';
import './AppModal.css';

const { Search } = Input;

/**
 * 合并分支进度 Modal
 */
export function MergeProgressModal({ mergeProgress }) {
  return (
    <Modal
      title="创建合并分支"
      open={mergeProgress.visible}
      closable={false}
      footer={null}
      maskClosable={false}
      width={600}
      zIndex={1000}
      className="merge-progress-modal"
    >
      <div style={{ padding: '20px 0', position: 'relative' }}>
        <Progress
          percent={mergeProgress.total > 0 ? Math.round((mergeProgress.current / mergeProgress.total) * 100) : 0}
          status="active"
          strokeWidth={22}
          format={() => ''}
        />
        <span className="progress-percent-overlay">
          {mergeProgress.total > 0 ? Math.round((mergeProgress.current / mergeProgress.total) * 100) : 0}%
        </span>
        <div style={{ marginTop: 16, textAlign: 'center', color: 'var(--app-text-secondary)' }}>
          {mergeProgress.status}
        </div>
        {mergeProgress.results.length > 0 && (
          <div style={{ marginTop: 16, maxHeight: '200px', overflowY: 'auto' }}>
            <Alert
              message="已完成操作"
              description={
                <ul style={{ margin: '8px 0', paddingLeft: '20px' }}>
                  {mergeProgress.results.map((result, index) => (
                    <li key={index} style={{ marginBottom: '4px' }}>
                      {result.success ? '\u2713' : '\u2717'} {result.mergeBranch}
                      {result.success && result.mrUrl && (
                        <a
                          href="#!"
                          onClick={(e) => {
                            e.preventDefault();
                            window.electronAPI.system.openExternal(result.mrUrl);
                          }}
                          style={{ marginLeft: 8 }}
                        >
                          查看MR
                        </a>
                      )}
                    </li>
                  ))}
                </ul>
              }
              type={mergeProgress.current === mergeProgress.total ? 'success' : 'info'}
              showIcon
            />
          </div>
        )}
      </div>
    </Modal>
  );
}

/**
 * 合并分支结果 Modal
 */
export function MergeResultModal({ mergeResultModal, setMergeResultModal, selectedCommits, findCommitByHash }) {
  const [activeTab, setActiveTab] = React.useState('success');

  React.useEffect(() => {
    if (mergeResultModal.visible) {
      const hasSuccess = mergeResultModal.results.some(r => r.success);
      setActiveTab(hasSuccess ? 'success' : 'all');
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mergeResultModal.visible]);

  const successResults = mergeResultModal.results.filter(r => r.success);

  return (
    <Modal
      title="合并请求创建结果"
      open={mergeResultModal.visible}
      onCancel={() => setMergeResultModal({ visible: false, success: false, results: [] })}
      footer={[
        <Button
          key="copy"
          icon={<CopyOutlined />}
          onClick={() => {
              const formatResults = () => {
              if (successResults.length === 0) {
                return '无成功的合并请求';
              }

              const firstCommitHash = selectedCommits[0];
              const firstCommit = findCommitByHash(firstCommitHash);
              const author = firstCommit?.author_name || '-';
              const date = firstCommit?.date || '-';
              const commitMessage = firstCommit?.message || '-';

              let text = '=== Git多分支合并信息 ===\n';
              text += `作者: ${author}   时间: ${date}\n`;
              text += `提交记录: ${commitMessage}\n`;
              successResults.forEach((result, index) => {
                text += `${index + 1}. 分支: ${result.targetBranch}\n`;
                if (result.mrUrl) {
                  text += `   合并请求地址: ${result.mrUrl}\n`;
                }
              });
              return text;
            };

            const textToCopy = formatResults();
            navigator.clipboard.writeText(textToCopy).then(() => {
              message.success('已复制到剪贴板');
            }).catch((err) => {
              console.error('复制失败:', err);
              message.error('复制失败');
            });
          }}
        >
          复制信息
        </Button>,
        <Button
          key="close"
          type="primary"
          onClick={() => setMergeResultModal({ visible: false, success: false, results: [] })}
        >
          关闭
        </Button>
      ]}
      width={700}
      className="merge-result-modal"
      centered
      styles={{ body: { maxHeight: '60vh', overflowY: 'auto' } }}
    >
      <div style={{ padding: '10px 0' }}>
        <Tabs
          activeKey={activeTab}
          onChange={setActiveTab}
          items={[
            {
              key: 'success',
              label: `结果摘要 (${successResults.length})`,
              children: (
                <div>
                  {successResults.length === 0 ? (
                    <Alert
                      message="没有创建成功的分支"
                      type="warning"
                      showIcon
                      style={{ marginBottom: '12px' }}
                    />
                  ) : (
                    <Alert
                      message={`成功创建 ${successResults.length} 个分支`}
                      type="success"
                      showIcon
                      style={{ marginBottom: '12px' }}
                    />
                  )}
                  {successResults.map((result, index) => (
                    <Card
                      key={index}
                      size="small"
                      className="merge-result-card success"
                      style={{ marginBottom: '12px' }}
                    >
                      <div style={{ marginBottom: '8px' }}>
                        <strong>创建分支:</strong> {result.mergeBranch}
                      </div>
                      <div style={{ marginTop: '8px' }}>
                        <Tag color={result.existingMr ? 'blue' : 'green'}>
                          {result.existingMr ? '已存在合并请求' : '成功'}
                        </Tag>
                      </div>
                    </Card>
                  ))}
                </div>
              ),
            },
            {
              key: 'all',
              label: `详细结果 (${mergeResultModal.results.length})`,
              children: (
                <div>
                  <Alert
                    message={mergeResultModal.success ? '全部创建成功' : '部分创建失败'}
                    description={
                      <div>
                        <p style={{ marginBottom: '12px' }}>
                          共处理 {mergeResultModal.results.length} 个目标分支
                        </p>
                        {mergeResultModal.results.map((result, index) => (
                          <Card
                            key={index}
                            size="small"
                            className={`merge-result-card ${result.success ? 'success' : 'error'}`}
                            style={{ marginBottom: '12px' }}
                          >
                            <div style={{ marginBottom: '8px' }}>
                              <strong>目标分支:</strong> {result.targetBranch}
                            </div>
                            <div style={{ marginBottom: '8px' }}>
                              <strong>源分支:</strong> {result.sourceBranch}
                            </div>
                            <div style={{ marginBottom: '8px' }}>
                              <strong>创建分支:</strong> {result.mergeBranch}
                            </div>
                            {result.success && result.mrUrl && (
                              <div style={{ marginBottom: '8px' }}>
                                <strong>合并请求:</strong>{' '}
                                <a
                                  href="#!"
                                  onClick={(e) => {
                                    e.preventDefault();
                                    window.electronAPI.system.openExternal(result.mrUrl);
                                  }}
                                  className="merge-result-link"
                                >
                                  {result.mrUrl}
                                </a>
                              </div>
                            )}
                            {result.error && (
                              <div style={{ color: '#ff4d4f' }}>
                                <strong>错误:</strong> {result.error}
                              </div>
                            )}
                            <div style={{ marginTop: '8px' }}>
                              <Tag color={result.existingMr ? 'blue' : (result.success ? 'green' : 'red')}>
                                {result.existingMr ? '已存在合并请求' : (result.success ? '成功' : '失败')}
                              </Tag>
                            </div>
                          </Card>
                        ))}
                      </div>
                    }
                    type={mergeResultModal.success ? 'success' : 'warning'}
                    showIcon
                  />
                </div>
              ),
            },
          ]}
        />
      </div>
    </Modal>
  );
}

/**
 * 冲突解决 Modal
 * 支持两种处理方式：外部编辑器手动解决、AI 智能解决（调起本机 Claude Code / Codex CLI）
 */
export function ConflictResolveModal({
  conflictModal,
  allFilesResolved,
  handleConflictConfirm,
  handleConflictCancel,
  handleOpenFile,
  handleMarkResolved,
  aiTools = [],
  aiResolving = false,
  onAiResolve,
}) {
  // AI 工具探测是异步的，探测完成前不渲染该区域，避免按钮闪烁
  const availableTools = (aiTools || []).filter((tool) => tool.available);

  return (
    <Modal
      title="解决合并冲突"
      open={conflictModal.visible}
      closable={false}
      maskClosable={false}
      zIndex={2000}
      footer={[
        <Button key="cancel" onClick={handleConflictCancel}>
          取消
        </Button>,
        <Button key="confirm" type="primary" disabled={!allFilesResolved} onClick={handleConflictConfirm}>
          确认
        </Button>
      ]}
      width={640}
    >
      <div style={{ padding: '10px 0' }}>
        <Alert
          message={conflictModal.source === 'merge' ? `合并 origin/${conflictModal.branch} 时发生冲突` : `Cherry-pick 到 ${conflictModal.branch} 时发生冲突`}
          description={'可在外部编辑器中手动解决，或让 AI 自动分析冲突并写回结果。所有文件标记为已处理后，点击\u201C确认\u201D继续。'}
          type="error"
          showIcon
          style={{ marginBottom: 16 }}
        />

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
              让 AI 分析冲突并自动写回合并结果（会读取冲突文件内容，可稍后撤销）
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
                  {tool.label} 智能解决
                </Button>
              ))}
            </Space>
          </div>
        )}

        <div style={{ fontSize: 13, fontWeight: 500, marginBottom: 8, color: 'var(--app-text)' }}>
          冲突文件（共 {conflictModal.files.length} 个）：
        </div>
        {conflictModal.files.map((file, index) => (
          <div
            key={index}
            style={{
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              padding: '8px 12px',
              marginBottom: 6,
              border: '1px solid var(--app-border)',
              borderRadius: 6,
              background: file.resolved ? '#f6ffed' : 'var(--app-surface-solid)'
            }}
          >
            <span style={{ flex: 1, fontSize: 13, fontFamily: 'Monaco, Consolas, monospace', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {file.path}
            </span>
            <Space>
              <Button size="small" onClick={() => handleOpenFile(file.path)}>
                解决
              </Button>
              <Button
                size="small"
                type={file.resolved ? 'default' : 'primary'}
                disabled={file.resolved}
                onClick={() => handleMarkResolved(file.path)}
              >
                {file.resolved ? '已完成' : '已处理'}
              </Button>
            </Space>
          </div>
        ))}
      </div>
    </Modal>
  );
}

/**
 * AI 智能解决冲突进度 Modal
 * 实时展示 CLI 输出，让用户看清 AI 正在做什么；支持取消
 */
export function AiResolveProgressModal({ aiResolve, onCancel, onClose, onRevert, reverting }) {
  const { visible, toolLabel, branch, batchMode, activities, finished, error, summary, cost, canRevert, fileNotes, mode, branches } = aiResolve;
  const outputRef = React.useRef(null);
  const list = activities || [];
  //  elapsed 兜底：即使活动事件没能送达，用户也能看出 AI 正在跑而不是卡死
  const [elapsed, setElapsed] = React.useState(0);

  React.useEffect(() => {
    if (!visible || finished) {
      setElapsed(0);
      return undefined;
    }
    const timer = setInterval(() => setElapsed(prev => prev + 1), 1000);
    return () => clearInterval(timer);
  }, [visible, finished]);

  // 有新活动时自动滚到底部，让用户始终看到最新一步
  React.useEffect(() => {
    if (outputRef.current) {
      outputRef.current.scrollTop = outputRef.current.scrollHeight;
    }
  }, [list.length]);

  // ===== 并行模式：多个分支各自在独立工作区里同时处理 =====
  // 这里只展示每个分支的状态与最近活动，完整过程点开对应分支查看
  if (mode === 'parallel') {
    const statusMeta = {
      pending: { text: '等待中', color: 'default' },
      running: { text: '处理中', color: 'processing' },
      done: { text: '已完成', color: 'success' },
      failed: { text: '失败', color: 'error' },
    };

    return (
      <Modal
        title={`AI 并行解决冲突${toolLabel ? ` · ${toolLabel}` : ''}`}
        open={visible}
        closable={false}
        maskClosable={false}
        zIndex={2500}
        footer={[
          !finished ? (
            <Button key="cancel" danger onClick={onCancel}>
              取消全部
            </Button>
          ) : null,
        ].filter(Boolean)}
        width={760}
      >
        <div style={{ padding: '4px 0' }}>
          <div style={{ color: 'var(--app-text-tertiary)', fontSize: 13, marginBottom: 12 }}>
            每个冲突分支都在自己的临时工作区里并行处理，互不影响，请勿关闭窗口。
          </div>
          {(branches || []).map((item) => {
            const status = statusMeta[item.status] || statusMeta.pending;
            const recent = (item.activities || []).slice(-3);
            return (
              <div
                key={item.branch}
                style={{
                  border: '1px solid var(--app-border)',
                  borderRadius: 8,
                  padding: '10px 12px',
                  marginBottom: 10,
                  background: 'var(--app-hover-bg)',
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  {item.status === 'running' ? <Spin size="small" /> : null}
                  <span style={{ fontFamily: 'Monaco, Consolas, monospace', fontWeight: 600, fontSize: 13 }}>
                    {item.branch}
                  </span>
                  <Tag color={status.color}>{status.text}</Tag>
                  {typeof item.cost === 'number' ? (
                    <span style={{ color: 'var(--app-text-tertiary)', fontSize: 12 }}>${item.cost.toFixed(4)}</span>
                  ) : null}
                </div>

                {item.error ? (
                  <div style={{ color: '#ff4d4f', fontSize: 13, marginTop: 6, whiteSpace: 'pre-wrap' }}>
                    {item.error}
                  </div>
                ) : null}

                {item.status === 'running' && recent.length > 0 ? (
                  <div
                    style={{
                      marginTop: 8,
                      maxHeight: 110,
                      overflow: 'auto',
                      background: 'var(--app-surface-solid)',
                      border: '1px solid var(--app-border)',
                      borderRadius: 6,
                      padding: '8px 10px',
                    }}
                  >
                    {recent.map((activity, index) => (
                      <AiActivityLine key={index} kind={activity.kind} text={activity.text} />
                    ))}
                  </div>
                ) : null}

                {item.status === 'done' && item.summary ? (
                  <div style={{ marginTop: 6, fontSize: 13, color: 'var(--app-text)', whiteSpace: 'pre-wrap' }}>
                    {item.summary}
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>
      </Modal>
    );
  }

  const notes = (fileNotes || []).filter((note) => note && (note.detail || note.path));
  const collapseItems = notes.map((note, index) => ({
    key: String(index),
    label: (
      <Space size={8}>
        <CheckCircleOutlined style={{ color: '#52c41a' }} />
        <span style={{ fontFamily: 'Monaco, Consolas, monospace', fontSize: 13, wordBreak: 'break-all' }}>
          {note.path || '合并说明'}
        </span>
      </Space>
    ),
    children: (
      <div style={{ whiteSpace: 'pre-wrap', fontSize: 13, lineHeight: 1.7, color: 'var(--app-text)' }}>
        {note.detail || '（该文件没有额外说明）'}
      </div>
    ),
  }));

  return (
    <Modal
      title={`${mode === 'compat' ? 'AI 修复前端兼容问题' : 'AI 智能解决冲突'}${toolLabel ? ` · ${toolLabel}` : ''}`}
      open={visible}
      closable={false}
      maskClosable={false}
      zIndex={2500}
      footer={[
        finished && canRevert ? (
          <Button key="revert" danger loading={reverting} onClick={onRevert}>
            撤销 AI 改动
          </Button>
        ) : null,
        // 批量处理时弹窗全程复用，单个分支完成后不由用户关闭（整批结束由流程统一关闭）
        finished && !batchMode ? (
          <Button key="close" type="primary" onClick={onClose}>
            关闭
          </Button>
        ) : null,
        !finished ? (
          <Button key="cancel" danger onClick={onCancel}>
            {batchMode ? '跳过此分支' : '取消'}
          </Button>
        ) : null,
      ].filter(Boolean)}
      width={760}
    >
      <div style={{ padding: '4px 0' }}>
        {/* 执行中：实时活动流（思考 / 工具调用 / 回答），让用户感知 AI 在工作 */}
        {!finished && (
          <>
            <div style={{ display: 'flex', alignItems: 'flex-start', gap: 8, marginBottom: 12 }}>
              <Spin size="small" />
              <span style={{ color: 'var(--app-accent)', fontSize: 13, lineHeight: 1.7 }}>
                {branch && (
                  <>
                    正在处理分支{' '}
                    <span style={{ fontFamily: 'Monaco, Consolas, monospace', fontWeight: 600 }}>{branch}</span>
                    <br />
                  </>
                )}
                {mode === 'compat'
                  ? `AI 正在分析兼容问题并修复相关文件（已运行 ${elapsed} 秒），请勿关闭窗口...`
                  : `AI 正在分析冲突文件并写回合并结果（已运行 ${elapsed} 秒），请勿关闭窗口...`}
              </span>
            </div>
            <div
              ref={outputRef}
              style={{
                // 过程区只占一半高度：完整过程可滚动查看，不抢悬念
                maxHeight: 180,
                overflow: 'auto',
                background: 'var(--app-hover-bg)',
                border: '1px solid var(--app-border)',
                borderRadius: 8,
                padding: '10px 12px',
              }}
            >
              {list.length === 0 && (
                <div style={{ color: 'var(--app-text-tertiary)', fontSize: 13 }}>
                  正在启动 AI 工具...（已等待 {elapsed} 秒）
                </div>
              )}
              {list.map((item, index) => (
                <AiActivityLine key={index} kind={item.kind} text={item.text} />
              ))}
            </div>
          </>
        )}

        {error && (
          <Alert type="error" showIcon message={error} style={{ marginBottom: 12 }} />
        )}

        {/* 完成：只保留结论 + 按文件折叠的说明，不再展示原始输出 */}
        {finished && !error && (
          <>
            <Alert
              type="success"
              showIcon
              message="AI 已处理完成，冲突文件已标记为已解决"
              description={
                <div style={{ color: 'var(--app-text-tertiary)', fontSize: 12 }}>
                  请复核改动后再继续。
                  {typeof cost === 'number' ? ` 本次调用花费约 $${cost.toFixed(4)}。` : ''}
                </div>
              }
              style={{ marginBottom: 12 }}
            />
            <div
              style={{
                background: '#f6ffed',
                border: '1px solid #b7eb8f',
                borderRadius: 8,
                padding: notes.length > 0 ? 8 : 14,
              }}
            >
              {notes.length > 0 ? (
                <Collapse
                  ghost
                  size="small"
                  items={collapseItems}
                  // 默认全部收起，用户按需展开
                  defaultActiveKey={[]}
                />
              ) : (
                <div style={{ whiteSpace: 'pre-wrap', fontSize: 13, lineHeight: 1.7, color: 'var(--app-text)' }}>
                  {summary || 'AI 未返回逐文件说明。'}
                </div>
              )}
            </div>
          </>
        )}
      </div>
    </Modal>
  );
}

/** 单条 AI 活动：按类型区分颜色与图标，避免整屏一色分不清在做什么 */
function AiActivityLine({ kind, text }) {
  const styleMap = {
    thinking: { color: 'var(--app-text-tertiary)', icon: '💭', prefix: '思考' },
    tool: { color: 'var(--app-accent)', icon: '🔧', prefix: '' },
    text: { color: 'var(--app-text)', icon: '💬', prefix: '' },
    result: { color: 'var(--app-text-tertiary)', icon: '↳', prefix: '' },
    system: { color: 'var(--app-text-tertiary)', icon: '•', prefix: '' },
    raw: { color: 'var(--app-text-tertiary)', icon: '·', prefix: '' },
  };
  const style = styleMap[kind] || styleMap.raw;
  const isThinking = kind === 'thinking';

  return (
    <div
      style={{
        display: 'flex',
        gap: 8,
        alignItems: 'flex-start',
        marginBottom: 6,
        fontSize: 13,
        lineHeight: 1.6,
        color: style.color,
        fontStyle: isThinking ? 'italic' : 'normal',
      }}
    >
      <span style={{ flexShrink: 0, opacity: 0.85 }}>{style.icon}</span>
      <span style={{ wordBreak: 'break-word', whiteSpace: 'pre-wrap' }}>
        {style.prefix ? `${style.prefix}：` : ''}
        {text}
      </span>
    </div>
  );
}

/**
 * 文件状态标记：模仿 Git 客户端的单字母方块（M 修改 / A 新增 / D 删除 / R 重命名）
 */
function FileIcon({ status }) {
  const MAP = {
    added: { letter: 'A', color: '#389e0d' },
    deleted: { letter: 'D', color: '#cf1322' },
    renamed: { letter: 'R', color: '#d46b08' },
    modified: { letter: 'M', color: 'var(--app-accent)' },
  };
  const meta = MAP[status] || MAP.modified;
  return (
    <span
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        width: 16,
        height: 16,
        flexShrink: 0,
        borderRadius: 3,
        border: `1px solid ${meta.color}`,
        color: meta.color,
        fontSize: 10,
        fontWeight: 700,
        lineHeight: 1,
        fontFamily: 'Monaco, Consolas, monospace',
      }}
    >
      {meta.letter}
    </span>
  );
}

/**
 * AI 冲突处理结果 Modal
 * 多分支批量 AI 处理结束后，按分支分组展示每个分支的处理方案，并允许用户逐个撤回。
 * 撤回只做标记（可反悔），点「继续」时才由调用方重置分支并重新遴选。
 *
 * 复核界面以「实际改动」为主：每个文件折叠项展开后显示 Git 风格 diff，
 * AI 的文字说明降级为 diff 下方的补充理由。
 *
 * @param {Object} props
 * @param {{visible: boolean, records: Array}} props.aiBranchResult - records 按分支聚合：
 *        { branch, items: [{sha, success, summary, fileNotes, cost, toolLabel, error}],
 *          failed, diffText, diffTruncated, noNewCommits, cancelled }
 * @param {Function} props.onConfirm - (revertedBranches: string[]) => void
 */
export function AiBranchResultModal({ aiBranchResult, onConfirm }) {
  const { visible, records = [] } = aiBranchResult || {};
  const [reverted, setReverted] = React.useState([]);

  // 提前把每个分支的 diff 解析好：map 里不能再调用 hook
  const recordsWithDiff = React.useMemo(
    () => records.map((record) => ({
      ...record,
      diffFiles: parseUnifiedDiff(record.diffText),
    })),
    [records],
  );

  React.useEffect(() => {
    if (visible) {
      setReverted([]);
    }
  }, [visible]);

  const toggleRevert = (branch) => {
    setReverted(prev => (prev.includes(branch) ? prev.filter(b => b !== branch) : [...prev, branch]));
  };

  const revertCount = reverted.length;

  return (
    <Modal
      title="AI 冲突处理结果"
      open={visible}
      closable={false}
      maskClosable={false}
      zIndex={2600}
      width={860}
      footer={[
        <Button key="continue" type="primary" onClick={() => onConfirm?.(reverted)}>
          {revertCount > 0 ? `撤回 ${revertCount} 个分支并重新遴选` : '继续'}
        </Button>,
      ]}
    >
      <div style={{ padding: '4px 0' }}>
        <Alert
          type="info"
          showIcon
          style={{ marginBottom: 12 }}
          message="AI 已处理完全部冲突分支，请逐个复核"
          description="对处理结果不满意的分支可以点「撤回」，撤回后该分支会重置到遴选前状态并重新遴选；已遴选成功的其他分支不受影响。撤回只是标记，点下方按钮后才真正执行。"
        />

        {recordsWithDiff.map((record) => {
          const isReverted = reverted.includes(record.branch);
          const failed = Boolean(record.failed);
          // 该分支本来就已包含所选提交（或并行处理被取消），都不是「AI 失败」，
          // 单独标记出来避免误导用户以为需要重试
          const skipped = Boolean(record.noNewCommits);
          const cancelledOnly = Boolean(record.cancelled);
          const statusTag = skipped ? (
            <Tag color="default">
              {record.emptyAfterResolve
                ? '冲突解决后与目标分支一致 · 无需合并'
                : '该分支已包含所选提交 · 无需合并'}
            </Tag>
          ) : cancelledOnly ? (
            <Tag color="default">已取消</Tag>
          ) : failed ? (
            <Tag color="red">AI 未能解决 · 将继续时重新遴选</Tag>
          ) : isReverted ? (
            <Tag color="orange">已撤回 · 将继续时重新遴选</Tag>
          ) : (
            <Tag color="green">AI 已解决</Tag>
          );

          // AI 的逐文件说明：按文件路径索引，作为 diff 的补充（解释「为什么这样合并」）
          const noteByPath = new Map();
          (record.items || []).forEach((item) => {
            (item.fileNotes || []).forEach((note) => {
              if (note && note.path) {
                noteByPath.set(note.path, note.detail || '');
              }
            });
          });

          // 复核时以实际改动为主：每个文件一个折叠项，展开即 diff
          const fileEntries = [];
          const seenPaths = new Set();
          for (const file of record.diffFiles || []) {
            seenPaths.add(file.path);
            fileEntries.push({ path: file.path, file, note: noteByPath.get(file.path) || '' });
          }
          // 只有说明、没有 diff 的文件（如未产生改动）也要列出，避免信息丢失
          for (const [path, detail] of noteByPath) {
            if (!seenPaths.has(path)) {
              fileEntries.push({ path, file: null, note: detail });
            }
          }

          const collapseItems = fileEntries.map((entry) => ({
            key: entry.path,
            label: (
              <Space size={8} style={{ minWidth: 0 }}>
                <FileIcon status={entry.file?.status} />
                <span
                  style={{
                    fontFamily: 'Monaco, Consolas, monospace',
                    fontSize: 13,
                    wordBreak: 'break-all',
                  }}
                >
                  {entry.path}
                </span>
                {entry.file ? (
                  <span style={{ fontSize: 12, whiteSpace: 'nowrap' }}>
                    <span style={{ color: '#389e0d' }}>+{entry.file.additions}</span>
                    <span style={{ color: '#cf1322', marginLeft: 4 }}>-{entry.file.deletions}</span>
                  </span>
                ) : (
                  <span style={{ fontSize: 12, color: 'var(--app-text-tertiary)', whiteSpace: 'nowrap' }}>
                    （无改动）
                  </span>
                )}
              </Space>
            ),
            children: (
              <div>
                {entry.file ? (
                  <FileDiff file={entry.file} />
                ) : (
                  <div style={{ fontSize: 13, color: 'var(--app-text-tertiary)', padding: '6px 0' }}>
                    该文件最终没有任何改动。
                  </div>
                )}
                {/* AI 的合并理由放在 diff 下方，作为补充说明而不是主体 */}
                {entry.note ? (
                  <div
                    style={{
                      marginTop: 10,
                      padding: '8px 10px',
                      background: 'var(--app-hover-bg)',
                      borderLeft: '3px solid var(--app-border-strong)',
                      borderRadius: 4,
                      fontSize: 12,
                      lineHeight: 1.7,
                      color: 'var(--app-text-secondary)',
                      whiteSpace: 'pre-wrap',
                    }}
                  >
                    <div style={{ color: 'var(--app-text-tertiary)', marginBottom: 4 }}>AI 合并说明</div>
                    {entry.note}
                  </div>
                ) : null}
              </div>
            ),
          }));

          const summaries = (record.items || [])
            .filter(item => item.summary && !(item.fileNotes || []).length && !fileEntries.length)
            .map(item => item.summary);

          return (
            <Card
              key={record.branch}
              size="small"
              style={{
                marginBottom: 12,
                borderColor: failed ? '#ffccc7' : (isReverted || cancelledOnly) ? '#ffe7ba' : 'var(--app-border)',
                background: (isReverted || cancelledOnly) ? '#fffbf5' : 'var(--app-surface-solid)',
              }}
              title={
                <Space size={8} wrap>
                  <span style={{ fontFamily: 'Monaco, Consolas, monospace', fontSize: 13 }}>{record.branch}</span>
                  {statusTag}
                </Space>
              }
              extra={
                (failed || skipped) ? null : (
                  <Button
                    size="small"
                    type={isReverted ? 'default' : 'primary'}
                    danger={!isReverted}
                    // ghost 的样式是为深色背景设计的：antd 里 default 态的 ghost 按钮
                    // 文字与边框都取 colorBgContainer（浅色主题下是白色），
                    // 放在浅色卡片上会变成白字白边、完全看不见。
                    // 因此只在「撤回」（primary + danger，红字红框）时启用 ghost，
                    // 「取消撤回」用普通描边按钮保证可读。
                    ghost={!isReverted}
                    onClick={() => toggleRevert(record.branch)}
                  >
                    {isReverted ? '取消撤回' : '撤回'}
                  </Button>
                )
              }
            >
              {/* 并行处理时每分支的失败原因（AI 未解决、工作区创建失败等） */}
              {record.error && !skipped && (
                <Alert
                  type={failed ? 'error' : 'warning'}
                  showIcon
                  message={record.error}
                  style={{ marginBottom: 8 }}
                />
              )}

              {(record.items || []).map((item, index) => (
                <div key={index} style={{ marginBottom: index === record.items.length - 1 ? 0 : 10 }}>
                  <div style={{ fontSize: 12, color: 'var(--app-text-tertiary)', marginBottom: 4 }}>
                    提交 {item.sha ? item.sha.substring(0, 8) : ''}
                    {item.toolLabel ? ` · ${item.toolLabel}` : ''}
                    {typeof item.cost === 'number' ? ` · 花费约 $${item.cost.toFixed(4)}` : ''}
                  </div>
                  {item.success === false && item.error && (
                    <Alert type="error" showIcon message={item.error} style={{ marginBottom: 8 }} />
                  )}
                </div>
              ))}

              {collapseItems.length > 0 ? (
                <Collapse ghost size="small" items={collapseItems} defaultActiveKey={[]} />
              ) : summaries.length > 0 ? (
                <div style={{ whiteSpace: 'pre-wrap', fontSize: 13, lineHeight: 1.7, color: 'var(--app-text)' }}>
                  {summaries.join('\n')}
                </div>
              ) : (
                <div style={{ fontSize: 13, color: 'var(--app-text-tertiary)' }}>
                  {skipped ? '该分支没有产生改动。' : 'AI 未返回逐文件说明。'}
                </div>
              )}
            </Card>
          );
        })}
      </div>
    </Modal>
  );
}


/**
 * CherryPick 进度 Modal
 */
export function CherryPickProgressModal({ cherryPickProgress }) {
  return (
    <Modal
      title="遴选推送"
      open={cherryPickProgress.visible}
      closable={false}
      footer={null}
      maskClosable={false}
      width={600}
      zIndex={1000}
      className="merge-progress-modal"
    >
      <div style={{ padding: '20px 0', position: 'relative' }}>
        <Progress
          percent={cherryPickProgress.total > 0 ? Math.round((cherryPickProgress.current / cherryPickProgress.total) * 100) : 0}
          status="active"
          strokeWidth={22}
          format={() => ''}
        />
        <span className="progress-percent-overlay">
          {cherryPickProgress.total > 0 ? Math.round((cherryPickProgress.current / cherryPickProgress.total) * 100) : 0}%
        </span>
        <div style={{ marginTop: 16, textAlign: 'center', color: 'var(--app-text-secondary)' }}>
          {cherryPickProgress.status}
        </div>
        {cherryPickProgress.results.length > 0 && (
          <div style={{ marginTop: 16, maxHeight: '200px', overflowY: 'auto' }}>
            <Alert
              message="已完成操作"
              description={
                <ul style={{ margin: '8px 0', paddingLeft: '20px' }}>
                  {cherryPickProgress.results.map((result, index) => (
                    <li key={index} style={{ marginBottom: '4px' }}>
                      {result.success ? '\u2713' : '\u2717'} {result.targetBranch}
                      {result.success && (
                        <span style={{ color: '#52c41a', marginLeft: 8 }}>
                          推送成功
                        </span>
                      )}
                      {result.error && (
                        <span style={{ color: '#ff4d4f', marginLeft: 8 }}>
                          {result.error}
                        </span>
                      )}
                    </li>
                  ))}
                </ul>
              }
              type={cherryPickProgress.current === cherryPickProgress.total ? 'success' : 'info'}
              showIcon
            />
          </div>
        )}
      </div>
    </Modal>
  );
}

/**
 * CherryPick 结果 Modal
 */
export function CherryPickResultModal({ cherryPickResultModal, setCherryPickResultModal, projectName }) {
  const [activeTab, setActiveTab] = React.useState('result');

  const results = cherryPickResultModal.results || [];
  const failedResults = results.filter(r => !r.success);

  // 每次打开弹窗时回到「推送结果」页签
  React.useEffect(() => {
    if (cherryPickResultModal.visible) {
      setActiveTab('result');
    }
  }, [cherryPickResultModal.visible]);

  // 明细表：只展示分支与成功/失败，失败原因收敛到独立页签
  const resultColumns = [
    {
      title: '目标分支',
      dataIndex: 'targetBranch',
      key: 'targetBranch',
      ellipsis: true,
    },
    {
      title: '推送目标',
      dataIndex: 'remote',
      key: 'remote',
      width: 180,
      ellipsis: true,
      render: (remote, record) => (remote ? `${remote}/${record.remoteBranch || record.targetBranch}` : '-'),
    },
    {
      title: '推送结果',
      dataIndex: 'success',
      key: 'success',
      width: 110,
      align: 'center',
      render: (success) => (
        <Tag color={success ? 'green' : 'red'}>{success ? '成功' : '失败'}</Tag>
      ),
    },
  ];

  const failedColumns = [
    {
      title: '目标分支',
      dataIndex: 'targetBranch',
      key: 'targetBranch',
      width: 180,
      ellipsis: true,
    },
    {
      title: '失败原因',
      dataIndex: 'error',
      key: 'error',
      render: (error) => (
        <span style={{ color: '#cf1322', whiteSpace: 'pre-wrap', wordBreak: 'break-all' }}>
          {error || '未知错误'}
        </span>
      ),
    },
  ];

  const resultContent = (
    <div>
      <Alert
        message={cherryPickResultModal.success ? '全部推送成功' : '部分推送失败'}
        description={`共处理 ${results.length} 个目标分支，成功 ${results.length - failedResults.length} 个，失败 ${failedResults.length} 个`}
        type={cherryPickResultModal.success ? 'success' : 'warning'}
        showIcon
        style={{ marginBottom: 12 }}
      />
      <Table
        size="small"
        rowKey={(record, index) => `${record.targetBranch}-${index}`}
        columns={resultColumns}
        dataSource={results}
        pagination={false}
      />
    </div>
  );

  return (
    <Modal
      title="遴选推送结果"
      open={cherryPickResultModal.visible}
      onCancel={() => setCherryPickResultModal({ visible: false, success: false, results: [] })}
      footer={[
        <Button
          key="copy"
          icon={<CopyOutlined />}
          onClick={() => {
            const formatResults = () => {
              // 只复制推送成功的结果，过滤掉失败的分支
              const successResults = results.filter(r => r.success);
              if (successResults.length === 0) {
                return '无成功的推送';
              }

              let text = `模块: ${projectName || '-'}\n`;
              text += '目标分支:\n';
              successResults.forEach((result, index) => {
                text += `${index + 1}. ${result.targetBranch}\n`;
              });
              return text;
            };

            const textToCopy = formatResults();
            navigator.clipboard.writeText(textToCopy).then(() => {
              message.success('已复制到剪贴板');
            }).catch((err) => {
              console.error('复制失败:', err);
              message.error('复制失败');
            });
          }}
        >
          复制信息
        </Button>,
        <Button
          key="close"
          type="primary"
          onClick={() => setCherryPickResultModal({ visible: false, success: false, results: [] })}
        >
          关闭
        </Button>
      ]}
      width={700}
      className="merge-result-modal"
      centered
      styles={{ body: { maxHeight: '60vh', overflowY: 'auto' } }}
    >
      <div style={{ padding: '10px 0' }}>
        {failedResults.length === 0 ? (
          resultContent
        ) : (
          <Tabs
            activeKey={activeTab}
            onChange={setActiveTab}
            items={[
              {
                key: 'result',
                label: `推送结果 (${results.length})`,
                children: resultContent,
              },
              {
                key: 'failed',
                label: `失败详情 (${failedResults.length})`,
                children: (
                  <Table
                    size="small"
                    rowKey={(record, index) => `${record.targetBranch}-fail-${index}`}
                    columns={failedColumns}
                    dataSource={failedResults}
                    pagination={false}
                  />
                ),
              },
            ]}
          />
        )}
      </div>
    </Modal>
  );
}

/**
 * 冲突检测进度 Modal
 */
export function ConflictProgressModal({ conflictProgress }) {
  return (
    <Modal
      title="检测冲突"
      open={conflictProgress.visible}
      onCancel={() => {}}
      footer={null}
      closable={false}
      maskClosable={false}
      width={500}
    >
      <div style={{ padding: '20px 0', position: 'relative' }}>
        <Progress
          percent={conflictProgress.total > 0 ? Math.round((conflictProgress.current / conflictProgress.total) * 100) : 0}
          status="active"
          strokeWidth={22}
          format={() => ''}
        />
        <span className="progress-percent-overlay">
          {conflictProgress.total > 0 ? Math.round((conflictProgress.current / conflictProgress.total) * 100) : 0}%
        </span>
        <div style={{ marginTop: 8, color: 'var(--app-text-secondary)' }}>
          {conflictProgress.status}
        </div>
      </div>
    </Modal>
  );
}

/**
 * 冲突检测结果 Modal
 */
export function ConflictResultModal({ conflictResultModal, setConflictResultModal }) {
  return (
    <Modal
      title="冲突检测结果"
      open={conflictResultModal.visible}
      onCancel={() => setConflictResultModal({ visible: false, results: [] })}
      footer={[
        <Button
          key="close"
          type="primary"
          onClick={() => setConflictResultModal({ visible: false, results: [] })}
        >
          关闭
        </Button>
      ]}
      width={500}
    >
      <div style={{ padding: '10px 0' }}>
        <Alert
          message={
            conflictResultModal.results.every(r => !r.hasConflict)
              ? '所有分支均无冲突'
              : '部分分支存在冲突'
          }
          type={
            conflictResultModal.results.every(r => !r.hasConflict)
              ? 'success'
              : 'warning'
          }
          showIcon
          style={{ marginBottom: 16 }}
        />
        {conflictResultModal.results.map((result, index) => (
          <Card
            key={index}
            size="small"
            style={{
              marginBottom: 8,
              borderLeft: `4px solid ${result.hasConflict ? '#ff4d4f' : '#52c41a'}`
            }}
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <span style={{ fontWeight: 500 }}>{result.targetBranch}</span>
              <Tag color={result.hasConflict ? 'error' : 'success'}>
                {result.hasConflict ? '有冲突' : '无冲突'}
              </Tag>
            </div>
          </Card>
        ))}
      </div>
    </Modal>
  );
}

/**
 * 变更检测进度 Modal
 */
export function ChangeDetectProgressModal({ changeDetectProgress }) {
  return (
    <Modal
      title="检测变更进度"
      open={changeDetectProgress.visible}
      footer={null}
      closable={false}
      width={500}
    >
      <div style={{ padding: '20px 0', position: 'relative' }}>
        <Progress
          percent={changeDetectProgress.total > 0 ? Math.round((changeDetectProgress.current / changeDetectProgress.total) * 100) : 0}
          status={changeDetectProgress.current < changeDetectProgress.total ? 'active' : 'success'}
          strokeWidth={22}
          format={() => ''}
        />
        <span className="progress-percent-overlay">
          {changeDetectProgress.total > 0 ? Math.round((changeDetectProgress.current / changeDetectProgress.total) * 100) : 0}%
        </span>
        <div style={{ marginTop: 16, textAlign: 'center' }}>
          {changeDetectProgress.status}
        </div>
      </div>
    </Modal>
  );
}

/**
 * 变更检测结果 Modal
 */
export function ChangeDetectResultModal({ changeDetectResultModal, setChangeDetectResultModal }) {
  return (
    <Modal
      title="变更检测结果"
      open={changeDetectResultModal.visible}
      onCancel={() => setChangeDetectResultModal({ visible: false, results: [], isSingleCommit: false, allExist: true, missingBySubject: {}, commitSubjects: [] })}
      footer={[
        <Button
          key="close"
          type="primary"
          onClick={() => setChangeDetectResultModal({ visible: false, results: [], isSingleCommit: false, allExist: true, missingBySubject: {}, commitSubjects: [] })}
        >
          关闭
        </Button>
      ]}
      width={550}
    >
      <div style={{ padding: '10px 0' }}>
        {changeDetectResultModal.allExist ? (
          // 全部存在 — 简单提示即可
          <Alert
            message="全部存在"
            description={
              changeDetectResultModal.isSingleCommit
                ? '所选提交在目标分支中均存在'
                : `所选 ${changeDetectResultModal.commitSubjects?.length || 0} 个提交在目标分支中均存在`
            }
            type="success"
            showIcon
          />
        ) : changeDetectResultModal.isSingleCommit ? (
          // 单条提交且不存在 — 按分支展示结果文本
          <div>
            <Alert
              message="部分分支不存在"
              type="error"
              showIcon
              style={{ marginBottom: 16 }}
            />
            {changeDetectResultModal.results.map((r, i) => (
              <div key={i} style={{ marginBottom: 6, fontSize: 14 }}>
                <span style={{ fontWeight: 500 }}>{r.targetBranch}:</span>{' '}
                <span style={{ color: Object.values(r.commits || {})[0] ? '#52c41a' : '#ff4d4f', fontWeight: 500 }}>
                  {Object.values(r.commits || {})[0] ? '存在' : '不存在'}
                </span>
              </div>
            ))}
          </div>
        ) : (
          // 多条提交且部分不存在 — 详细展示
          <>
            <Alert
              message="部分变更不存在"
              description={
                (() => {
                  const missing = Object.entries(changeDetectResultModal.missingBySubject || {});
                  return (
                    <div>
                      <p style={{ marginBottom: 8 }}>以下提交在部分目标分支中不存在：</p>
                      {missing.map(([subject, branches], i) => (
                        <div key={i} style={{ marginBottom: 6, padding: '6px 8px', background: '#fff2f0', borderRadius: 4 }}>
                          <div style={{ color: '#cf1322', fontWeight: 500, marginBottom: 4 }}>
                            {'\u2717'} {subject}
                          </div>
                          <div style={{ fontSize: 12, color: 'var(--app-text-secondary)' }}>
                            缺失分支: {branches.join(', ')}
                          </div>
                        </div>
                      ))}
                    </div>
                  );
                })()
              }
              type="warning"
              showIcon
              style={{ marginBottom: 16 }}
            />
            <div style={{ marginTop: 12 }}>
              <div style={{ fontSize: 13, fontWeight: 500, marginBottom: 8, color: 'var(--app-text)' }}>各分支检测详情</div>
              {changeDetectResultModal.results.map((result, index) => (
                <Card
                  key={index}
                  size="small"
                  style={{ marginBottom: 8 }}
                >
                  <div style={{ fontWeight: 500, marginBottom: 8 }}>{result.targetBranch}</div>
                  {Object.entries(result.commits || {}).map(([subject, exists], ci) => (
                    <div key={ci} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 4 }}>
                      <span style={{ fontSize: 12, flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{subject}</span>
                      <Tag color={exists ? 'success' : 'error'} style={{ flexShrink: 0, marginLeft: 8 }}>
                        {exists ? '已存在' : '不存在'}
                      </Tag>
                    </div>
                  ))}
                </Card>
              ))}
            </div>
          </>
        )}
      </div>
    </Modal>
  );
}

/**
 * 版本检测进度 Modal
 */
export function VersionDetectProgressModal({ versionDetectProgress }) {
  return (
    <Modal
      title="检测版本"
      open={versionDetectProgress.visible}
      footer={null}
      closable={false}
      maskClosable={false}
      width={500}
    >
      <div style={{ padding: '20px 0', position: 'relative' }}>
        <Progress
          percent={versionDetectProgress.total > 0 ? Math.round((versionDetectProgress.current / versionDetectProgress.total) * 100) : 0}
          status={versionDetectProgress.current < versionDetectProgress.total ? 'active' : 'success'}
          strokeWidth={22}
          format={() => ''}
        />
        <span className="progress-percent-overlay">
          {versionDetectProgress.total > 0 ? Math.round((versionDetectProgress.current / versionDetectProgress.total) * 100) : 0}%
        </span>
        <div style={{ marginTop: 16, textAlign: 'center' }}>
          {versionDetectProgress.status}
        </div>
      </div>
    </Modal>
  );
}

/**
 * 版本检测结果 Modal
 */
export function VersionDetectResultModal({ versionDetectResultModal, setVersionDetectResultModal }) {
  const formatDate = (text) => {
    if (!text) return '-';
    try {
      const d = new Date(text);
      if (isNaN(d.getTime())) return text;
      const y = d.getFullYear();
      const m = String(d.getMonth() + 1).padStart(2, '0');
      const day = String(d.getDate()).padStart(2, '0');
      return `${y}/${m}/${day}`;
    } catch {
      return text;
    }
  };

  return (
    <Modal
      title="版本检测结果"
      open={versionDetectResultModal.visible}
      onCancel={() => setVersionDetectResultModal({ visible: false, results: [] })}
      footer={[
        <Button
          key="close"
          type="primary"
          onClick={() => setVersionDetectResultModal({ visible: false, results: [] })}
        >
          关闭
        </Button>
      ]}
      width={800}
    >
      <div style={{ padding: '10px 0' }}>
        {versionDetectResultModal.results.length === 0 ? (
          <Alert message="无检测结果" type="info" showIcon />
        ) : (
          versionDetectResultModal.results.map((branchResult, index) => {
            const data = branchResult.tags || {};

            return (
              <Card
                key={index}
                size="small"
                title={<span><BranchesOutlined style={{ marginRight: 8 }} />{branchResult.targetBranch}{data.tagPattern ? <span style={{ marginLeft: 8, color: 'var(--app-text-secondary)', fontWeight: 'normal', fontSize: 12 }}>匹配范围 {data.tagPattern}</span> : null}</span>}
                style={{ marginBottom: 12 }}
              >
                {branchResult.error ? (
                  <Alert message={`查询失败: ${branchResult.error}`} type="error" showIcon />
                ) : (
                  <Table
                    dataSource={[{
                      key: 0,
                      matchedTag: data.matchedTag?.tag || '-',
                      matchedDate: data.matchedTag?.tagDate || '-',
                      latestTag: data.latestTag?.tag || '-',
                      latestDate: data.latestTag?.tagDate || '-'
                    }]}
                    columns={[
                      {
                        title: '匹配Tag',
                        dataIndex: 'matchedTag',
                        key: 'matchedTag',
                        render: (text) => text !== '-' ? <Tag color="blue">{text}</Tag> : <span style={{ color: 'var(--app-text-secondary)' }}>-</span>
                      },
                      {
                        title: '匹配时间',
                        dataIndex: 'matchedDate',
                        key: 'matchedDate',
                        width: 110,
                        render: (text) => formatDate(text)
                      },
                      {
                        title: '最新Tag',
                        dataIndex: 'latestTag',
                        key: 'latestTag',
                        render: (text) => text !== '-' ? <Tag color="green">{text}</Tag> : <span style={{ color: 'var(--app-text-secondary)' }}>-</span>
                      },
                      {
                        title: '最新时间',
                        dataIndex: 'latestDate',
                        key: 'latestDate',
                        width: 110,
                        render: (text) => formatDate(text)
                      }
                    ]}
                    pagination={false}
                    size="small"
                  />
                )}
              </Card>
            );
          })
        )}
      </div>
    </Modal>
  );
}

/**
 * 分支切换 Modal
 *
 * 搜索使用 fzf 风格子序列匹配：输入 fld 可匹配 fix/lirs/dev，
 * 输入 fiv 也能匹配（不要求连续）；支持 ↑/↓ 选择、Enter 确认。
 */
/**
 * 强制推送确认弹窗：必须输入「确认」才能点击确定，防止误操作覆盖远程历史。
 */
export function ForcePushModal({
  open, remoteRef, input, loading, onChangeInput, onOk, onCancel,
}) {
  const confirmed = input.trim() === '确认';

  return (
    <Modal
      title="强制推送远程分支"
      rootClassName="app-themed-modal"
      open={open}
      onOk={onOk}
      onCancel={onCancel}
      okText="确定"
      cancelText="取消"
      confirmLoading={loading}
      width={520}
      maskClosable={!loading}
      keyboard={!loading}
      okButtonProps={{ danger: true, disabled: !confirmed }}
    >
      <div style={{ fontSize: 13, lineHeight: 1.8, color: 'var(--app-text-secondary)' }}>
        本地提交已压缩完成。是否强制推送远程分支{' '}
        <b style={{ color: 'var(--app-text)' }}>{remoteRef || '远程分支'}</b>？
      </div>
      <div style={{ marginTop: 8, fontSize: 13, lineHeight: 1.8, color: 'var(--app-text-secondary)' }}>
        强制推送会覆盖远程分支历史，请确认没有其他人正在基于该分支工作。
        请在下方输入「确认」后点击「确定」。
      </div>
      <Input
        style={{ marginTop: 12 }}
        value={input}
        onChange={(event) => onChangeInput(event.target.value)}
        placeholder="请输入 确认"
        disabled={loading}
        onPressEnter={() => {
          if (confirmed && !loading) onOk();
        }}
      />
    </Modal>
  );
}

/**
 * 合并提交（压缩）弹窗。
 * 提交信息默认取最早的一条选中提交，描述默认取其余选中提交的标题。
 * 目标分支不是仓库当前分支时（switchNeeded），额外提示会先切换、完成后自动切回。
 */
export function SquashCommitsModal({
  open, count, title, description, loading,
  switchNeeded, targetBranch, switchBackBranch,
  onChangeTitle, onChangeDescription, onOk, onCancel,
}) {
  return (
    <Modal
      title="合并提交"
      rootClassName="app-themed-modal"
      open={open}
      onOk={onOk}
      onCancel={onCancel}
      okText="合并提交"
      cancelText="取消"
      confirmLoading={loading}
      width={560}
      maskClosable={!loading}
      keyboard={!loading}
    >
      <div style={{ marginBottom: 16, fontSize: 12, lineHeight: 1.7, color: 'var(--app-text-secondary)' }}>
        将把选中的 {count} 条提交压缩为一条本地提交（仅改写本地历史，不会自动推送）。
      </div>
      {switchNeeded ? (
        <div style={{ marginBottom: 16, fontSize: 12, lineHeight: 1.7, color: 'var(--app-text-secondary)' }}>
          合并时会先切换到分支{' '}
          <b style={{ color: 'var(--app-text)' }}>{targetBranch}</b>，完成后自动切回原分支{' '}
          <b style={{ color: 'var(--app-text)' }}>{switchBackBranch}</b>。
          请保持工作区没有未提交的改动，否则会中止本次操作。
        </div>
      ) : null}
      <div style={{ marginBottom: 8, fontWeight: 500 }}>提交信息</div>
      <Input
        value={title}
        onChange={(event) => onChangeTitle(event.target.value)}
        placeholder="压缩后的提交标题"
        maxLength={200}
        disabled={loading}
      />
      <div style={{ marginTop: 16, marginBottom: 8, fontWeight: 500 }}>提交描述</div>
      <Input.TextArea
        value={description}
        onChange={(event) => onChangeDescription(event.target.value)}
        placeholder="提交描述（默认取其余选中提交的标题）"
        autoSize={{ minRows: 5, maxRows: 10 }}
        disabled={loading}
      />
    </Modal>
  );
}

// 分支切换列表：固定行高（react-window v2 虚拟化需要），列表上限 360px
const BRANCH_ROW_HEIGHT = 44;
const BRANCH_LIST_MAX_HEIGHT = 360;

/**
 * 虚拟化分支行：只渲染可见区域的行，几千个分支也能秒开。
 * react-window v2 会传入 index / style，其余来自 rowProps。
 */
function BranchSwitcherRow({
  index, style, items, selectedViewBranch, currentBranch, originalBranch, onSelect,
}) {
  const item = items[index];
  if (!item) return null;
  const { branch, ranges } = item;
  const selected = selectedViewBranch === branch;

  return (
    <div style={{ ...style, padding: '4px 0' }}>
      <div
        className={`branch-switcher-item${selected ? ' branch-switcher-item-selected' : ''}`}
        onClick={() => onSelect(branch)}
        style={{
          height: BRANCH_ROW_HEIGHT - 8,
          padding: '0 12px',
          cursor: 'pointer',
          background: selected ? 'var(--app-accent-soft)' : 'transparent',
          border: selected ? '1px solid var(--app-accent)' : '1px solid transparent',
          borderRadius: 4,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          overflow: 'hidden',
        }}
        onMouseEnter={(e) => {
          if (!selected) e.currentTarget.style.background = 'var(--app-hover-bg)';
        }}
        onMouseLeave={(e) => {
          if (!selected) e.currentTarget.style.background = 'transparent';
        }}
      >
        <span className="branch-item-name" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0 }}>
          <BranchesOutlined style={{ marginRight: 8 }} />
          <HighlightedText text={branch} ranges={ranges} />
        </span>
        <Space size="small" style={{ flexShrink: 0 }}>
          {branch === currentBranch && (
            <Tag color="green" style={{ margin: 0 }}>当前</Tag>
          )}
          {branch === originalBranch && branch !== currentBranch && (
            <Tag color="blue" style={{ margin: 0 }}>初始</Tag>
          )}
        </Space>
      </div>
    </div>
  );
}

// Modal 关闭时会缓存内容。将滚动和行数放在同一组件中，避免重开时用完整列表的
// 下标操作上一次搜索留下的短列表。异步加载完成后也要等列表元素挂载再定位。
function BranchSwitcherList({ opened, items, selectedViewBranch, currentBranch, originalBranch, onSelect }) {
  const [list, setList] = useListCallbackRef(null);

  React.useEffect(() => {
    if (!opened || !list?.element) return;
    const index = items.findIndex((item) => item.branch === selectedViewBranch);
    if (index >= 0) list.scrollToRow({ index, align: 'smart' });
  }, [opened, list, items, selectedViewBranch]);

  return (
    <VirtualList
      listRef={setList}
      rowCount={items.length}
      rowHeight={BRANCH_ROW_HEIGHT}
      rowComponent={BranchSwitcherRow}
      rowProps={{ items, selectedViewBranch, currentBranch, originalBranch, onSelect }}
      overscanCount={8}
      style={{
        height: Math.min(items.length * BRANCH_ROW_HEIGHT, BRANCH_LIST_MAX_HEIGHT),
        width: '100%',
      }}
    />
  );
}

export function BranchSwitcherModal({
  branchSwitcherVisible, setBranchSwitcherVisible,
  branchSearchText, setBranchSearchText,
  branches, branchesLoading,
  selectedViewBranch, setSelectedViewBranch,
  setViewBranch, setSelectedCommits, setSearchText, setShowMyCommits,
  currentBranch, originalBranch
}) {
  const searchInputRef = React.useRef(null);
  const [opened, setOpened] = React.useState(false);

  // 分支数量有限（通常几十到几百），每次输入直接重算即可（单次 < 1ms）
  const filteredBranches = React.useMemo(
    () => searchBranches(branches, branchSearchText),
    [branches, branchSearchText]
  );

  // 搜索后若当前选中项不在结果里，自动选中第一个匹配项，
  // 保证「输入 → 高亮首个结果 → Enter 切换」的连贯体验
  React.useEffect(() => {
    if (!branchSwitcherVisible) return;
    if (filteredBranches.length === 0) return;
    if (!filteredBranches.some((item) => item.branch === selectedViewBranch)) {
      setSelectedViewBranch(filteredBranches[0].branch);
    }
  }, [branchSwitcherVisible, filteredBranches, selectedViewBranch, setSelectedViewBranch]);

  // 弹窗打开时自动聚焦搜索框，方便直接输入
  React.useEffect(() => {
    if (!branchSwitcherVisible) return undefined;
    const timer = setTimeout(() => searchInputRef.current?.focus?.(), 50);
    return () => clearTimeout(timer);
  }, [branchSwitcherVisible]);

  // 键盘移动选中项时，保证其滚动到可视区域（虚拟列表用命令式 API）。
  // 使用 requestAnimationFrame 等 VirtualList 完成本轮布局与内部回调刷新后再滚动，
  // 避免搜索缩小列表后重新打开弹窗时，react-window v2 仍持有旧 itemCount 抛出 RangeError。
  React.useEffect(() => {
    if (!branchSwitcherVisible) return undefined;
    const index = filteredBranches.findIndex((item) => item.branch === selectedViewBranch);
    if (index < 0 || index >= filteredBranches.length) return undefined;
    const rafId = requestAnimationFrame(() => {
      try {
        listRef.current?.scrollToRow?.({ index, align: 'smart' });
      } catch (error) {
        console.warn('[BranchSwitcherModal] scrollToRow 失败:', error);
      }
    });
    return () => cancelAnimationFrame(rafId);
  }, [selectedViewBranch, branchSwitcherVisible, filteredBranches]);

  const handleConfirm = () => {
    // 正常流程下选中项一定在结果中；兜底取第一个匹配项
    const targetBranch = filteredBranches.some((item) => item.branch === selectedViewBranch)
      ? selectedViewBranch
      : filteredBranches[0]?.branch;

    setBranchSearchText('');
    setBranchSwitcherVisible(false);

    if (!targetBranch) return;
    setViewBranch(targetBranch);
    setSelectedCommits([]);
    setSearchText('');
    setShowMyCommits(false);
  };

  const handleKeyDown = (event) => {
    // 中文输入法组合态下的 Enter/方向键不参与导航
    if (event.nativeEvent?.isComposing) return;

    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (filteredBranches.length === 0) return;

      const currentIndex = filteredBranches.findIndex((item) => item.branch === selectedViewBranch);
      let nextIndex;
      if (currentIndex < 0) {
        nextIndex = event.key === 'ArrowDown' ? 0 : filteredBranches.length - 1;
      } else {
        const delta = event.key === 'ArrowDown' ? 1 : -1;
        nextIndex = Math.min(Math.max(currentIndex + delta, 0), filteredBranches.length - 1);
      }
      setSelectedViewBranch(filteredBranches[nextIndex].branch);
      return;
    }

    if (event.key === 'Enter') {
      event.preventDefault();
      handleConfirm();
    }
  };

  return (
    <Modal
      title="切换分支 (仅切换视图，不切换当前分支)"
      rootClassName="app-themed-modal"
      open={branchSwitcherVisible}
      destroyOnHidden
      onOk={handleConfirm}
      onCancel={() => {
        setBranchSearchText('');
        setBranchSwitcherVisible(false);
      }}
      okText="确认切换"
      cancelText="取消"
      width={500}
    >
      <div onKeyDown={handleKeyDown}>
        <Search
          ref={searchInputRef}
          placeholder="搜索分支（支持 fld 跨字符匹配）..."
          value={branchSearchText}
          onChange={(e) => setBranchSearchText(e.target.value)}
          style={{ marginBottom: 12 }}
          prefix={<SearchOutlined />}
          allowClear
        />
        {branchSearchText ? (
          <div style={{ marginBottom: 8, fontSize: 12, color: 'var(--app-text-tertiary)' }}>
            匹配 {filteredBranches.length} / 共 {branches.length} 个分支
          </div>
        ) : null}
        {branchesLoading ? (
          <div style={{ textAlign: 'center', padding: '28px 0', color: 'var(--app-text-secondary)' }}>
            <Spin />
            <div style={{ marginTop: 10, fontSize: 12 }}>正在加载分支列表…</div>
          </div>
        ) : filteredBranches.length === 0 ? (
          <div style={{ textAlign: 'center', padding: '20px', color: 'var(--app-text-secondary)' }}>
            {branchSearchText ? '未找到匹配的分支' : '暂无可用分支'}
          </div>
        ) : (
          <>
            <BranchSwitcherList
              opened={opened}
              items={filteredBranches}
              selectedViewBranch={selectedViewBranch}
              currentBranch={currentBranch}
              originalBranch={originalBranch}
              onSelect={setSelectedViewBranch}
            />
            <div style={{ marginTop: 8, fontSize: 12, color: 'var(--app-text-tertiary)', textAlign: 'right' }}>
              ↑↓ 选择 · Enter 确认
            </div>
          </>
        )}
      </div>
    </Modal>
  );
}
