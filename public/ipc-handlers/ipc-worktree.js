/**
 * 临时工作区（git worktree）管理 IPC handlers
 *
 * 多分支并行遴选时需要「一个分支一个独立工作区」：
 * 同一个仓库工作区同一时间只能 checkout 一个分支，而 git worktree
 * 共享同一个 .git 对象库、各自拥有独立 HEAD 与工作目录，
 * 因此多个 AI 实例可以在不同 worktree 里同时处理各自的冲突。
 *
 * 设计要点：
 * - worktree 一律创建在系统临时目录下，由主进程登记路径，
 *   渲染进程只能操作已登记的路径（防止误删任意目录）；
 * - worktree 使用 --detach 建在目标分支当前 HEAD 上，
 *   不占用分支本身，主仓库可以继续停留在原分支；
 * - 每个 worktree 处理完成后由调用方负责移除；失败路径也会兜底清理。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { formatTimestamp } = require('./utils');
const { withProxyFallback } = require('./git-proxy-fallback');

/** worktree 根目录（系统临时目录下，集中管理便于兜底清理） */
function worktreeRoot() {
  return path.join(os.tmpdir(), 'landray-git-merge-worktrees');
}

/**
 * 规范化路径，供登记表比较使用（Windows 大小写不敏感）。
 * @param {string} p
 */
function normalizePath(p) {
  try {
    return path.resolve(p).replace(/[\\/]+$/, '').toLowerCase();
  } catch {
    return String(p || '').toLowerCase();
  }
}

/**
 * 从登记表中找出与给定路径等价的原始路径（Windows 大小写不敏感）。
 *
 * 登记表保存的是创建时的原始路径（用于删除、日志），比较时统一走 normalizePath，
 * 避免把路径小写后拿去删文件在大小写敏感的文件系统上失效。
 * @param {Set<string>} registry
 * @param {string} target
 * @returns {string|null} 登记的原始路径；未登记返回 null
 */
function findRegisteredPath(registry, target) {
  const key = normalizePath(target);
  for (const registered of registry) {
    if (normalizePath(registered) === key) return registered;
  }
  return null;
}

/**
 * 递归删除目录（worktree remove 失败时的兜底）。
 * 只允许删除 worktree 根目录下的路径。
 */
function removeDirIfInsideRoot(dirPath) {
  const root = normalizePath(worktreeRoot());
  const target = normalizePath(dirPath);
  if (!target.startsWith(`${root}${path.sep}`) && target !== root) {
    throw new Error(`拒绝删除非临时工作区目录: ${dirPath}`);
  }
  fs.rmSync(dirPath, { recursive: true, force: true });
}

/**
 * worktree 增删删/清理的串行队列。
 *
 * git 的 worktree 操作会在 .git/worktrees 下写入元数据并加锁，多个分支并行启动时
 * 若同时执行 `worktree add`，偶发 "could not lock config file" 之类的争用错误。
 * 这里把这几类操作排成一条队列逐个执行（单次耗时只有几十毫秒，对整体并发无影响）。
 */
function createQueue() {
  let tail = Promise.resolve();
  return function enqueue(task) {
    const run = tail.then(task, task);
    // 队列本身不能被单个任务的失败中断
    tail = run.catch(() => {});
    return run;
  };
}

/**
 * @param {import('electron').IpcMain} ipcMain
 * @param {object} deps
 * @param {() => import('simple-git').SimpleGit|null} deps.getGit - 当前项目的 git 实例
 * @param {() => string|null} deps.getProjectPath - 当前项目路径
 * @param {Set<string>} deps.registry - 已创建 worktree 的原始路径登记表
 */
module.exports = function registerWorktreeHandlers(ipcMain, { getGit, getProjectPath, registry }) {
  const enqueue = createQueue();

  // 创建一个 detached worktree，指向目标分支当前 HEAD
  ipcMain.handle('git-worktree-add', async (event, params = {}) => {
    const timestamp = formatTimestamp();
    const { branch } = params;
    if (!getGit() || !getProjectPath()) {
      return { success: false, error: '未打开项目' };
    }
    if (!branch) {
      return { success: false, error: '分支名不能为空' };
    }

    const root = worktreeRoot();
    fs.mkdirSync(root, { recursive: true });
    const wtPath = path.join(root, `wt-${Date.now()}-${crypto.randomUUID().slice(0, 8)}`);

    try {
      console.debug(`[${timestamp}] [git-worktree-add] 创建临时工作区: ${wtPath} (detach @ ${branch})`);
      await enqueue(() => getGit().raw(['worktree', 'add', '--detach', wtPath, branch]));
      registry.add(wtPath);
      return { success: true, path: wtPath, branch };
    } catch (error) {
      // 创建失败时清掉可能残留的半成品目录
      try { removeDirIfInsideRoot(wtPath); } catch { /* ignore */ }
      console.error(`[${timestamp}] [git-worktree-add] 创建失败: ${error.message}`);
      return { success: false, error: error.message };
    }
  });

  // 移除 worktree（仅允许操作本模块创建并登记过的路径）
  ipcMain.handle('git-worktree-remove', async (event, params = {}) => {
    const timestamp = formatTimestamp();
    const { path: wtPath } = params;
    if (!getGit() || !getProjectPath()) {
      return { success: false, error: '未打开项目' };
    }
    if (!wtPath) {
      return { success: false, error: '工作区路径不能为空' };
    }
    const registered = findRegisteredPath(registry, wtPath);
    if (!registered) {
      return { success: false, error: `未登记的临时工作区: ${wtPath}` };
    }

    try {
      console.debug(`[${timestamp}] [git-worktree-remove] 移除临时工作区: ${registered}`);
      await enqueue(() => getGit().raw(['worktree', 'remove', '--force', registered]));
    } catch (error) {
      // AI 进程刚退出时 Windows 下可能短暂占用文件，先 prune 再尝试直接删除
      console.warn(`[${timestamp}] [git-worktree-remove] worktree remove 失败: ${error.message}，尝试兜底清理`);
      try {
        await enqueue(() => getGit().raw(['worktree', 'prune']));
      } catch { /* ignore */ }
      try {
        removeDirIfInsideRoot(registered);
      } catch (fallbackError) {
        console.error(`[${timestamp}] [git-worktree-remove] 兜底清理失败: ${fallbackError.message}`);
        return { success: false, error: fallbackError.message };
      }
    }

    registry.delete(registered);
    return { success: true };
  });

  // 清理已不存在于磁盘上的 worktree 记录（应用启动或异常退出后兜底）
  ipcMain.handle('git-worktree-prune', async () => {
    const timestamp = formatTimestamp();
    if (!getGit() || !getProjectPath()) {
      return { success: false, error: '未打开项目' };
    }
    try {
      await enqueue(() => getGit().raw(['worktree', 'prune']));
      // 登记表中已不存在的路径一并清理
      for (const registered of [...registry]) {
        if (!fs.existsSync(registered)) registry.delete(registered);
      }
      return { success: true };
    } catch (error) {
      console.error(`[${timestamp}] [git-worktree-prune] 失败: ${error.message}`);
      return { success: false, error: error.message };
    }
  });

  // 从主仓库推送指定提交到远程分支（不依赖本地 checkout）
  ipcMain.handle('git-push-ref', async (event, params = {}) => {
    const timestamp = formatTimestamp();
    const { sha, remote, remoteBranch } = params;
    if (!getGit() || !getProjectPath()) {
      return { success: false, error: '未打开项目' };
    }
    if (!sha || !remoteBranch) {
      return { success: false, error: '推送参数不完整' };
    }
    const remoteName = remote || 'origin';
    const refspec = `${sha}:refs/heads/${remoteBranch}`;

    try {
      console.debug(`[${timestamp}] [git-push-ref] 推送 ${sha.slice(0, 8)} 到 ${remoteName}/${remoteBranch}`);
      // 本机 Git 代理可能拦截内网 GitLab（表现为 repository not found）；失败时自动绕过代理重试一次
      await withProxyFallback(
        getGit(),
        async (prefix) => {
          if (prefix.length === 0) return getGit().push([remoteName, refspec, '--porcelain']);
          return getGit().raw([...prefix, 'push', remoteName, refspec, '--porcelain']);
        },
        'git-push-ref'
      );
      return { success: true, remote: remoteName, remoteBranch, sha };
    } catch (error) {
      console.error(`[${timestamp}] [git-push-ref] 推送失败: ${error.message}`);
      return { success: false, error: error.message };
    }
  });

  // 推送成功后同步主仓库的本地分支引用（当前分支不能直接改引用，交给调用方后续 fetch）
  ipcMain.handle('git-update-branch-ref', async (event, params = {}) => {
    const timestamp = formatTimestamp();
    const { branch, sha } = params;
    if (!getGit() || !getProjectPath()) {
      return { success: false, error: '未打开项目' };
    }
    if (!branch || !sha) {
      return { success: false, error: '更新引用参数不完整' };
    }
    try {
      const current = (await getGit().raw(['rev-parse', '--abbrev-ref', 'HEAD'])).trim();
      if (current === branch) {
        return { success: true, skipped: 'current-branch' };
      }
      await getGit().raw(['update-ref', `refs/heads/${branch}`, sha]);
      return { success: true };
    } catch (error) {
      console.warn(`[${timestamp}] [git-update-branch-ref] 更新 ${branch} 失败: ${error.message}`);
      return { success: false, error: error.message };
    }
  });
};

module.exports.worktreeRoot = worktreeRoot;
module.exports.normalizePath = normalizePath;
module.exports.findRegisteredPath = findRegisteredPath;
