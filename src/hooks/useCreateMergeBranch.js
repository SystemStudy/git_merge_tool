/**
 * 创建合并分支操作 hook - 从 MainWorkspace.js 中抽取 handleCreateMergeBranch
 * 包含创建分支 + cherry-pick + push + 创建 MR 三阶段操作
 *
 * 冲突处理与「遴选推送」完全一致：
 * 1. 多目标分支时，遇到冲突的分支先跳过（已成功 cherry-pick 的提交保留），继续处理其它分支；
 * 2. 全部分支跑完后再统一询问冲突处理方式（跳过冲突分支 / 手动处理 / AI 自动处理）；
 * 3. AI 自动处理时每个冲突分支各开一个独立临时工作区（worktree），并行调用 agent 解决；
 * 4. 处理完成后按分支展示处理结果，用户可标记撤回并重新遴选；
 * 5. 处理成功（且未撤回）的分支继续推送合并分支并创建合并请求。
 */
import { message } from '../utils/feedback';

import { normalizeVersion } from '../utils/versionBaseline';
import { runCherryPickLoop } from './useCherryPickLoop';
import {
  generateRandomBranchSuffix,
  showMergeBranchConflictDialog,
  MERGE_BRANCH_CONFLICT_STRATEGY_LABELS,
  resolveTargetForBranch,
  extractIssueNumber,
  generateBranchName,
  ensureAuthorEmailCompliance,
  stashUncommittedChangesIfNeeded,
  restoreStashedChanges,
  promptConflictStrategy,
} from '../utils/workspaceHelpers';
import { showVersionJsonDialog } from '../components/VersionJsonModal';
import { applyVersionJsonAndSquash } from '../utils/versionJsonHelpers';

/**
 * 创建合并分支处理函数
 * @param {Object} deps - 所有依赖
 * @returns {Function} handleCreateMergeBranch
 */
export const useCreateMergeBranch = ({
  selectedCommits,
  selectedTargetBranches,
  mergeType,
  targetRemote,
  currentBranch,
  currentUser,
  settings,
  viewBranch,
  setLoading,
  setMergeProgress,
  setMergeResultModal,
  // 应用设置抽屉的打开入口（主界面侧边栏统一提供）
  openSettings,
  setConflictModal,
  handleAutoMergeLanguageFiles,
  conflictResolveRef,
  // 前端向下合并兼容检查：问题弹窗状态与等待用户处理的 resolver（与冲突处理交互一致）
  setFrontendCompatModal,
  frontendCompatResolveRef,
  findCommitByHash,
  commitList,
  loadCurrentBranch,
  loadBranches,
  setSettings,
  // 冲突分支统一处理所需的 AI 界面回调与工具列表（与遴选推送共用 MainWorkspace 的状态）
  aiTools,
  setAiTools,
  setAiResolve,
  setAiResolving,
  // AI 批量处理结束后按分支展示结果、等待用户复核/撤回
  setAiBranchResult,
  aiBranchResultRef,
  // 用户取消整批 AI 处理时置位，worker 据此停止领取剩余分支
  aiCancelRef,
  // 任务结束回调：把结果上报给左侧工作区状态灯
  onTaskResult,
}) => {
  const handleCreateMergeBranch = async (withVersion = false) => {
    const timestamp = new Date().toISOString();
    console.log(`[${timestamp}] [handleCreateMergeBranch] 开始创建合并分支`);
    console.log(`[${timestamp}] [handleCreateMergeBranch] 选中的提交: ${selectedCommits.length}个`);
    console.log(`[${timestamp}] [handleCreateMergeBranch] 目标分支: ${selectedTargetBranches.join(', ')}`);

    if (selectedCommits.length === 0) {
      message.warning('请选择要合并的提交');
      return;
    }

    if (selectedTargetBranches.length === 0) {
      message.warning('请选择目标分支');
      return;
    }
    // 指定分支合并：目标仓库与目标分支都来自界面选择，推送与合并请求都必须落在它们上面
    if (mergeType === 'custom' && !targetRemote) {
      message.warning('请先选择目标仓库');
      return;
    }

    setLoading(true);

    // 目标分支都来自目标仓库的分支列表，无需再逐个校验
    const effectiveBranches = selectedTargetBranches;

    if (!settings.gitlabServerUrl || !settings.gitlabAccessToken) {
      console.warn(`[${timestamp}] [handleCreateMergeBranch] GitLab配置缺失`);
      message.warning('请先配置GitLab服务器地址和访问令牌');
      openSettings?.();
      setLoading(false);
      return;
    }

    const hasLocalWork = effectiveBranches.length > 0;
    const totalOperations = effectiveBranches.length;
    const results = [];

    // 提取问题单号
    const selectedCommitsData = selectedCommits.map(hash => findCommitByHash(hash)).filter(Boolean);
    const issueNumber = extractIssueNumber(selectedCommitsData);
    const username = currentUser.name || 'unknown';

    // 校验选中提交的 author 邮箱合规性（不合规则弹窗获取替换邮箱）
    const compliance = await ensureAuthorEmailCompliance({ commits: selectedCommitsData, settings, setSettings });
    if (!compliance.proceed) {
      setLoading(false);
      message.info('操作已取消');
      return;
    }

    // 仅"追加version"按钮（withVersion=true）才弹窗填写 version.json；普通"创建合并分支"不再弹窗
    // 只选中 develop 分支时无需写入 version 文件，提示用户改用普通按钮
    const nonDevelopBranches = effectiveBranches.filter(b => b !== 'develop');
    let versionJsonData = null;
    if (withVersion) {
      if (nonDevelopBranches.length === 0) {
        console.log(`[${new Date().toISOString()}] [handleCreateMergeBranch] 仅选中 develop 分支，无需写入 version 文件`);
        setLoading(false);
        message.info('当前仅选中了 develop 分支，不需要写入 version 文件，请使用"创建合并分支"');
        return;
      }
      console.log(`[${new Date().toISOString()}] [handleCreateMergeBranch] 存在非 develop 目标分支: ${nonDevelopBranches.join(', ')}，弹窗填写 version.json`);
      versionJsonData = await showVersionJsonDialog(selectedCommitsData);
      if (!versionJsonData) {
        console.log(`[${new Date().toISOString()}] [handleCreateMergeBranch] 用户选择不补充 version.json，取消操作`);
        setLoading(false);
        message.info('已取消创建合并分支');
        return;
      }
      console.log(`[${new Date().toISOString()}] [handleCreateMergeBranch] 用户已填写 version.json 信息: issue=${versionJsonData.issue}, modules=${versionJsonData.modules.join('/')}`);
    }

    console.log(`[${new Date().toISOString()}] [handleCreateMergeBranch] 提取到问题单号: ${issueNumber || '无'}`);
    console.log(`[${new Date().toISOString()}] [handleCreateMergeBranch] 当前用户名: ${username}`);

    // 在循环开始前保存 selectedCommits 的副本，确保在循环期间不会被修改
    // （实际执行顺序由 runCherryPickLoop 内部按提交时间升序排序）
    const commitsToCherryPick = [...selectedCommits];
    console.log(`[${new Date().toISOString()}] [handleCreateMergeBranch] 保存提交列表副本: ${commitsToCherryPick.length}个提交`, commitsToCherryPick);

    // 本地仓库操作变量（仅在有本地目标分支时使用）
    let originalBranch = null;
    const createdBranches = [];
    // 前端兼容检查未通过、用户取消合并时为 true：finally 里连带删除本次创建且尚未推送的本地合并分支
    let cancelCleanup = false;
    // 第一阶段遴选完成、待推送并创建合并请求的分支
    const branchInfos = [];
    // 多分支时遴选冲突、先跳过、待统一处理的冲突分支
    // { targetBranch, mergeBranchName, intendedBranchName, target, beforePickSha, targetVersion, conflict }
    const deferredBranchInfos = [];
    // 本次自动创建的 stash 引用（stashUncommittedChangesIfNeeded 的返回值），
    // 用于结束时精确恢复；未真正创建 stash 时为 null（不会误 pop 用户已有的 stash）
    let stashRef = null;

    // 多分支遴选时冲突分支先收集、留到所有分支跑完后再统一处理；
    // 单分支没有"跳过再回来"的余地，保持原有行为（冲突时立即弹出冲突窗口，窗口内自带 AI 智能解决按钮）
    const deferConflictBranches = effectiveBranches.length > 1;

    try {
      // 有未提交改动时自动暂存；若仓库处于未解决的合并冲突则中止并给出明确提示
      // （git 不允许在冲突状态下 stash）。放在 try 内，保证失败时也能复位 loading
      const stashResult = await stashUncommittedChangesIfNeeded('Git合并辅助工具自动暂存');
      if (!stashResult.ok) {
        return;
      }
      stashRef = stashResult.stashRef || null;

      setMergeProgress({
        visible: true,
        current: 0,
        total: hasLocalWork ? totalOperations * 3 : 0,
        status: '正在准备创建合并分支...',
        results: []
      });

      // ========== 开始处理本地仓库目标分支 ==========
      if (hasLocalWork) {
        console.log(`[${new Date().toISOString()}] [handleCreateMergeBranch] ========== 开始处理本地仓库目标分支 ==========`);

        originalBranch = currentBranch;
        console.log(`[${new Date().toISOString()}] [handleCreateMergeBranch] 保存原始分支: ${originalBranch}`);
      }

      // 远程分支冲突的批量策略：用户在冲突弹窗勾选「后续分支沿用相同策略」后记录，
      // 后续目标分支再遇到同样的冲突时不再弹窗，直接按该策略处理（仅在本次操作内有效）。
      let rememberedConflictStrategy = null;
      // ========== 第一阶段：对所有目标分支进行 cherry-pick ==========
      console.log(`[${new Date().toISOString()}] [handleCreateMergeBranch] ========== 第一阶段：Cherry-pick 到所有目标分支 ==========`);

      // 读取当前项目根 pom.xml 的 parent.version 作为源版本基线（遴选前读取，假设 pom.xml 不在遴选改动里）
      let sourceVersion = null;
      try {
        const sourcePom = await window.electronAPI.git.readPomParentVersion();
        if (sourcePom.success) {
          sourceVersion = normalizeVersion(sourcePom.version);
          console.log(`[handleCreateMergeBranch] 源项目根 pom parent.version=${sourcePom.version} → 归一化 ${sourceVersion}`);
        } else {
          console.warn(`[handleCreateMergeBranch] 读取源 pom 失败(${sourcePom.error})，跨版本替换将跳过`);
        }
      } catch (e) {
        console.warn(`[handleCreateMergeBranch] 读取源 pom 异常: ${e.message}`);
      }

      for (let i = 0; i < effectiveBranches.length; i++) {
        const targetBranch = effectiveBranches[i];
        const currentOp = i + 1;
        const opTimestamp = new Date().toISOString();
        
        console.log(`[${opTimestamp}] [handleCreateMergeBranch] 开始处理第 ${currentOp}/${totalOperations} 个目标分支: ${targetBranch}`);
        console.log(`[${opTimestamp}] [handleCreateMergeBranch] 当前 selectedCommits 状态: ${selectedCommits.length}个`, selectedCommits);
        console.log(`[${opTimestamp}] [handleCreateMergeBranch] 使用副本进行 cherry-pick: ${commitsToCherryPick.length}个`, commitsToCherryPick);
        
        setMergeProgress(prev => ({
          ...prev,
          status: `Cherry-pick ${currentOp}/${totalOperations}: ${targetBranch}`
        }));

        // custom（指定分支合并）模式：使用界面选中的目标仓库；
        // 其他模式（提测/Bug提测/入库）的目标分支必定在 origin。
        const target = resolveTargetForBranch({ mergeType, targetRemote, targetBranch });
        if (mergeType === 'custom') {
          // 目标仓库可能不是 origin，先更新该远程分支引用，
          // 保证后续基于最新的远程分支创建合并分支
          try {
            await window.electronAPI.git.fetchBranch(target.remoteBranch, target.remote);
          } catch (e) {
            console.warn(`[handleCreateMergeBranch] 拉取 ${target.remote}/${target.remoteBranch} 失败: ${e.message}`);
          }
        }

        // 使用新的分支命名格式
        const mergeBranchName = generateBranchName(targetBranch, issueNumber, username);
        let actualBranchName = mergeBranchName; // 实际使用的分支名，冲突时可能使用已有分支

        console.log(`[${opTimestamp}] [handleCreateMergeBranch] 检查远程分支冲突: ${mergeBranchName}`);
        const conflictCheck = await window.electronAPI.git.checkBranchNameConflict(mergeBranchName, target.remote);

        let isExistingRemoteBranch = false;

        if (conflictCheck.conflict) {
          console.log(`[${opTimestamp}] [handleCreateMergeBranch] 远程分支冲突: ${conflictCheck.type}, 冲突分支: ${conflictCheck.conflictingBranch}`);

          let userAction;
          if (rememberedConflictStrategy) {
            // 已勾选「后续分支沿用相同策略」：本次不再弹窗，直接按已选策略处理
            userAction = rememberedConflictStrategy;
            const strategyLabel = MERGE_BRANCH_CONFLICT_STRATEGY_LABELS[userAction] || userAction;
            console.log(`[${opTimestamp}] [handleCreateMergeBranch] 沿用已选策略「${strategyLabel}」处理冲突分支: ${conflictCheck.conflictingBranch}`);
            setMergeProgress(prev => ({
              ...prev,
              status: `沿用已选策略(${strategyLabel})处理远程冲突: ${conflictCheck.conflictingBranch}`
            }));
            message.info(`远程分支冲突，按已选策略「${strategyLabel}」自动处理: ${conflictCheck.conflictingBranch}`);
          } else {
            const decision = await showMergeBranchConflictDialog(mergeBranchName, {
              type: conflictCheck.type,
              conflictingBranch: conflictCheck.conflictingBranch,
              index: currentOp,
              total: totalOperations
            });
            userAction = decision.action;
            if (decision.applyToAll) {
              rememberedConflictStrategy = userAction;
              console.log(`[${opTimestamp}] [handleCreateMergeBranch] 用户勾选后续分支沿用策略「${MERGE_BRANCH_CONFLICT_STRATEGY_LABELS[userAction]}」，后续冲突不再弹窗`);
            }
          }

          if (userAction === 'merge') {
            console.log(`[${opTimestamp}] [handleCreateMergeBranch] 用户选择合并到已有分支: ${conflictCheck.conflictingBranch}`);
            isExistingRemoteBranch = true;
            actualBranchName = conflictCheck.conflictingBranch;
            setMergeProgress(prev => ({
              ...prev,
              status: `强制同步已有分支(以远程覆盖本地): ${actualBranchName}`
            }));
            // 合并分支与其 MR 都属于目标分支所在的远程仓库，这里显式使用解析出的 remote
            const syncResult = await window.electronAPI.git.forceSyncBranch(actualBranchName, { remote: target.remote });
            if (syncResult.success === false) {
              console.log(`[handleCreateMergeBranch] 未能同步远程分支 ${actualBranchName}: ${syncResult.error}，继续使用本地分支`);
            } else {
              console.log(`[${opTimestamp}] [handleCreateMergeBranch] 已从 ${syncResult.remote}/${syncResult.remoteBranch} 强制同步已有分支至远程最新: ${actualBranchName}`);
            }
            // 复用已有分支同样会在本地占用该分支（forceSyncBranch 会 checkout 本地分支，
            // 本地不存在时基于 <remote>/<branch> 创建），因此要与新建分支走同一套本地清理：
            // 记入 createdBranches，结束后由 finally 统一删除本地分支（内容已推送到远程，不影响 MR）。
            // 放在同步成功之后记录：若同步本身抛错，则不删除可能本就存在的本地分支，避免误删本地提交
            if (!createdBranches.includes(actualBranchName)) {
              createdBranches.push(actualBranchName);
              console.log(`[${opTimestamp}] [handleCreateMergeBranch] 记录复用的本地分支用于后续清理: ${actualBranchName}`);
            }
          } else if (userAction === 'delete-remote') {
            console.log(`[${opTimestamp}] [handleCreateMergeBranch] 用户选择删除远程分支并重建: ${conflictCheck.conflictingBranch}`);
            setMergeProgress(prev => ({
              ...prev,
              status: `删除远程分支: ${conflictCheck.conflictingBranch}`
            }));
            const deleteResult = await window.electronAPI.git.deleteRemoteBranch(conflictCheck.conflictingBranch, target.remote);
            if (!deleteResult.success) {
              message.error(`删除远程分支失败: ${deleteResult.error}`);
              throw new Error(`删除远程分支失败: ${deleteResult.error}`);
            }
            message.info(`已删除远程分支 ${conflictCheck.conflictingBranch}`);
            console.log(`[${opTimestamp}] [handleCreateMergeBranch] 远程分支已删除，继续创建新分支`);
          } else if (userAction === 'rename') {
            console.log(`[${opTimestamp}] [handleCreateMergeBranch] 用户选择生成新分支名`);
            setMergeProgress(prev => ({
              ...prev,
              status: '生成新分支名...'
            }));
            let newBranchName;
            let newConflictCheck;
            do {
              newBranchName = `${mergeBranchName}.${generateRandomBranchSuffix()}`;
              newConflictCheck = await window.electronAPI.git.checkBranchNameConflict(newBranchName, target.remote);
            } while (newConflictCheck.conflict);
            actualBranchName = newBranchName;
            console.log(`[${opTimestamp}] [handleCreateMergeBranch] 已生成新分支名: ${actualBranchName}`);
            message.info(`已生成新分支名: ${actualBranchName}`);
          } else if (userAction === 'skip') {
            console.log(`[${opTimestamp}] [handleCreateMergeBranch] 用户选择跳过分支 ${targetBranch}`);
            results.push({
              success: true,
              targetBranch: targetBranch,
              mergeBranch: mergeBranchName,
              error: null,
              skipped: true
            });
            continue;
          } else {
            console.log(`[${opTimestamp}] [handleCreateMergeBranch] 用户选择终止操作`);
            setMergeProgress(prev => ({ ...prev, status: '操作已终止' }));
            message.error('操作已终止');
            throw new Error('用户终止操作');
          }
        }

        if (!isExistingRemoteBranch) {
          setMergeProgress(prev => ({
            ...prev,
            status: `创建分支: ${actualBranchName}`
          }));

          try {
            await window.electronAPI.git.createBranch(actualBranchName, `${target.remote}/${target.remoteBranch}`);
            // 记录创建的本地分支
            createdBranches.push(actualBranchName);
            console.log(`[${opTimestamp}] [handleCreateMergeBranch] 记录创建的本地分支: ${actualBranchName}`);
          } catch (error) {
            if (error.message.includes('fatal: A branch named')) {
              console.log(`分支 ${actualBranchName} 已存在，尝试直接切换`);
              await window.electronAPI.git.checkout(actualBranchName);
              // 即使分支已存在，也记录用于清理（如果之前不是我们创建的）
              if (!createdBranches.includes(actualBranchName)) {
                createdBranches.push(actualBranchName);
              }
            } else {
              throw error;
            }
          }
        }

        // 读取目标分支的 pom 版本，用于跨版本替换方向判定
        let targetVersion = null;
        try {
          const targetPom = await window.electronAPI.git.readPomParentVersion();
          if (targetPom.success) {
            targetVersion = normalizeVersion(targetPom.version);
            console.log(`[handleCreateMergeBranch] 目标分支 pom parent.version=${targetPom.version} → 归一化 ${targetVersion}`);
          } else {
            console.warn(`[handleCreateMergeBranch] 读取目标分支 pom 失败(${targetPom.error})，将回退到全局配置匹配`);
          }
        } catch (e) {
          console.warn(`[handleCreateMergeBranch] 读取目标分支 pom 异常: ${e.message}`);
        }

        // 记录遴选前 HEAD sha，用于后续版本替换的文件 diff 范围与 squash 基点
        const beforePickSha = (await window.electronAPI.git.getHeadSha()).sha;

        // 逐 commit cherry-pick + 冲突处理 + 基线替换（抽取到公共函数）
        // throwOnError: true 时，用户终止会抛异常被外层 catch 捕获，无需检查返回值
        const loopResult = await runCherryPickLoop({
          commitsToCherryPick,
          commitList,
          targetBranch,
          mergeBranchName,
          setProgress: setMergeProgress,
          handleAutoMergeLanguageFiles,
          throwOnError: true,
          sourceVersion,
          targetVersion,
          beforePickSha,
          remote: target.remote,
          onBranchSuccess: async () => {
            // 写入 version.json（仅非 develop 分支，且用户已填写内容），并合并进最后一个遴选提交
            // 此时仍处于合并分支上、尚未 push，失败不阻断主流程
            if (versionJsonData && targetBranch !== 'develop') {
              await applyVersionJsonAndSquash({
                versionJsonData,
                branchName: actualBranchName,
                beforePickSha,
                setProgress: (status) => setMergeProgress(prev => ({ ...prev, status }))
              });
            }

            // 有实际合并内容，保存分支信息用于后续推送和创建MR
            branchInfos.push({
              targetBranch,
              mergeBranchName: actualBranchName,
              intendedBranchName: mergeBranchName,
              index: i,
              target
            });
            console.log(`[${opTimestamp}] [handleCreateMergeBranch] 第 ${currentOp}/${totalOperations} 个目标分支 cherry-pick 完成`);
          },
          onNoNewCommitsCleanup: async () => {
            // 无新的提交，清理合并分支
            console.log(`[${opTimestamp}] [handleCreateMergeBranch] ${targetBranch} 无需要合并的内容，清理合并分支`);
            try {
              await window.electronAPI.git.checkout(originalBranch);
              await window.electronAPI.git.deleteLocalBranch(actualBranchName, true);
              // 本地分支已清理，移出清理清单：结束时不会再对它做「保留/删除」判断
              const cleanedIndex = createdBranches.indexOf(actualBranchName);
              if (cleanedIndex >= 0) createdBranches.splice(cleanedIndex, 1);
            } catch (e) {
              console.log(`[${opTimestamp}] [handleCreateMergeBranch] 清理合并分支 ${actualBranchName} 失败:`, e.message);
            }
          },
          conflictResolveRef,
          setFrontendCompatModal,
          frontendCompatResolveRef,
          sourceRef: viewBranch || currentBranch,
          setConflictModal,
          setLoading,
          results,
          logPrefix: 'handleCreateMergeBranch',
          invalidAuthorMap: compliance.invalidAuthorMap,
          replacementEmail: compliance.replacementEmail,
          // 多分支：冲突先跳过，待所有分支跑完后统一处理（与遴选推送一致）
          deferOnConflict: deferConflictBranches,
          conflictStrategy: 'manual',
          aiTool: null,
          aiUi: { setAiResolve, setIsResolving: setAiResolving },
          aiPrompt: settings?.aiConflictPrompt || '',
        });

        if (loopResult.deferredConflict) {
          // 该分支存在冲突：已 abort 当前提交（此前成功的提交保留），稍后统一处理
          console.log(`[${opTimestamp}] [handleCreateMergeBranch] ${targetBranch} 存在冲突，先跳过，待所有分支跑完后统一处理`);
          message.warning(`分支 ${targetBranch} 遴选冲突，已跳过，稍后统一处理`);
          deferredBranchInfos.push({
            targetBranch,
            mergeBranchName: actualBranchName,
            intendedBranchName: mergeBranchName,
            index: i,
            target,
            beforePickSha,
            targetVersion,
            conflict: loopResult.deferredConflict,
          });
          setMergeProgress(prev => ({
            ...prev,
            current: currentOp,
            results: [...results],
            status: `${targetBranch} 存在冲突，已跳过（稍后统一处理）`
          }));
          continue;
        }

        if (loopResult.aborted) {
          if (loopResult.compatAborted) cancelCleanup = true;
          return;
        }

        if (loopResult.compatBlocked) {
          // 前端向下合并兼容检查未通过：该合并分支不进入推送 / 创建 MR 阶段
          const compatError = loopResult.compatError || '前端向下合并兼容检查未通过，已跳过推送';
          results.push({
            success: false,
            targetBranch,
            mergeBranch: actualBranchName,
            error: compatError,
          });
          message.warning(`分支 ${targetBranch} ${compatError}`);
          setMergeProgress(prev => ({
            ...prev,
            current: currentOp,
            results: [...results],
          }));
          continue;
        }

        setMergeProgress(prev => ({
          ...prev,
          current: currentOp,
          results: [...results]
        }));
      }

      // ========== 第二阶段：对所有目标分支进行推送和创建合并请求 ==========
      // 仅当存在本地目标分支时执行
      if (hasLocalWork) {
        console.log(`[${new Date().toISOString()}] [handleCreateMergeBranch] ========== 第二阶段：推送和创建合并请求 ==========`);

        // 按远程仓库缓存项目路径与 GitLab 项目 ID：
        // 合并请求必须创建在目标分支所在的仓库上（指定分支合并 = 界面选中的目标仓库）。
        // 缓存键仍按仓库名区分，避免与其它合并类型的 origin 结果混用。
        const projectInfoCache = new Map();
        const resolveProjectInfo = async (remoteName) => {
          const remoteToUse = remoteName || 'origin';
          if (projectInfoCache.has(remoteToUse)) {
            return projectInfoCache.get(remoteToUse);
          }

          const remoteUrl = await window.electronAPI.git.getRemoteUrl(remoteToUse);
          console.log(`[${new Date().toISOString()}] [handleCreateMergeBranch] 远程仓库 ${remoteToUse} 的URL: ${remoteUrl}`);

          let projectPath = '';
          if (remoteUrl) {
            const urlMatch = remoteUrl.match(/(?:https?:\/\/[^/]+\/|git@[^:]+:)(.+?)(?:\.git)?$/);
            if (urlMatch) {
              projectPath = urlMatch[1];
            }
          }

          if (!projectPath) {
            console.error(`[${new Date().toISOString()}] [handleCreateMergeBranch] 无法从远程仓库 ${remoteToUse} 的URL提取项目路径`);
            throw new Error(`无法从远程仓库 ${remoteToUse} 获取项目路径，请检查远程仓库配置`);
          }

          const projectIdResult = await window.electronAPI.gitlab.getProjectId(
            settings.gitlabServerUrl,
            settings.gitlabAccessToken,
            projectPath
          );

          if (!projectIdResult.success) {
            console.error(`[${new Date().toISOString()}] [handleCreateMergeBranch] 获取项目ID失败(${remoteToUse}):`, projectIdResult.error);
            throw new Error(`获取项目ID失败(${remoteToUse}): ${projectIdResult.error}`);
          }

          const info = { projectPath, projectId: projectIdResult.projectId };
          console.log(`[${new Date().toISOString()}] [handleCreateMergeBranch] 远程仓库 ${remoteToUse} → 项目路径 ${projectPath}，项目ID ${info.projectId}`);
          projectInfoCache.set(remoteToUse, info);
          return info;
        };

        /**
         * 为合并分支创建合并请求（已存在打开的合并请求时直接复用，不重复创建）。
         * 与推送解耦：worktree 并行处理的分支走 pushRef 免 checkout 推送，随后也调用这里创建 MR。
         */
        const createMrForBranch = async ({ targetBranch, mergeBranchName, target }) => {
          const remoteTarget = target || { remote: 'origin', remoteBranch: targetBranch };

          setMergeProgress(prev => ({
            ...prev,
            status: `检查合并请求: ${mergeBranchName}`
          }));

          // 创建合并请求前，先校验该合并分支是否已存在打开的合并请求（常见于"合并到已有分支"场景）。
          // 若已存在则跳过创建，直接复用已有 MR 并在结果列表中标记"已存在合并请求"。
          let mrUrl = '';
          let existingMr = false;
          let mrError = null;

          // 按目标分支所在的远程仓库解析 GitLab 项目（custom 模式下不同分支可能属于不同仓库）
          const { projectPath, projectId } = await resolveProjectInfo(remoteTarget.remote);

          const existingMrResult = await window.electronAPI.gitlab.getMergeRequests(
            settings.gitlabServerUrl,
            settings.gitlabAccessToken,
            projectId,
            mergeBranchName,
            remoteTarget.remoteBranch
          );

          if (existingMrResult.success && existingMrResult.mergeRequests?.length > 0) {
            // 已存在打开的合并请求，不再重复创建
            const existing = existingMrResult.mergeRequests[0];
            existingMr = true;
            mrUrl = existing.web_url ||
              `${settings.gitlabServerUrl.replace(/\/$/, '')}/${projectPath}/-/merge_requests/${existing.iid || ''}`;
            console.log(`[${new Date().toISOString()}] [handleCreateMergeBranch] 分支已存在合并请求，跳过创建: ${mrUrl}`);
            setMergeProgress(prev => ({
              ...prev,
              status: `已存在合并请求，跳过创建: ${mergeBranchName}`
            }));
          } else if (!existingMrResult.success) {
            // 查询失败时不阻断，按常规流程尝试创建
            console.error(`[${new Date().toISOString()}] [handleCreateMergeBranch] 查询已存在合并请求失败:`, existingMrResult.error);
          }

          if (!existingMr) {
            setMergeProgress(prev => ({
              ...prev,
              status: `创建合并请求: ${targetBranch}`
            }));

            const mergeRequestResult = await window.electronAPI.gitlab.createMergeRequest(
              settings.gitlabServerUrl,
              settings.gitlabAccessToken,
              projectId,
              mergeBranchName,
              remoteTarget.remoteBranch,
              `${mergeBranchName} -> ${remoteTarget.remoteBranch}`,
              `由 Git合并辅助工具自动创建\n\n源分支: ${currentBranch}\n目标分支: ${remoteTarget.remoteBranch}\n提交数量: ${commitsToCherryPick.length}`
            );

            if (mergeRequestResult.success) {
              mrUrl = `${settings.gitlabServerUrl.replace(/\/$/, '')}/${projectPath}/-/merge_requests/${mergeRequestResult.mergeRequest?.iid || ''}`;
              console.log(`[${new Date().toISOString()}] [handleCreateMergeBranch] 合并请求创建成功: ${mrUrl}`);
            } else {
              mrError = mergeRequestResult.error;
              console.error(`[${new Date().toISOString()}] [handleCreateMergeBranch] 合并请求创建失败:`, mergeRequestResult.error);
            }
          }

          results.push({
            success: existingMr || !mrError,
            sourceBranch: currentBranch,
            targetBranch,
            mergeBranch: mergeBranchName,
            mrUrl,
            existingMr,
            error: mrError
          });

          return { mrUrl, existingMr, mrError };
        };

        // 推送合并分支并创建合并请求（主仓库串行路径，第二/第三阶段共用）。
        // [P0-4] 单个分支失败（推送被拒、GitLab 不可用、项目解析失败等）只记录到 results 并返回
        // { success: false }，绝不向外抛出：一处失败不能中断整批，否则后续分支不再处理、
        // 已完成的成果也会被 finally 一起清理掉。
        const pushAndCreateMr = async ({ targetBranch, mergeBranchName, target }) => {
          const remoteTarget = target || { remote: 'origin', remoteBranch: targetBranch };
          // 记录推送是否已经成功：推送成功后仅在「创建合并请求」环节失败时，
          // 结果里要明确提示"分支已推送，仅合并请求失败"，避免用户误以为需要重复推送
          let pushed = false;
          try {
            setMergeProgress(prev => ({
              ...prev,
              status: `推送 ${mergeBranchName}`
            }));
            await window.electronAPI.git.push(mergeBranchName, remoteTarget.remote, mergeBranchName);
            pushed = true;
            return await createMrForBranch({ targetBranch, mergeBranchName, target: remoteTarget });
          } catch (error) {
            const errorMessage = error?.message || String(error) || '推送或创建合并请求失败';
            const errorDetail = pushed
              ? `${errorMessage}（分支已推送成功，仅合并请求创建失败）`
              : errorMessage;
            console.error(`[${new Date().toISOString()}] [handleCreateMergeBranch] ${targetBranch} 推送或创建合并请求失败:`, error);
            // 失败明细写入 results：字段与成功记录保持一致，结果弹窗 / onTaskResult 直接消费
            results.push({
              success: false,
              sourceBranch: currentBranch,
              targetBranch,
              mergeBranch: mergeBranchName,
              mrUrl: '',
              existingMr: false,
              error: errorDetail
            });
            setMergeProgress(prev => ({
              ...prev,
              results: [...results]
            }));
            message.warning(`分支 ${targetBranch} 推送或创建合并请求失败：${errorDetail}`);
            return { success: false, targetBranch, mergeBranch: mergeBranchName, error: errorDetail };
          }
        };

        // [P1-8] 预解析仅用于尽早暴露 GitLab 配置问题，失败只告警、绝不阻断：
        // GitLab 不可用必须不影响本地推送；合并请求阶段由 createMrForBranch 逐分支解析，
        // 失败会作为该分支的失败记录进入 results，其余分支照常完成。
        // （所有分支都冲突时 branchInfos 为空，用冲突分支兜底，避免漏掉配置问题）
        setMergeProgress(prev => ({
          ...prev,
          status: '正在获取项目信息...'
        }));
        try {
          await resolveProjectInfo(
            branchInfos[0]?.target?.remote
            || deferredBranchInfos[0]?.target?.remote
            || 'origin'
          );
        } catch (error) {
          console.warn(`[${new Date().toISOString()}] [handleCreateMergeBranch] 预解析 GitLab 项目信息失败（不影响本地推送，合并请求阶段将逐分支记录失败）: ${error?.message || error}`);
        }

        setMergeProgress(prev => ({
          ...prev,
          // 第二阶段每个分支包含：推送 + 检查已存在MR并创建/跳过，共 2 步，
          // 第一阶段每分支 1 步，因此总进度换算为 totalOperations * 3
          current: totalOperations,
          total: totalOperations * 3,
          status: '推送和创建合并请求...'
        }));

        for (let i = 0; i < branchInfos.length; i++) {
          const item = branchInfos[i];
          const currentOp = i + 1;
          const opTimestamp = new Date().toISOString();

          console.log(`[${opTimestamp}] [handleCreateMergeBranch] 开始推送和创建MR ${currentOp}/${totalOperations}: ${item.targetBranch}`);

          setMergeProgress(prev => ({
            ...prev,
            current: totalOperations + currentOp * 2 - 1
          }));

          // pushAndCreateMr 内部已兜底；这里再兜一层，确保任何意外异常都不会中断整批推送
          try {
            await pushAndCreateMr(item);
          } catch (error) {
            const errorMessage = error?.message || String(error) || '推送或创建合并请求失败';
            console.error(`[${opTimestamp}] [handleCreateMergeBranch] ${item.targetBranch} 推送流程异常:`, error);
            const alreadyRecorded = results.some(
              r => r.targetBranch === item.targetBranch && r.mergeBranch === item.mergeBranchName
            );
            if (!alreadyRecorded) {
              results.push({
                success: false,
                sourceBranch: currentBranch,
                targetBranch: item.targetBranch,
                mergeBranch: item.mergeBranchName,
                mrUrl: '',
                existingMr: false,
                error: errorMessage
              });
            }
            message.warning(`分支 ${item.targetBranch} 推送或创建合并请求失败：${errorMessage}`);
          }

          setMergeProgress(prev => ({
            ...prev,
            current: totalOperations + currentOp * 2,
            results: [...results]
          }));

          console.log(`[${opTimestamp}] [handleCreateMergeBranch] 第 ${currentOp}/${totalOperations} 个目标分支推送和MR创建完成`);
        }

        // ========== 第三阶段：统一处理 cherry-pick 时存在冲突的分支 ==========
        // 与「遴选推送」一致：先收集所有冲突分支，再让用户一次性选择处理方式；
        // AI 自动处理使用临时工作区并行执行，结束后按分支复核，最后推送合并分支并创建合并请求。
        if (deferredBranchInfos.length > 0) {
          const conflictBranchNames = deferredBranchInfos.map(item => item.targetBranch);
          const cleanBranchNames = branchInfos.map(item => item.targetBranch);
          console.log(`[${new Date().toISOString()}] [handleCreateMergeBranch] ========== 第三阶段：处理冲突分支（${conflictBranchNames.length} 个） ==========`);
          console.log(`[handleCreateMergeBranch] 冲突分支: ${conflictBranchNames.join(', ')}`);

          // 进度条：每个冲突分支占 2 格（处理 + 推送并创建合并请求）
          const conflictBaseProgress = totalOperations * 3;
          setMergeProgress(prev => ({
            ...prev,
            current: conflictBaseProgress,
            total: conflictBaseProgress + deferredBranchInfos.length * 2,
            status: '正在准备处理冲突分支...'
          }));

          // 冲突处理方式：与遴选推送一致的交互，让用户一次性选定（手动 / AI 自动 / 跳过）
          let shouldHandleConflicts = true;
          let conflictStrategy = 'manual';
          let conflictAiTool = null;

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
              console.warn(`[handleCreateMergeBranch] 探测 AI 工具失败: ${e.message}`);
            }
          }

          const choice = await promptConflictStrategy({
            conflictBranches: conflictBranchNames,
            cleanBranches: cleanBranchNames,
            aiTools: tools.filter(tool => tool.available),
          });

          if (!choice) {
            // 用户取消：跳过这些冲突分支，已成功的分支保持已完成
            shouldHandleConflicts = false;
          } else {
            conflictStrategy = choice.strategy;
            conflictAiTool = choice.tool;
            console.log(`[handleCreateMergeBranch] 冲突处理方式: ${conflictStrategy}${conflictAiTool ? ` / ${conflictAiTool.label}` : ''}`);
          }

          // 回滚冲突分支在第一阶段已 cherry-pick 的部分提交，使分支回到遴选前状态；
          // 合并分支本身是临时分支（finally 会删除），回滚用于避免留下"半截"状态
          const rollbackDeferredBranch = async (item) => {
            try {
              await window.electronAPI.git.checkout(item.mergeBranchName);
              const resetResult = await window.electronAPI.git.resetHard(item.beforePickSha);
              if (resetResult?.success === false) {
                console.warn(`[handleCreateMergeBranch] 回滚 ${item.mergeBranchName} 失败: ${resetResult.error}`);
              } else {
                console.log(`[handleCreateMergeBranch] 已回滚 ${item.mergeBranchName} 上未处理的遴选提交`);
              }
            } catch (error) {
              console.warn(`[handleCreateMergeBranch] 回滚 ${item.mergeBranchName} 异常: ${error.message}`);
            }
          };

          // 处理单个冲突分支（手动策略）：在合并分支上从冲突位置继续补齐剩余提交，
          // 冲突时弹出冲突解决窗口（窗口内可点 AI 智能解决）
          const processDeferredBranchManually = async (item) => {
            const { targetBranch, mergeBranchName } = item;
            try {
              await window.electronAPI.git.checkout(mergeBranchName);
            } catch (error) {
              console.error(`[handleCreateMergeBranch] 切换到合并分支 ${mergeBranchName} 失败:`, error);
              results.push({
                success: false,
                targetBranch,
                mergeBranch: mergeBranchName,
                error: `切换分支失败: ${error.message}`
              });
              return { aborted: false, succeeded: false };
            }

            let branchSucceeded = false;
            const loopResult = await runCherryPickLoop({
              commitsToCherryPick,
              commitList,
              targetBranch,
              mergeBranchName,
              setProgress: setMergeProgress,
              handleAutoMergeLanguageFiles,
              throwOnError: false,
              sourceVersion,
              // 沿用第一阶段读到的该分支版本，保持跨版本替换判定一致
              targetVersion: item.targetVersion,
              // 沿用第一阶段遴选前的 HEAD，保证 squash 覆盖两轮的全部提交
              beforePickSha: item.beforePickSha,
              remote: item.target?.remote || 'origin',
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
              logPrefix: 'handleCreateMergeBranch',
              invalidAuthorMap: compliance.invalidAuthorMap,
              replacementEmail: compliance.replacementEmail,
              conflictStrategy: 'manual',
              aiTool: null,
              aiUi: { setAiResolve, setIsResolving: setAiResolving },
              aiPrompt: settings?.aiConflictPrompt || '',
            });

            if (loopResult.aborted) {
              return { aborted: true, succeeded: false, compatAborted: Boolean(loopResult.compatAborted) };
            }

            if (loopResult.compatBlocked) {
              results.push({
                success: false,
                targetBranch,
                mergeBranch: mergeBranchName,
                error: loopResult.compatError || '前端向下合并兼容检查未通过',
              });
            }

            return {
              aborted: false,
              succeeded: branchSucceeded && !loopResult.deferredConflict,
            };
          };

          // 合并分支处理完成 → 写入 version.json（如需要）→ 推送 → 创建合并请求
          const finalizeHandledBranch = async (item) => {
            try {
              if (versionJsonData && item.targetBranch !== 'develop') {
                await applyVersionJsonAndSquash({
                  versionJsonData,
                  branchName: item.mergeBranchName,
                  beforePickSha: item.beforePickSha,
                  setProgress: (status) => setMergeProgress(prev => ({ ...prev, status })),
                });
              }
              await pushAndCreateMr(item);
            } catch (error) {
              // 单个分支推送/MR 失败不阻断其它冲突分支（与遴选推送的推送阶段一致）
              console.error(`[handleCreateMergeBranch] ${item.targetBranch} 推送或创建合并请求失败:`, error);
              results.push({
                success: false,
                targetBranch: item.targetBranch,
                mergeBranch: item.mergeBranchName,
                error: error.message
              });
              message.warning(`分支 ${item.targetBranch} 推送或创建合并请求失败：${error.message}`);
            }
          };

          if (!shouldHandleConflicts) {
            // 用户取消：回滚冲突分支上已遴选的部分提交，避免留下"半截"状态；已成功的分支照常完成
            for (const item of deferredBranchInfos) {
              await rollbackDeferredBranch(item);
              results.push({
                success: false,
                targetBranch: item.targetBranch,
                mergeBranch: item.mergeBranchName,
                error: '已跳过：存在冲突未处理',
                skipped: true
              });
            }
            console.log(`[handleCreateMergeBranch] 用户取消冲突处理，已跳过 ${conflictBranchNames.length} 个冲突分支`);
            message.info('已跳过存在冲突的分支');
            setMergeProgress(prev => ({
              ...prev,
              current: prev.total,
              results: [...results],
              status: '已跳过冲突分支'
            }));
          } else if (conflictStrategy === 'manual') {
            // 手动处理：逐个分支打开冲突解决窗口（窗口内仍可点 AI 智能解决）
            for (let i = 0; i < deferredBranchInfos.length; i++) {
              const item = deferredBranchInfos[i];
              setMergeProgress(prev => ({
                ...prev,
                current: conflictBaseProgress + i * 2,
                status: `处理冲突分支 ${i + 1}/${deferredBranchInfos.length}: ${item.targetBranch}`
              }));

              const branchResult = await processDeferredBranchManually(item);
              if (branchResult.aborted) {
                if (branchResult.compatAborted) cancelCleanup = true;
                return;
              }

              if (branchResult.succeeded) {
                await finalizeHandledBranch(item);
              }

              setMergeProgress(prev => ({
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
            console.log(`[handleCreateMergeBranch] AI 并行处理 ${deferredBranchInfos.length} 个冲突分支，并发数 ${concurrency}`);

            // 并行进度：每个分支一条独立状态，弹窗按分支展示活动流
            const branchStates = deferredBranchInfos.map(item => ({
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

            // 在临时工作区里处理单个冲突分支；worktree 基于合并分支当前的 HEAD（detached），
            // 提交先留在工作区里，复核用户选择后再统一推送，避免"推送后被撤回"的尴尬
            const runBranchInWorktree = async (item) => {
              const { targetBranch, mergeBranchName } = item;
              const worktree = await window.electronAPI.git.createWorktree({ branch: mergeBranchName });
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
              try {
                const loopResult = await runCherryPickLoop({
                  commitsToCherryPick,
                  commitList,
                  targetBranch,
                  mergeBranchName,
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
                  remote: item.target?.remote || 'origin',
                  // 跳过第一阶段已处理的提交，避免重复应用导致误报冲突
                  skipHashes: item.conflict.processedHashes,
                  onBranchSuccess: async () => {
                    branchSucceeded = true;
                    // 与主仓库串行流程一致：推送前在同一个工作区里写入 version.json
                    // 并合并进最后一个遴选提交，失败不阻断主流程
                    if (versionJsonData && targetBranch !== 'develop') {
                      await applyVersionJsonAndSquash({
                        versionJsonData,
                        branchName: mergeBranchName,
                        beforePickSha: item.beforePickSha,
                        setProgress: () => {},
                        cwd: worktree.path,
                      });
                    }
                  },
                  conflictResolveRef,
                  setFrontendCompatModal,
                  frontendCompatResolveRef,
                  sourceRef: viewBranch || currentBranch,
                  setConflictModal,
                  setLoading,
                  results,
                  logPrefix: 'handleCreateMergeBranch',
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
                    console.warn(`[handleCreateMergeBranch] 获取 ${targetBranch} 的 diff 失败:`, e.message);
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
                console.error(`[handleCreateMergeBranch] 并行处理 ${targetBranch} 失败:`, error);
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
            const aiRecords = new Array(deferredBranchInfos.length).fill(null);
            let nextIndex = 0;
            let completedCount = 0;
            const workers = Array.from(
              { length: Math.min(concurrency, deferredBranchInfos.length) },
              async () => {
                while (nextIndex < deferredBranchInfos.length) {
                  // 用户已取消整批处理：不再领取新分支，已领取的由 AI 进程被终止后自然结束
                  if (aiCancelRef?.current) break;
                  const index = nextIndex;
                  nextIndex += 1;
                  const item = deferredBranchInfos[index];
                  // 单个分支的任何异常都不能拖垮整批，转成失败记录后继续处理其他分支
                  aiRecords[index] = await runBranchInWorktree(item).catch((error) => {
                    console.error(`[handleCreateMergeBranch] 并行处理 ${item.targetBranch} 异常:`, error);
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
                  setMergeProgress(prev => ({
                    ...prev,
                    current: conflictBaseProgress + doneCount,
                    status: `AI 并行处理中 ${doneCount}/${deferredBranchInfos.length}（并发 ${concurrency}）`
                  }));
                }
              }
            );
            await Promise.all(workers);
            setAiResolving(false);

            // 被取消而未进入处理的分支补一条记录：用户主动取消的是「跳过」，不算失败，
            // 因此不进第二轮重试，只在结果中如实标记
            for (let i = 0; i < aiRecords.length; i += 1) {
              if (!aiRecords[i]) {
                const item = deferredBranchInfos[i];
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

            // [P1-17] 用户点了「取消全部」后，禁止继续复核/重试/推送：取消只在此刻（AI 并行结束、
            // 进入复核与第二轮重试之前）生效判定，一旦取消就整段跳过，绝不再 checkout + resetHard
            // 重跑任何分支，也不推送、不创建合并请求。
            const cancelledByUser = Boolean(aiCancelRef?.current);
            if (cancelledByUser) {
              // 关闭 AI 并行进度弹窗（用户取消时已关过一次，这里幂等兜底）
              setAiResolve(prev => ({ ...prev, visible: false }));
              // 清理并行处理残留的临时工作区：提交从未推送，工作区只是中间产物
              for (const record of aiRecords.filter(Boolean)) {
                if (!record?.worktreePath) continue;
                const removed = await window.electronAPI.git.removeWorktree({ path: record.worktreePath });
                if (!removed?.success) {
                  console.warn(`[handleCreateMergeBranch] 取消后清理临时工作区失败: ${record.worktreePath} ${removed?.error || ''}`);
                } else {
                  console.log(`[handleCreateMergeBranch] 取消后已清理临时工作区: ${record.worktreePath}`);
                }
              }
              // 冲突分支如实记录为「已取消」，让结果弹窗能展示全部明细（本地合并分支由 finally 保留）
              for (const item of deferredBranchInfos) {
                results.push({
                  success: false,
                  sourceBranch: currentBranch,
                  targetBranch: item.targetBranch,
                  mergeBranch: item.mergeBranchName,
                  mrUrl: '',
                  existingMr: false,
                  error: '已取消（未推送该分支）',
                  skipped: true,
                });
              }
              console.log(`[handleCreateMergeBranch] 用户已取消 AI 批量处理：跳过复核、推送与合并请求创建，${deferredBranchInfos.length} 个冲突分支保留在本地待手工处理`);
              message.info('已取消 AI 处理：冲突分支未推送、未创建合并请求，本地合并分支已保留');
              setMergeProgress(prev => ({
                ...prev,
                current: prev.total,
                results: [...results],
                status: '已取消 AI 处理（未推送、未创建合并请求）'
              }));
            } else if (aiRecords.filter(Boolean).length > 0) {
              // 整批 AI 处理结束：关闭全程复用的那个进度弹窗，改为展示分组处理结果
              setAiResolve(prev => ({ ...prev, visible: false }));

              // 展示每个分支的 AI 处理方案，用户可标记撤回（撤回只是标记，确认后才重置）
              setMergeProgress(prev => ({
                ...prev,
                status: 'AI 处理完成，等待复核处理结果...'
              }));
              const choiceResult = await new Promise((resolve) => {
                aiBranchResultRef.current = resolve;
                setAiBranchResult({ visible: true, records: aiRecords });
              });
              aiBranchResultRef.current = null;
              const revertedBranches = choiceResult?.reverted || [];
              console.log(`[handleCreateMergeBranch] AI 处理结果复核完成，撤回分支: ${revertedBranches.join(', ') || '无'}`);

              // 未撤回且遴选完成的分支：按 worktree 里的提交 sha 直接推送到合并分支，
              // 再创建合并请求；撤回或未完成的分支清理临时工作区后进入第二轮重新遴选
              const retryRecords = [];
              for (const record of aiRecords.filter(Boolean)) {
                const item = deferredBranchInfos.find(i => i.targetBranch === record.branch);
                if (!item) continue;
                // 只有失败或被用户撤回的分支才重新遴选；
                // headSha 为空但未失败的（如「无新提交」）属于无需推送的情况
                const shouldRetry = record.failed || revertedBranches.includes(record.branch);

                if (record.cancelled) {
                  results.push({
                    success: false,
                    targetBranch: record.branch,
                    mergeBranch: item?.mergeBranchName,
                    error: '已取消（未处理该分支）',
                    skipped: true,
                  });
                } else if (shouldRetry) {
                  retryRecords.push(record);
                } else if (!record.headSha) {
                  results.push({
                    success: true,
                    targetBranch: record.branch,
                    mergeBranch: item?.mergeBranchName,
                    message: record.noNewCommits
                      ? (record.emptyAfterResolve
                          ? '冲突解决后与目标分支内容一致，无需推送'
                          : '该分支已包含所选提交，无需推送')
                      : '无需推送',
                  });
                } else {
                  const remoteTarget = item?.target || { remote: 'origin', remoteBranch: record.branch };
                  setMergeProgress(prev => ({
                    ...prev,
                    status: `推送合并分支 ${item?.mergeBranchName || record.branch}`
                  }));
                  // [P0-4] pushRef 异常(reject)也转成该分支的失败记录，避免中断后续分支的推送
                  let pushRes;
                  try {
                    pushRes = await window.electronAPI.git.pushRef({
                      sha: record.headSha,
                      remote: remoteTarget.remote,
                      remoteBranch: item.mergeBranchName,
                    });
                  } catch (error) {
                    pushRes = { success: false, error: error?.message || '推送失败' };
                  }
                  if (pushRes?.success) {
                    try {
                      await createMrForBranch({
                        targetBranch: record.branch,
                        mergeBranchName: item.mergeBranchName,
                        target: remoteTarget,
                      });
                    } catch (error) {
                      // 单个分支创建 MR 失败不阻断其它冲突分支（与遴选推送的推送阶段一致）；
                      // 此时分支已推送成功，提示中转达，避免用户误以为需要重新推送
                      const errorDetail = `${error?.message || '创建合并请求失败'}（分支已推送成功，仅合并请求创建失败）`;
                      console.error(`[handleCreateMergeBranch] ${record.branch} 创建合并请求失败:`, error);
                      results.push({
                        success: false,
                        targetBranch: record.branch,
                        mergeBranch: item?.mergeBranchName,
                        error: errorDetail
                      });
                      message.warning(`分支 ${record.branch} 创建合并请求失败：${errorDetail}`);
                    }
                  } else {
                    const error = pushRes?.error || '推送失败';
                    results.push({
                      success: false,
                      targetBranch: record.branch,
                      mergeBranch: item?.mergeBranchName,
                      error
                    });
                    message.warning(`分支 ${record.branch} 推送失败：${error}`);
                  }
                }

                // 临时工作区用完即删（提交已落到 sha / 远端，不依赖工作区）
                if (record.worktreePath) {
                  const removed = await window.electronAPI.git.removeWorktree({ path: record.worktreePath });
                  if (!removed?.success) {
                    console.warn(`[handleCreateMergeBranch] 清理临时工作区失败: ${record.worktreePath} ${removed?.error || ''}`);
                  }
                }
              }

              // 第二轮：合并分支重置到遴选前状态后重新遴选（冲突时回到现有窗口，可跳过或终止），
              // 成功后继续推送合并分支并创建合并请求
              for (let i = 0; i < retryRecords.length; i++) {
                const record = retryRecords[i];
                const item = deferredBranchInfos.find(x => x.targetBranch === record.branch);
                if (!item) continue;
                // [P1-17] 兜底：只要取消标记仍在，就绝不 checkout + resetHard 重跑任何分支
                if (aiCancelRef?.current) {
                  results.push({
                    success: false,
                    sourceBranch: currentBranch,
                    targetBranch: item.targetBranch,
                    mergeBranch: item.mergeBranchName,
                    mrUrl: '',
                    existingMr: false,
                    error: '已取消（未重新处理该分支）',
                    skipped: true,
                  });
                  continue;
                }
                const opTimestamp = new Date().toISOString();

                setMergeProgress(prev => ({
                  ...prev,
                  current: conflictBaseProgress + i * 2,
                  status: `重新遴选 ${i + 1}/${retryRecords.length}: ${item.targetBranch}`
                }));

                try {
                  await window.electronAPI.git.checkout(item.mergeBranchName);
                  const resetResult = await window.electronAPI.git.resetHard(item.beforePickSha);
                  if (resetResult?.success === false) {
                    throw new Error(resetResult.error || '重置合并分支失败');
                  }
                  console.log(`[${opTimestamp}] [handleCreateMergeBranch] ${item.mergeBranchName} 已重置到遴选前状态，开始重新遴选`);
                } catch (error) {
                  console.error(`[${opTimestamp}] [handleCreateMergeBranch] 重置合并分支 ${item.mergeBranchName} 失败:`, error);
                  results.push({ success: false, targetBranch: item.targetBranch, mergeBranch: item.mergeBranchName, error: `重试失败：${error.message}` });
                  setMergeProgress(prev => ({
                    ...prev,
                    current: conflictBaseProgress + i * 2 + 2,
                    results: [...results]
                  }));
                  continue;
                }

                // 分支已回到遴选前状态，整条分支重跑；冲突时弹现有窗口，用户可跳过或终止
                let retrySucceeded = false;
                const retryResult = await runCherryPickLoop({
                  commitsToCherryPick,
                  commitList,
                  targetBranch: item.targetBranch,
                  mergeBranchName: item.mergeBranchName,
                  setProgress: setMergeProgress,
                  handleAutoMergeLanguageFiles,
                  throwOnError: false,
                  sourceVersion,
                  targetVersion: item.targetVersion,
                  beforePickSha: item.beforePickSha,
                  remote: item.target?.remote || 'origin',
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
                  logPrefix: 'handleCreateMergeBranch',
                  invalidAuthorMap: compliance.invalidAuthorMap,
                  replacementEmail: compliance.replacementEmail,
                  conflictStrategy: 'manual',
                  aiTool: null,
                  aiUi: { setAiResolve, setIsResolving: setAiResolving },
                  aiPrompt: settings?.aiConflictPrompt || '',
                });

                  if (retryResult.aborted) {
                    if (retryResult.compatAborted) cancelCleanup = true;
                    return;
                  }

                  if (retryResult.compatBlocked) {
                    results.push({
                      success: false,
                      targetBranch: item.targetBranch,
                      mergeBranch: item.mergeBranchName,
                      error: retryResult.compatError || '前端向下合并兼容检查未通过',
                    });
                  } else if (retrySucceeded) {
                    await finalizeHandledBranch(item);
                  }

                setMergeProgress(prev => ({
                  ...prev,
                  current: conflictBaseProgress + i * 2 + 2,
                  results: [...results]
                }));
              }
            }
          }
        }
      } // end if (hasLocalWork) - 第二、三阶段

      const finalTimestamp = new Date().toISOString();
      console.log(`[${finalTimestamp}] [handleCreateMergeBranch] 所有操作完成`);
      console.log(`[${finalTimestamp}] [handleCreateMergeBranch] 结果统计:`, {
        total: results.length,
        success: results.filter(r => r.success).length,
        failed: results.filter(r => !r.success).length
      });
      
      setMergeProgress(prev => ({
        ...prev,
        visible: false
      }));

      setMergeResultModal({
        visible: true,
        success: results.every(r => r.success),
        results: results
      });

      const allSucceeded = results.every(r => r.success);
      onTaskResult?.(
        allSucceeded,
        allSucceeded
          ? `已创建 ${results.length} 个合并分支/合并请求`
          : `成功 ${results.filter(r => r.success).length} 个，失败 ${results.filter(r => !r.success).length} 个`
      );

      if (allSucceeded) {
        message.success('所有合并分支和合并请求创建成功！');
      } else {
        message.warning('部分合并请求创建失败，请查看详情');
      }

    } catch (error) {
      const errorTimestamp = new Date().toISOString();
      // 前端兼容检查未通过、用户取消合并：finally 清理本次创建的本地合并分支（含尚未推送的）
      if (error?.code === 'FRONTEND_COMPAT_CANCELLED') cancelCleanup = true;
      console.error(`[${errorTimestamp}] [handleCreateMergeBranch] 创建合并分支失败:`, error);

      // [P0-4] 中途异常不能让已完成分支的结果丢失：照常打开结果弹窗展示全部明细
      // （成功 + 失败/未处理），并上报任务状态；finally 会据此只清理推送成功的本地分支。
      const allSucceeded = results.length > 0 && results.every(r => r.success);
      const successCount = results.filter(r => r.success).length;
      const failedCount = results.length - successCount;
      console.log(`[${errorTimestamp}] [handleCreateMergeBranch] 中断时的结果统计:`, {
        total: results.length,
        success: successCount,
        failed: failedCount
      });
      if (results.length > 0) {
        setMergeResultModal({
          visible: true,
          success: allSucceeded,
          results: [...results]
        });
        message.error(
          `创建合并分支失败: ${error.message}（已完成 ${results.length} 项：成功 ${successCount} 个，失败 ${failedCount} 个，详见结果）`
        );
      } else {
        message.error('创建合并分支失败: ' + error.message);
      }
      onTaskResult?.(
        false,
        results.length > 0
          ? `创建合并分支中断: ${error.message}（成功 ${successCount} 个，失败 ${failedCount} 个）`
          : `创建合并分支失败: ${error.message}`
      );
      setMergeProgress(prev => ({
        ...prev,
        visible: false
      }));
    } finally {
      const cleanupTimestamp = new Date().toISOString();
      
      // 1. 切换回原始分支
      if (originalBranch) {
        try {
          console.log(`[${cleanupTimestamp}] [handleCreateMergeBranch] 切换回原始分支: ${originalBranch}`);
          await window.electronAPI.git.checkout(originalBranch);
          console.log(`[${cleanupTimestamp}] [handleCreateMergeBranch] 成功切换回原始分支`);
        } catch (error) {
          console.error(`[${cleanupTimestamp}] [handleCreateMergeBranch] 切换回原始分支失败:`, error.message);
        }
      }
      
      // 2. 清理本地分支（只删除本地，保留远程）
      // [P0-4] 只删除「推送成功」的本地分支：以 results 中该分支 success === true 的记录为准。
      // 推送失败 / MR 创建失败 / 冲突未处理 / 已取消分支一律保留在本地并打印日志，便于用户手工处理，
      // 避免一处失败导致整批本地合并分支（包括已处理好的）被 finally 清空。
      if (createdBranches.length > 0) {
        const succeededBranches = new Set(
          results.filter(r => r.success === true).map(r => r.mergeBranch).filter(Boolean)
        );
        console.log(`[${cleanupTimestamp}] [handleCreateMergeBranch] 开始清理本地分支:`, createdBranches);
        console.log(`[${cleanupTimestamp}] [handleCreateMergeBranch] 推送成功的分支（可安全删除本地）:`, [...succeededBranches]);
        for (const branchName of createdBranches) {
          try {
            // 与原有逻辑一致：无法确认原始分支（或已在其上）时不删除，避免误删当前分支
            if (!originalBranch || branchName === originalBranch) {
              console.log(`[${cleanupTimestamp}] [handleCreateMergeBranch] 跳过本地分支 ${branchName}（当前分支或原始分支未知）`);
              continue;
            }
            // 正常情况下只删除「推送成功」的本地分支；若本次是前端兼容检查后取消合并，
            // 则连同尚未推送的本地合并分支一起删除，避免取消后本地仓库残留已合并分支。
            if (!succeededBranches.has(branchName) && !cancelCleanup) {
              console.log(`[${cleanupTimestamp}] [handleCreateMergeBranch] 分支 ${branchName} 未推送成功或未处理，保留本地分支供手工处理`);
              continue;
            }
            const result = await window.electronAPI.git.deleteLocalBranch(branchName, true);
            if (result.success) {
              console.log(`[${cleanupTimestamp}] [handleCreateMergeBranch] 成功删除本地分支: ${branchName}${cancelCleanup ? '（取消合并回退）' : ''}`);
            } else {
              console.warn(`[${cleanupTimestamp}] [handleCreateMergeBranch] 删除本地分支 ${branchName} 失败:`, result.error);
            }
          } catch (error) {
            console.error(`[${cleanupTimestamp}] [handleCreateMergeBranch] 删除本地分支 ${branchName} 时出错:`, error.message);
          }
        }
      }
      
      setLoading(false);

      // 兜底：异常/提前返回时确保全程复用的 AI 进度弹窗不会残留
      setAiResolve(prev => ({ ...prev, visible: false }));
      
      // [P1-1] 如果本次自动 stash 了未提交的更改，按创建时拿到的 stashRef 精确恢复
      // （restoreStashedChanges 会校验 refs/stash 是否仍为该引用，并统一处理提示/异常）
      if (stashRef) {
        console.log(`[${new Date().toISOString()}] [handleCreateMergeBranch] 恢复之前 stash 的更改: ${stashRef}`);
        try {
          await restoreStashedChanges(stashRef);
        } catch (error) {
          console.error(`[${new Date().toISOString()}] [handleCreateMergeBranch] 恢复 stash 异常:`, error);
          message.warning('恢复暂存的更改失败，请手动处理');
        }
        stashRef = null;
      }
      
      await loadBranches();
      await loadCurrentBranch(); // 重新加载当前分支状态
    }
  };

  return handleCreateMergeBranch;
};
