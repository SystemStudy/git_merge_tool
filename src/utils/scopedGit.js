/**
 * 把 git API 绑定到指定工作目录（临时 worktree）。
 *
 * 多分支并行遴选时，每个冲突分支在自己的临时工作区里处理，
 * 所有 git 操作都必须落在该工作区。这里给每个方法自动补上 cwd 参数，
 * 避免在 cherry-pick 循环里逐个方法手写路径、漏传后误操作主仓库。
 *
 * 实现注意（踩过的坑）：
 * 不能用 Proxy 代理 window.electronAPI.git —— 该对象由 contextBridge 暴露，
 * 其属性是「只读且不可配置」的。Proxy 规范要求这类属性的 get trap 必须返回原始值，
 * 返回包装函数会直接抛 TypeError：
 *   'get' on proxy: property 'cherryPickSingle' is a read-only and non-configurable
 *   data property on the proxy target but the proxy did not return its actual value
 * 因此这里改为「新建普通对象 + 逐个方法补参」，绕开不变量限制。
 *
 * cwd 为空时原样返回全局 API（串行/手动模式行为不变）。
 */

/**
 * 不接受 cwd 参数的方法：调用时禁止自动追加 cwd。
 *
 * stash 类方法（stashCreate/stashPop）在主进程 handler 与 preload 签名里都没有 cwd 参数，
 * 若统一追加 cwd，stashPop 的 cwd 会被当成 expectedRef 传给主进程，
 * 主进程校验 refs/stash 与该值不一致后拒绝 pop —— 表现为「自动暂存后永远恢复不了」。
 * 因此这些方法保持原样直接调用（作用域仍是主仓库，与主进程实现一致）。
 */
const NO_CWD_METHODS = new Set(['stashCreate', 'stashPop']);

/** 兜底方法名：即使运行时无法枚举 contextBridge 对象的属性，也能覆盖到 */
const FALLBACK_METHODS = [
  'bootstrap',
  'getBranches', 'getCurrentBranch', 'getCommits', 'getAllCommits', 'getUserConfig',
  'fetch', 'pull', 'forceSyncBranch', 'checkout', 'cherryPick', 'push',
  'createBranch', 'deleteLocalBranch', 'deleteRemoteBranch', 'hasUncommittedChanges',
  'getUnmergedFiles', 'checkHasNewCommits', 'stashCreate', 'stashPop', 'getRemoteUrl',
  'commitExists', 'checkCommitsInBranch', 'cherryPickSingle', 'cherryPickContinue',
  'cherryPickAbort', 'resetHard', 'amendAuthor', 'detectVersion', 'checkBranchNameConflict',
  'fetchBranch', 'getConflictFileVersions', 'writeFileAndStage', 'getProjectPath',
  'getHeadSha', 'readPomParentVersion', 'listChangedJavaFiles', 'applyVersionReplacement',
  'squashIntoParent', 'checkBehind', 'mergeContinue', 'mergeAbort',
  'createWorktree', 'removeWorktree', 'pruneWorktrees', 'pushRef', 'updateBranchRef',
];

/** 收集对象上的方法名（含原型链上的可枚举属性，兼容不同 Electron 版本） */
function collectMethodNames(base) {
  const keys = new Set();
  try {
    for (const key of Object.getOwnPropertyNames(base)) keys.add(key);
  } catch {
    // 枚举失败时靠 for...in 兜底
  }
  try {
    // eslint-disable-next-line guard-for-in, no-restricted-syntax
    for (const key in base) keys.add(key);
  } catch {
    // 忽略：极端情况下退回固定列表
  }
  // 过滤掉只读的 length 之类非方法键，其余交给运行时判断类型
  const methods = [...keys].filter((key) => {
    try {
      return typeof base[key] === 'function';
    } catch {
      return false;
    }
  });
  return methods.length > 0 ? methods : FALLBACK_METHODS;
}

export function createScopedGitApi(cwd) {
  const base = typeof window !== 'undefined' ? window.electronAPI?.git : null;
  if (!cwd || !base) return base;

  const scoped = {};
  for (const key of collectMethodNames(base)) {
    const value = base[key];
    if (typeof value !== 'function') continue;
    if (NO_CWD_METHODS.has(key)) {
      // 这些方法没有 cwd 参数，显式不做参数注入（否则 cwd 会变成业务参数）
      scoped[key] = (...args) => value(...args);
      continue;
    }
    // 统一在参数末尾追加 cwd：主进程按位置取参，多余实参会被忽略，
    // 因此不需要为每个方法维护一份「是否需要 cwd」的清单
    scoped[key] = (...args) => value(...args, cwd);
  }
  return scoped;
}
