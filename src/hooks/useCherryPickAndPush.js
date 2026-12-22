/**
 * 遴选推送操作 hook - 从 MainWorkspace.js 中抽取 handleCherryPickAndPush
 * 包含 cherry-pick + push + 冲突分支回补三个阶段
 */
import { message } from '../utils/feedback';

import { normalizeVersion } from '../utils/versionBaseline';
import { runCherryPickLoop } from './useCherryPickLoop';
import { ensureAuthorEmailCompliance, promptConflictStrategy, resolveTargetForBranch, stashUncommittedChangesIfNeeded, restoreStashedChanges } from '../utils/workspaceHelpers';

// 提测 / Bug提测的目标分支业务上必定存在于 origin，固定推送到 origin 的同名分支。
// custom（指定分支合并）的目标分支由界面选择的目标仓库提供，推送到该仓库的同名分支。
const PUSH_REMOTE = 'origin';

/**
 * 遴选推送整合按钮处理函数 - 添加进度条和成功弹窗
 *
 * 多分支遴选的执行顺序：
 * 1. 直接对每个目标分支 cherry-pick；遇到冲突的分支先收集并跳过（已成功的提交保留），继续下一个分支；
 * 2. 推送遴选成功的分支；
 * 3. 全部跑完后，统一处理被跳过的冲突分支（交互与既有的冲突处理一致：手动窗口 / AI 自动）。
 *
 * @param {Object} deps - 所有依赖
 * @returns {Function} handleCherryPickAndPush
 */
export const useCherryPickAndPush = ({
  selectedCommits,
  selectedTargetBranches,
  mergeType,
  targetRemote,
  currentBranch,
  currentUser,
  viewBranch,
  setLoading,
  setCherryPickProgress,
  setCherryPickResultModal,
  setSelectedCommits,
  setConflictModal,
  handleAutoMergeLanguageFiles,
  conflictResolveRef,
  // 前端向下合并兼容检查：问题弹窗状态与等待用户处理的 resolver（与冲突处理交互一致）
  setFrontendCompatModal,
  frontendCompatResolveRef,
  loadCurrentBranch,
  loadCommits,
  findCommitByHash,
  commitList,
  settings,
  setSettings,
  // AI 自动处理冲突所需的界面回调与工具列表（由 MainWorkspace 提供）
  aiTools,
  setAiTools,
  setAiResolve,
  setAiResolving,
  // 多分支 AI 批量处理结束后按分支展示结果、等待用户撤回选择
  setAiBranchResult,
  aiBranchResultRef,
  // 用户取消整批 AI 处理时置位，worker 据此停止领取剩余分支
  aiCancelRef,
  // 任务结束回调：把结果上报给左侧工作区状态灯
  onTaskResult,
}) => {
  const handleCherryPickAndPush = async () => {
    if (selectedCommits.length === 0) {
      message.warning('请选择要cherry-pick的提交');
      return;
    }
    if (selectedTargetBranches.length === 0) {
      message.warning('请选择目标分支');
      return;
    }
    // 指定分支合并：推送目标 = 界面选中的目标仓库 + 该仓库上的目标分支
    if (mergeType === 'custom' && !targetRemote) {
      message.warning('请先选择目标仓库');
      return;
    }

    setLoading(true);

    // 目标分支都来自目标仓库的分支列表，无需再逐个校验
    const effectiveBranches = selectedTargetBranches;

    const timestamp = new Date().toISOString();
    console.log(`[${timestamp}] [handleCherryPickAndPush] 开始遴选推送`);
    console.log(`[${timestamp}] [handleCherryPickAndPush] 选中的提交: ${selectedCommits.length}个`);
    console.log(`[${timestamp}] [handleCherryPickAndPush] 目标分支: ${effectiveBranches.join(', ')}`);

    const totalOperations = effectiveBranches.length;
    const results = [];

    // 校验选中提交的 author 邮箱合规性（不合规则弹窗获取替换邮箱）
    const commitObjs = selectedCommits.map(h => findCommitByHash(h)).filter(Boolean);
    const compliance = await ensureAuthorEmailCompliance({ commits: commitObjs, settings, setSettings });
    if (!compliance.proceed) {
      setLoading(false);
      message.info('操作已取消');
      return;
    }

    // 存储成功 cherry-pick 的分支，用于第二阶段推送
    const cherryPickedBranches = [];
    // 本次操作中每个目标分支「被合入前」的 HEAD sha（forceSync 之后、cherry-pick 之前），
    // 前端兼容检查未通过、用户取消合并时按它回退本地分支代码。
    const branchBaselines = new Map();
    // 已经推送成功的分支（不再回退）
    const pushedBranches = new Set();
    const originalBranch = currentBranch;
    // 本次自动创建的 stash 引用，用于结束时精确恢复（为空表示没有需要恢复的 stash）
    let stashRef = null;
    // 目标分支的推送目标：custom 为界面选中的目标仓库，其它类型固定 origin
    const targetForBranch = (branch) => resolveTargetForBranch({ mergeType, targetRemote, targetBranch: branch });
    // 「是否有新提交」的比较基准仓库
    const compareRemote = (mergeType === 'custom' && targetRemote) || PUSH_REMOTE;

    try {

      // 有未提交改动时自动暂存；若仓库处于未解决的合并冲突则中止并给出明确提示
      // （git 不允许在冲突状态下 stash）。放在 try 内，保证失败时也能复位 loading
      const stashResult = await stashUncommittedChangesIfNeeded('Git合并辅助工具自动暂存');
      if (!stashResult.ok) {
        return;
      }
      stashRef = stashResult.stashRef || null;

      setCherryPickProgress({
        visible: true,
        current: 0,
        total: totalOperations * 2,
        status: '正在准备遴选推送...',
        results: []
      });

      // 在循环开始前保存 selectedCommits 的副本，确保在循环期间不会被修改
      // （实际执行顺序由 runCherryPickLoop 内部按提交时间升序排序）
      const commitsToCherryPick = [...selectedCommits];
      console.log(`[${new Date().toISOString()}] [handleCherryPickAndPush] 保存提交列表副本: ${commitsToCherryPick.length}个提交`, commitsToCherryPick);

      // 多分支遴选时，冲突分支先收集起来、留到所有分支跑完后再统一处理；
      // 单分支没有"跳过再回来"的余地，保持原有行为（冲突时立即弹出冲突窗口，窗口内自带 AI 智能解决按钮）
      const deferConflictBranches = effectiveBranches.length > 1;

      // 被跳过、待统一处理的冲突分支
      // { targetBranch, beforePickSha, targetVersion, conflict: { sha, conflictedFiles } }
      const deferredBranches = [];

      // 推送单个分支（checkout + push + 记录结果），供第二阶段与第三阶段复用
      const pushSingleBranch = async (targetBranch) => {
        const opTimestamp = new Date().toISOString();
        try {
          // 切换到目标分支
          await window.electronAPI.git.checkout(targetBranch);

          // 推送到目标仓库的同名分支（custom 为界面选中的仓库，其它类型固定 origin）
          const pushTarget = targetForBranch(targetBranch);
          await window.electronAPI.git.push(targetBranch, pushTarget.remote, pushTarget.remoteBranch);

          results.push({
            success: true,
            targetBranch: targetBranch,
            remote: pushTarget.remote,
            remoteBranch: pushTarget.remoteBranch,
            message: `成功推送到 ${pushTarget.remote}/${pushTarget.remoteBranch}`
          });

          console.log(`[${opTimestamp}] [handleCherryPickAndPush] ${targetBranch} 推送成功（${pushTarget.remote}/${pushTarget.remoteBranch}）`);
          pushedBranches.add(targetBranch);
          return true;
        } catch (error) {
          console.error(`[${opTimestamp}] [handleCherryPickAndPush] ${targetBranch} 推送失败:`, error);

          results.push({
            success: false,
            targetBranch: targetBranch,
            error: error.message
          });
          return false;
        }
      };

      // 回滚冲突分支上第一阶段已 cherry-pick 的部分提交，使分支回到遴选前状态
      const rollbackDeferredBranch = async (item) => {
        const opTimestamp = new Date().toISOString();
        try {
          await window.electronAPI.git.checkout(item.targetBranch);
          const resetResult = await window.electronAPI.git.resetHard(item.beforePickSha);
          if (resetResult?.success === false) {
            console.warn(`[${opTimestamp}] [handleCherryPickAndPush] 回滚 ${item.targetBranch} 失败: ${resetResult.error}`);
          } else {
            console.log(`[${opTimestamp}] [handleCherryPickAndPush] 已回滚 ${item.targetBranch} 上未处理的遴选提交`);
          }
        } catch (error) {
          console.warn(`[${opTimestamp}] [handleCherryPickAndPush] 回滚 ${item.targetBranch} 异常: ${error.message}`);
        }
      };

      // 取消合并（前端兼容检查未通过时用户点取消）：把本次已合入、但尚未推送的本地目标分支
      // 全部重置回合入前的 HEAD，丢弃本次 cherry-pick/修复产生的提交；已推送的分支不回退。
      const rollbackUnpushedBranches = async () => {
        const rollbackTimestamp = new Date().toISOString();
        let currentBranchName = '';
        try {
          currentBranchName = await window.electronAPI.git.getCurrentBranch();
        } catch (error) {
          console.warn(`[${rollbackTimestamp}] [handleCherryPickAndPush] 读取当前分支失败: ${error.message}`);
        }
        const entries = [...branchBaselines.entries()].filter(([branch]) => !pushedBranches.has(branch));
        // 先回退当前所在分支：它上面可能还有未提交的手动修复改动，先 reset 干净才能切换到其它分支
        entries.sort(([a], [b]) => (a === currentBranchName ? -1 : b === currentBranchName ? 1 : 0));
        let rolledBack = 0;
        for (const [branch, baseline] of entries) {
          try {
            if (branch !== currentBranchName) {
              await window.electronAPI.git.checkout(branch);
              currentBranchName = branch;
            }
            const resetResult = await window.electronAPI.git.resetHard(baseline);
            if (resetResult?.success === false) {
              console.warn(`[${rollbackTimestamp}] [handleCherryPickAndPush] 回退本地分支 ${branch} 失败: ${resetResult.error}`);
            } else {
              rolledBack += 1;
              console.log(`[${rollbackTimestamp}] [handleCherryPickAndPush] 已取消合并，本地分支 ${branch} 回退到 ${String(baseline).slice(0, 8)}`);
            }
          } catch (error) {
            console.warn(`[${rollbackTimestamp}] [handleCherryPickAndPush] 回退本地分支 ${branch} 异常: ${error.message}`);
          }
        }
        if (rolledBack > 0) {
          message.warning(`已取消合并，已回退 ${rolledBack} 个本地目标分支到本次合并前的状态`);
        }
      };

      // 处理单个冲突分支：保留第一阶段已遴选的提交，从冲突位置继续补齐剩余提交。
      // - strategy='manual'：冲突时弹出冲突解决窗口（窗口内可点 AI 智能解决）
      // - strategy='agent'：AI 接管，失败时中止该分支并回报 aiItems，交由整批处理结束后统一展示
      const processDeferredBranch = async (item, { strategy, aiTool: tool }) => {
        const { targetBranch } = item;
        const opTimestamp = new Date().toISOString();
        const aiItems = [];

        try {
          await window.electronAPI.git.checkout(targetBranch);
        } catch (error) {
          console.error(`[${opTimestamp}] [handleCherryPickAndPush] 切换到冲突分支 ${targetBranch} 失败:`, error);
          results.push({ success: false, targetBranch, error: `切换分支失败: ${error.message}` });
          return { aborted: false, checkoutFailed: true, succeeded: false, aiItems };
        }

        let branchSucceeded = false;
        const loopResult = await runCherryPickLoop({
          commitsToCherryPick,
          commitList,
          targetBranch,
          setProgress: setCherryPickProgress,
          handleAutoMergeLanguageFiles,
          throwOnError: false,
          sourceVersion,
          // 沿用第一阶段读到的该分支版本，保持跨版本替换判定一致
          targetVersion: item.targetVersion,
          // 沿用第一阶段遴选前的 HEAD，保证 squash 覆盖两轮的全部提交
          beforePickSha: item.beforePickSha,
          remote: compareRemote,
          // 跳过第一阶段已处理的提交：重复 cherry-pick 已应用的旧提交时，
          // 补丁上下文可能已被后续提交改变，会误报冲突而不是被识别为 empty
          skipHashes: item.conflict.processedHashes,
          onBranchSuccess: async () => {
            branchSucceeded = true;
          },
          conflictResolveRef,
          setFrontendCompatModal,
          frontendCompatResolveRef,
          sourceRef: viewBranch || currentBranch,
          setConflictModal,
          setLoading,
          results,
          logPrefix: 'handleCherryPickAndPush',
          invalidAuthorMap: compliance.invalidAuthorMap,
          replacementEmail: compliance.replacementEmail,
          conflictStrategy: strategy,
          aiTool: strategy === 'agent' ? tool : null,
          // AI 模式下 AI 失败时中止该分支，不弹手动窗口打断整批处理
          deferOnConflict: strategy === 'agent',
          onAiResult: strategy === 'agent' ? (record) => aiItems.push(record) : null,
          // 批量处理时行内撤回不可用（流程会立刻 continue），撤回统一在结果弹窗里做；
          // batchMode 让 AI 进度弹窗全程只开一个，内容随分支切换，结束时由调用方关闭
          aiUi: {
            setAiResolve,
            setIsResolving: setAiResolving,
            allowInlineRevert: false,
            batchMode: strategy === 'agent',
          },
          aiPrompt: settings?.aiConflictPrompt || '',
        });

        if (loopResult.aborted) return { aborted: true, compatAborted: Boolean(loopResult.compatAborted) };
        if (loopResult.compatBlocked) {
          results.push({
            success: false,
            targetBranch,
            error: loopResult.compatError || '前端向下合并兼容检查未通过',
          });
        }

        return {
          aborted: false,
          checkoutFailed: false,
          succeeded: branchSucceeded && !loopResult.deferredConflict,
          aiFailed: Boolean(loopResult.deferredConflict?.aiFailed),
          aiItems,
        };
      };

      // ========== 第一阶段：对所有目标分支进行 cherry-pick ==========
      console.log(`[${new Date().toISOString()}] [handleCherryPickAndPush] ========== 第一阶段：Cherry-pick 到所有目标分支 ==========`);

      // 读取当前项目根 pom.xml 的 parent.version 作为源版本基线（遴选前读取，假设 pom.xml 不在遴选改动里）
      let sourceVersion = null;
      try {
        const sourcePom = await window.electronAPI.git.readPomParentVersion();
        if (sourcePom.success) {
          sourceVersion = normalizeVersion(sourcePom.version);
          console.log(`[handleCherryPickAndPush] 源项目根 pom parent.version=${sourcePom.version} → 归一化 ${sourceVersion}`);
        } else {
          console.warn(`[handleCherryPickAndPush] 读取源 pom 失败(${sourcePom.error})，跨版本替换将跳过`);
        }
      } catch (e) {
        console.warn(`[handleCherryPickAndPush] 读取源 pom 异常: ${e.message}`);
      }

      for (let i = 0; i < effectiveBranches.length; i++) {
        const targetBranch = effectiveBranches[i];
        const currentOp = i + 1;
        const opTimestamp = new Date().toISOString();
        
        console.log(`[${opTimestamp}] [handleCherryPickAndPush] 开始 cherry-pick 第 ${currentOp}/${totalOperations} 个目标分支: ${targetBranch}`);
        console.log(`[${opTimestamp}] [handleCherryPickAndPush] 当前 selectedCommits 状态: ${selectedCommits.length}个`, selectedCommits);
        console.log(`[${opTimestamp}] [handleCherryPickAndPush] 使用副本进行 cherry-pick: ${commitsToCherryPick.length}个`, commitsToCherryPick);
        
        setCherryPickProgress(prev => ({
          ...prev,
          status: `Cherry-pick ${currentOp}/${totalOperations}: ${targetBranch}`
        }));

        // 推送目标：提测 / Bug提测固定在 origin；
        // custom（指定分支合并）使用界面上选中的目标仓库，分支名与远程分支名一致。
        const pushTarget = targetForBranch(targetBranch);

        setCherryPickProgress(prev => ({
          ...prev,
          status: `强制同步分支(以 ${pushTarget.remote} 覆盖本地): ${targetBranch}`
        }));

        // 目标远程上不存在该分支（fetch 失败）时跳过当前分支并在结果中报错，不自动创建远程分支。
        const syncResult = await window.electronAPI.git.forceSyncBranch(targetBranch, pushTarget);

        if (syncResult.success === false) {
          const reason = syncResult.code === 'fetch-failed'
            ? `${pushTarget.remote} 上不存在分支 ${pushTarget.remoteBranch}（或无法拉取），已跳过：${syncResult.error || ''}`
            : (syncResult.error || `无法从 ${pushTarget.remote} 同步分支 ${targetBranch}`);
          console.warn(`[handleCherryPickAndPush] 跳过目标分支 ${targetBranch}: ${reason}`);
          results.push({ success: false, targetBranch, error: reason });
          setCherryPickProgress(prev => ({
            ...prev,
            current: currentOp,
            results: [...results]
          }));
          continue;
        }
        console.log(`[${opTimestamp}] [handleCherryPickAndPush] 目标分支 ${targetBranch} 将推送到 ${pushTarget.remote}/${pushTarget.remoteBranch}`);

        // 读取目标分支的 pom 版本，用于跨版本替换方向判定（比全局配置匹配更可靠）
        let targetVersion = null;
        try {
          const targetPom = await window.electronAPI.git.readPomParentVersion();
          if (targetPom.success) {
            targetVersion = normalizeVersion(targetPom.version);
            console.log(`[handleCherryPickAndPush] 目标分支 ${targetBranch} pom parent.version=${targetPom.version} → 归一化 ${targetVersion}`);
          } else {
            console.warn(`[handleCherryPickAndPush] 读取目标分支 pom 失败(${targetPom.error})，将回退到全局配置匹配`);
          }
        } catch (e) {
          console.warn(`[handleCherryPickAndPush] 读取目标分支 pom 异常: ${e.message}`);
        }

        // 记录遴选前 HEAD sha，用于后续版本替换的文件 diff 范围与 squash 基点
        const beforePickSha = (await window.electronAPI.git.getHeadSha()).sha;
        branchBaselines.set(targetBranch, beforePickSha);

        // 逐 commit cherry-pick + 冲突处理 + 基线替换（抽取到公共函数）
        const loopResult = await runCherryPickLoop({
          commitsToCherryPick,
          commitList,
          targetBranch,
          setProgress: setCherryPickProgress,
          handleAutoMergeLanguageFiles,
          throwOnError: false,
          sourceVersion,
          targetVersion,
          beforePickSha,
          remote: pushTarget.remote,
          onBranchSuccess: async () => {
            // 有实际合并内容，记录该分支用于后续推送
            cherryPickedBranches.push(targetBranch);
          },
          conflictResolveRef,
          setFrontendCompatModal,
          frontendCompatResolveRef,
          sourceRef: viewBranch || currentBranch,
          setConflictModal,
          setLoading,
          results,
          logPrefix: 'handleCherryPickAndPush',
          invalidAuthorMap: compliance.invalidAuthorMap,
          replacementEmail: compliance.replacementEmail,
          // 该分支冲突时先跳过，等所有目标分支跑完后再统一处理
          deferOnConflict: deferConflictBranches,
          conflictStrategy: 'manual',
          aiTool: null,
          aiUi: { setAiResolve, setIsResolving: setAiResolving },
          // 用户自定义提示词（设置页里配置，留空则用主进程默认模板）
          aiPrompt: settings?.aiConflictPrompt || '',
        });

        if (loopResult.deferredConflict) {
          // 该分支存在冲突：已 abort 当前提交（此前成功的提交保留），稍后统一处理
          console.log(`[${opTimestamp}] [handleCherryPickAndPush] ${targetBranch} 存在冲突，先跳过，待所有分支跑完后统一处理`);
          message.warning(`分支 ${targetBranch} 遴选冲突，已跳过，稍后统一处理`);
          deferredBranches.push({
            targetBranch,
            beforePickSha,
            targetVersion,
            conflict: loopResult.deferredConflict,
          });
          setCherryPickProgress(prev => ({
            ...prev,
            current: currentOp,
            results: [...results],
            status: `${targetBranch} 存在冲突，已跳过（稍后统一处理）`
          }));
          continue;
        }

        if (loopResult.aborted) {
          if (loopResult.compatAborted) await rollbackUnpushedBranches();
          return;
        }

        if (loopResult.compatBlocked) {
          // 前端向下合并兼容检查未通过（用户跳过修复，或 AI 多次修复仍失败）：
          // 该分支不进入推送阶段，失败原因写入结果汇总。
          const compatError = loopResult.compatError || '前端向下合并兼容检查未通过，已跳过推送';
          results.push({
            success: false,
            targetBranch,
            error: compatError,
          });
          message.warning(`分支 ${targetBranch} ${compatError}`);
          setCherryPickProgress(prev => ({
            ...prev,
            current: currentOp,
            results: [...results],
          }));
          continue;
        }

        setCherryPickProgress(prev => ({
          ...prev,
          current: currentOp,
          results: [...results]
        }));
      }

      // ========== 第二阶段：对所有成功 cherry-pick 的分支进行推送 ==========
      console.log(`[${new Date().toISOString()}] [handleCherryPickAndPush] ========== 第二阶段：推送到所有目标分支 ==========`);
      
      setCherryPickProgress(prev => ({
        ...prev,
        current: totalOperations,
        status: '推送分支...'
      }));

      for (let i = 0; i < cherryPickedBranches.length; i++) {
        const targetBranch = cherryPickedBranches[i];
        const currentOp = i + 1;
        const opTimestamp = new Date().toISOString();
        
        console.log(`[${opTimestamp}] [handleCherryPickAndPush] 开始推送第 ${currentOp}/${cherryPickedBranches.length} 个分支: ${targetBranch}`);
        
        setCherryPickProgress(prev => ({
          ...prev,
          status: `推送 ${currentOp}/${cherryPickedBranches.length}: ${targetBranch}`
        }));

        await pushSingleBranch(targetBranch);

        setCherryPickProgress(prev => ({
          ...prev,
          current: totalOperations + currentOp,
          results: [...results]
        }));
      }

      // ========== 第三阶段：统一处理遴选时因冲突被跳过的分支 ==========
      if (deferredBranches.length > 0) {
        const conflictBranchNames = deferredBranches.map(item => item.targetBranch);
        console.log(`[${new Date().toISOString()}] [handleCherryPickAndPush] ========== 第三阶段：处理冲突分支（${conflictBranchNames.length} 个） ==========`);
        console.log(`[handleCherryPickAndPush] 冲突分支: ${conflictBranchNames.join(', ')}`);

        // 进度条：每个冲突分支占 2 格（重新遴选 + 推送）
        const conflictBaseProgress = totalOperations + cherryPickedBranches.length;
        setCherryPickProgress(prev => ({
          ...prev,
          current: conflictBaseProgress,
          total: conflictBaseProgress + deferredBranches.length * 2,
          status: '正在准备处理冲突分支...'
        }));

        // 冲突处理方式：与原预检发现冲突时一致的交互，让用户一次性选定（手动 / AI 自动）。
        // 手动处理会进入现有的冲突解决窗口（窗口内自带 AI 智能解决按钮）。
        let conflictStrategy = 'manual';
        let conflictAiTool = null;
        let shouldHandleConflicts = true;

        // 需要真实可用的工具列表：界面里可能还没探测过，这里补一次
        let tools = aiTools || [];
        if (tools.length === 0) {
          try {
            const detectedTools = await window.electronAPI.ai.detectTools();
            if (detectedTools?.success) {
              tools = detectedTools.tools || [];
              setAiTools?.(tools);
            }
          } catch (e) {
            console.warn(`[handleCherryPickAndPush] 探测 AI 工具失败: ${e.message}`);
          }
        }

        const choice = await promptConflictStrategy({
          conflictBranches: conflictBranchNames,
          cleanBranches: cherryPickedBranches,
          aiTools: tools.filter(tool => tool.available),
        });

        if (!choice) {
          // 用户取消：跳过这些冲突分支，已成功的分支保持已完成
          shouldHandleConflicts = false;
        } else {
          conflictStrategy = choice.strategy;
          conflictAiTool = choice.tool;
          console.log(`[handleCherryPickAndPush] 冲突处理方式: ${conflictStrategy}${conflictAiTool ? ` / ${conflictAiTool.label}` : ''}`);
        }

        if (!shouldHandleConflicts) {
          // 回滚冲突分支上已遴选的部分提交，避免留下"半截"状态；已成功的分支照常推送完成
          for (const item of deferredBranches) {
            await rollbackDeferredBranch(item);
            results.push({
              success: false,
              targetBranch: item.targetBranch,
              error: '已跳过：存在冲突未处理',
              skipped: true
            });
          }
          console.log(`[handleCherryPickAndPush] 用户取消冲突处理，已跳过 ${conflictBranchNames.length} 个冲突分支`);
          message.info('已跳过存在冲突的分支');
          setCherryPickProgress(prev => ({
            ...prev,
            current: prev.total,
            results: [...results],
            status: '已跳过冲突分支'
          }));
        } else if (conflictStrategy === 'manual') {
          // 手动处理：逐个分支打开冲突解决窗口（窗口内仍可点 AI 智能解决）
          for (let i = 0; i < deferredBranches.length; i++) {
            const item = deferredBranches[i];
            setCherryPickProgress(prev => ({
              ...prev,
              current: conflictBaseProgress + i * 2,
              status: `处理冲突分支 ${i + 1}/${deferredBranches.length}: ${item.targetBranch}`
            }));

            const branchResult = await processDeferredBranch(item, { strategy: 'manual' });
            if (branchResult.aborted) {
              if (branchResult.compatAborted) await rollbackUnpushedBranches();
              return;
            }

            if (branchResult.succeeded) {
              await pushSingleBranch(item.targetBranch);
            }

            setCherryPickProgress(prev => ({
              ...prev,
              current: conflictBaseProgress + i * 2 + 2,
              results: [...results]
            }));
          }
        } else {
          // AI 自动处理：每个冲突分支开一个独立的临时工作区（worktree），
          // 按设置的并发数同时跑。AI 是独立子进程，彼此只受各自工作区约束，
          // 因此可以把「一个分支接一个分支等」变成「同时处理，总耗时取最慢的分支」。
          const concurrency = Math.max(1, Math.min(Number(settings?.aiConflictConcurrency) || 2, 4));
          console.log(`[handleCherryPickAndPush] AI 并行处理 ${deferredBranches.length} 个冲突分支，并发数 ${concurrency}`);

          // 并行进度：每个分支一条独立状态，弹窗按分支展示活动流
          const branchStates = deferredBranches.map(item => ({
            branch: item.targetBranch,
            status: 'pending',
            activities: [],
            finished: false,
            error: '',
            summary: '',
            fileNotes: [],
            cost: null,
          }));

          setAiResolve({
            visible: true,
            mode: 'parallel',
            toolLabel: conflictAiTool.label,
            batchMode: true,
            branches: branchStates,
          });
          setAiResolving(true);
          // 新一轮并行处理开始，清掉上一次的取消标记
          if (aiCancelRef) aiCancelRef.current = false;

          const updateBranchState = (branch, patch) => {
            setAiResolve(prev => {
              if (prev?.mode !== 'parallel') return prev;
              return {
                ...prev,
                branches: (prev.branches || []).map(item => (
                  item.branch === branch ? { ...item, ...patch } : item
                )),
              };
            });
          };

          // 在临时工作区里处理单个冲突分支；worktree 是 detached HEAD，
          // 提交先留在工作区里，复核用户选择后再统一推送，避免"推送后被撤回"的尴尬
          const runBranchInWorktree = async (item) => {
            const { targetBranch } = item;
            const worktree = await window.electronAPI.git.createWorktree({ branch: targetBranch });
            if (!worktree?.success) {
              const error = worktree?.error || '创建临时工作区失败';
              updateBranchState(targetBranch, { status: 'failed', finished: true, error });
              return {
                branch: targetBranch,
                items: [],
                failed: true,
                beforePickSha: item.beforePickSha,
                targetVersion: item.targetVersion,
                headSha: null,
                worktreePath: null,
                error,
              };
            }

            const aiItems = [];
            let branchSucceeded = false;

            // 用户已取消整批 AI 处理：不再启动该分支的 AI 处理。
            // worker 领取分支前会检查一次，这里覆盖「创建临时工作区期间才点取消」的竞态；
            // 已创建的工作区交给整批结束后的统一收尾清理。
            if (aiCancelRef?.current) {
              updateBranchState(targetBranch, { status: 'failed', finished: true, error: '已取消' });
              return {
                branch: targetBranch,
                items: [],
                cancelled: true,
                failed: false,
                beforePickSha: item.beforePickSha,
                targetVersion: item.targetVersion,
                headSha: null,
                worktreePath: worktree.path,
                error: '已取消',
              };
            }

            try {
              const loopResult = await runCherryPickLoop({
                commitsToCherryPick,
                commitList,
                targetBranch,
                // 并行时多个分支同时更新全局进度会互相覆盖文案，
                // 中间进度统一由 AI 并行弹窗按分支展示，这里不写全局状态
                setProgress: () => {},
                handleAutoMergeLanguageFiles,
                throwOnError: false,
                sourceVersion,
                // 沿用第一阶段读到的该分支版本，保持跨版本替换判定一致
                targetVersion: item.targetVersion,
                // 沿用第一阶段遴选前的 HEAD，保证 squash 覆盖两轮的全部提交
                beforePickSha: item.beforePickSha,
                remote: compareRemote,
                // 跳过第一阶段已处理的提交，避免重复应用导致误报冲突
                skipHashes: item.conflict.processedHashes,
                onBranchSuccess: async () => { branchSucceeded = true; },
                conflictResolveRef,
                setFrontendCompatModal,
                frontendCompatResolveRef,
                sourceRef: viewBranch || currentBranch,
                setConflictModal,
                setLoading,
                results,
                logPrefix: 'handleCherryPickAndPush',
                invalidAuthorMap: compliance.invalidAuthorMap,
                replacementEmail: compliance.replacementEmail,
                conflictStrategy: 'agent',
                aiTool: conflictAiTool,
                deferOnConflict: true,
                // 并行模式下不弹任何交互窗口，避免多个分支互相阻塞
                headless: true,
                // 所有 git 操作与 AI 进程都落在该分支自己的临时工作区
                cwd: worktree.path,
                onAiResult: (record) => aiItems.push(record),
                aiUi: {
                  // 并行模式下进度按分支更新，不能整体覆盖 aiResolve
                  setAiResolve: () => {},
                  setIsResolving: () => {},
                  allowInlineRevert: false,
                  batchMode: true,
                  parallel: true,
                  cwd: worktree.path,
                  updateBranch: updateBranchState,
                },
                aiPrompt: settings?.aiConflictPrompt || '',
              });

              // 取消状态必须真实阻断：headless 模式下不弹任何交互窗口，runCherryPickLoop 里的
              // aborted 分支实际不可达，用户取消只会通过 aiCancelRef 表达。这里若不显式判断，
              // 被取消的在跑分支会按 failed 进入第二轮（checkout + resetHard 重跑并推送），取消形同无效。
              if (aiCancelRef?.current) {
                console.log(`[${new Date().toISOString()}] [handleCherryPickAndPush] ${targetBranch} 已被用户取消，标记为取消并跳过后续推送/重试`);
                updateBranchState(targetBranch, { status: 'failed', finished: true, error: '已取消' });
                return {
                  branch: targetBranch,
                  items: aiItems,
                  cancelled: true,
                  failed: false,
                  beforePickSha: item.beforePickSha,
                  targetVersion: item.targetVersion,
                  headSha: null,
                  worktreePath: worktree.path,
                  error: '已取消',
                };
              }

              // 兜底：headless 模式下不弹交互窗口，下面的 aborted 分支实际上不可达，
              // 这里保留只是为了未来若放开交互时的安全防护；用户取消已在上方按 aiCancelRef 拦住。
              if (loopResult.aborted) {
                updateBranchState(targetBranch, { status: 'failed', finished: true, error: '操作已终止' });
                return {
                  branch: targetBranch,
                  items: aiItems,
                  failed: true,
                  aborted: true,
                  beforePickSha: item.beforePickSha,
                  targetVersion: item.targetVersion,
                  headSha: null,
                  worktreePath: worktree.path,
                  error: '操作已终止',
                };
              }

              // 无新提交：该分支本来就已包含所选提交，视为「无需处理」——不算失败，也不需要推送
              const noNewCommits = Boolean(loopResult.noNewCommits);
              const succeeded = noNewCommits || (branchSucceeded && !loopResult.deferredConflict);
              const headInfo = (succeeded && !noNewCommits)
                ? await window.electronAPI.git.getHeadSha(worktree.path)
                : null;
              const failureReason = succeeded
                ? ''
                : (loopResult.headlessError || 'AI 未能解决该分支冲突');

              // 抓取本次遴选的实际改动，供复核弹窗直接展示 diff
              // （在 worktree 清理前取，否则拿不到结果；空提交自然得到空 diff）
              let diffText = '';
              let diffTruncated = false;
              if (succeeded && headInfo?.sha) {
                try {
                  const diffRes = await window.electronAPI.git.getDiff(
                    { fromSha: item.beforePickSha, toSha: headInfo.sha },
                    worktree.path,
                  );
                  if (diffRes?.success) {
                    diffText = diffRes.diff || '';
                    diffTruncated = Boolean(diffRes.truncated);
                  }
                } catch (e) {
                  console.warn(`[handleCherryPickAndPush] 获取 ${targetBranch} 的 diff 失败:`, e.message);
                }
              }

              updateBranchState(targetBranch, succeeded
                ? {
                    status: 'done',
                    finished: true,
                    summary: noNewCommits
                      ? (loopResult.emptyAfterResolve
                          ? '冲突解决后与目标分支内容一致，无需合并'
                          : '该分支已包含所选提交，无需合并')
                      : '',
                  }
                : { status: 'failed', finished: true, error: failureReason });

              return {
                branch: targetBranch,
                items: aiItems,
                // 遴选未完成（AI 未能解决，或仍有提交没处理完）→ 需要重新遴选
                failed: !succeeded,
                noNewCommits,
                emptyAfterResolve: Boolean(loopResult.emptyAfterResolve),
                beforePickSha: item.beforePickSha,
                targetVersion: item.targetVersion,
                headSha: headInfo?.sha || null,
                worktreePath: worktree.path,
                error: failureReason,
                diffText,
                diffTruncated,
              };
            } catch (error) {
              console.error(`[handleCherryPickAndPush] 并行处理 ${targetBranch} 失败:`, error);
              updateBranchState(targetBranch, { status: 'failed', finished: true, error: error.message });
              return {
                branch: targetBranch,
                items: aiItems,
                failed: true,
                beforePickSha: item.beforePickSha,
                targetVersion: item.targetVersion,
                headSha: null,
                worktreePath: worktree.path,
                error: error.message,
              };
            }
          };

          // 并发池：固定上限，避免同时拉起过多 AI 实例触发接口限流
          const aiRecords = new Array(deferredBranches.length).fill(null);
          let nextIndex = 0;
          let completedCount = 0;
          const workers = Array.from(
            { length: Math.min(concurrency, deferredBranches.length) },
            async () => {
              while (nextIndex < deferredBranches.length) {
                // 用户已取消整批处理：不再领取新分支，已领取的由 AI 进程被终止后自然结束
                if (aiCancelRef?.current) break;
                const index = nextIndex;
                nextIndex += 1;
                const item = deferredBranches[index];
                // 单个分支的任何异常都不能拖垮整批，转成失败记录后继续处理其他分支
                aiRecords[index] = await runBranchInWorktree(item).catch((error) => {
                  console.error(`[handleCherryPickAndPush] 并行处理 ${item.targetBranch} 异常:`, error);
                  return {
                    branch: item.targetBranch,
                    items: [],
                    failed: true,
                    beforePickSha: item.beforePickSha,
                    targetVersion: item.targetVersion,
                    headSha: null,
                    worktreePath: null,
                    error: error.message,
                  };
                });
                completedCount += 1;
                // 用局部快照参与进度计算，避免在循环内闭包里引用可变计数（eslint no-loop-func）
                const doneCount = completedCount;
                setCherryPickProgress(prev => ({
                  ...prev,
                  current: conflictBaseProgress + doneCount,
                  status: `AI 并行处理中 ${doneCount}/${deferredBranches.length}（并发 ${concurrency}）`
                }));
              }
            }
          );
          await Promise.all(workers);
          setAiResolving(false);

          // 用户点了「取消全部」：取消状态必须真实阻断后续流程。
          // 之前只依赖 headless 模式下不可达的 loopResult.aborted，被取消的在跑分支会按 failed
          // 进入第二轮（checkout + resetHard 重跑并推送），取消等于无效。
          // 这里跳过复核弹窗、推送与第二轮重试，未处理分支统一标记为取消。
          const cancelledByUser = Boolean(aiCancelRef?.current);

          // 被取消而未进入处理的分支补一条记录：用户主动取消的是「跳过」，不算失败，
          // 因此不进第二轮重试，只在结果中如实标记
          for (let i = 0; i < aiRecords.length; i += 1) {
            if (!aiRecords[i]) {
              const item = deferredBranches[i];
              aiRecords[i] = {
                branch: item.targetBranch,
                items: [],
                failed: false,
                cancelled: true,
                beforePickSha: item.beforePickSha,
                targetVersion: item.targetVersion,
                headSha: null,
                worktreePath: null,
                error: '已取消',
              };
            }
          }

          if (cancelledByUser) {
            // 取消后不弹复核弹窗、不推送、不做第二轮 resetHard 重跑；
            // 所有未完成分支按「已取消」记录结果，并清理各自的临时工作区。
            console.log(`[${new Date().toISOString()}] [handleCherryPickAndPush] 用户已取消 AI 处理，跳过复核与第二轮重试: ${deferredBranches.map(item => item.targetBranch).join(', ')}`);
            setAiResolve(prev => ({ ...prev, visible: false }));
            setCherryPickProgress(prev => ({
              ...prev,
              status: 'AI 处理已取消，跳过剩余冲突分支'
            }));
            for (const record of aiRecords.filter(Boolean)) {
              results.push({
                success: false,
                targetBranch: record.branch,
                error: '已取消（未处理该分支）',
                skipped: true,
              });
              if (record.worktreePath) {
                const removed = await window.electronAPI.git.removeWorktree({ path: record.worktreePath });
                if (!removed?.success) {
                  console.warn(`[handleCherryPickAndPush] 清理临时工作区失败: ${record.worktreePath} ${removed?.error || ''}`);
                }
              }
            }
            console.log(`[${new Date().toISOString()}] [handleCherryPickAndPush] 已按取消结束冲突分支处理，未推送/未重跑任何分支`);
          } else if (aiRecords.filter(Boolean).length > 0) {
            // 整批 AI 处理结束：关闭全程复用的那个进度弹窗，改为展示分组处理结果
            setAiResolve(prev => ({ ...prev, visible: false }));

            // 展示每个分支的 AI 处理方案，用户可标记撤回（撤回只是标记，确认后才重置）
            setCherryPickProgress(prev => ({
              ...prev,
              status: 'AI 处理完成，等待复核处理结果...'
            }));
            const choiceResult = await new Promise((resolve) => {
              aiBranchResultRef.current = resolve;
              setAiBranchResult({ visible: true, records: aiRecords });
            });
            aiBranchResultRef.current = null;
            const revertedBranches = choiceResult?.reverted || [];
            console.log(`[handleCherryPickAndPush] AI 处理结果复核完成，撤回分支: ${revertedBranches.join(', ') || '无'}`);

            // 未撤回且遴选完成的分支：按 worktree 里的提交 sha 直接推送（不需要 checkout 本地分支）；
            // 撤回或未完成的分支清理临时工作区后进入第二轮重新遴选
            const retryRecords = [];
            for (const record of aiRecords.filter(Boolean)) {
              // 只有失败或被用户撤回的分支才重新遴选；
              // headSha 为空但未失败的（如「无新提交」）属于无需推送的情况
              const shouldRetry = record.failed || revertedBranches.includes(record.branch);

              if (record.cancelled) {
                results.push({
                  success: false,
                  targetBranch: record.branch,
                  error: '已取消（未处理该分支）',
                  skipped: true,
                });
              } else if (shouldRetry) {
                retryRecords.push(record);
              } else if (!record.headSha) {
                results.push({
                  success: true,
                  targetBranch: record.branch,
                  message: record.noNewCommits
                    ? (record.emptyAfterResolve
                        ? '冲突解决后与目标分支内容一致，无需推送'
                        : '该分支已包含所选提交，无需推送')
                    : '无需推送',
                });
              } else {
                const pushTarget = targetForBranch(record.branch);
                const pushRes = await window.electronAPI.git.pushRef({
                  sha: record.headSha,
                  remote: pushTarget.remote,
                  remoteBranch: pushTarget.remoteBranch,
                });
                if (pushRes?.success) {
                  // 同步主仓库的本地分支引用，界面上的分支/提交列表随后刷新即可看到
                  await window.electronAPI.git.updateBranchRef({ branch: record.branch, sha: record.headSha });
                  results.push({
                    success: true,
                    targetBranch: record.branch,
                    remote: pushTarget.remote,
                    remoteBranch: pushTarget.remoteBranch,
                    message: `成功推送到 ${pushTarget.remote}/${pushTarget.remoteBranch}`
                  });
                } else {
                  const error = pushRes?.error || '推送失败';
                  results.push({ success: false, targetBranch: record.branch, error });
                  message.warning(`分支 ${record.branch} 推送失败：${error}`);
                }
              }

              // 临时工作区用完即删（提交已落到 sha / 远端，不依赖工作区）
              if (record.worktreePath) {
                const removed = await window.electronAPI.git.removeWorktree({ path: record.worktreePath });
                if (!removed?.success) {
                  console.warn(`[handleCherryPickAndPush] 清理临时工作区失败: ${record.worktreePath} ${removed?.error || ''}`);
                }
              }
            }

            // 第二轮：重置到遴选前状态后重新遴选（冲突时回到现有窗口，可跳过或终止）
            for (let i = 0; i < retryRecords.length; i++) {
              const record = retryRecords[i];
              const { branch: targetBranch } = record;
              const opTimestamp = new Date().toISOString();

              setCherryPickProgress(prev => ({
                ...prev,
                current: conflictBaseProgress + i * 2,
                status: `重新遴选 ${i + 1}/${retryRecords.length}: ${targetBranch}`
              }));

              try {
                await window.electronAPI.git.checkout(targetBranch);
                const resetResult = await window.electronAPI.git.resetHard(record.beforePickSha);
                if (resetResult?.success === false) {
                  throw new Error(resetResult.error || '重置分支失败');
                }
                console.log(`[${opTimestamp}] [handleCherryPickAndPush] ${targetBranch} 已重置到遴选前状态，开始重新遴选`);
              } catch (error) {
                console.error(`[${opTimestamp}] [handleCherryPickAndPush] 重置冲突分支 ${targetBranch} 失败:`, error);
                results.push({ success: false, targetBranch, error: `重试失败：${error.message}` });
                setCherryPickProgress(prev => ({
                  ...prev,
                  current: conflictBaseProgress + i * 2 + 2,
                  results: [...results]
                }));
                continue;
              }

              // 分支已回到遴选前状态，整条分支重跑；冲突时弹现有窗口，用户可跳过或终止
              const beforeRetrySha = (await window.electronAPI.git.getHeadSha()).sha;
              let retrySucceeded = false;
              const retryResult = await runCherryPickLoop({
                commitsToCherryPick,
                commitList,
                targetBranch,
                setProgress: setCherryPickProgress,
                handleAutoMergeLanguageFiles,
                throwOnError: false,
                sourceVersion,
                targetVersion: record.targetVersion,
                beforePickSha: beforeRetrySha,
                remote: compareRemote,
                onBranchSuccess: async () => {
                  retrySucceeded = true;
                },
                conflictResolveRef,
                setFrontendCompatModal,
                frontendCompatResolveRef,
                sourceRef: viewBranch || currentBranch,
                setConflictModal,
                setLoading,
                results,
                logPrefix: 'handleCherryPickAndPush',
                invalidAuthorMap: compliance.invalidAuthorMap,
                replacementEmail: compliance.replacementEmail,
                conflictStrategy: 'manual',
                aiTool: null,
                aiUi: { setAiResolve, setIsResolving: setAiResolving },
                aiPrompt: settings?.aiConflictPrompt || '',
              });

              if (retryResult.aborted) {
                if (retryResult.compatAborted) await rollbackUnpushedBranches();
                return;
              }

              if (retryResult.compatBlocked) {
                results.push({
                  success: false,
                  targetBranch,
                  error: retryResult.compatError || '前端向下合并兼容检查未通过',
                });
              } else if (retrySucceeded) {
                await pushSingleBranch(targetBranch);
              }

              setCherryPickProgress(prev => ({
                ...prev,
                current: conflictBaseProgress + i * 2 + 2,
                results: [...results]
              }));
            }
          }
        }
      }

      const finalTimestamp = new Date().toISOString();
      console.log(`[${finalTimestamp}] [handleCherryPickAndPush] 所有操作完成`);
      console.log(`[${finalTimestamp}] [handleCherryPickAndPush] 结果统计:`, {
        total: results.length,
        success: results.filter(r => r.success).length,
        failed: results.filter(r => !r.success).length
      });

      setCherryPickProgress(prev => ({
        ...prev,
        visible: false
      }));

      setCherryPickResultModal({
        visible: true,
        success: results.every(r => r.success),
        results: results
      });

      const allSucceeded = results.every(r => r.success);
      onTaskResult?.(
        allSucceeded,
        allSucceeded
          ? `已遴选推送到 ${results.length} 个分支`
          : `成功 ${results.filter(r => r.success).length} 个，失败 ${results.filter(r => !r.success).length} 个`
      );

      if (allSucceeded) {
        message.success('遴选推送完成！');
      } else {
        message.warning('部分推送失败，请查看详情');
      }

      setSelectedCommits([]);

    } catch (error) {
      const errorTimestamp = new Date().toISOString();
      console.error(`[${errorTimestamp}] [handleCherryPickAndPush] 遴选推送失败:`, error);
      onTaskResult?.(false, `遴选推送失败: ${error.message}`);
      message.error('遴选推送失败: ' + error.message);
      setCherryPickProgress(prev => ({
        ...prev,
        visible: false
      }));
    } finally {
      // 兜底：异常/提前返回时确保全程复用的 AI 进度弹窗不会残留
      setAiResolve(prev => ({ ...prev, visible: false }));

      // 确保切回原始分支
      if (originalBranch) {
        try {
          await window.electronAPI.git.checkout(originalBranch);
        } catch (e) {
          console.error('切回原始分支失败:', e);
        }
      }

      setLoading(false);

      // 如果之前自动 stash 了未提交的更改，现在精确恢复（传入创建时的 stashRef，
      // 主进程会校验 refs/stash 仍是该引用，避免误 pop 用户在操作期间新建的 stash）
      if (stashRef) {
        console.log(`[${new Date().toISOString()}] [handleCherryPickAndPush] 恢复之前 stash 的更改: ${stashRef}`);
        await restoreStashedChanges(stashRef);
        stashRef = null;
      }

      await loadCurrentBranch();
      await loadCommits(viewBranch, true, false);
    }
  };

  return handleCherryPickAndPush;
};
