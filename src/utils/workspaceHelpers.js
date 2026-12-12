import React from 'react';
import { Button, Input, Select, Tag, Divider, Alert, Checkbox } from 'antd';

import { message, modal } from './feedback';

import { CodeOutlined, BranchesOutlined, FileTextOutlined } from '@ant-design/icons';

// 生成随机分支名后缀（a-z, 0-9）
export const generateRandomBranchSuffix = (length = 8) => {
  const chars = 'abcdefghijklmnopqrstuvwxyz0123456789';
  let result = '';
  for (let i = 0; i < length; i++) {
    result += chars[Math.floor(Math.random() * chars.length)];
  }
  return result;
};

/**
 * 将 commit hash 列表按「在界面提交列表中的显示位置」逆序排列（列表靠后的先执行）。
 *
 * 批量 cherry-pick 必须从最早的提交开始顺序应用：界面提交列表是最新在前，
 * 用户从上往下勾选时数组是越选越旧的逆序，直接应用会导致最新提交先被遴选，
 * 依赖旧提交的变更时可能产生错误结果或冲突。
 *
 * 这里刻意不使用提交时间排序，只依据提交在当前列表中的位置：
 * 不受 git log.date 配置（如 relative 导致时间解析失败）、提交时间相同、
 * 分页与搜索多数据源等影响，界面看到什么顺序就按它的逆序执行。
 *
 * 不在列表中的 hash 保持原相对顺序附加在末尾，不丢失。
 * @param {string[]} hashes - commit hash 列表（如 selectedCommits）
 * @param {Array<{hash: string}>} commitList - 当前界面显示的提交列表（顺序即显示顺序）
 * @returns {string[]} 按列表位置逆序排列后的 hash 列表
 */
export const sortCommitsByListOrderDesc = (hashes, commitList) => {
  const indexOfHash = new Map();
  (commitList || []).forEach((commit, index) => {
    if (commit?.hash && !indexOfHash.has(commit.hash)) {
      indexOfHash.set(commit.hash, index);
    }
  });

  const sortable = [];
  const fallback = [];
  for (const hash of hashes) {
    const index = indexOfHash.get(hash);
    if (index === undefined) {
      // 不在当前列表中（如翻页/刷新后已被移除），保持原相对顺序
      fallback.push(hash);
    } else {
      sortable.push({ hash, index });
    }
  }

  // 列表越靠后（越旧）的越先执行
  sortable.sort((a, b) => b.index - a.index);
  return [...sortable.map((item) => item.hash), ...fallback];
};

// 跳过/终止对话框（cherry-pick 失败时使用）
export const showSkipAbortDialog = async (title, content) => {
  return await new Promise((resolve) => {
    modal.confirm({
      title: title || 'Cherry-pick 失败',
      content: content || <div><p>请选择操作：</p></div>,
      okText: '跳过此分支',
      cancelText: '终止操作',
      onOk: () => resolve('skip'),
      onCancel: () => resolve('abort'),
      okButtonProps: { style: { background: '#4F46E5' } },
      cancelButtonProps: { style: { background: '#ff4d4f' } }
    });
  });
};

// pull/远程覆盖 三选一弹窗：返回 'pull' | 'reset' | 'cancel'
export const showPullChoiceDialog = async (branch, aheadCount, behindCount) => {
  return await new Promise((resolve) => {
    let instance;
    let resolved = false;
    const finish = (val) => {
      if (resolved) return;
      resolved = true;
      resolve(val);
      instance?.destroy();
    };
    instance = modal.confirm({
      title: `拉取远程更新：${branch}`,
      content: (
        <div>
          <p>本地有 <strong>{aheadCount}</strong> 个未推送提交，远程有 <strong>{behindCount}</strong> 个新提交尚未拉取。</p>
          <p>请选择拉取方式：</p>
          <div style={{ display: 'flex', gap: 12, marginTop: 16, justifyContent: 'flex-end' }}>
            <Button onClick={() => finish('pull')}>合并拉取（保留本地提交）</Button>
            <Button danger onClick={() => finish('reset')}>远程覆盖（丢弃本地提交）</Button>
          </div>
        </div>
      ),
      okButtonProps: { style: { display: 'none' } },
      cancelText: '取消',
      onCancel: () => finish('cancel'),
    });
  });
};

// 远程分支冲突时可选的处理策略文案（供弹窗与后续提示统一使用）
export const MERGE_BRANCH_CONFLICT_STRATEGY_LABELS = {
  merge: '合并到已有分支',
  rename: '生成新分支名',
  skip: '跳过'
};

// 可被「后续分支沿用相同策略」记录的策略（删除远程/终止属于危险或结束操作，不记录）
const REMEMBERABLE_CONFLICT_ACTIONS = Object.keys(MERGE_BRANCH_CONFLICT_STRATEGY_LABELS);

/**
 * 远程分支冲突时的五选项对话框
 * @param {string} branchName - 本次准备创建的合并分支名
 * @param {{type: string, conflictingBranch: string, index?: number, total?: number}} conflictInfo
 *        index/total 用于在多目标分支场景下提示当前进度
 * @returns {Promise<{action: string, applyToAll: boolean}>}
 *        action: 'merge' | 'rename' | 'skip' | 'delete-remote' | 'abort'
 *        applyToAll: 用户勾选了「后续分支沿用相同策略」
 */
export const showMergeBranchConflictDialog = async (branchName, conflictInfo) => {
  const { type, conflictingBranch, index, total } = conflictInfo;
  const isExactMatch = type === 'exact';
  const showBatchHint = typeof index === 'number' && typeof total === 'number' && total > 1;

  const description = isExactMatch
    ? (<p>远程仓库已存在分支 <strong style={{ color: '#4F46E5' }}>{conflictingBranch}</strong>，请选择处理方式：</p>)
    : (<div>
        <p>无法创建分支 <strong style={{ color: '#ff4d4f' }}>{branchName}</strong></p>
        <p>因为已有分支 <strong style={{ color: '#4F46E5' }}>{conflictingBranch}</strong> 存在（git 不允许分支路径互为前缀），请选择处理方式：</p>
      </div>);

  const batchHint = showBatchHint
    ? (<p style={{ color: '#666', fontSize: 12, marginBottom: 8 }}>
        共 {total} 个目标分支，当前为第 {index} 个；后续分支若遇到同样的冲突会再次弹窗询问，可勾选下方选项统一处理。
      </p>)
    : null;

  return await new Promise((resolve) => {
    let actionResolved = false;
    let applyToAll = false;
    const onAction = (action) => {
      if (actionResolved) return;
      actionResolved = true;
      // 仅「合并到已有分支 / 生成新分支名 / 跳过」可被记住，避免后续分支被批量删除远程或终止
      const remember = applyToAll && REMEMBERABLE_CONFLICT_ACTIONS.includes(action);
      destroy();
      resolve({ action, applyToAll: remember });
    };

    const { destroy } = modal.confirm({
      title: '远程分支冲突',
      width: 750,
      bodyStyle: { padding: '20px 24px', minHeight: 100 },
      content: (
        <div>
          {batchHint}
          {description}
        </div>
      ),
      footer: (
        <div style={{ marginTop: 16 }}>
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, flexWrap: 'nowrap' }}>
            <Button type="primary" onClick={() => onAction('merge')}>
              合并到已有分支
            </Button>
            <Button onClick={() => onAction('rename')}>
              生成新分支名
            </Button>
            <Button onClick={() => onAction('skip')}>
              跳过
            </Button>
            <Button danger onClick={() => onAction('delete-remote')}>
              删除远程并重建
            </Button>
            <Button danger onClick={() => onAction('abort')}>
              终止
            </Button>
          </div>
          <div style={{ marginTop: 12, textAlign: 'left' }}>
            <Checkbox
              defaultChecked={false}
              onChange={(e) => { applyToAll = e.target.checked; }}
            >
              后续分支沿用相同策略
              <span style={{ color: '#999' }}>（本次选择「合并到已有分支 / 生成新分支名 / 跳过」时生效，后续冲突不再逐条询问）</span>
            </Checkbox>
          </div>
        </div>
      ),
      closable: true,
      maskClosable: true,
      onCancel: () => onAction('abort')
    });
  });
};

// 合规邮箱域名
const COMPLIANT_EMAIL_DOMAIN = '@landray.com.cn';

// 校验提交的 author 邮箱是否合规，返回 { valid: commit[], invalid: commit[] }
export const validateAuthorEmails = (commits) => {
  const valid = [];
  const invalid = [];
  for (const commit of commits) {
    if (commit.author_email?.endsWith(COMPLIANT_EMAIL_DOMAIN)) {
      valid.push(commit);
    } else {
      invalid.push(commit);
    }
  }
  return { valid, invalid };
};

// author 邮箱不合规弹窗：展示不合规提交清单，让用户输入统一替换邮箱
// 返回用户确认的邮箱字符串，取消返回 null
export const showAuthorEmailDialog = async (invalidCommits, defaultEmail = '') => {
  return await new Promise((resolve) => {
    let inputValue = defaultEmail;

    const { destroy } = modal.confirm({
      title: '检测到不合规的提交作者邮箱',
      width: 700,
      bodyStyle: { padding: '20px 24px' },
      content: (
        <div>
          <p>以下 {invalidCommits.length} 个提交的 author 邮箱不属于 {COMPLIANT_EMAIL_DOMAIN} 域，遴选后将替换为下方输入的邮箱（作者姓名保留不变）：</p>
          <div style={{
            maxHeight: 200,
            overflowY: 'auto',
            border: '1px solid #d9d9d9',
            borderRadius: 4,
            padding: 8,
            backgroundColor: '#fafafa',
            marginBottom: 16
          }}>
            {invalidCommits.slice(0, 10).map((commit) => (
              <div key={commit.hash} style={{ fontSize: 12, marginBottom: 6 }}>
                <strong>{commit.author_name}</strong> &lt;{commit.author_email || '无邮箱'}&gt;
                <span style={{ color: '#999', marginLeft: 8 }}>{commit.hash.substring(0, 8)}</span>
                <div style={{ color: '#666' }}>{commit.message?.substring(0, 50)}</div>
              </div>
            ))}
            {invalidCommits.length > 10 && (
              <div style={{ fontSize: 12, color: '#666' }}>
                ... 还有 {invalidCommits.length - 10} 个提交
              </div>
            )}
          </div>
          <div style={{ marginBottom: 8 }}>请输入替换邮箱（须以 {COMPLIANT_EMAIL_DOMAIN} 结尾）：</div>
          <Input
            placeholder={`例如: zhangsan${COMPLIANT_EMAIL_DOMAIN}`}
            defaultValue={defaultEmail}
            onChange={(e) => { inputValue = e.target.value; }}
          />
        </div>
      ),
      footer: (
        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 16 }}>
          <Button onClick={() => { destroy(); resolve(null); }}>
            取消操作
          </Button>
          <Button type="primary" onClick={() => {
            const email = inputValue.trim();
            if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !email.endsWith(COMPLIANT_EMAIL_DOMAIN)) {
              message.error(`请输入合法的 ${COMPLIANT_EMAIL_DOMAIN} 邮箱`);
              return;
            }
            destroy();
            resolve(email);
          }}>
            确认
          </Button>
        </div>
      ),
      closable: false,
      maskClosable: false
    });
  });
};

// 校验选中提交的 author 邮箱合规性，不合规时弹窗获取替换邮箱并处理默认值保存
// 返回 { proceed, invalidAuthorMap, replacementEmail }：
//   proceed=false 表示用户取消，应终止整个操作
//   invalidAuthorMap 为 hash -> 原作者名 的 Map（全部合规时为 null）
export const ensureAuthorEmailCompliance = async ({ commits, settings, setSettings }) => {
  const { invalid } = validateAuthorEmails(commits);
  if (invalid.length === 0) {
    return { proceed: true, invalidAuthorMap: null, replacementEmail: null };
  }

  const savedDefault = settings.authorReplaceEmail || '';
  const replacementEmail = await showAuthorEmailDialog(invalid, savedDefault);
  if (replacementEmail === null) {
    return { proceed: false, invalidAuthorMap: null, replacementEmail: null };
  }

  // 与配置默认值不一致时，询问是否保存为默认值
  if (replacementEmail !== savedDefault) {
    const shouldSave = await new Promise((resolve) => {
      modal.confirm({
        title: '保存默认替换邮箱',
        content: `是否将 ${replacementEmail} 保存为默认替换邮箱？下次校验时将作为输入框默认值。`,
        okText: '保存',
        cancelText: '不保存',
        onOk: () => resolve(true),
        onCancel: () => resolve(false),
      });
    });
    if (shouldSave) {
      const newSettings = { ...settings, authorReplaceEmail: replacementEmail };
      await window.electronAPI.settings.save(newSettings);
      setSettings?.(newSettings);
      message.success('默认替换邮箱已保存');
    }
  }

  const invalidAuthorMap = new Map(invalid.map(c => [c.hash, c.author_name]));
  return { proceed: true, invalidAuthorMap, replacementEmail };
};

// 根据合并类型获取目标分支列表
export const getTargetBranches = (mergeType, settings, customBranchInputs) => {
  switch (mergeType) {
    case 'test':
      return settings.testBranches?.split('\n').filter(Boolean) || [];
    case 'release':
      return settings.releaseBranches?.split('\n').filter(Boolean) || [];
    case 'bug':
      return settings.bugTestBranches?.split('\n').filter(Boolean) || [];
    case 'custom':
      return customBranchInputs.map(b => b.trim()).filter(Boolean);
    default:
      return [];
  }
};

/**
 * Modal.confirm 的 content 是静态 JSX：外层局部变量变化不会触发重新渲染。
 * Select 若直接写成 value={局部变量}，会变成「受控但永不更新」——
 * 用户点选其它选项后显示值仍停在初始项，表现为「点击没有反应」。
 * 这里用组件内部 state 承载选择值，选择后自身重渲染，同时通过 onChange 回传调用方。
 */
const SelectWithState = ({ value: initialValue, options, placeholder, onChange }) => {
  const [value, setValue] = React.useState(initialValue || undefined);
  return (
    <Select
      style={{ width: '100%' }}
      value={value}
      placeholder={placeholder}
      onChange={(next) => {
        setValue(next);
        onChange(next);
      }}
      options={options}
    />
  );
};

/**
 * 遴选时遇到冲突的分支已收集并跳过，分支循环结束后询问用户如何统一处理这些分支。
 * @param {Object} params
 * @param {string[]} params.conflictBranches - 遴选时存在冲突、被跳过的分支
 * @param {string[]} params.cleanBranches - 遴选完成、已推送的分支
 * @param {Array<{id: string, label: string}>} params.aiTools - 本机可用的 AI 工具
 * @returns {Promise<{strategy: 'agent'|'manual', tool: Object|null}|null>} null 表示用户取消（跳过这些冲突分支）
 */
export const promptConflictStrategy = ({ conflictBranches, cleanBranches, aiTools = [] }) => {
  return new Promise((resolve) => {
    let selectedToolId = aiTools[0]?.id || '';
    const hasTools = aiTools.length > 0;
    const selectedTool = () => aiTools.find((tool) => tool.id === selectedToolId) || null;

    const { destroy } = modal.confirm({
      title: '以下目标分支遴选时存在冲突',
      width: 600,
      styles: { body: { padding: '20px 24px' } },
      content: (
        <div>
          <div style={{ marginBottom: 12 }}>
            <Tag color="red">有冲突 {conflictBranches.length} 个</Tag>
            <Tag color="green">已成功 {cleanBranches.length} 个</Tag>
          </div>
          {conflictBranches.length > 0 && (
            <div style={{ marginBottom: 10 }}>
              <div style={{ fontSize: 13, color: '#cf1322', marginBottom: 4 }}>已跳过、待统一处理的冲突分支：</div>
              <div style={{ maxHeight: 120, overflow: 'auto' }}>
                {conflictBranches.map((branch) => (
                  <div key={branch} style={{ fontFamily: 'Monaco, Consolas, monospace', fontSize: 12 }}>
                    · {branch}
                  </div>
                ))}
              </div>
            </div>
          )}
          {cleanBranches.length > 0 && (
            <div style={{ marginBottom: 10 }}>
              <div style={{ fontSize: 13, color: '#389e0d', marginBottom: 4 }}>已遴选完成并推送：</div>
              <div style={{ maxHeight: 100, overflow: 'auto' }}>
                {cleanBranches.map((branch) => (
                  <div key={branch} style={{ fontFamily: 'Monaco, Consolas, monospace', fontSize: 12 }}>
                    · {branch}
                  </div>
                ))}
              </div>
            </div>
          )}

          <Divider style={{ margin: '12px 0' }} />

          <div style={{ fontSize: 13, marginBottom: 8 }}>冲突处理方式：</div>
          <div style={{ fontSize: 12, color: '#8c8c8c', marginBottom: 10 }}>
            <div>· 自动处理：遴选遇到冲突时直接调用下面的 AI 工具合并，成功则继续，失败会自动转为手动</div>
            <div>· 手动处理：每次冲突都弹出冲突窗口，由你决定如何解决（与现在一致）</div>
          </div>
          {hasTools ? (
            <SelectWithState
              value={selectedToolId}
              options={aiTools.map((tool) => ({ label: tool.label, value: tool.id }))}
              onChange={(value) => { selectedToolId = value; }}
            />
          ) : (
            <Alert
              type="info"
              showIcon
              message="未检测到可用的 AI 工具"
              description="可在「应用设置 → Agent代理」中查看安装状态，本次只能手动处理冲突。"
            />
          )}
        </div>
      ),
      footer: (
        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 16 }}>
          <Button onClick={() => { destroy(); resolve(null); }}>
            跳过冲突分支
          </Button>
          <Button onClick={() => { destroy(); resolve({ strategy: 'manual', tool: null }); }}>
            手动处理
          </Button>
          <Button
            type="primary"
            disabled={!hasTools}
            onClick={() => { destroy(); resolve({ strategy: 'agent', tool: selectedTool() }); }}
          >
            AI 自动处理
          </Button>
        </div>
      ),
      closable: false,
      maskClosable: false
    });
  });
};

/**
 * 操作前统一处理工作区改动：有未提交改动时自动 stash。
 *
 * 若仓库正处于未解决的合并冲突（unmerged paths），git 不允许 stash
 * （会报 "needs merge" / "could not write index"），此时中止操作并给出明确提示，
 * 不再把晦涩的 git 原文抛给用户。
 * @param {string} stashMessage - stash 记录的信息
 * @returns {Promise<{ok: boolean, stashed: boolean}>} ok=false 表示应中止当前操作
 */
export const stashUncommittedChangesIfNeeded = async (stashMessage) => {
  const hasUncommitted = await window.electronAPI.git.hasUncommittedChanges();
  if (!hasUncommitted) {
    return { ok: true, stashed: false };
  }

  const unmergedResult = await window.electronAPI.git.getUnmergedFiles();
  const files = unmergedResult?.files || [];
  if (files.length > 0) {
    console.error('[stashUncommittedChangesIfNeeded] 仓库存在未解决的合并冲突，中止操作。冲突文件:', files);
    await new Promise((resolve) => {
      modal.error({
        title: '无法继续：仓库存在未解决的合并冲突',
        width: 640,
        styles: { body: { padding: '20px 24px' } },
        content: (
          <div>
            <p>有 {files.length} 个文件处于未解决的合并冲突状态，此时无法自动暂存改动（git 不允许）。</p>
            <div style={{
              maxHeight: 200,
              overflowY: 'auto',
              border: '1px solid #d9d9d9',
              borderRadius: 4,
              padding: 8,
              backgroundColor: '#fafafa',
              marginBottom: 12
            }}>
              {files.slice(0, 50).map((file) => (
                <div key={file} style={{ fontSize: 12, marginBottom: 4, wordBreak: 'break-all' }}>{file}</div>
              ))}
              {files.length > 50 && (
                <div style={{ fontSize: 12, color: '#666' }}>... 还有 {files.length - 50} 个文件</div>
              )}
            </div>
            <p style={{ marginBottom: 0 }}>
              请先解决这些冲突，或在命令行执行 <code>git merge --abort</code> 放弃本次合并，然后重新操作。
            </p>
          </div>
        ),
        okText: '知道了',
        onOk: () => resolve(),
        afterClose: () => resolve()
      });
    });
    return { ok: false, stashed: false };
  }

  console.log(`[stashUncommittedChangesIfNeeded] 检测到未提交的更改，自动 stash: ${stashMessage}`);
  await window.electronAPI.git.stashCreate(stashMessage);
  message.info('已自动暂存未提交的更改');
  return { ok: true, stashed: true };
};

// 验证自定义分支是否存在，返回 { valid: string[], invalid: string[] }
export const validateCustomBranches = async (branchNames) => {
  await window.electronAPI.git.fetch();
  const allBranches = await window.electronAPI.git.getBranches();

  const valid = [];
  const invalid = [];

  for (const branch of branchNames) {
    if (allBranches.includes(branch)) {
      valid.push(branch);
    } else {
      try {
        await window.electronAPI.git.fetchBranch(branch);
        valid.push(branch);
      } catch {
        invalid.push(branch);
      }
    }
  }

  return { valid, invalid };
};

/**
 * custom 模式下同名分支存在于多个远程仓库时，让用户选择要推送到的远程仓库。
 * 此时分支名是确定的（与目标分支同名），只需要确认远程仓库。
 * @param {{branch: string, candidates: string[]}} params
 * @returns {Promise<string|null>} 返回远程仓库名；null 表示用户选择跳过该分支
 */
export const promptRemoteSelectForBranch = ({ branch, candidates }) => {
  return new Promise((resolve) => {
    const options = (candidates || []).map((name) => ({ label: name, value: name }));
    let selectedRemote = options[0]?.value || '';

    const { destroy } = modal.confirm({
      title: '请选择目标分支所属的远程仓库',
      width: 480,
      styles: { body: { padding: '20px 24px' } },
      content: (
        <div>
          <p>分支 {branch} 在以下远程仓库中都存在，请确认要推送到的远程仓库：</p>
          <SelectWithState
            value={selectedRemote}
            placeholder="请选择远程仓库"
            options={options}
            onChange={(value) => { selectedRemote = value; }}
          />
        </div>
      ),
      footer: (
        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 16 }}>
          <Button onClick={() => { destroy(); resolve(null); }}>
            跳过该分支
          </Button>
          <Button type="primary" onClick={() => {
            if (!selectedRemote) {
              message.error('请选择远程仓库');
              return;
            }
            destroy();
            resolve(selectedRemote);
          }}>
            确认
          </Button>
        </div>
      ),
      closable: false,
      maskClosable: false
    });
  });
};

/**
 * 解析目标分支所属的远程仓库与远程分支名（custom 模式的所有操作共用）。
 * 识别顺序由主进程完成：upstream 配置 → 远程跟踪引用；多个远程仓库都有同名分支时
 * 弹窗让用户选一次；识别不到时回退 origin（提测/Bug提测/入库等固定 origin 的模式无需调用）。
 * @param {string} branch - 目标分支名
 * @param {string} [logPrefix] - 日志前缀，便于区分调用方
 * @returns {Promise<{remote: string, remoteBranch: string, source: string}|null>} null 表示用户取消（跳过该分支）
 */
export const resolveBranchTargetForBranch = async (branch, logPrefix = 'resolveBranchTarget') => {
  let resolved = null;
  try {
    resolved = await window.electronAPI.git.resolvePushTarget(branch);
  } catch (e) {
    console.warn(`[${logPrefix}] 解析 ${branch} 的远程仓库失败: ${e.message}，回退 origin`);
    return { remote: 'origin', remoteBranch: branch, source: 'fallback' };
  }

  if (resolved?.ok) {
    console.log(`[${logPrefix}] ${branch} 的远程仓库已识别(${resolved.source}): ${resolved.remote}/${resolved.remoteBranch}`);
    return { remote: resolved.remote, remoteBranch: resolved.remoteBranch, source: resolved.source };
  }

  if (resolved?.source === 'ambiguous') {
    const chosen = await promptRemoteSelectForBranch({ branch, candidates: resolved.candidates });
    if (!chosen) {
      return null;
    }
    console.log(`[${logPrefix}] 用户选择 ${branch} 的远程仓库: ${chosen}`);
    return { remote: chosen, remoteBranch: branch, source: 'manual' };
  }

  console.warn(`[${logPrefix}] 无法识别 ${branch} 的远程仓库(${resolved?.source || 'unknown'})，回退 origin`);
  return { remote: 'origin', remoteBranch: branch, source: 'fallback' };
};

// 从提交记录中提取问题单号
export const extractIssueNumber = (commits) => {
  const timestamp = new Date().toISOString();
  console.log(`[${timestamp}] [extractIssueNumber] 开始提取问题单号`);
  console.log(`[${timestamp}] [extractIssueNumber] 提交数量: ${commits?.length || 0}`);
  
  if (!commits || commits.length === 0) {
    console.log(`[${timestamp}] [extractIssueNumber] 没有提交记录，返回null`);
    return null;
  }

  // 匹配格式：#XXX-数字，例如 #MKR-1970, #ISSUE-123
  const issuePattern = /#([A-Z]+-\d+)/i;
  
  for (let i = 0; i < commits.length; i++) {
    const commit = commits[i];
    const message = commit.message || '';
    
    console.log(`[${timestamp}] [extractIssueNumber] 检查提交 ${i + 1}: ${message.substring(0, 50)}...`);
    
    const match = message.match(issuePattern);
    if (match) {
      const issueNumber = match[1];
      console.log(`[${timestamp}] [extractIssueNumber] 找到问题单号: ${issueNumber}`);
      return issueNumber;
    }
  }
  
  console.log(`[${timestamp}] [extractIssueNumber] 未找到问题单号，返回null`);
  return null;
};

// 生成新的分支名称
export const generateBranchName = (targetBranch, issueNumber, username) => {
  const timestamp = new Date().toISOString();
  console.log(`[${timestamp}] [generateBranchName] 生成分支名称`);
  console.log(`[${timestamp}] [generateBranchName] 目标分支: ${targetBranch}`);
  console.log(`[${timestamp}] [generateBranchName] 问题单号: ${issueNumber}`);
  console.log(`[${timestamp}] [generateBranchName] 用户名: ${username}`);
  
  // 新格式：merge/{用户名}/目标分支/{问题单号}
  const branchName = issueNumber 
    ? `merge/${username}/${targetBranch}/${issueNumber}`
    : `merge/${username}/${targetBranch}`;
  
  console.log(`[${timestamp}] [generateBranchName] 生成的分支名称: ${branchName}`);
  return branchName;
};

// 根据合并类型获取操作按钮
export const getActionButtons = ({ mergeType, loading, handleCherryPickAndPush, handleCreateMergeBranch, handleCreateMergeBranchAppendVersion, handleCrossRepoPlaceholder }) => {
  const buttons = [];

  if (mergeType === 'bug' || mergeType === 'test') {
    buttons.push(
      <Button
        key="cherry-pick-push"
        type="primary"
        icon={<CodeOutlined />}
        onClick={handleCherryPickAndPush}
        loading={loading}
      >
        遴选推送
      </Button>
    );
  } else if (mergeType === 'release') {
    buttons.push(
      <Button
        key="create-branch"
        type="primary"
        icon={<BranchesOutlined />}
        onClick={handleCreateMergeBranch}
        loading={loading}
      >
        创建合并分支
      </Button>
    );
    buttons.push(
      <Button
        key="create-branch-with-version"
        type="primary"
        icon={<FileTextOutlined />}
        onClick={handleCreateMergeBranchAppendVersion}
        loading={loading}
        style={{ marginLeft: 8 }}
      >
        创建合并分支(追加version)
      </Button>
    );
  } else if (mergeType === 'custom') {
    buttons.push(
      <Button
        key="cherry-pick-push"
        type="primary"
        icon={<CodeOutlined />}
        onClick={handleCherryPickAndPush}
        loading={loading}
      >
        遴选推送
      </Button>
    );
    buttons.push(
      <Button
        key="create-branch"
        type="primary"
        icon={<BranchesOutlined />}
        onClick={handleCreateMergeBranch}
        loading={loading}
        style={{ marginLeft: 8 }}
      >
        创建合并分支
      </Button>
    );
    buttons.push(
      <Button
        key="create-branch-with-version"
        type="primary"
        icon={<FileTextOutlined />}
        onClick={handleCreateMergeBranchAppendVersion}
        loading={loading}
        style={{ marginLeft: 8 }}
      >
        创建合并分支(追加version)
      </Button>
    );
  } else if (mergeType === 'crossRepo') {
    // 跨仓库遴选 / 创建合并分支逻辑待补，暂以占位按钮呈现
    buttons.push(
      <Button
        key="cherry-pick-push"
        type="primary"
        icon={<CodeOutlined />}
        onClick={handleCrossRepoPlaceholder}
        loading={loading}
      >
        遴选推送
      </Button>
    );
    buttons.push(
      <Button
        key="create-branch"
        type="primary"
        icon={<BranchesOutlined />}
        onClick={handleCrossRepoPlaceholder}
        loading={loading}
        style={{ marginLeft: 8 }}
      >
        创建合并分支
      </Button>
    );
  }

  return buttons;
};
