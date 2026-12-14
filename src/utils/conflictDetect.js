/**
 * 目标分支冲突检测
 *
 * 对每个目标分支模拟一次「遴选全部提交」：先更新远程引用，再基于远程引用创建临时分支、
 * 逐个 cherry-pick、收集结果，最后无论成败都回到调用前分支并清理临时分支。
 * 供「检测冲突」按钮使用（遴选流程不再预检，改为直接遴选、遇到冲突的分支先收集并跳过，
 * 循环结束后统一处理）。
 *
 * 重要：检测全程不修改目标分支的本地引用（不 reset --hard 本地目标分支、不 checkout 目标分支），
 * 只基于远程引用创建临时分支做试探。执行期间会切换当前分支，调用方需保证已暂存工作区改动。
 */
import { resolveTargetForBranch } from './workspaceHelpers';

/**
 * @param {Object} params
 * @param {string[]} params.branches - 要检测的目标分支
 * @param {string[]} params.commitsToCherryPick - 要遴选的提交（顺序按界面列表逆序传入）
 * @param {string} [params.mergeType] - 合并类型
 * @param {string} [params.targetRemote] - custom 模式下界面选中的目标仓库（其它模式固定 origin）
 * @param {string} [params.currentUser] - 当前用户名（用于临时分支名）或含 name 的对象
 * @param {string} [params.originBranch] - 检测结束后要切回的分支（调用前分支）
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
  targetRemote,
  currentUser,
  originBranch,
  onProgress,
  logPrefix = 'detectBranchConflicts',
  tempBranchPrefix = 'test',
}) {
  const results = [];
  const username = (typeof currentUser === 'string' ? currentUser : currentUser?.name) || 'unknown';
  // 记录进入前的分支：检测结束后一律切回它（不再 checkout 目标分支）
  const branchBefore = originBranch;

  for (let i = 0; i < branches.length; i += 1) {
    const targetBranch = branches[i];
    const tempBranchName = `${tempBranchPrefix}/${username}/${Date.now()}-${i}`;
    const opTimestamp = new Date().toISOString();

    onProgress?.({ current: i + 1, total: branches.length, targetBranch });

    // 每个分支都要确保清理干净，否则残留的 cherry-pick 状态会污染后续分支。
    // 注意：cleanup 只切回「调用前分支」并删除临时分支，绝不 checkout 目标分支，
    // 避免检测过程改动目标分支的本地引用（HEAD / 本地分支）。
    const cleanup = async () => {
      try {
        await window.electronAPI.git.cherryPickAbort();
      } catch {
        // 无进行中的 cherry-pick，忽略
      }
      if (branchBefore) {
        try {
          await window.electronAPI.git.checkout(branchBefore);
        } catch {
          // 调用前分支不可用（被删除/重命名）时忽略；不能退化为 checkout 目标分支
        }
      }
      try {
        await window.electronAPI.git.deleteLocalBranch(tempBranchName, true);
      } catch {
        // 临时分支可能未创建，忽略
      }
    };

    try {
      // 目标仓库由界面选择（custom），其它合并类型固定 origin
      const target = resolveTargetForBranch({ mergeType, targetRemote, targetBranch });

      // 先确保远程引用最新：git-fetch-branch 返回 { success, remoteExists }，
      // 远程分支不存在时 remoteExists=false，拉取失败会 reject。
      // 不再调用 forceSyncBranch（reset --hard 会静默丢弃本地目标分支上未推送的提交）。
      // 远程不可用时该分支记 error 结果并继续下一个，不中止整轮检测。
      let remoteRefReady = true;
      try {
        const fetchResult = await window.electronAPI.git.fetchBranch(target.remoteBranch, target.remote);
        if (fetchResult?.success === false) {
          remoteRefReady = false;
          const reason = fetchResult.error || '拉取远程分支失败';
          console.log(`[${opTimestamp}] [${logPrefix}] 更新 ${target.remote}/${target.remoteBranch} 失败: ${reason}，跳过该分支`);
          results.push({
            targetBranch,
            hasConflict: true,
            errorCount: 1,
            skippedCount: 0,
            successCount: 0,
            error: `目标远程分支不可用：${reason}`,
          });
        } else if (fetchResult?.remoteExists === false) {
          remoteRefReady = false;
          console.log(`[${opTimestamp}] [${logPrefix}] 远程分支 ${target.remote}/${target.remoteBranch} 不存在，跳过该分支`);
          results.push({
            targetBranch,
            hasConflict: true,
            errorCount: 1,
            skippedCount: 0,
            successCount: 0,
            error: `远程分支 ${target.remote}/${target.remoteBranch} 不存在`,
          });
        }
      } catch (error) {
        remoteRefReady = false;
        console.log(`[${opTimestamp}] [${logPrefix}] 更新 ${target.remote}/${target.remoteBranch} 失败: ${error.message}，跳过该分支`);
        results.push({
          targetBranch,
          hasConflict: true,
          errorCount: 1,
          skippedCount: 0,
          successCount: 0,
          error: `目标远程分支不可用：${error.message}`,
        });
      }
      if (!remoteRefReady) continue;

      // 基于远程引用创建临时分支做试探（createBranch 会基于 base 创建并 checkout）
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

  // 兜底：无论如何都回到进入时的分支（不 checkout 目标分支）
  if (branchBefore) {
    try {
      await window.electronAPI.git.checkout(branchBefore);
    } catch {
      // 忽略
    }
  }

  return results;
}
