/**
 * 目标分支冲突检测
 *
 * 对每个目标分支模拟一次「遴选全部提交」：切到临时分支、逐个 cherry-pick、收集结果，
 * 最后无论成败都回到原分支并清理临时分支。供「检测冲突」按钮使用
 * （遴选流程不再预检，改为直接遴选、遇到冲突的分支先收集并跳过，循环结束后统一处理）。
 *
 * 注意：本函数只用临时分支做试探，不改动目标分支本身，
 * 但执行期间会切换当前分支，调用方需保证已暂存工作区改动。
 */
import { resolveBranchTargetForBranch } from './workspaceHelpers';

/**
 * @param {Object} params
 * @param {string[]} params.branches - 要检测的目标分支
 * @param {string[]} params.commitsToCherryPick - 要遴选的提交（顺序按界面列表逆序传入）
 * @param {string} [params.mergeType] - 合并类型；custom 模式需要解析各分支所属远程仓库
 * @param {string} [params.currentUser] - 当前用户名（用于临时分支名）或含 name 的对象
 * @param {string} [params.originBranch] - 检测结束后要切回的分支（默认切回原分支）
 * @param {Function} [params.onProgress] - ({ current, total, targetBranch }) => void
 * @param {string} [params.logPrefix]
 * @param {string} [params.tempBranchPrefix] - 临时分支前缀，默认 test/
 * @returns {Promise<Array<{targetBranch: string, hasConflict: boolean, errorCount: number,
 *          skippedCount: number, successCount: number, error?: string}>>}
 */
export async function detectBranchConflicts({
  branches,
  commitsToCherryPick,
  mergeType,
  currentUser,
  originBranch,
  onProgress,
  logPrefix = 'detectBranchConflicts',
  tempBranchPrefix = 'test',
}) {
  const results = [];
  const username = (typeof currentUser === 'string' ? currentUser : currentUser?.name) || 'unknown';
  // 记录进入前的分支，用于最后兜底切回
  const branchBefore = originBranch;

  for (let i = 0; i < branches.length; i += 1) {
    const targetBranch = branches[i];
    const tempBranchName = `${tempBranchPrefix}/${username}/${Date.now()}-${i}`;
    const opTimestamp = new Date().toISOString();

    onProgress?.({ current: i + 1, total: branches.length, targetBranch });

    // 每个分支都要确保清理干净，否则残留的 cherry-pick 状态会污染后续分支
    const cleanup = async () => {
      try {
        await window.electronAPI.git.cherryPickAbort();
      } catch {
        // 无进行中的 cherry-pick，忽略
      }
      try {
        await window.electronAPI.git.checkout(targetBranch);
      } catch {
        // 目标分支可能不存在，忽略
      }
      try {
        await window.electronAPI.git.deleteLocalBranch(tempBranchName, true);
      } catch {
        // 临时分支可能未创建，忽略
      }
    };

    try {
      // custom 模式：先解析该分支所属远程仓库（upstream → 远程跟踪引用）
      let target = { remote: 'origin', remoteBranch: targetBranch };
      if (mergeType === 'custom') {
        const resolvedTarget = await resolveBranchTargetForBranch(targetBranch, logPrefix);
        if (!resolvedTarget) {
          results.push({
            targetBranch,
            hasConflict: true,
            errorCount: 1,
            skippedCount: 0,
            successCount: 0,
            error: '已跳过：未选择远程仓库',
          });
          continue;
        }
        target = resolvedTarget;
      }

      // 先同步到远程最新，保证检测基于真实的目标分支内容
      const syncResult = await window.electronAPI.git.forceSyncBranch(targetBranch, {
        remote: target.remote,
        remoteBranch: target.remoteBranch,
      });
      if (syncResult.success === false) {
        console.log(`[${opTimestamp}] [${logPrefix}] 同步目标分支 ${targetBranch} 失败: ${syncResult.error}，继续使用本地分支`);
      }

      await window.electronAPI.git.createBranch(tempBranchName, `${target.remote}/${target.remoteBranch}`);
      await window.electronAPI.git.checkout(tempBranchName);

      const cherryPickResult = await window.electronAPI.git.cherryPick(commitsToCherryPick);
      const hasConflict = Boolean(cherryPickResult?.errors?.length);
      results.push({
        targetBranch,
        hasConflict,
        errorCount: cherryPickResult?.errors?.length || 0,
        skippedCount: cherryPickResult?.skipped?.length || 0,
        successCount: cherryPickResult?.success?.length || 0,
      });
      console.log(`[${opTimestamp}] [${logPrefix}] ${targetBranch} 检测完成，冲突=${hasConflict}`);
    } catch (error) {
      console.error(`[${opTimestamp}] [${logPrefix}] ${targetBranch} 检测失败:`, error);
      results.push({
        targetBranch,
        hasConflict: true,
        errorCount: 1,
        skippedCount: 0,
        successCount: 0,
        error: error.message,
      });
    } finally {
      await cleanup();
    }
  }

  // 兜底：无论如何都回到进入时的分支
  if (branchBefore) {
    try {
      await window.electronAPI.git.checkout(branchBefore);
    } catch {
      // 忽略
    }
  }

  return results;
}
