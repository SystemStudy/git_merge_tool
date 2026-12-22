
import { message, modal } from '../utils/feedback';

import { applyBaselineReplacementAndSquash } from '../utils/baselineReplacement';
import { isMultiLanguageConflict } from '../utils/mergeUtils';
import { showSkipAbortDialog, sortCommitsByListOrderDesc } from '../utils/workspaceHelpers';
import { createScopedGitApi } from '../utils/scopedGit';
import { checkFrontendCompat, commitFrontendCompatFixes, getBlockingCompatFindings } from '../utils/frontendCompat';

/**
 * 执行 cherry-pick 循环（逐 commit cherry-pick + 冲突处理 + 基线替换）
 * 被 handleCherryPickAndPush 和 handleCreateMergeBranch 共用
 *
 * @param {Object} params
 * @param {string[]} params.commitsToCherryPick - 要 cherry-pick 的提交 hash 列表
 * @param {Array<{hash: string}>} [params.commitList] - 当前界面显示的提交列表（顺序即显示顺序），
 *        用于按其在列表中的位置逆序执行遴选；不传则按传入顺序执行
 * @param {string} params.targetBranch - 目标分支
 * @param {string} [params.mergeBranchName] - 合并分支名（handleCreateMergeBranch 使用，会写入结果对象）
 * @param {Function} params.setProgress - React state setter for progress（接受 updater function）
 * @param {Function} params.handleAutoMergeLanguageFiles - 多语言自动合并函数
 * @param {boolean} params.throwOnError - 是否在终止时 throw（handleCreateMergeBranch 需要 throw）
 * @param {string} params.sourceVersion - 源版本号（归一化后）
 * @param {string} params.targetVersion - 目标版本号（归一化后）
 * @param {string} params.beforePickSha - cherry-pick 前的 HEAD sha
 * @param {Function} params.onBranchSuccess - 分支成功且有新提交时的回调（async）
 * @param {Function} [params.onNoNewCommitsCleanup] - "无新提交"时的清理回调（async）
 * @param {Object} params.conflictResolveRef - 冲突解决 ref
 * @param {Function} params.setConflictModal - 冲突 Modal state setter
 * @param {Function} params.setLoading - loading state setter
 * @param {Array} params.results - 结果数组（会直接 push）
 * @param {string} [params.logPrefix] - 日志前缀
 * @param {Map<string,string>} [params.invalidAuthorMap] - author 邮箱不合规的提交（hash -> 原作者名），遴选成功后重写邮箱
 * @param {string} [params.replacementEmail] - 替换邮箱
 * @param {'manual'|'agent'} [params.conflictStrategy] - 冲突处理方式；agent 表示自动调 AI 合并
 * @param {{id: string, label: string}} [params.aiTool] - agent 策略下使用的 AI 工具
 * @param {Object} [params.aiUi] - agent 策略下的界面回调 { setAiResolve, setIsResolving }
 * @param {string} [params.aiPrompt] - 用户自定义的冲突解决提示词模板
 * @param {boolean} [params.deferOnConflict] - 遇到冲突时立即中止当前提交的 cherry-pick 并跳过本分支，
 *        返回 deferredConflict 交由调用方在分支循环结束后统一处理（多分支遴选使用；
 *        已成功 cherry-pick 的提交保留在分支上，并通过 processedHashes 告知调用方以避免重跑）。
 *        与 conflictStrategy='agent' 组合时表示「AI 批量处理」：AI 成功则继续，
 *        AI 失败则中止该分支并在 deferredConflict.aiFailed 中标出，不弹手动窗口打断整批处理
 * @param {string} [params.cwd] - 在临时工作区（worktree）中执行时的目录；为空表示主仓库
 * @param {string} [params.remote] - 目标分支所属远程仓库（默认 origin），
 *        用于「是否有新提交」的比较基准 `<remote>/<targetBranch>`
 * @param {string[]} [params.skipHashes] - 需要跳过的提交（冲突分支二次处理时传入第一轮已处理的提交，
 *        避免重复应用已存在的补丁——重跑旧提交可能因上下文已变而误报冲突）
 * @param {boolean} [params.headless] - 并行模式：不弹任何交互窗口（弹窗会互相阻塞并打断整批），
 *        「无新提交」静默跳过，其它错误记为分支失败交由调用方汇总
 * @param {Function} [params.onAiResult] - 每次 AI 处理冲突结束后的回调
 *        ({ branch, sha, success, error, summary, fileNotes, cost, toolLabel }) => void，
 *        调用方可按分支聚合，用于批量处理结束后分组展示与撤回
 * @param {string} [params.sourceRef] - 来源分支（用于判断是否为新栈 V5.5 来源）
 * @param {Function} [params.setFrontendCompatModal] - 前端兼容问题弹窗的 state setter
 * @param {Object} [params.frontendCompatResolveRef] - 等待用户完成兼容修复的 resolver ref
 * @returns {Promise<{aborted: boolean, branchHasError: boolean,
 *          deferredConflict?: {sha: string, conflictedFiles: string[],
 *                              processedHashes: string[], aiFailed?: boolean}}>}
 */
export async function runCherryPickLoop(params) {
  const {
    commitsToCherryPick,
    commitList,
    targetBranch,
    mergeBranchName,
    setProgress,
    handleAutoMergeLanguageFiles,
    throwOnError = false,
    sourceVersion,
    targetVersion,
    beforePickSha,
    onBranchSuccess,
    onNoNewCommitsCleanup,
    conflictResolveRef,
    setConflictModal,
    setLoading,
    results,
    logPrefix = 'runCherryPickLoop',
    invalidAuthorMap = null,
    replacementEmail = null,
    conflictStrategy = 'manual',
    aiTool = null,
    aiUi = null,
    aiPrompt = '',
    deferOnConflict = false,
    skipHashes = null,
    onAiResult = null,
    headless = false,
    cwd = null,
    remote = 'origin',
    sourceRef = '',
    setFrontendCompatModal = null,
    frontendCompatResolveRef = null,
  } = params;

  // 并行遴选时所有 git 操作都落在该分支的临时工作区；串行模式返回全局 API
  const gitApi = createScopedGitApi(cwd);

  const opTimestamp = new Date().toISOString();

  // Helper: 提交遴选成功后，若该提交 author 邮箱不合规则重写为替换邮箱（保留原作者名）
  const amendAuthorIfNeeded = async (sha) => {
    if (!invalidAuthorMap?.has(sha) || !replacementEmail) return;
    const amendResult = await gitApi.amendAuthor(invalidAuthorMap.get(sha), replacementEmail);
    if (amendResult.success) {
      console.log(`[${opTimestamp}] [${logPrefix}] commit ${sha.substring(0, 8)} author 邮箱已替换为 <${replacementEmail}>`);
    } else {
      console.error(`[${opTimestamp}] [${logPrefix}] commit ${sha.substring(0, 8)} author 邮箱重写失败: ${amendResult.error}`);
      message.warning(`Commit ${sha.substring(0, 8)} 作者邮箱重写失败: ${amendResult.error}`);
    }
  };

  // 是否出现过「解决冲突后与目标分支内容一致」的空提交，用于给用户更准确的结论措辞
  let hadEmptyCommit = false;

  /**
   * Helper: cherry-pick 收尾（author 合规处理）。
   *
   * 冲突解决后内容与目标分支完全一致时，git 判定这次 cherry-pick 是空的并拒绝 continue，
   * 主进程会自动 skip 并返回 empty 标记。这种情况没有产生新提交，
   * 此时若照常 amend 会把新邮箱写到「上一个提交」上，必须跳过。
   */
  const finalizePickedCommit = async (sha, continueResult) => {
    if (continueResult?.empty) {
      hadEmptyCommit = true;
      console.log(`[${opTimestamp}] [${logPrefix}] commit ${sha.substring(0, 8)} 解决冲突后与目标分支内容一致（空提交），该提交无需应用`);
      return;
    }
    await amendAuthorIfNeeded(sha);
  };

  // Helper: 构建错误结果对象
  const buildErrorResult = (error) => {
    const result = { success: false, targetBranch, error, skipped: true };
    if (mergeBranchName) result.mergeBranch = mergeBranchName;
    return result;
  };

  // Helper: 处理用户终止操作
  const handleAbort = () => {
    if (throwOnError) {
      // handleCreateMergeBranch: 不设置 visible: false（由 catch 块处理），直接 throw
      setProgress(prev => ({ ...prev, status: '操作已终止' }));
      message.error('操作已终止');
      throw new Error('用户终止操作');
    } else {
      // handleCherryPickAndPush: 设置 visible: false + setLoading(false) + return
      setProgress(prev => ({ ...prev, visible: false, status: '操作已终止' }));
      setLoading(false);
      message.error('操作已终止');
    }
  };

  /**
   * Helper: 前端向下合并兼容检查（在 cherry-pick 冲突解决完成、基线替换之后、推送/建 MR 之前调用）。
   *
   * - 仅当来源为新栈 V5.5 且目标为旧栈时生效（主进程按 package.json 判定），否则直接通过；
   * - 发现 error 级问题时，弹出与冲突处理一致的交互：手动处理 / AI 处理 / 跳过或终止；
   * - 手动或 AI 修复完成后把改动并入 HEAD 并重新检查，直到通过或用户跳过/终止；
   * - 并行 worktree 模式（headless）下不能弹窗（会互相阻塞）：先用已选的 AI 工具自动尝试修复，
   *   仍失败或不适用则返回 blocked，由调用方中止该分支并进入统一的冲突式处理流程。
   * @returns {Promise<{passed: boolean, aborted?: boolean, blocked?: boolean, skipped?: boolean,
   *                    error?: string, result?: object}>}
   */
  const runFrontendCompatCheck = async () => {
    // 没有交互状态引用（例如旧调用方未传入弹窗状态）时不做兼容检查，保持原行为
    if (!headless && (!setFrontendCompatModal || !frontendCompatResolveRef)) {
      console.warn(`[${opTimestamp}] [${logPrefix}] 未提供前端兼容检查交互回调，跳过兼容检查`);
      return { passed: true };
    }
    const baseRef = `${remote}/${targetBranch}`;
    const maxAiAttempts = 3;
    let aiAttempts = 0;
    const aiCwd = cwd || aiUi?.cwd || null;
    const isParallel = aiUi?.parallel === true;

    // 调用当前选定的 AI 工具修复兼容问题；复用与冲突处理相同的 AI 进度弹窗状态
    const runAiFix = async (tool, blocking, result) => {
      const toolObj = typeof tool === 'string' ? { id: tool, label: tool } : (tool || aiTool || {});
      const toolId = toolObj.id || toolObj;
      const toolLabel = toolObj.label || toolId;
      const startPatch = {
        toolLabel,
        activities: [],
        finished: false,
        error: '',
        summary: '',
        fileNotes: [],
        cost: null,
        canRevert: false,
      };
      if (isParallel && aiUi?.updateBranch) {
        aiUi.updateBranch(targetBranch, { ...startPatch, status: 'running' });
      } else if (aiUi?.setAiResolve) {
        aiUi.setAiResolve({ ...startPatch, visible: true, mode: 'compat', branch: targetBranch, taskId: targetBranch });
      }
      if (!isParallel) aiUi?.setIsResolving?.(true);
      let aiRes;
      try {
        aiRes = await window.electronAPI.ai.fixFrontendCompat({
          tool: toolId,
          branch: targetBranch,
          findings: blocking,
          profile: result?.profile || null,
          baseRef: result?.baseRef || baseRef,
          cwd: aiCwd,
          taskId: targetBranch,
          userPrompt: aiPrompt || '',
        });
      } catch (error) {
        aiRes = { success: false, error: error?.message || String(error) };
      }
      if (!isParallel) aiUi?.setIsResolving?.(false);
      const donePatch = {
        finished: true,
        summary: aiRes?.summary || '',
        fileNotes: aiRes?.fileNotes || [],
        cost: typeof aiRes?.cost === 'number' ? aiRes.cost : null,
        error: aiRes?.success ? '' : (aiRes?.error || (aiRes?.cancelled ? '已取消' : 'AI 修复兼容问题失败')),
      };
      if (isParallel && aiUi?.updateBranch) {
        aiUi.updateBranch(targetBranch, { ...donePatch, status: aiRes?.success ? 'done' : 'failed' });
      } else if (aiUi?.setAiResolve) {
        // 修复完成后自动关闭 AI 进度弹窗：成功/失败会通过消息提示，随后重新检查并继续交互
        aiUi.setAiResolve(prev => ({ ...prev, ...donePatch, visible: false }));
      }
      return aiRes;
    };

    for (;;) {
      if (setProgress) {
        setProgress(prev => ({ ...prev, status: `前端兼容检查: ${targetBranch}` }));
      }
      // 每次重新检查前取当前 HEAD（修复后 --amend 会改变 sha；并行 worktree 中 HEAD 为 detached）
      let ref = 'HEAD';
      try {
        const headInfo = await gitApi.getHeadSha();
        if (headInfo?.sha) ref = headInfo.sha;
      } catch (error) {
        console.warn(`[${opTimestamp}] [${logPrefix}] 获取前端兼容检查 HEAD 失败: ${error.message}`);
      }
      let result;
      try {
        result = await checkFrontendCompat({ targetBranch, baseRef, ref, sourceRef });
      } catch (error) {
        console.error(`[${opTimestamp}] [${logPrefix}] 前端兼容检查异常: ${error.message}`);
        return { passed: false, blocked: true, error: `前端兼容检查失败：${error.message}` };
      }

      if (result.status === 'pass' || result.status === 'skipped' || result.status === 'warn') {
        if (result.status === 'warn') {
          const warnCount = (result.findings || []).filter((f) => f.severity === 'warn').length;
          console.warn(`[${opTimestamp}] [${logPrefix}] ${targetBranch} 前端兼容检查有 ${warnCount} 项警告（不阻断合并）`);
        }
        return { passed: true, result };
      }

      const blocking = getBlockingCompatFindings(result);

      // ---------- 并行 worktree 模式：自动用已选 AI 工具修复，不弹窗 ----------
      if (headless) {
        if (!aiTool || aiAttempts >= maxAiAttempts) {
          return {
            passed: false,
            blocked: true,
            result,
            error: `前端向下合并存在兼容问题（${blocking.length} 项）：${blocking.slice(0, 3).map((f) => f.title).join('；')}`,
          };
        }
        aiAttempts += 1;
        const aiRes = await runAiFix(aiTool, blocking, result);
        if (!aiRes?.success) {
          const errMsg = aiRes?.cancelled ? '已取消' : (aiRes?.error || 'AI 修复兼容问题失败');
          return { passed: false, blocked: true, result, error: errMsg };
        }
        try {
          const saved = await commitFrontendCompatFixes({ cwd: aiCwd });
          console.log(`[${opTimestamp}] [${logPrefix}] ${targetBranch} 前端兼容 AI 修复已保存: ${saved.changed ? saved.files.join(', ') : '无改动'}`);
        } catch (error) {
          return { passed: false, blocked: true, result, error: `保存兼容修复失败：${error.message}` };
        }
        continue;
      }

      // ---------- 串行/手动模式：弹窗等待用户选择（与冲突处理交互一致） ----------
      const attemptForModal = aiAttempts;
      const choice = await new Promise((resolve) => {
        frontendCompatResolveRef.current = resolve;
        setFrontendCompatModal({
          visible: true,
          branch: targetBranch,
          result,
          attempt: attemptForModal,
        });
      });
      setFrontendCompatModal(prev => ({ ...prev, visible: false }));

      const action = choice?.action || 'abort';
      const errorSummary = `前端向下合并存在兼容问题（${blocking.length} 项）：${blocking.slice(0, 3).map((f) => f.title).join('；')}`;
      if (action === 'skip') {
        return { passed: false, blocked: true, skipped: true, result, error: errorSummary };
      }
      if (action === 'abort') {
        return { passed: false, blocked: true, aborted: true, result, error: errorSummary };
      }
      if (action === 'manual') {
        // 手动处理：用户已用外部编辑器修改并保存文件，把改动并入 HEAD 后重新检查
        try {
          const saved = await commitFrontendCompatFixes({ cwd });
          if (saved.changed) {
            message.success(`已保存兼容修复（${saved.files?.length || 0} 个文件），正在重新检查`);
          } else {
            message.info('未检测到工作区改动，将重新检查');
          }
        } catch (error) {
          message.error(`保存兼容修复失败：${error.message}`);
        }
        continue;
      }
      if (action === 'ai') {
        if (aiAttempts >= maxAiAttempts) {
          message.warning(`AI 已连续修复 ${maxAiAttempts} 次仍有兼容问题，请手动处理或跳过`);
          continue;
        }
        aiAttempts += 1;
        const aiRes = await runAiFix(choice.tool, blocking, result);
        if (!aiRes?.success) {
          if (aiRes?.cancelled) message.info('已取消 AI 修复');
          else message.warning(aiRes?.error || 'AI 修复未成功，请手动处理');
          continue;
        }
        try {
          const saved = await commitFrontendCompatFixes({ cwd });
          if (saved.changed) {
            message.success(`AI 已修复兼容问题（${saved.files?.length || 0} 个文件），正在重新检查`);
          } else {
            message.warning('AI 未修改任何文件（或兼容问题仍未消除），请手动处理');
          }
        } catch (error) {
          message.error(`保存 AI 修复失败：${error.message}`);
        }
        continue;
      }

      // 未知选择按终止处理
      return { passed: false, blocked: true, aborted: true, result };
    }
  };


  /**
   * Agent 策略：直接调本机 AI 工具解决当前冲突。
   * 返回 { ok, blocked?, error? }：
   * - ok=true：AI 处理完成且无冲突残留，调用方负责 continue；
   * - ok=false 且 blocked=true：AI 声称完成，但结果里仍有未解决的冲突文件（remaining/stageErrors），
   *   绝不能继续 cherry-pick/提交，调用方必须按「需人工处理」中止该分支；
   * - ok=false 且无 blocked：AI 未解决，调用方降级到手动处理（或批量模式下重试）。
   * 每次处理结束都会通过 onAiResult 回报结果，供调用方按分支聚合展示与撤回。
   */
  const tryAgentResolveConflict = async (sha) => {
    if (!aiTool || !aiUi?.setAiResolve) return { ok: false };

    // 批量模式（多个冲突分支连续 AI 处理）：弹窗只打开一次并保持，内容按分支切换，
    // 由调用方在整批处理结束后统一关闭，避免每个分支开关一次弹窗
    const isBatchAi = aiUi.batchMode === true;
    // 并行模式：多个分支同时处理，各自更新自己的进度，不能整体覆盖 aiResolve
    const isParallel = aiUi.parallel === true;

    console.log(`[${new Date().toISOString()}] [${logPrefix}] 使用 ${aiTool.label} 自动解决冲突: ${targetBranch} / ${sha.substring(0, 8)}${cwd ? ` (worktree=${cwd})` : ''}`);
    aiUi.setIsResolving?.(true);

    const startPatch = {
      status: 'running',
      activities: [],
      finished: false,
      error: '',
      summary: '',
      fileNotes: [],
      cost: null,
      canRevert: false,
    };

    if (isParallel) {
      aiUi.updateBranch?.(targetBranch, startPatch);
    } else {
      aiUi.setAiResolve({
        visible: true,
        toolLabel: aiTool.label,
        branch: targetBranch,
        batchMode: isBatchAi,
        ...startPatch,
      });
    }

    try {
      const result = await window.electronAPI.ai.resolveConflicts({
        tool: aiTool.id,
        branch: targetBranch,
        source: 'cherry-pick',
        // 用户补充的额外要求（空则只用内置规则）
        userPrompt: aiPrompt || '',
        // 临时工作区目录：并行时每个分支在各自的 worktree 里解决冲突
        cwd: aiUi.cwd || null,
        // 以分支名作为任务标识，进度事件按它分发到对应分支
        taskId: targetBranch,
      });

      // 主进程 ai-resolve-conflicts 在 AI 返回 success 后仍会做内容校验：
      // remaining 非空 = 仍有文件含冲突标记 / 仍处于未合并状态；stageErrors 里也会记录未暂存原因。
      // 此时绝不能继续 cherry-pick —— git-cherry-pick-continue 会把已 add 的残留标记文件直接提交推送。
      const remainingFiles = Array.isArray(result?.remaining) ? result.remaining : [];
      const stageErrors = Array.isArray(result?.stageErrors) ? result.stageErrors : [];
      const unstagedStageErrors = stageErrors.filter((stageError) => /未暂存|仍检测到冲突标记/.test(String(stageError)));
      const blockedByPendingConflicts = remainingFiles.length > 0 || unstagedStageErrors.length > 0;
      const blockedDetail = remainingFiles.length > 0
        ? `仍有 ${remainingFiles.length} 个文件未解决：${remainingFiles.slice(0, 5).join('、')}${remainingFiles.length > 5 ? ' 等' : ''}`
        : `有 ${unstagedStageErrors.length} 个文件未能暂存：${unstagedStageErrors.slice(0, 3).join('；')}`;
      const blockedError = blockedByPendingConflicts
        ? `AI 处理后冲突未完全解决，已阻止继续提交（${blockedDetail}）`
        : '';
      const aiSucceeded = Boolean(result?.success) && !blockedByPendingConflicts;

      const donePatch = {
        status: aiSucceeded ? 'done' : 'failed',
        finished: true,
        error: aiSucceeded ? '' : (blockedByPendingConflicts ? blockedError : (result?.error || 'AI 处理冲突失败')),
        summary: result?.summary || '',
        fileNotes: result?.fileNotes || [],
        cost: typeof result?.cost === 'number' ? result.cost : null,
        // 批量/并行处理时不做行内撤回（流程会立刻 continue），撤回统一在结果弹窗中进行
        canRevert: aiSucceeded && aiUi.allowInlineRevert !== false,
      };

      if (isParallel) {
        aiUi.updateBranch?.(targetBranch, donePatch);
      } else {
        aiUi.setAiResolve(prev => ({ ...prev, ...donePatch }));
      }

      // 回报本次处理结果（无论成功失败），供批量处理结束后按分支展示
      onAiResult?.({
        branch: targetBranch,
        sha,
        success: aiSucceeded,
        error: aiSucceeded ? '' : (blockedByPendingConflicts ? blockedError : (result?.error || 'AI 处理冲突失败')),
        summary: result?.summary || '',
        fileNotes: result?.fileNotes || [],
        cost: typeof result?.cost === 'number' ? result.cost : null,
        toolLabel: aiTool.label,
      });

      // AI 声称完成但仍有冲突残留：不继续 cherry-pick、不提交，交回调用方按失败/需人工处理中止
      if (blockedByPendingConflicts) {
        console.error(`[${opTimestamp}] [${logPrefix}] ${targetBranch} AI 处理后仍有冲突残留，已阻止继续: ${blockedError}`);
        message.error(blockedError);
        if (!isBatchAi && !isParallel) {
          aiUi.setAiResolve(prev => ({ ...prev, visible: false }));
        }
        return { ok: false, blocked: true, error: blockedError };
      }

      if (result?.success) {
        if (!isBatchAi && !isParallel) {
          // 让用户看到 AI 的结论一小会儿再继续，避免一闪而过
          await new Promise(resolve => setTimeout(resolve, 1200));
          aiUi.setAiResolve(prev => ({ ...prev, visible: false }));
        }
        return { ok: true };
      }

      // 用户取消（主进程 ai-cancel-resolve）导致 AI 返回 cancelled：
      // 静默返回取消，不再提示「重新遴选」；取消的收尾由调用方按 aiCancelRef 统一处理
      // （不推送、不执行第二轮 resetHard 重跑）。
      if (result?.cancelled) {
        console.log(`[${opTimestamp}] [${logPrefix}] ${targetBranch} AI 处理已被用户取消`);
        if (!isBatchAi && !isParallel) {
          aiUi.setAiResolve(prev => ({ ...prev, visible: false }));
        }
        return { ok: false, cancelled: true };
      }

      message.warning(isBatchAi
        ? `AI 未能解决 ${targetBranch} 的冲突，稍后可在处理结果中重新遴选：${result?.error || '未知原因'}`
        : `AI 未能解决冲突，转为手动处理：${result?.error || '未知原因'}`);
      if (!isBatchAi && !isParallel) {
        aiUi.setAiResolve(prev => ({ ...prev, visible: false }));
      }
      return { ok: false };
    } catch (error) {
      console.error(`[${logPrefix}] 调用 AI 失败:`, error);
      onAiResult?.({
        branch: targetBranch,
        sha,
        success: false,
        error: error.message,
        summary: '',
        fileNotes: [],
        cost: null,
        toolLabel: aiTool.label,
      });
      message.warning(isBatchAi
        ? `调用 AI 失败，${targetBranch} 将在处理结果中重新遴选：${error.message}`
        : `调用 AI 失败，转为手动处理：${error.message}`);

      if (isParallel) {
        aiUi.updateBranch?.(targetBranch, { status: 'failed', finished: true, error: error.message });
      } else if (isBatchAi) {
        aiUi.setAiResolve(prev => ({ ...prev, finished: true, error: error.message }));
      } else {
        aiUi.setAiResolve(prev => ({ ...prev, visible: false, finished: true, error: error.message }));
      }
      return { ok: false };
    } finally {
      // 并行时由调用方在整批结束后统一复位，避免一个分支结束就提前解除 loading
      if (!isParallel) aiUi.setIsResolving?.(false);
    }
  };

  setProgress(prev => ({
    ...prev,
    status: `Cherry-pick 提交到: ${targetBranch}`
  }));

  // 按「界面列表中的位置」逆序排列，保证从最早的提交开始遴选（界面列表是最新在前，
  // 勾选顺序可能与之相反）。不使用提交时间，避免受 log.date 配置 / 时间相同等影响。
  // 未提供 commitList 或提交不在列表中时，保持传入顺序执行
  const orderedCommits = commitList
    ? sortCommitsByListOrderDesc(commitsToCherryPick, commitList)
    : commitsToCherryPick;

  console.log(`[${opTimestamp}] [${logPrefix}] 开始逐 commit cherry-pick: ${orderedCommits.length} 个提交`);

  let branchHasError = false;
  // 并行模式下记录首个错误原因，供调用方汇总展示
  let headlessError = '';
  // 本次已处理完成的提交（成功 / 已存在跳过 / 自动合并后继续成功）。
  // 冲突被延后处理时回传给调用方，二次处理时用 skipHashes 跳过它们：
  // 重复 cherry-pick 已应用过的旧提交，补丁上下文可能已变，会误报冲突而非被识别为 empty。
  const processedHashes = [];
  const skipSet = new Set(skipHashes || []);

  for (const sha of orderedCommits) {
    if (branchHasError) break;

    if (skipSet.has(sha)) {
      console.log(`[${opTimestamp}] [${logPrefix}] commit ${sha.substring(0, 8)} 此前已处理，跳过`);
      processedHashes.push(sha);
      continue;
    }

    const singleResult = await gitApi.cherryPickSingle(sha);

    if (singleResult.status === 'success') {
      console.log(`[${opTimestamp}] [${logPrefix}] commit ${sha.substring(0, 8)} cherry-pick 成功`);
      await amendAuthorIfNeeded(sha);
      processedHashes.push(sha);
    } else if (singleResult.status === 'skipped') {
      console.log(`[${opTimestamp}] [${logPrefix}] commit ${sha.substring(0, 8)} 已存在，跳过`);
      processedHashes.push(sha);
    } else if (singleResult.status === 'conflict') {
      console.log(`[${opTimestamp}] [${logPrefix}] commit ${sha.substring(0, 8)} 发生冲突`);
      const conflictedFiles = singleResult.conflictedFiles || [];

      // 多语言文件自动合并检测
      if (isMultiLanguageConflict(conflictedFiles)) {
        console.log(`[${opTimestamp}] [${logPrefix}] 检测到纯多语言文件冲突，尝试自动合并`);
        const autoResult = await handleAutoMergeLanguageFiles(targetBranch, sha, conflictedFiles, cwd);
        if (autoResult === 'auto-success') {
          const continueResult = await gitApi.cherryPickContinue();
          if (continueResult.success) {
            await finalizePickedCommit(sha, continueResult);
            processedHashes.push(sha);
            continue; // 跳过手动冲突处理，继续下一个 commit
          }
          // 自动合并后 continue 失败
          if (deferOnConflict) {
            await gitApi.cherryPickAbort();
            console.log(`[${opTimestamp}] [${logPrefix}] ${targetBranch} 自动合并后继续 cherry-pick 失败，先跳过，待分支循环结束后统一处理`);
            return {
              aborted: false,
              branchHasError: false,
              deferredConflict: { sha, conflictedFiles, processedHashes: [...processedHashes] },
            };
          }
          const choice = await showSkipAbortDialog(
            '自动合并后继续 cherry-pick 失败',
            <div>
              <p>多语言文件自动合并成功，但继续 cherry-pick 失败：{continueResult.error}</p>
              <p>请选择操作：</p>
            </div>
          );
          if (choice === 'abort') {
            handleAbort();
            return { aborted: true, branchHasError: false };
          } else {
            branchHasError = true;
            results.push(buildErrorResult(continueResult.error));
          }
          continue;
        }
        // autoResult === 'fallback' → 继续走手动冲突处理
        if (!deferOnConflict) {
          message.warning('多语言自动合并失败，切换到手动处理模式');
        }
      }

      // Agent 策略：用户已选定「AI 自动处理」。
      // 与 deferOnConflict 组合（AI 批量处理所有冲突分支）时，AI 失败会中止该分支并交由
      // 调用方在整批处理结束后统一展示，不弹手动窗口打断后续分支。
      if (conflictStrategy === 'agent' && aiTool) {
        const aiOutcome = await tryAgentResolveConflict(sha);
        if (aiOutcome.ok) {
          const continueResult = await gitApi.cherryPickContinue();
          if (continueResult.success) {
            await finalizePickedCommit(sha, continueResult);
            processedHashes.push(sha);
            continue; // 该提交已处理完，继续下一个
          }
          if (deferOnConflict) {
            await gitApi.cherryPickAbort();
            console.log(`[${opTimestamp}] [${logPrefix}] ${targetBranch} AI 处理后继续 cherry-pick 失败，中止该分支待统一处理`);
            return {
              aborted: false,
              branchHasError: false,
              deferredConflict: { sha, conflictedFiles, processedHashes: [...processedHashes], aiFailed: true },
            };
          }
          // AI 改完了但 continue 失败（例如仍有未 add 的冲突文件），降级到手动确认
          message.warning(`AI 处理冲突后继续 cherry-pick 失败：${continueResult.error}，转为手动处理`);
        } else if (aiOutcome.blocked) {
          // AI 声称成功但仍有冲突残留：绝不能 continue/提交（会把带冲突标记的内容推出去）。
          // 中止该分支循环，作为失败结果交调用方汇总（批量模式下由调用方统一重试/展示）。
          await gitApi.cherryPickAbort();
          console.error(`[${opTimestamp}] [${logPrefix}] ${targetBranch} 检测到 AI 冲突残留，已中止该分支: ${aiOutcome.error}`);
          if (deferOnConflict) {
            return {
              aborted: false,
              branchHasError: false,
              deferredConflict: { sha, conflictedFiles, processedHashes: [...processedHashes], aiFailed: true },
            };
          }
          branchHasError = true;
          headlessError = aiOutcome.error;
          results.push(buildErrorResult(aiOutcome.error));
          continue;
        } else if (deferOnConflict) {
          // AI 未能解决：中止该分支，等整批处理结束后统一展示与重试
          await gitApi.cherryPickAbort();
          console.log(`[${opTimestamp}] [${logPrefix}] ${targetBranch} AI 未能解决冲突，中止该分支待统一处理`);
          return {
            aborted: false,
            branchHasError: false,
            deferredConflict: { sha, conflictedFiles, processedHashes: [...processedHashes], aiFailed: true },
          };
        }
        // AI 失败/继续失败且非批量模式 → 落到下面的手动流程，用户可以接手
      }

      // 多分支遴选（未启用 AI 或 AI 未接管）：先收集冲突分支并跳过，等所有分支跑完再统一处理。
      // 只 abort 当前提交的 cherry-pick，此前已成功提交保留在分支上；
      // 二次处理时通过 processedHashes 跳过这些提交，不重复应用。
      if (deferOnConflict) {
        await gitApi.cherryPickAbort();
        console.log(`[${opTimestamp}] [${logPrefix}] ${targetBranch} 遴选冲突（commit ${sha.substring(0, 8)}），先跳过，待分支循环结束后统一处理`);
        return {
          aborted: false,
          branchHasError: false,
          deferredConflict: { sha, conflictedFiles, processedHashes: [...processedHashes] },
        };
      }

      // 显示冲突解决 modal，等待用户操作
      const userAction = await new Promise((resolve) => {
        conflictResolveRef.current = resolve;
        setConflictModal({
          visible: true,
          files: conflictedFiles.map(p => ({ path: p, resolved: false })),
          branch: targetBranch,
          sha: sha,
          source: 'cherry-pick'
        });
      });

      // 关闭冲突 modal
      setConflictModal(prev => ({ ...prev, visible: false }));

      if (userAction === 'confirm') {
        // 用户确认已解决冲突 → 继续 cherry-pick
        const continueResult = await gitApi.cherryPickContinue();
        if (!continueResult.success) {
          const choice = await showSkipAbortDialog(
            '继续 cherry-pick 失败',
            <div>
              <p>解决冲突后继续 cherry-pick 失败：{continueResult.error}</p>
              <p>请选择操作：</p>
            </div>
          );
          if (choice === 'abort') {
            handleAbort();
            return { aborted: true, branchHasError: false };
          } else {
            branchHasError = true;
            results.push(buildErrorResult(continueResult.error));
          }
        } else {
          await finalizePickedCommit(sha, continueResult);
        }
      } else {
        // 用户取消 → abort → 询问跳过/终止
        await gitApi.cherryPickAbort();
        const choice = await showSkipAbortDialog(
          '已放弃冲突解决',
          <div>
            <p>已放弃解决冲突，cherry-pick 已中止。</p>
            <p>请选择操作：</p>
          </div>
        );
        if (choice === 'abort') {
          handleAbort();
          return { aborted: true, branchHasError: false };
        } else {
          branchHasError = true;
          results.push(buildErrorResult('用户放弃冲突解决'));
        }
      }
    } else if (singleResult.status === 'error') {
      // 其他错误
      console.error(`[${opTimestamp}] [${logPrefix}] commit ${sha.substring(0, 8)} 出错: ${singleResult.error}`);

      // 并行模式（headless）：多个分支同时在跑，弹窗会互相阻塞且会打断整批，
      // 这里直接记为分支失败并交由调用方汇总展示
      if (headless) {
        branchHasError = true;
        headlessError = singleResult.error;
        break;
      }

      const choice = await showSkipAbortDialog(
        `Commit ${sha.substring(0, 8)} cherry-pick 失败`,
        <div>
          <p>错误信息：{singleResult.error}</p>
          <p>请选择操作：</p>
        </div>
      );

      if (choice === 'abort') {
        handleAbort();
        return { aborted: true, branchHasError: false };
      } else {
        branchHasError = true;
        results.push(buildErrorResult(singleResult.error));
      }
    }
  }

  // ========== Cherry-pick 循环结束后：检查新提交 + 基线替换 ==========
  if (!branchHasError) {
    // 通过 git 实际检查遴选后是否有新的提交
    const newCommitCheck = await gitApi.checkHasNewCommits(targetBranch, cwd, remote);
    if (newCommitCheck.hasNewCommits) {
      // 跨版本基线替换 + squash（跳过条件均不阻断主流程）
      await applyBaselineReplacementAndSquash({
        beforePickSha,
        targetBranch,
        currentV: sourceVersion,
        targetV: targetVersion,
        cwd,
        setProgress: (status) => setProgress(prev => ({ ...prev, status }))
      });

      // 前端向下合并兼容检查（冲突已解决/无冲突之后、推送/建 MR 之前）：
      // 不通过时支持手动处理或 AI 处理，修复后重新检查；未通过的分支不进入推送阶段。
      const compatResult = await runFrontendCompatCheck();
      if (!compatResult.passed) {
        if (compatResult.aborted) {
          if (throwOnError) {
            setProgress(prev => ({ ...prev, visible: false }));
            message.error('操作已终止');
            const cancelError = new Error('用户终止操作');
            // 标记为「前端兼容检查时取消合并」，调用方据此回退本次已合入本地分支的代码
            cancelError.code = 'FRONTEND_COMPAT_CANCELLED';
            throw cancelError;
          }
          setProgress(prev => ({ ...prev, visible: false }));
          message.error('操作已终止');
          if (setLoading) setLoading(false);
          return {
            aborted: true,
            branchHasError: false,
            compatBlocked: true,
            compatAborted: true,
            compatError: compatResult.error || '已取消合并',
          };
        }
        if (compatResult.skipped) {
          return {
            aborted: false,
            branchHasError: false,
            compatBlocked: true,
            compatSkipped: true,
            compatError: compatResult.error || '前端向下合并兼容检查未通过（已跳过修复）',
          };
        }
        const compatError = compatResult.error || '前端向下合并兼容检查未通过';
        return {
          aborted: false,
          branchHasError: true,
          headlessError: compatError,
          compatBlocked: true,
          compatError,
        };
      }
      // 回调通知调用方：分支成功
      await onBranchSuccess();
      console.log(`[${opTimestamp}] [${logPrefix}] ${targetBranch} cherry-pick 成功`);
    } else {
      // 无新的提交，先执行清理（如有），再提示用户
      console.log(`[${opTimestamp}] [${logPrefix}] ${targetBranch} 无需要合并的内容`);
      if (onNoNewCommitsCleanup) {
        await onNoNewCommitsCleanup();
      }

      // 并行模式：该分支本来就不需要合并，静默跳过即可；
      // 此处若弹窗，多个分支会同时弹出并互相等待
      if (headless) {
        return {
          aborted: false,
          branchHasError: false,
          noNewCommits: true,
          emptyAfterResolve: hadEmptyCommit,
        };
      }

      const shouldSkip = await new Promise((resolve) => {
        modal.confirm({
          title: `分支 ${targetBranch} 无需要合并的内容`,
          content: hadEmptyCommit
            ? '该提交的冲突解决后，内容与目标分支完全一致（改动已被目标分支的现有写法覆盖），没有产生新的提交。是否跳过此分支继续操作？'
            : '所选提交在该分支中已全部存在，无需要合并的内容。是否跳过此分支继续操作？',
          okText: '跳过',
          cancelText: '终止操作',
          onOk: () => resolve(true),
          onCancel: () => resolve(false),
        });
      });
      if (!shouldSkip) {
        if (throwOnError) {
          setProgress(prev => ({ ...prev, visible: false }));
          message.error('操作已终止');
          throw new Error('用户终止操作');
        } else {
          setProgress(prev => ({ ...prev, visible: false }));
          message.error('操作已终止');
          setLoading(false);
          return { aborted: true, branchHasError: false };
        }
      }
    }
  }

  return { aborted: false, branchHasError, headlessError };
}
