/**
 * 前端代码向下合并兼容检查（V5.5 → V5 及以下）IPC handlers
 *
 * 两种模式：
 * - precheck：只读预检。fetch 目标远程分支 → 在临时 detached worktree 中按顺序
 *   cherry-pick 选中的提交 → 按目标分支 package.json / 锁文件和合并后的文件做静态检查 →
 *   清理临时 worktree。不修改用户工作区、本地目标分支，不 push、不建 MR。
 * - gate：真实合并时，在每次 push / pushRef / 创建 MR 之前，对已经合并好的
 *   ref / worktree 结果做同一套检查。只读 git 对象，不产生任何提交。
 *
 * 检查规则全部在 ./frontend-check/ 中，按目标仓库的实际依赖版本条件触发。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { simpleGit } = require('simple-git');
const { worktreeRoot } = require('./ipc-worktree');
const { formatTimestamp } = require('./utils');
const { rawWithProxyFallback } = require('./git-proxy-fallback');
const { evaluateFrontendTree, profileSummary } = require('./frontend-check/runner');
const { analyzeProfile } = require('./frontend-check/profile');
const { isSourceFile } = require('./frontend-check/imports');

const activeTasks = new Map();
const EMPTY_SUMMARY = { error: 0, warn: 0, info: 0 };

function parseManifestText(text) {
  if (typeof text !== 'string') return null;
  try {
    const value = JSON.parse(text.replace(/^\uFEFF/, ''));
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    return value;
  } catch {
    return null;
  }
}

function normalizeRef(value, label) {
  const ref = typeof value === 'string' ? value.trim() : '';
  if (!ref) throw new Error(`${label} 不能为空`);
  if (ref.startsWith('-') || /[\s~^:?*\\[]/.test(ref) || ref.includes('..')) {
    throw new Error(`${label} 非法: ${ref}`);
  }
  return ref;
}

async function gitShowOrNull(git, ref, file) {
  try {
    return await git.raw(['show', `${ref}:${file}`]);
  } catch {
    return null;
  }
}

async function listRootFiles(git, ref) {
  try {
    const out = await git.raw(['ls-tree', '--name-only', ref]);
    return String(out || '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  } catch {
    return [];
  }
}

async function listChangedFiles(git, baseRef, mergedRef) {
  const out = await git.raw(['diff', '--name-only', '--diff-filter=ACMR', baseRef, mergedRef]);
  return String(out || '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
}

async function verifyCommitRef(git, ref, label) {
  try {
    await git.raw(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
  } catch {
    throw new Error(`无法解析${label}：${ref}`);
  }
}

function shouldReadChangedFile(file) {
  const baseName = file.split('/').pop();
  return isSourceFile(file)
    || baseName === 'package.json'
    || /^lpack\.config[^/]*\.[cm]?[jt]s$/i.test(baseName);
}

function baseMeta(targetBranch, remote) {
  return { targetBranch: targetBranch || '', remote: remote || 'origin' };
}

/**
 * 对一对 git ref（目标基线树 → 合并结果树）执行检查。
 * 所有文件内容都从 git 对象读取（git show），不依赖主工作区当前 checkout 的内容。
 */
async function evaluateRefPair({ git, baseRef, mergedRef, baseRefLabel, targetBranch, remote, mode, task }) {
  const meta = baseMeta(targetBranch, remote);
  const rootFiles = await listRootFiles(git, baseRef);
  if (!rootFiles.includes('package.json')) {
    return {
      ...meta, mode, baseRef: baseRefLabel || baseRef,
      status: 'skipped',
      reason: '目标分支根目录没有 package.json，按非前端项目跳过前端兼容检查',
      profile: null, findings: [], summary: { ...EMPTY_SUMMARY }, changedFiles: 0,
    };
  }

  const baseManifestText = await gitShowOrNull(git, baseRef, 'package.json');
  if (baseManifestText == null) {
    return {
      ...meta, mode, baseRef: baseRefLabel || baseRef,
      status: 'skipped',
      reason: '目标分支根目录无法读取 package.json，按非前端项目跳过前端兼容检查',
      profile: null, findings: [], summary: { ...EMPTY_SUMMARY }, changedFiles: 0,
    };
  }

  // 非前端仓库（典型：Java 仓库）快速跳过，不读取改动文件，避免影响原有合并流程
  const parsedBase = parseManifestText(baseManifestText);
  if (parsedBase) {
    const profile = analyzeProfile(parsedBase, rootFiles);
    if (!profile.isFrontend) {
      return {
        ...meta, mode, baseRef: baseRefLabel || baseRef,
        status: 'skipped',
        reason: '目标分支根 package.json 中未发现前端依赖（React/@lui/@ekp-infra/@lpack 等），跳过前端兼容检查',
        profile: profileSummary(profile), findings: [], summary: { ...EMPTY_SUMMARY }, changedFiles: 0,
      };
    }
  }

  const changedFiles = await listChangedFiles(git, baseRef, mergedRef);
  const mergedManifestText = await gitShowOrNull(git, mergedRef, 'package.json');
  const changedContents = {};

  // 目标基线已安装的包（传递依赖/全局组件）用于「目标未声明包」判断，避免误报：
  // 例如 V5 仓库的 @lui/icons、classnames 在 yarn.lock 中，@elem/* 在 elements.type.json 中。
  const lockfileContents = {};
  for (const lockName of ['yarn.lock', 'pnpm-lock.yaml', 'package-lock.json']) {
    if (!rootFiles.includes(lockName)) continue;
    const text = await gitShowOrNull(git, baseRef, lockName);
    if (text != null) lockfileContents[lockName] = text;
  }
  let elementsTypeText = null;
  if (rootFiles.includes('elements.type.json')) {
    elementsTypeText = await gitShowOrNull(git, baseRef, 'elements.type.json');
  }

  for (const file of changedFiles) {
    if (task.cancelled) {
      return {
        ...meta, mode, baseRef: baseRefLabel || baseRef,
        status: 'cancelled', reason: '用户取消了前端兼容检查',
        profile: null, findings: [], summary: { ...EMPTY_SUMMARY }, changedFiles: 0,
      };
    }
    if (!shouldReadChangedFile(file)) continue;
    const content = await gitShowOrNull(git, mergedRef, file);
    if (content != null) changedContents[file] = content;
  }

  const result = await evaluateFrontendTree({
    baseManifestText,
    mergedManifestText,
    baseRootFiles: rootFiles,
    changedFiles,
    changedContents,
    readBaseFile: (file) => gitShowOrNull(git, baseRef, file),
    lockfileContents,
    elementsTypeText,
  });

  return {
    ...result,
    ...meta,
    mode,
    baseRef: baseRefLabel || baseRef,
  };
}

function conflictResult({ targetBranch, remote, baseRefLabel, sha, conflictedFiles }) {
  return {
    targetBranch, remote, mode: 'precheck', baseRef: baseRefLabel,
    status: 'conflict',
    reason: `提交 ${String(sha).slice(0, 8)} 在模拟 cherry-pick 时冲突，无法完成自动预检`,
    conflictedFiles: Array.isArray(conflictedFiles) ? conflictedFiles : [],
    profile: null,
    findings: [{
      ruleId: 'SIMULATE_CHERRY_PICK_CONFLICT',
      category: 'scope',
      severity: 'error',
      title: `模拟合并存在冲突（${String(sha).slice(0, 8)}）`,
      message: '预检在临时 worktree 中 cherry-pick 时遇到冲突；请先解决冲突，真实合并时会在推送前门禁再次检查',
      suggestion: '先手动合并/解决冲突，或改用 AI 冲突处理，再由最终门禁检查合并结果',
    }],
    summary: { error: 1, warn: 0, info: 0 },
    changedFiles: 0,
  };
}

function cancelledResult(meta) {
  return {
    ...meta,
    status: 'cancelled',
    reason: '用户取消了前端兼容检查',
    profile: null,
    findings: [],
    summary: { ...EMPTY_SUMMARY },
    changedFiles: 0,
  };
}

async function cleanupWorktree(mainGit, wtPath) {
  try {
    await mainGit.raw(['worktree', 'remove', '--force', wtPath]);
  } catch (error) {
    try { fs.rmSync(wtPath, { recursive: true, force: true }); } catch { /* ignore */ }
  }
  try { await mainGit.raw(['worktree', 'prune']); } catch { /* ignore */ }
}

async function runPrecheck({ mainGit, params, task }) {
  const remote = typeof params.remote === 'string' && params.remote.trim() ? params.remote.trim() : 'origin';
  const branchName = typeof params.remoteBranch === 'string' && params.remoteBranch.trim()
    ? params.remoteBranch.trim()
    : (typeof params.targetBranch === 'string' ? params.targetBranch.trim() : '');
  const targetBranch = typeof params.targetBranch === 'string' && params.targetBranch.trim()
    ? params.targetBranch.trim()
    : branchName;
  const commits = Array.isArray(params.commits) ? params.commits.filter((sha) => typeof sha === 'string' && sha.trim()) : [];
  if (!branchName) throw new Error('目标分支不能为空');
  if (commits.length === 0) throw new Error('没有要检查的提交');
  normalizeRef(remote, '远程仓库名');
  normalizeRef(branchName, '目标分支名');
  commits.forEach((sha) => normalizeRef(sha, '提交 sha'));

  const meta = baseMeta(targetBranch, remote);
  const baseRefLabel = `${remote}/${branchName}`;

  // 1. 只更新远程跟踪引用 / FETCH_HEAD，不 checkout、不 reset 本地分支
  try {
    await rawWithProxyFallback(mainGit, ['fetch', remote, branchName], 'frontend-check:fetch');
  } catch (error) {
    throw new Error(`拉取 ${remote}/${branchName} 失败：${error.message || error}`);
  }
  const fetchedSha = (await mainGit.raw(['rev-parse', 'FETCH_HEAD'])).trim();

  const root = worktreeRoot();
  fs.mkdirSync(root, { recursive: true });
  const wtPath = path.join(root, `fe-check-${Date.now()}-${crypto.randomUUID().slice(0, 8)}`);
  let added = false;
  try {
    // 2. 基于目标远程最新提交建 detached 临时工作区（不影响任何本地分支）
    await mainGit.raw(['worktree', 'add', '--detach', wtPath, fetchedSha]);
    added = true;
    const wtGit = simpleGit(wtPath);
    const baseSha = (await wtGit.raw(['rev-parse', 'HEAD'])).trim();

    // 3. 按真实合并相同顺序 cherry-pick 选中的提交
    for (const sha of commits) {
      if (task.cancelled) return cancelledResult({ ...meta, mode: 'precheck', baseRef: baseRefLabel });
      try {
        await wtGit.raw(['cherry-pick', sha]);
      } catch (error) {
        const msg = error.message || String(error);
        if (/empty|nothing to commit|already exists/i.test(msg)) {
          // 与真实遴选一致：空提交跳过
          try { await wtGit.raw(['cherry-pick', '--skip']); } catch { /* ignore */ }
          continue;
        }
        if (/could not apply|CONFLICT|conflict/i.test(msg)) {
          let conflictedFiles = [];
          try {
            const out = await wtGit.raw(['diff', '--name-only', '--diff-filter=U']);
            conflictedFiles = String(out || '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
          } catch { /* ignore */ }
          // 中止模拟中的 cherry-pick，避免残留状态影响临时 worktree 清理
          try { await wtGit.raw(['cherry-pick', '--abort']); } catch { /* ignore */ }
          return conflictResult({ ...meta, baseRefLabel, sha, conflictedFiles });
        }
        try { await wtGit.raw(['cherry-pick', '--abort']); } catch { /* ignore */ }
        throw new Error(`模拟 cherry-pick ${sha.slice(0, 8)} 失败：${msg}`);
      }
    }

    // 4. 检查：目标基线 = baseSha（FETCH_HEAD），合并结果 = 临时 worktree 的 HEAD
    return await evaluateRefPair({
      git: wtGit,
      baseRef: baseSha,
      mergedRef: 'HEAD',
      baseRefLabel,
      targetBranch,
      remote,
      mode: 'precheck',
      task,
    });
  } catch (error) {
    if (!added) {
      // worktree add 失败，避免留下半成品目录
      try { fs.rmSync(wtPath, { recursive: true, force: true }); } catch { /* ignore */ }
    }
    throw error;
  } finally {
    if (added) await cleanupWorktree(mainGit, wtPath);
  }
}

async function runGate({ mainGit, params, task }) {
  const targetBranch = normalizeRef(params.targetBranch, '目标分支');
  const baseRef = normalizeRef(params.baseRef, '目标基线 ref');
  const ref = normalizeRef(params.ref, '待检查的合并结果 ref');
  const remote = params.remote || '';
  const skipped = (reason, sourceProfile = null) => ({
    targetBranch,
    remote,
    mode: 'gate',
    baseRef,
    status: 'skipped',
    reason,
    profile: null,
    ...(sourceProfile ? { sourceProfile: profileSummary(sourceProfile) } : {}),
    findings: [],
    summary: { ...EMPTY_SUMMARY },
    changedFiles: 0,
  });

  // 自动门禁只对真正的「新栈 V5.5 来源 → 旧栈目标」向下合并生效。
  // 来源分支取不到/不是前端/无法确认是新栈时直接跳过（fail-open），
  // 避免把普通的 V5→V5 同栈合并、或其他业务合并按旧栈清单误拦。
  // precheck 模式仅供内部/测试使用，不受这里的来源限制。
  const sourceRefRaw = typeof params.sourceRef === 'string' ? params.sourceRef.trim() : '';
  if (!sourceRefRaw) {
    return skipped('未提供来源分支，无法确认是否来自新栈 V5.5，跳过自动门禁');
  }
  let sourceRef;
  try {
    sourceRef = normalizeRef(sourceRefRaw, '来源分支');
    await verifyCommitRef(mainGit, sourceRef, '来源分支');
  } catch (error) {
    return skipped(`无法解析来源分支 ${sourceRefRaw}（${error.message}），跳过自动门禁`);
  }
  let sourceProfile = null;
  try {
    sourceProfile = await readRefProfile(mainGit, sourceRef);
  } catch (error) {
    return skipped(`读取来源分支 package.json 失败（${error.message}），跳过自动门禁`);
  }
  if (!sourceProfile || !sourceProfile.isFrontend) {
    return skipped('来源分支不是前端项目或缺少 package.json，跳过自动门禁');
  }
  if (!sourceProfile.isNewStack) {
    return skipped('来源分支不是新栈前端（V5.5），跳过自动门禁', sourceProfile);
  }

  await verifyCommitRef(mainGit, baseRef, '目标基线 ref');
  await verifyCommitRef(mainGit, ref, '待检查的合并结果 ref');

  const result = await evaluateRefPair({
    git: mainGit,
    baseRef,
    mergedRef: ref,
    baseRefLabel: baseRef,
    targetBranch,
    remote,
    mode: 'gate',
    task,
  });

  // 目标本身已是新栈（例如目标也是 V5.5 分支）时同样跳过自动门禁
  if (result.profile && result.profile.isFrontend && !result.profile.isLegacyTarget) {
    return {
      ...result,
      status: 'skipped',
      reason: '目标分支已是新栈前端，跳过旧栈兼容自动门禁',
      findings: [],
      summary: { ...EMPTY_SUMMARY },
      sourceProfile: profileSummary(sourceProfile),
    };
  }
  return { ...result, sourceProfile: profileSummary(sourceProfile) };
}

/** 读取某个 ref 根 package.json 的前端档案（用于判断来源是否新栈 V5.5） */
async function readRefProfile(git, ref) {
  const rootFiles = await listRootFiles(git, ref);
  if (!rootFiles.includes('package.json')) return null;
  const text = await gitShowOrNull(git, ref, 'package.json');
  const manifest = parseManifestText(text);
  if (!manifest) return null;
  return analyzeProfile(manifest, rootFiles);
}

module.exports = function registerFrontendCheckHandlers(ipcMain, { getGit, getProjectPath, resolveWorktreeCwd }) {
  ipcMain.handle('frontend-check:run', async (event, params = {}) => {
    const timestamp = formatTimestamp();
    if (!getGit() || !getProjectPath()) {
      return { success: false, error: '未打开项目' };
    }
    const mode = params.mode === 'gate' ? 'gate' : 'precheck';
    const taskId = typeof params.taskId === 'string' && params.taskId.trim()
      ? params.taskId.trim()
      : `fe-${mode}-${Date.now()}`;
    if (activeTasks.has(taskId)) {
      return { success: false, taskId, error: '相同前端兼容检查任务正在执行' };
    }
    const task = { cancelled: false };
    activeTasks.set(taskId, task);
    try {
      console.debug(`[${timestamp}] [frontend-check] 开始: mode=${mode}, taskId=${taskId}, target=${params.targetBranch || ''}`);
      const result = mode === 'gate'
        ? await runGate({ mainGit: getGit(), params, task })
        : await runPrecheck({ mainGit: getGit(), params, task });
      console.debug(`[${timestamp}] [frontend-check] 完成: mode=${mode}, status=${result.status}, target=${result.targetBranch || ''}`);
      return { success: true, taskId, result };
    } catch (error) {
      console.error(`[${timestamp}] [frontend-check] 失败: mode=${mode}, ${error.message || error}`);
      return { success: false, taskId, error: error.message || String(error) };
    } finally {
      activeTasks.delete(taskId);
    }
  });

  ipcMain.handle('frontend-check:cancel', async (event, taskId) => {
    const task = activeTasks.get(taskId);
    if (!task) {
      return { success: false, error: '当前没有正在执行的前端兼容检查' };
    }
    task.cancelled = true;
    return { success: true };
  });

  // 兼容问题手动/AI 修复后：把工作区改动并进当前 HEAD（最后一次 cherry-pick 的提交），
  // 之后重新检查的 HEAD 才包含修复内容，后续 push / pushRef 也才会带上修复。
  // 仅允许主仓库或已登记的临时工作区；工作区已由合并流程提前 stash，不存在无关未提交改动。
  ipcMain.handle('frontend-check:commit-fixes', async (event, params = {}) => {
    const timestamp = formatTimestamp();
    if (!getGit() || !getProjectPath()) {
      return { success: false, error: '未打开项目' };
    }
    try {
      const requestedCwd = typeof params.cwd === 'string' && params.cwd.trim() ? params.cwd.trim() : '';
      let workDir = getProjectPath();
      if (requestedCwd) {
        if (typeof resolveWorktreeCwd !== 'function') {
          throw new Error('无法解析临时工作区路径');
        }
        workDir = resolveWorktreeCwd(requestedCwd);
      }
      const git = simpleGit(workDir);
      const beforeSha = (await git.raw(['rev-parse', 'HEAD'])).trim();
      const statusOut = await git.raw(['status', '--porcelain']);
      if (!String(statusOut || '').trim()) {
        return { success: true, changed: false, sha: beforeSha, files: [] };
      }
      await git.raw(['add', '-A']);
      const stagedOut = await git.raw(['diff', '--cached', '--name-only']);
      const files = String(stagedOut || '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
      if (files.length === 0) {
        return { success: true, changed: false, sha: beforeSha, files: [] };
      }
      await git.raw(['commit', '--amend', '--no-edit']);
      const sha = (await git.raw(['rev-parse', 'HEAD'])).trim();
      console.debug(`[${timestamp}] [frontend-check:commit-fixes] 已将 ${files.length} 个兼容修复文件并入 HEAD ${sha.slice(0, 8)}`);
      return { success: true, changed: true, sha, files };
    } catch (error) {
      console.error(`[${timestamp}] [frontend-check:commit-fixes] 失败: ${error.message || error}`);
      return { success: false, error: error.message || String(error) };
    }
  });
};

// 供单测导出（不参与 IPC 注册）
module.exports._internals = {
  parseManifestText,
  normalizeRef,
  shouldReadChangedFile,
  listChangedFiles,
  evaluateRefPair,
};
