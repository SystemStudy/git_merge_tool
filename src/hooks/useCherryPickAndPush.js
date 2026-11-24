/**
 * 遴选推送操作 hook - 从 MainWorkspace.js 中抽取 handleCherryPickAndPush
 * 包含 cherry-pick + push 两阶段操作
 */
import { message } from 'antd';
import { normalizeVersion } from '../utils/versionBaseline';
import { runCherryPickLoop } from './useCherryPickLoop';
import { detectBranchConflicts } from '../utils/conflictDetect';
import { validateCustomBranches, ensureAuthorEmailCompliance, promptConflictStrategy, resolveBranchTargetForBranch, sortCommitsByListOrderDesc, stashUncommittedChangesIfNeeded } from '../utils/workspaceHelpers';

// 提测 / Bug提测的目标分支业务上必定存在于 origin，固定推送到 origin 的同名分支，不弹窗。
// custom（指定分支）模式会按 upstream / 远程跟踪引用识别所属远程仓库。
const PUSH_REMOTE = 'origin';

/**
 * 遴选推送整合按钮处理函数 - 添加进度条和成功弹窗
 * @param {Object} deps - 所有依赖
 * @returns {Function} handleCherryPickAndPush
 */
export const useCherryPickAndPush = ({
  selectedCommits,
  selectedTargetBranches,
  mergeType,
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
}) => {
  const handleCherryPickAndPush = async () => {
    if (selectedCommits.length === 0) {
      message.warning('请选择要cherry-pick的提交');
      return;
    }
    if (selectedTargetBranches.length === 0) {
      message.warning(mergeType === 'custom' ? '请输入至少一个目标分支' : '请选择目标分支');
      return;
    }

    setLoading(true);

    // custom 模式：验证分支是否存在
    let effectiveBranches = selectedTargetBranches;
    if (mergeType === 'custom') {
      const { valid, invalid } = await validateCustomBranches(selectedTargetBranches);
      invalid.forEach(b => message.warning(`分支 "${b}" 不存在，已跳过`));
      if (valid.length === 0) {
        message.error('没有有效的目标分支，操作终止');
        setLoading(false);
        return;
      }
      effectiveBranches = valid;
    }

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
    // 目标分支 -> 推送目标（custom 模式按分支识别，提测/Bug提测固定 origin）
    const branchPushTargets = new Map();
    const originalBranch = currentBranch;
    // 是否成功自动 stash，用于结束时精确恢复（stash 失败时不会误 pop）
    let stashed = false;

    try {

      // 有未提交改动时自动暂存；若仓库处于未解决的合并冲突则中止并给出明确提示
      // （git 不允许在冲突状态下 stash）。放在 try 内，保证失败时也能复位 loading
      const stashResult = await stashUncommittedChangesIfNeeded('Git合并辅助工具自动暂存');
      if (!stashResult.ok) {
        return;
      }
      stashed = stashResult.stashed;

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

      // ========== 预检：多目标分支时先探明哪些分支会冲突 ==========
      // 只有一个目标分支时没有"选哪个先处理"的余地，保持原流程直接开跑；
      // 多个分支时先整体检测一遍，让用户在动手前就知道冲突分布并选定处理方式。
      let conflictStrategy = 'manual';
      let conflictAiTool = null;

      if (effectiveBranches.length > 1) {
        setCherryPickProgress(prev => ({
          ...prev,
          status: '正在预检各目标分支的冲突情况...'
        }));

        const orderedForDetect = sortCommitsByListOrderDesc(commitsToCherryPick, commitList);
        const detected = await detectBranchConflicts({
          branches: effectiveBranches,
          commitsToCherryPick: orderedForDetect,
          mergeType,
          currentUser: currentUser,
          originBranch: originalBranch,
          logPrefix: 'handleCherryPickAndPush',
          onProgress: ({ current, total, targetBranch }) => {
            setCherryPickProgress(prev => ({
              ...prev,
              status: `正在预检冲突 ${current}/${total}: ${targetBranch}`
            }));
          },
        });

        const conflicted = detected.filter(item => item.hasConflict);
        console.log(`[handleCherryPickAndPush] 预检完成，冲突分支: ${conflicted.map(i => i.targetBranch).join(', ') || '无'}`);

        if (conflicted.length > 0) {
          // 预检需要真实可用的工具列表：界面里可能还没探测过，这里补一次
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
            conflictBranches: conflicted.map(item => item.targetBranch),
            cleanBranches: detected.filter(item => !item.hasConflict).map(item => item.targetBranch),
            aiTools: tools.filter(tool => tool.available),
          });

          if (!choice) {
            setCherryPickProgress({ visible: false, current: 0, total: 0, status: '', results: [] });
            setLoading(false);
            message.info('已取消遴选');
            return;
          }
          conflictStrategy = choice.strategy;
          conflictAiTool = choice.tool;
          console.log(`[handleCherryPickAndPush] 冲突处理方式: ${conflictStrategy}${conflictAiTool ? ` / ${conflictAiTool.label}` : ''}`);
        }
      }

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

        // 解析该目标分支的推送目标：
        // - 提测 / Bug提测：业务上目标分支必定在 origin，固定 origin + 同名分支，不弹窗；
        // - custom（指定分支）：按 upstream → 远程跟踪引用识别所属远程仓库
        //   （Fork 拉取的分支由 Git 写入 upstream，即使本地分支名与远程分支名不一致也能识别），
        //   多个远程仓库都有同名分支时弹窗让用户选一次，识别不到则回退 origin。
        let pushTarget = { remote: PUSH_REMOTE, remoteBranch: targetBranch };
        if (mergeType === 'custom') {
          const resolvedTarget = await resolveBranchTargetForBranch(targetBranch, 'handleCherryPickAndPush');
          if (!resolvedTarget) {
            console.warn(`[handleCherryPickAndPush] 跳过目标分支 ${targetBranch}: 未选择远程仓库`);
            results.push({ success: false, targetBranch, error: '已跳过：未选择远程仓库' });
            setCherryPickProgress(prev => ({
              ...prev,
              current: currentOp,
              results: [...results]
            }));
            continue;
          }
          pushTarget = resolvedTarget;
        }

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
        branchPushTargets.set(targetBranch, pushTarget);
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
          onBranchSuccess: async () => {
            // 有实际合并内容，记录该分支用于后续推送
            cherryPickedBranches.push(targetBranch);
          },
          conflictResolveRef,
          setConflictModal,
          setLoading,
          results,
          logPrefix: 'handleCherryPickAndPush',
          invalidAuthorMap: compliance.invalidAuthorMap,
          replacementEmail: compliance.replacementEmail,
          // 预检阶段选定的冲突处理方式：agent 时由循环内部自动拉起 AI
          conflictStrategy,
          aiTool: conflictAiTool,
          aiUi: { setAiResolve, setIsResolving: setAiResolving },
          // 用户自定义提示词（设置页里配置，留空则用主进程默认模板）
          aiPrompt: settings?.aiConflictPrompt || '',
        });
        if (loopResult.aborted) return;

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

        try {
          // 切换到目标分支
          await window.electronAPI.git.checkout(targetBranch);

          // 推送到第一阶段解析出的推送目标（custom 可能是 origin 之外的远程仓库）
          const pushTarget = branchPushTargets.get(targetBranch) || { remote: PUSH_REMOTE, remoteBranch: targetBranch };
          await window.electronAPI.git.push(targetBranch, pushTarget.remote, pushTarget.remoteBranch);

          results.push({
            success: true,
            targetBranch: targetBranch,
            remote: pushTarget.remote,
            remoteBranch: pushTarget.remoteBranch,
            message: `成功推送到 ${pushTarget.remote}/${pushTarget.remoteBranch}`
          });

          console.log(`[${opTimestamp}] [handleCherryPickAndPush] ${targetBranch} 推送成功（${pushTarget.remote}/${pushTarget.remoteBranch}）`);

        } catch (error) {
          console.error(`[${opTimestamp}] [handleCherryPickAndPush] ${targetBranch} 推送失败:`, error);
          
          results.push({
            success: false,
            targetBranch: targetBranch,
            error: error.message
          });
        }

        setCherryPickProgress(prev => ({
          ...prev,
          current: totalOperations + currentOp,
          results: [...results]
        }));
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

      if (results.every(r => r.success)) {
        message.success('遴选推送完成！');
      } else {
        message.warning('部分推送失败，请查看详情');
      }

      setSelectedCommits([]);

    } catch (error) {
      const errorTimestamp = new Date().toISOString();
      console.error(`[${errorTimestamp}] [handleCherryPickAndPush] 遴选推送失败:`, error);
      message.error('遴选推送失败: ' + error.message);
      setCherryPickProgress(prev => ({
        ...prev,
        visible: false
      }));
    } finally {
      // 确保切回原始分支
      if (originalBranch) {
        try {
          await window.electronAPI.git.checkout(originalBranch);
        } catch (e) {
          console.error('切回原始分支失败:', e);
        }
      }

      setLoading(false);

      // 如果之前自动 stash 了未提交的更改，现在恢复
      if (stashed) {
        console.log(`[${new Date().toISOString()}] [handleCherryPickAndPush] 恢复之前 stash 的更改`);
        try {
          await window.electronAPI.git.stashPop();
          message.info('已恢复之前暂存的更改');
        } catch (error) {
          console.error(`[${new Date().toISOString()}] [handleCherryPickAndPush] 恢复 stash 失败:`, error);
          message.warning('恢复暂存的更改失败，请手动处理');
        }
      }
      
      await loadCurrentBranch();
      await loadCommits(viewBranch, true, false);
    }
  };

  return handleCherryPickAndPush;
};
