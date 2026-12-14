import { useCallback } from 'react';
import { message } from '../utils/feedback';

import { sortCommitsByListOrderDesc, resolveTargetForBranch, stashUncommittedChangesIfNeeded, restoreStashedChanges } from '../utils/workspaceHelpers';
import { detectBranchConflicts } from '../utils/conflictDetect';

export function useDetectOperations({
  selectedCommits,
  selectedTargetBranches,
  mergeType,
  targetRemote,
  currentBranch,
  currentUser,
  findCommitByHash,
  commitList,
  loadCurrentBranch,
  setConflictDetecting,
  setConflictProgress,
  setConflictResultModal,
  setChangeDetecting,
  setChangeDetectProgress,
  setChangeDetectResultModal,
  setVersionDetecting,
  setVersionDetectProgress,
  setVersionDetectResultModal,
  // 入口互斥：遴选推送 / 创建合并分支 / 其它检测执行中时为 true。
  // 三个检测入口据此直接拒绝，避免并发 git 操作（checkout / fetch / forceSync）互相打断。
  operationBusy = false,
  // 任务结束回调：把检测结果上报给左侧工作区状态灯
  onTaskResult,
}) {

  const handleDetectConflicts = useCallback(async () => {
    // 入口互斥：有其它任务在跑时直接拒绝（必须在 setConflictDetecting(true) 之前）
    if (operationBusy) {
      message.warning('当前有其他任务正在执行，请稍后再试');
      return;
    }
    if (selectedCommits.length === 0) {
      message.warning('请选择要检测的提交记录');
      return;
    }
    if (selectedTargetBranches.length === 0) {
      message.warning('请选择目标分支');
      return;
    }
    // 指定分支合并：目标仓库由界面选择，检测必须针对该仓库的分支
    if (mergeType === 'custom' && !targetRemote) {
      message.warning('请先选择目标仓库');
      return;
    }

    setConflictDetecting(true);
    setConflictProgress({
      visible: true,
      current: 0,
      total: selectedTargetBranches.length,
      status: '正在准备检测冲突...'
    });

    // 是否成功自动 stash，用于结束时精确恢复（stash 失败时不会误 pop）。
    // 重要：所有前置 await（分支校验 / stash / 检测）都必须放在 try 内，
    // 否则任一 reject 都会跳过 finally，导致 closable:false 的进度遮罩永久锁死。
    let stashRef = null;
    const originalBranch = currentBranch;

    try {
      // 目标分支都来自目标仓库的分支列表，无需再逐个校验
      const effectiveBranches = selectedTargetBranches;

      const timestamp = new Date().toISOString();
      console.log(`[${timestamp}] [handleDetectConflicts] 开始检测冲突`);
      console.log(`[${timestamp}] [handleDetectConflicts] 选中的提交: ${selectedCommits.length}个`);
      console.log(`[${timestamp}] [handleDetectConflicts] 目标分支: ${effectiveBranches.join(', ')}`);

      setConflictProgress({
        visible: true,
        current: 0,
        total: effectiveBranches.length,
        status: '正在准备检测冲突...'
      });

      // 按「界面列表中的位置」逆序排列，保证从最早的提交开始遴选（界面列表是最新在前）
      const commitsToCherryPick = sortCommitsByListOrderDesc([...selectedCommits], commitList);

      // 有未提交改动时自动暂存；若仓库处于未解决的合并冲突则中止并给出明确提示
      // （git 不允许在冲突状态下 stash）
      const stashResult = await stashUncommittedChangesIfNeeded('Git合并辅助冲突检测stash');
      if (!stashResult.ok) {
        return;
      }
      stashRef = stashResult.stashRef || null;

      // 「检测冲突」按钮的探测实现（遴选流程直接遴选，不再预检）
      const results = await detectBranchConflicts({
        branches: effectiveBranches,
        commitsToCherryPick,
        mergeType,
        targetRemote,
        currentUser,
        originBranch: originalBranch,
        logPrefix: 'handleDetectConflicts',
        onProgress: ({ current, total, targetBranch }) => {
          setConflictProgress(prev => ({
            ...prev,
            current: Math.max(0, current - 1),
            total,
            status: `正在检测 ${current}/${total}: ${targetBranch}`
          }));
        },
      });

      console.log(`[${new Date().toISOString()}] [handleDetectConflicts] 检测完成，结果:`, results);

      const allNoConflict = results.every(r => !r.hasConflict);
      if (allNoConflict) {
        message.success('所有分支均无冲突');
      } else {
        message.warning('部分分支存在冲突');
      }

      setConflictResultModal({ visible: true, results });
      const hasError = results.some(r => r.error);
      onTaskResult?.(
        !hasError,
        hasError ? '部分分支检测失败' : `已检测 ${results.length} 个目标分支`
      );

    } catch (error) {
      console.error(`[${new Date().toISOString()}] [handleDetectConflicts] 检测失败:`, error);
      onTaskResult?.(false, `冲突检测失败: ${error.message}`);
      message.error('冲突检测失败: ' + error.message);

      try {
        await window.electronAPI.git.checkout(originalBranch);
      } catch (e) {
        // ignore
      }
    } finally {
      setConflictDetecting(false);
      setConflictProgress(prev => ({ ...prev, visible: false }));
      // 精确恢复本次自动创建的 stash（stashRef 为空表示无需恢复，避免误弹用户自己的 stash）
      if (stashRef) {
        await restoreStashedChanges(stashRef);
        stashRef = null;
      }
      await loadCurrentBranch();
    }
  }, [selectedCommits, selectedTargetBranches, mergeType, targetRemote, currentBranch, currentUser, commitList, loadCurrentBranch, setConflictDetecting, setConflictProgress, setConflictResultModal, onTaskResult, operationBusy]);

  const handleDetectChanges = useCallback(async () => {
    // 入口互斥：有其它任务在跑时直接拒绝（必须在 setChangeDetecting(true) 之前）
    if (operationBusy) {
      message.warning('当前有其他任务正在执行，请稍后再试');
      return;
    }
    if (selectedCommits.length === 0) {
      message.warning('请选择要检测的提交记录');
      return;
    }
    if (selectedTargetBranches.length === 0) {
      message.warning('请选择目标分支');
      return;
    }
    if (mergeType === 'custom' && !targetRemote) {
      message.warning('请先选择目标仓库');
      return;
    }

    setChangeDetecting(true);
    setChangeDetectProgress({
      visible: true,
      current: 0,
      total: selectedTargetBranches.length,
      status: '正在准备检测变更...'
    });

    // 重要：custom 分支校验、commit 信息读取、git.fetch 等前置 await 都必须放在 try 内，
    // 否则任一 reject 都会跳过 finally，closable:false 的进度遮罩会永久锁死。
    try {
      // 目标分支都来自目标仓库的分支列表，无需再逐个校验
      const effectiveBranches = selectedTargetBranches;

      const isSingleCommit = selectedCommits.length === 1;
      const timestamp = new Date().toISOString();
      console.log(`[${timestamp}] [handleDetectChanges] 开始检测变更`);
      console.log(`[${timestamp}] [handleDetectChanges] 选中的提交: ${selectedCommits.length}个`);
      console.log(`[${timestamp}] [handleDetectChanges] 目标分支: ${effectiveBranches.join(', ')}`);

      // 获取选中提交的 commit message (subject line) 用于精确比对
      const selectedCommitsData = selectedCommits.map(hash => findCommitByHash(hash)).filter(Boolean);
      const commitSubjects = selectedCommitsData.map(c => c.message || '').filter(Boolean);

      if (commitSubjects.length === 0) {
        message.error('无法获取选中提交的commit信息');
        return; // 复位统一交给 finally
      }

      setChangeDetectProgress({
        visible: true,
        current: 0,
        total: effectiveBranches.length,
        status: '正在准备检测变更...'
      });

      // 先获取远程最新分支信息（custom 模式在下面的分支循环里逐个 fetchBranch，非 custom 模式统一 fetch）
      if (mergeType !== 'custom') {
        setChangeDetectProgress(prev => ({ ...prev, status: '正在获取远程分支最新信息...' }));
        await window.electronAPI.git.fetch();
      }

      // 无需 stash/checkout —— 只读操作，直接比较 commit message
      const results = [];

      for (let i = 0; i < effectiveBranches.length; i++) {
        const targetBranch = effectiveBranches[i];

        setChangeDetectProgress(prev => ({
          ...prev,
          status: `正在检测 ${i + 1}/${effectiveBranches.length}: ${targetBranch}`
        }));

        try {
          // 目标仓库由界面选择（custom），其它合并类型固定 origin
          const target = resolveTargetForBranch({ mergeType, targetRemote, targetBranch });

          // custom 的目标仓库可能不是 origin，先更新该远程分支引用，避免读到过期提交
          if (mergeType === 'custom') {
            try {
              await window.electronAPI.git.fetchBranch(target.remoteBranch, target.remote);
            } catch (e) {
              console.warn(`[handleDetectChanges] 拉取 ${target.remote}/${target.remoteBranch} 失败: ${e.message}`);
            }
          }

          const checkResult = await window.electronAPI.git.checkCommitsInBranch(target.remoteBranch, commitSubjects, target.remote);
          results.push({ targetBranch, commits: checkResult });
        } catch (error) {
          results.push({
            targetBranch,
            commits: Object.fromEntries(commitSubjects.map(s => [s, false])),
            error: error.message
          });
        }

        setChangeDetectProgress(prev => ({
          ...prev,
          current: i + 1
        }));
      }

      setChangeDetectProgress(prev => ({ ...prev, status: '检测完成' }));

      // 汇总结果
      const allExist = results.every(r => Object.values(r.commits).every(v => v === true));
      const missingBySubject = {};
      results.forEach(r => {
        Object.entries(r.commits).forEach(([subject, exists]) => {
          if (!exists) {
            if (!missingBySubject[subject]) missingBySubject[subject] = [];
            missingBySubject[subject].push(r.targetBranch);
          }
        });
      });

      await new Promise(resolve => setTimeout(resolve, 300));
      setChangeDetectProgress(prev => ({ ...prev, visible: false }));

      setChangeDetectResultModal({
        visible: true,
        results,
        isSingleCommit,
        allExist,
        missingBySubject,
        commitSubjects
      });

      const hasError = results.some(r => r.error);
      onTaskResult?.(
        !hasError,
        hasError
          ? '部分目标分支检测失败'
          : allExist ? '所选提交在目标分支中均存在' : '部分变更在目标分支中不存在'
      );

      if (allExist) {
        message.success('所选提交在目标分支中均存在');
      } else {
        message.warning('部分变更在目标分支中不存在');
      }
    } catch (error) {
      onTaskResult?.(false, `检测变更失败: ${error.message}`);
      message.error('检测变更失败: ' + error.message);
    } finally {
      setChangeDetecting(false);
      setChangeDetectProgress(prev => ({ ...prev, visible: false }));
    }
  }, [selectedCommits, selectedTargetBranches, mergeType, targetRemote, findCommitByHash, setChangeDetecting, setChangeDetectProgress, setChangeDetectResultModal, onTaskResult, operationBusy]);

  const handleDetectVersion = useCallback(async () => {
    // 入口互斥：有其它任务在跑时直接拒绝（必须在 setVersionDetecting(true) 之前）
    if (operationBusy) {
      message.warning('当前有其他任务正在执行，请稍后再试');
      return;
    }
    if (selectedCommits.length === 0) {
      message.warning('请选择要检测的提交记录');
      return;
    }
    if (selectedCommits.length > 1) {
      message.warning('检测版本仅支持选择一条提交记录，请重新选择。');
      return;
    }
    if (selectedTargetBranches.length === 0) {
      message.warning('请选择目标分支');
      return;
    }
    if (mergeType === 'custom' && !targetRemote) {
      message.warning('请先选择目标仓库');
      return;
    }

    const selectedCommitData = findCommitByHash(selectedCommits[0]);
    if (!selectedCommitData || !selectedCommitData.message) {
      message.error('无法获取选中提交的信息');
      return;
    }

    const commitMessage = selectedCommitData.message;
    const timestamp = new Date().toISOString();
    console.log(`[${timestamp}] [handleDetectVersion] 开始检测版本: ${commitMessage}`);

    // 过滤掉 develop 分支（develop 不需要检测版本）
    const targetBranches = selectedTargetBranches.filter(b => b !== 'develop');
    if (targetBranches.length === 0) {
      message.info('目标分支中无需要检测版本的分支（已跳过 develop）');
      return;
    }

    setVersionDetecting(true);
    setVersionDetectProgress({
      visible: true,
      current: 0,
      total: targetBranches.length,
      status: '正在准备检测版本...'
    });

    const allResults = [];

    try {
      for (let i = 0; i < targetBranches.length; i++) {
        const targetBranch = targetBranches[i];

        setVersionDetectProgress(prev => ({
          ...prev,
          current: i + 1,
          status: `正在检测 ${i + 1}/${targetBranches.length}: ${targetBranch}`
        }));

        try {
          // custom 模式读取所选目标仓库上的版本 tag，其它类型固定 origin
          const target = resolveTargetForBranch({ mergeType, targetRemote, targetBranch });
          if (mergeType === 'custom') {
            // 目标仓库可能不是 origin：先更新远程引用，避免 <remote>/<branch> 不存在或过期
            try {
              await window.electronAPI.git.fetchBranch(target.remoteBranch, target.remote);
            } catch (e) {
              console.warn(`[handleDetectVersion] 拉取 ${target.remote}/${target.remoteBranch} 失败: ${e.message}`);
            }
          }
          const branchResults = await window.electronAPI.git.detectVersion(
            targetBranch,
            commitMessage,
            target.remote
          );
          allResults.push({
            targetBranch,
            tags: branchResults
          });
        } catch (error) {
          allResults.push({
            targetBranch,
            tags: [],
            error: error.message
          });
        }
      }

      setVersionDetectProgress(prev => ({ ...prev, status: '检测完成' }));

      await new Promise(resolve => setTimeout(resolve, 300));
      setVersionDetectProgress(prev => ({ ...prev, visible: false }));

      setVersionDetectResultModal({
        visible: true,
        results: allResults
      });

      const failed = allResults.some(r => r.error);
      const totalMatched = allResults.filter(r => r.tags?.matchedTag).length;
      onTaskResult?.(
        !failed,
        failed ? '部分目标分支版本检测失败' : `检测完成，${totalMatched} 个分支匹配版本 tag`
      );

      if (totalMatched > 0) {
        message.success(`检测完成，${totalMatched} 个分支找到匹配版本 tag`);
      } else {
        message.info('未找到匹配的版本 tag');
      }
    } catch (error) {
      console.error(`[${new Date().toISOString()}] [handleDetectVersion] 检测失败:`, error);
      onTaskResult?.(false, `检测版本失败: ${error.message}`);
      message.error('检测版本失败: ' + error.message);
      setVersionDetectProgress(prev => ({ ...prev, visible: false }));
    } finally {
      setVersionDetecting(false);
    }
  }, [selectedCommits, selectedTargetBranches, mergeType, targetRemote, findCommitByHash, setVersionDetecting, setVersionDetectProgress, setVersionDetectResultModal, onTaskResult, operationBusy]);

  const handleOpenInBrowser = useCallback(async () => {
    try {
      const remoteUrl = await window.electronAPI.git.getRemoteUrl();
      if (remoteUrl) {
        let url = remoteUrl;
        if (url.startsWith('git@')) {
          url = url.replace('git@', 'https://').replace(':', '/');
        }
        // Remove username from HTTPS URLs (e.g., https://username@host/path -> https://host/path)
        url = url.replace(/^(https?:\/\/)([^@]+)@/, '$1');
        if (url.endsWith('.git')) {
          url = url.slice(0, -4);
        }
        await window.electronAPI.system.openExternal(url);
      } else {
        message.warning('未找到远程仓库地址');
      }
    } catch (error) {
      message.error('打开浏览器失败: ' + error.message);
    }
  }, []);

  return {
    handleDetectConflicts,
    handleDetectChanges,
    handleDetectVersion,
    handleOpenInBrowser,
  };
}
