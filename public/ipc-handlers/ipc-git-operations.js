/**
 * Git 操作相关 IPC handlers
 */
const { formatTimestamp } = require('./utils');

/**
 * 读取本地分支配置的 upstream（远程仓库名 + 远程分支名）。
 * 未配置 upstream（或分支不存在）时返回 null。
 */
async function getBranchUpstream(git, branch) {
  // %(upstream:remoteref) 是远程分支的完整引用（如 refs/heads/develop），
  // 取它而不是 upstream:short，避免本地分支名带前缀时解析歧义
  const output = await git.raw([
    'for-each-ref',
    '--format=%(upstream:remotename)%00%(upstream:remoteref)',
    `refs/heads/${branch}`
  ]);
  const line = output.split('\n').map((s) => s.trim()).filter(Boolean)[0];
  if (!line) return null;
  const [remote, remoteRef] = line.split('\0');
  if (!remote || !remoteRef) return null;
  return { remote, remoteBranch: remoteRef.replace(/^refs\/heads\//, '') };
}

/**
 * 解析目标分支要推送到的远程仓库与远程分支名。
 * 只依据本地分支的 upstream 配置：多个远程仓库可能存在同名分支（如都有 develop），
 * 且本地分支名与远程分支名未必一致（拉取后本地常带前缀），按分支名探测远程会对不上。
 * 未配置 upstream 时返回 no-upstream，由界面让用户从当前项目的远程仓库中手动选择。
 * @param {{remote: string, remoteBranch?: string}} [override] 用户手动指定的推送目标
 */
async function resolveBranchRemote(git, branch, override) {
  const remoteNames = (await git.getRemotes()).map((r) => r.name);
  if (remoteNames.length === 0) {
    return { ok: false, code: 'no-remote', remotes: [], error: '当前项目未配置任何远程仓库，无法确定推送目标' };
  }

  // 用户在界面上手动指定的远程仓库优先
  if (override && override.remote) {
    if (!remoteNames.includes(override.remote)) {
      return {
        ok: false,
        code: 'unknown-remote',
        remotes: remoteNames,
        error: `远程仓库 ${override.remote} 不存在于当前项目`
      };
    }
    return {
      ok: true,
      remote: override.remote,
      remoteBranch: override.remoteBranch || branch,
      source: 'manual',
      remotes: remoteNames
    };
  }

  let upstream = null;
  try {
    upstream = await getBranchUpstream(git, branch);
  } catch (e) {
    console.debug(`[resolveBranchRemote] 读取分支 ${branch} 的 upstream 失败: ${e.message}`);
  }

  if (!upstream || !remoteNames.includes(upstream.remote)) {
    return {
      ok: false,
      code: 'no-upstream',
      remotes: remoteNames,
      error: `分支 ${branch} 未配置 upstream，无法自动识别所属远程仓库`
    };
  }

  return {
    ok: true,
    remote: upstream.remote,
    remoteBranch: upstream.remoteBranch,
    source: 'upstream',
    remotes: remoteNames
  };
}

/**
 * 解析「指定分支（custom）」模式下目标分支的推送目标（远程仓库 + 远程分支名）。
 *
 * 识别顺序（越靠前越可靠）：
 *   1. 输入本身是远程跟踪引用（remotes/<remote>/<branch>）：用户已明确指定，直接采用；
 *   2. 本地分支的 upstream 配置（Fork 等工具拉取分支时由 Git 自动写入，
 *      分支名与远程不一致时也能正确识别，因为 merge 里存的是完整 ref）；
 *   3. 各远程仓库的跟踪引用中唯一存在同名分支的 remote；
 *   4. 多个 remote 都有同名分支 → ambiguous，由界面让用户选一次；
 *   5. 仍无法确定 → none，由调用方回退 origin。
 *
 * 不发起任何网络请求，全部基于本地已有引用（假定远程分支存在，存在性由后续 fetch 校验）。
 */
async function resolvePushTarget(git, branch) {
  const remoteNames = (await git.getRemotes()).map((r) => r.name);
  if (remoteNames.length === 0) {
    return {
      ok: false,
      source: 'no-remote',
      candidates: [],
      error: '当前项目未配置任何远程仓库，无法确定推送目标'
    };
  }

  // 1. 显式的远程跟踪引用形式：remotes/<remote>/<branch>
  const explicit = branch.match(/^remotes\/([^/]+)\/(.+)$/);
  if (explicit && remoteNames.includes(explicit[1])) {
    return {
      ok: true,
      source: 'explicit',
      remote: explicit[1],
      remoteBranch: explicit[2],
      candidates: []
    };
  }

  // 2. 本地分支的 upstream 配置
  let upstream = null;
  try {
    upstream = await getBranchUpstream(git, branch);
  } catch (e) {
    console.debug(`[resolvePushTarget] 读取分支 ${branch} 的 upstream 失败: ${e.message}`);
  }
  if (upstream && remoteNames.includes(upstream.remote)) {
    return {
      ok: true,
      source: 'upstream',
      remote: upstream.remote,
      remoteBranch: upstream.remoteBranch,
      candidates: []
    };
  }

  // 3. 在各远程仓库的跟踪引用里查找同名分支
  let refs = '';
  try {
    refs = await git.raw(['for-each-ref', '--format=%(refname)', 'refs/remotes/']);
  } catch (e) {
    console.debug(`[resolvePushTarget] 读取 refs/remotes 失败: ${e.message}`);
  }

  const candidates = [];
  for (const line of refs.split('\n').map((s) => s.trim()).filter(Boolean)) {
    if (!line.startsWith('refs/remotes/')) continue;
    const rest = line.slice('refs/remotes/'.length);
    const slash = rest.indexOf('/');
    if (slash <= 0) continue;
    const remote = rest.slice(0, slash);
    const remoteBranch = rest.slice(slash + 1);
    // refs/remotes/<remote>/HEAD 是符号引用，不是真实分支，跳过
    if (remoteBranch === 'HEAD') continue;
    if (remoteBranch === branch && remoteNames.includes(remote) && !candidates.includes(remote)) {
      candidates.push(remote);
    }
  }

  if (candidates.length === 1) {
    return {
      ok: true,
      source: 'remote-ref',
      remote: candidates[0],
      remoteBranch: branch,
      candidates
    };
  }
  if (candidates.length > 1) {
    return {
      ok: false,
      source: 'ambiguous',
      candidates,
      error: `多个远程仓库都存在分支 ${branch}，请选择要推送到的远程仓库`
    };
  }
  return {
    ok: false,
    source: 'none',
    candidates: [],
    error: `无法确定分支 ${branch} 所属的远程仓库`
  };
}

// 提交日志格式：正文（%b）没有任何使用方，不再读取，减少 git 输出与 IPC 载荷
const COMMIT_FORMAT = '%H%n%an%n%ae%n%ad%n%s%n---END---';

/** 解析 readCommits 使用的 git log 输出 */
function parseCommitLog(raw) {
  return String(raw || '')
    .trim()
    .split('---END---\n')
    .filter((chunk) => chunk.trim())
    .map((chunk) => {
      const parts = chunk.split('\n');
      return {
        hash: parts[0],
        author_name: parts[1],
        author_email: parts[2] || '',
        date: parts[3],
        message: parts[4],
      };
    })
    .filter((commit) => commit.hash && commit.message);
}

/**
 * 读取某个分支的提交记录。
 * 不再先调用 branchLocal 判断分支类型（那会多启动一个 git 进程）；
 * 本地不存在该分支时 git log 会失败，此时再回退到 origin/<branch>。
 */
async function readCommits(git, branch, limit = 50, skip = 0) {
  const args = ['log', '-n', String(limit), '--no-merges', `--format=${COMMIT_FORMAT}`];
  if (skip > 0) args.push('--skip', String(skip));
  args.push(branch);

  try {
    return parseCommitLog(await git.raw(args));
  } catch (error) {
    if (!branch.startsWith('origin/') && !branch.startsWith('refs/')) {
      try {
        return parseCommitLog(await git.raw([...args.slice(0, -1), `origin/${branch}`]));
      } catch {
        // 远程也没有该分支，抛出原始错误
      }
    }
    throw error;
  }
}

/** 分支列表（本地 + 远程，origin 前缀已归一化）与当前分支（来自同一次 git branch -a） */
async function readBranches(git) {
  const summary = await git.branch(['-a']);
  const branches = summary.all
    .map((branch) => branch.replace('remotes/origin/', ''))
    .filter((branch, index, all) => all.indexOf(branch) === index);
  return { branches, current: summary.current || '' };
}

/**
 * 当前分支名。
 * 之前用 git status（会扫描整个工作区，大仓库里很慢），这里改用 rev-parse，
 * 分离 HEAD 或空仓库时回退到 symbolic-ref，两者都拿不到时返回空串。
 */
async function readCurrentBranch(git) {
  try {
    const name = (await git.raw(['rev-parse', '--abbrev-ref', 'HEAD'])).trim();
    if (name && name !== 'HEAD') return name;
    if (name === 'HEAD') return '';
  } catch {
    // 空仓库等场景：继续尝试 symbolic-ref
  }
  try {
    return (await git.raw(['symbolic-ref', '--short', 'HEAD'])).trim();
  } catch {
    return '';
  }
}

/** 读取 git 用户配置：一次 git config 取回 name + email（原先要启动两次进程） */
async function readUserConfig(git) {
  try {
    const raw = await git.raw(['config', '--get-regexp', '^user\\.(name|email)$']);
    const name = /^user\.name\s+(.*)$/m.exec(raw)?.[1] || '';
    const email = /^user\.email\s+(.*)$/m.exec(raw)?.[1] || '';
    return { name: name.trim(), email: email.trim() };
  } catch {
    // 未配置 user.name / user.email 时 git config 返回非 0
    return { name: '', email: '' };
  }
}

/**
 * 解析当前分支对应的远程跟踪引用：优先 upstream，其次任意 remote 下的同名分支。
 * 返回 { branch, remoteRef, remote, remoteBranch }，没有远程对应时各字段为空串。
 */
async function resolveBranchRemote(git) {
  const branch = await readCurrentBranch(git);
  if (!branch) return { branch: '', remoteRef: '', remote: '', remoteBranch: '' };

  let remoteRef = '';
  try {
    remoteRef = (await git.raw(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'])).trim();
  } catch {
    remoteRef = '';
  }
  if (!remoteRef) {
    try {
      const out = (await git.raw(['for-each-ref', '--format=%(refname:short)', `refs/remotes/*/${branch}`])).trim();
      remoteRef = out.split('\n').map((line) => line.trim()).filter(Boolean)[0] || '';
    } catch {
      remoteRef = '';
    }
  }
  if (!remoteRef) return { branch, remoteRef: '', remote: '', remoteBranch: '' };

  const slash = remoteRef.indexOf('/');
  if (slash <= 0) return { branch, remoteRef, remote: 'origin', remoteBranch: remoteRef };
  return {
    branch,
    remoteRef,
    remote: remoteRef.slice(0, slash),
    remoteBranch: remoteRef.slice(slash + 1),
  };
}

module.exports = function registerGitHandlers(ipcMain, { getGit, getProjectPath, getGitAt, getSettings }) {
  // cwd 为空时走主仓库实例；传入临时工作区路径时走该工作区的独立实例。
  // 只对并行遴选需要的 handler 开放 cwd，其余仍固定操作主仓库。
  const gitAt = (cwd) => (cwd && getGitAt ? getGitAt(cwd) : getGit());
  ipcMain.handle('git-get-branches', async () => {
    const timestamp = formatTimestamp();
    console.debug(`[${timestamp}] [git-get-branches] 开始获取分支列表`);

    if (!getGit()) {
      console.error(`[${timestamp}] [git-get-branches] 错误: 未打开项目`);
      throw new Error('未打开项目');
    }

    try {
      const { branches } = await readBranches(getGit());
      console.debug(`[${timestamp}] [git-get-branches] 获取到 ${branches.length} 个分支`);
      return branches;
    } catch (error) {
      console.error(`[${timestamp}] [git-get-branches] 错误: ${error.message}`);
      throw error;
    }
  });

  ipcMain.handle('git-get-current-branch', async () => {
    const timestamp = formatTimestamp();
    console.debug(`[${timestamp}] [git-get-current-branch] 开始获取当前分支`);

    if (!getGit()) {
      console.error(`[${timestamp}] [git-get-current-branch] 错误: 未打开项目`);
      throw new Error('未打开项目');
    }

    try {
      const branch = await readCurrentBranch(getGit());
      console.debug(`[${timestamp}] [git-get-current-branch] 当前分支: ${branch}`);
      return branch;
    } catch (error) {
      console.error(`[${timestamp}] [git-get-current-branch] 错误: ${error.message}`);
      throw error;
    }
  });

  ipcMain.handle('git-get-user-config', async () => {
    const timestamp = formatTimestamp();
    console.debug(`[${timestamp}] [git-get-user-config] 开始获取Git用户配置`);

    if (!getGit()) {
      console.error(`[${timestamp}] [git-get-user-config] 错误: 未打开项目`);
      throw new Error('未打开项目');
    }

    try {
      const user = await readUserConfig(getGit());
      console.debug(`[${timestamp}] [git-get-user-config] 用户名: ${user.name}, 邮箱: ${user.email}`);
      return user;
    } catch (error) {
      console.error(`[${timestamp}] [git-get-user-config] 错误: ${error.message}`);
      return { name: '', email: '' };
    }
  });

  /**
   * 首屏聚合接口：一次 IPC 返回项目工作区首屏需要的全部数据。
   *
   * 主进程内部并发执行相互独立的 git 命令（分支 / 用户配置 / 当前分支），
   * 再读取提交列表，替代渲染进程原先 4~5 次串行 IPC 请求。
   * options.includeBranches=false 时不取分支列表（首屏用不到，按需懒加载）。
   * options.branch 指定要读取提交的分支：用户手动切换过查看分支时传入，
   * 保证刷新后仍停留在该分支（仓库真实当前分支始终通过 currentBranch 返回）。
   */
  ipcMain.handle('git-bootstrap', async (event, options = {}) => {
    const timestamp = formatTimestamp();
    const includeBranches = Boolean(options?.includeBranches);
    const requestedBranch = typeof options?.branch === 'string' ? options.branch.trim() : '';
    console.debug(
      `[${timestamp}] [git-bootstrap] 开始加载数据, includeBranches=${includeBranches}, branch=${requestedBranch || '(当前分支)'}`
    );

    if (!getGit()) {
      console.error(`[${timestamp}] [git-bootstrap] 错误: 未打开项目`);
      throw new Error('未打开项目');
    }

    try {
      const git = getGit();
      const startedAt = Date.now();

      // 第一批：互不依赖的分支 / 配置 / 当前分支并发执行
      const [branchInfo, user, currentBranch] = await Promise.all([
        includeBranches ? readBranches(git) : Promise.resolve(null),
        readUserConfig(git),
        includeBranches ? Promise.resolve('') : readCurrentBranch(git),
      ]);

      const branch = (branchInfo && branchInfo.current) || currentBranch || '';
      // 提交读取使用的分支：优先用户正在查看的分支
      const commitsBranch = requestedBranch || branch;

      // 第二批：提交列表依赖分支
      let commits = [];
      let commitsError = '';
      if (commitsBranch) {
        try {
          commits = await readCommits(git, commitsBranch, 50, 0);
        } catch (error) {
          commitsError = error.message;
          console.error(`[${timestamp}] [git-bootstrap] 读取提交失败: ${error.message}`);
        }
      }

      console.debug(
        `[${timestamp}] [git-bootstrap] 完成，用时 ${Date.now() - startedAt}ms，分支=${commitsBranch || '-'}，提交 ${commits.length} 条`
      );

      return {
        success: true,
        settings: typeof getSettings === 'function' ? getSettings() : {},
        currentBranch: branch,
        commitsBranch,
        branches: branchInfo ? branchInfo.branches : null,
        user,
        commits,
        commitsError,
      };
    } catch (error) {
      console.error(`[${timestamp}] [git-bootstrap] 失败: ${error.message}`);
      throw error;
    }
  });

  ipcMain.handle('git-get-commits', async (event, branch, limit = 50, skip = 0) => {
    const timestamp = formatTimestamp();
    console.debug(`[${timestamp}] [git-get-commits] 开始获取提交记录`);
    console.debug(`[${timestamp}] [git-get-commits] 参数: branch="${branch}", limit=${limit}, skip=${skip}`);

    if (!getGit()) {
      const error = new Error('未打开项目');
      console.error(`[${timestamp}] [git-get-commits] 错误: ${error.message}`);
      throw error;
    }

    if (!branch) {
      const error = new Error('分支名称不能为空');
      console.error(`[${timestamp}] [git-get-commits] 错误: ${error.message}`);
      throw error;
    }

    try {
      const commits = await readCommits(getGit(), branch, limit, skip);
      console.debug(`[${timestamp}] [git-get-commits] 获取到 ${commits.length} 条提交记录`);
      return commits;
    } catch (error) {
      console.error(`[${timestamp}] [git-get-commits] 执行失败: ${error.message}`);
      throw error;
    }
  });

  ipcMain.handle('git-get-all-commits', async (event, branch) => {
    const timestamp = formatTimestamp();
    console.debug(`[${timestamp}] [git-get-all-commits] 开始获取全部提交记录`);
    console.debug(`[${timestamp}] [git-get-all-commits] 参数: branch="${branch}"`);

    if (!getGit()) {
      const error = new Error('未打开项目');
      console.error(`[${timestamp}] [git-get-all-commits] 错误: ${error.message}`);
      throw error;
    }

    if (!branch) {
      const error = new Error('分支名称不能为空');
      console.error(`[${timestamp}] [git-get-all-commits] 错误: ${error.message}`);
      throw error;
    }

    try {
      // 搜索用全量提交：只取 subject，不再拉取 commit body
      const commits = await readCommits(getGit(), branch, 10000, 0);
      console.debug(`[${timestamp}] [git-get-all-commits] 获取到 ${commits.length} 条提交记录`);
      return commits;
    } catch (error) {
      console.error(`[${timestamp}] [git-get-all-commits] 执行失败: ${error.message}`);
      throw error;
    }
  });

  ipcMain.handle('git-fetch', async () => {
    if (!getGit()) throw new Error('未打开项目');
    await getGit().fetch();
    return { success: true };
  });

  /**
   * 合并提交（压缩）：把选中的连续若干条提交压缩成一条本地提交。
   *
   * params: { branch, shas: [最新 → 最早], title, description }
   * - 仅允许压缩「当前已 checkout 分支」末端的一段连续提交（最新提交必须是 HEAD）；
   * - 使用 reset --soft + commit 实现，不 rebase；成功后当前分支历史被改写；
   * - 只改写本地历史，不自动推送；
   * - 出现异常时回滚 HEAD（reset --soft 回原 HEAD），不破坏工作区。
   */
  ipcMain.handle('git-squash-commits', async (event, params) => {
    const timestamp = formatTimestamp();
    const { branch, shas, title, description } = params || {};
    console.debug(`[${timestamp}] [git-squash-commits] 开始合并提交: branch=${branch}, 数量=${Array.isArray(shas) ? shas.length : 0}`);

    if (!getGit()) {
      throw new Error('未打开项目');
    }
    if (!Array.isArray(shas) || shas.length < 2) {
      return { success: false, error: '至少需要选择两条提交才能合并' };
    }
    if (!title || !String(title).trim()) {
      return { success: false, error: '提交信息不能为空' };
    }

    const git = getGit();
    let originalHead = '';

    try {
      // 1. 必须在目标分支上操作（历史改写只对已 checkout 的分支生效）
      const currentBranch = await readCurrentBranch(git);
      if (!branch || branch !== currentBranch) {
        return {
          success: false,
          error: `当前分支不是 ${branch || '(未知)'}，请先切换到该分支再合并提交`,
        };
      }

      // 2. 最新选中的提交必须是 HEAD（只支持压缩分支末端的一段连续提交）
      originalHead = (await git.raw(['rev-parse', 'HEAD'])).trim();
      if (originalHead !== shas[0]) {
        return {
          success: false,
          error: '合并提交需要包含当前分支最新的提交（列表最上方），请重新选择',
        };
      }

      // 3. 校验连续性：每条提交的父提交必须是下一条选中提交
      for (let i = 0; i < shas.length - 1; i += 1) {
        const parent = (await git.raw(['rev-parse', `${shas[i]}^`])).trim();
        if (parent !== shas[i + 1]) {
          return {
            success: false,
            error: '选中的提交不连续，请选择一段连续的提交后再合并',
          };
        }
      }

      // 4. 暂存区必须干净：reset --soft 后已暂存的改动会混进压缩提交
      const staged = (await git.raw(['diff', '--cached', '--name-only'])).trim();
      if (staged) {
        return {
          success: false,
          error: '存在已暂存的改动，请先提交或取消暂存后再合并提交',
        };
      }

      // 5. 压缩：HEAD 回退到最早提交的父提交（工作区不变），再提交为一条
      const earliest = shas[shas.length - 1];
      const base = (await git.raw(['rev-parse', `${earliest}^`])).trim();
      await git.raw(['reset', '--soft', base]);

      const commitArgs = ['commit', '-m', String(title).trim()];
      if (description && String(description).trim()) {
        commitArgs.push('-m', String(description).trim());
      }
      await git.raw(commitArgs);

      const newHead = (await git.raw(['rev-parse', 'HEAD'])).trim();
      console.debug(`[${timestamp}] [git-squash-commits] 成功: ${shas.length} 条 -> ${newHead.substring(0, 8)}`);
      return { success: true, newHead };
    } catch (error) {
      console.error(`[${timestamp}] [git-squash-commits] 失败: ${error.message}`);
      // 回滚 HEAD：reset --soft 已把 HEAD 移到基点，这里恢复回原 HEAD，
      // 索引与工作区内容保持不变，用户不会有任何改动丢失
      if (originalHead) {
        try {
          await git.raw(['reset', '--soft', originalHead]);
          console.debug(`[${timestamp}] [git-squash-commits] 已回滚到 ${originalHead.substring(0, 8)}`);
        } catch (rollbackError) {
          console.error(`[${timestamp}] [git-squash-commits] 回滚失败: ${rollbackError.message}`);
        }
      }
      return { success: false, error: error.message };
    }
  });

  /**
   * 查询当前分支是否已提交到远程仓库（合并提交的前置检测）。
   * params.shas 可选：传入后按「最早的一条选中提交」判断是否已经在远程，
   * 因为压缩改写的是这段提交，只要它们已在远程就需要强制推送。
   */
  ipcMain.handle('git-get-branch-push-status', async (event, params = {}) => {
    if (!getGit()) throw new Error('未打开项目');
    const git = getGit();
    const { branch, remoteRef, remote, remoteBranch } = await resolveBranchRemote(git);
    if (!branch) {
      return { success: true, branch: '', remoteRef: '', remote: '', remoteBranch: '', pushed: false, ahead: 0, behind: 0 };
    }

    const shas = Array.isArray(params?.shas) ? params.shas.filter(Boolean) : [];
    const target = shas.length > 0 ? shas[shas.length - 1] : 'HEAD';

    let pushed = false;
    let ahead = 0;
    let behind = 0;
    if (remoteRef) {
      // 注意：不要用 merge-base --is-ancestor 判断——simple-git 对退出码 1 也会 resolve，
      // 改用 `git branch -r --contains <sha>`：包含该提交的远程分支列表里是否含目标远程分支
      try {
        const summary = await git.branch(['-r', '--contains', target]);
        const refs = (summary.all || []).map((ref) => String(ref).replace(/^remotes\//, ''));
        pushed = refs.includes(remoteRef);
      } catch {
        pushed = false;
      }
      try {
        const counts = (await git.raw(['rev-list', '--left-right', '--count', `HEAD...${remoteRef}`]))
          .trim()
          .split(/\s+/);
        ahead = Number(counts[0]) || 0;
        behind = Number(counts[1]) || 0;
      } catch {
        // 忽略：仅用于展示
      }
    }

    return { success: true, branch, remoteRef, remote, remoteBranch, pushed, ahead, behind };
  });

  /**
   * 强制推送当前分支到远程（合并提交成功后询问用户是否执行）。
   * 只允许推送当前分支；使用 --force-with-lease，远程在此期间被别人更新时会拒绝。
   */
  ipcMain.handle('git-force-push-branch', async (event, params = {}) => {
    const timestamp = formatTimestamp();
    if (!getGit()) throw new Error('未打开项目');

    const git = getGit();
    const expectedBranch = typeof params?.branch === 'string' ? params.branch : '';
    const { branch, remote, remoteBranch, remoteRef } = await resolveBranchRemote(git);

    if (!branch) return { success: false, error: '当前没有可推送的分支（可能处于分离 HEAD 状态）' };
    if (expectedBranch && expectedBranch !== branch) {
      return { success: false, error: `当前分支不是 ${expectedBranch}，请先切换到该分支后再推送` };
    }
    if (!remote || !remoteBranch) {
      return { success: false, error: '未找到该分支对应的远程分支，无法强制推送' };
    }

    try {
      await git.raw(['push', '--force-with-lease', remote, `HEAD:${remoteBranch}`]);
      console.debug(`[${timestamp}] [git-force-push-branch] 强制推送成功: ${remote}/${remoteBranch}`);
      return { success: true, remote, remoteBranch, remoteRef };
    } catch (error) {
      console.error(`[${timestamp}] [git-force-push-branch] 失败: ${error.message}`);
      return {
        success: false,
        error: error.message,
        remote,
        remoteBranch,
        remoteRef,
      };
    }
  });

  ipcMain.handle('git-pull', async (event, branch) => {
    if (!getGit()) throw new Error('未打开项目');

    // 拉取前检查远程分支是否存在，避免 simple-git 抛出
    // "couldn't find remote ref <branch>" 这类晦涩错误
    let remoteExists = true;
    try {
      const remote = await getGit().raw(['ls-remote', '--heads', 'origin', branch]);
      if (!remote || !remote.trim()) {
        remoteExists = false;
      }
    } catch (e) {
      // ls-remote 本身失败（如网络问题）不阻断检查，继续交由后续 pull 报真实错误
      console.debug(`[git-pull] ls-remote 检查失败，继续尝试 pull: ${e && e.message}`);
    }
    if (!remoteExists) {
      throw new Error(`远程分支不存在: origin/${branch}，请先推送该分支或确认分支名`);
    }

    const git = getGit();
    try {
      await git.pull('origin', branch);
      return { status: 'success' };
    } catch (error) {
      const msg = error.message || '';
      // 检测合并冲突：以工作区是否存在未解决冲突文件为准（与错误信息字符串解耦）
      try {
        const diffOutput = await git.raw(['diff', '--name-only', '--diff-filter=U']);
        const conflictedFiles = diffOutput.trim().split('\n').filter(Boolean);
        if (conflictedFiles.length > 0) {
          console.debug(`[git-pull] 检测到合并冲突，冲突文件:`, conflictedFiles);
          return { status: 'conflict', conflictedFiles };
        }
      } catch (e) {
        console.error(`[git-pull] 获取冲突文件列表失败:`, e.message);
      }
      console.error(`[git-pull] 拉取失败: ${msg}`);
      return { status: 'error', error: msg };
    }
  });

  // 解析自定义分支的推送目标（远程仓库 + 远程分支名），供 custom 模式使用
  ipcMain.handle('git-resolve-push-target', async (event, branch) => {
    if (!getGit()) throw new Error('未打开项目');
    const resolved = await resolvePushTarget(getGit(), branch);
    console.debug(`[git-resolve-push-target] ${branch} → source=${resolved.source}` +
      (resolved.ok ? ` ${resolved.remote}/${resolved.remoteBranch}` : ` ${resolved.error}`));
    return resolved;
  });

  // 强制使用目标分支所属远程仓库覆盖本地分支：
  // fetch <remote> <remoteBranch> + reset --hard <remote>/<remoteBranch>
  // 目标分支的远程仓库按本地分支的 upstream 解析（不一定是 origin），让本地分支内容
  // 与后续推送的目标仓库保持一致；调用方也可显式指定 remote/remoteBranch（用户手动选择）。
  // 用于 cherry-pick 推送 / 合并到已有远程分支 / 冲突检测 前同步目标分支，
  // 使本地分支严格等于远程最新，丢弃本地已提交但未推送的 commit。
  ipcMain.handle('git-force-sync-branch', async (event, branch, options) => {
    if (!getGit()) throw new Error('未打开项目');

    const git = getGit();

    // 解析目标分支要推送到的远程仓库与远程分支名
    const resolved = await resolveBranchRemote(git, branch, options);
    if (!resolved.ok) {
      console.debug(`[git-force-sync-branch] 无法确定分支 ${branch} 的推送目标(${resolved.code}): ${resolved.error}`);
      // 保持「目标不可用时尽量不阻断本地流程」的既有行为：仅尝试切换本地分支，不做 fetch 和 reset --hard。
      // 调用方按 success=false 决定是否跳过该分支（遴选推送会弹窗让用户指定或跳过）
      try {
        await git.checkout(branch);
      } catch (e) {
        console.debug(`[git-force-sync-branch] 本地分支也不存在: ${branch}，跳过切换`);
      }
      return {
        success: false,
        code: resolved.code,
        remoteExists: false,
        remotes: resolved.remotes,
        remoteBranch: branch,
        error: resolved.error
      };
    }
    const remoteName = resolved.remote;
    const remoteBranch = resolved.remoteBranch;

    // 拉取远程分支引用
    try {
      await git.raw(['fetch', remoteName, remoteBranch]);
    } catch (e) {
      console.error(`[git-force-sync-branch] 从 ${remoteName} 拉取分支 ${remoteBranch} 失败: ${e.message}`);
      return {
        success: false,
        code: 'fetch-failed',
        remote: remoteName,
        remoteBranch,
        remoteExists: true,
        // 带回远程仓库列表，便于调用方让用户重新指定推送目标
        remotes: resolved.remotes,
        error: `从 ${remoteName} 拉取分支 ${remoteBranch} 失败: ${e.message}`
      };
    }

    // 切换到本地分支；若本地不存在则基于 <remote>/<remoteBranch> 创建跟踪分支
    try {
      await git.checkout(branch);
    } catch (e) {
      await git.checkoutBranch(branch, `${remoteName}/${remoteBranch}`);
    }

    // 强制用远程分支覆盖本地分支
    await git.raw(['reset', '--hard', `${remoteName}/${remoteBranch}`]);
    console.debug(`[git-force-sync-branch] 已使用 ${remoteName}/${remoteBranch} 覆盖本地分支 ${branch}（来源: ${resolved.source}）`);
    return { success: true, remoteExists: true, remote: remoteName, remoteBranch, remoteSource: resolved.source };
  });

  ipcMain.handle('git-checkout', async (event, branch) => {
    if (!getGit()) throw new Error('未打开项目');
    await getGit().checkout(branch);
    return { success: true };
  });

  // 批量 cherry-pick：用于冲突检测，逐个应用提交并汇总成功/跳过/冲突结果
  ipcMain.handle('git-cherry-pick', async (event, commitShas) => {
    if (!getGit()) throw new Error('未打开项目');

    const git = getGit();

    // 首先尝试清理任何正在进行的 cherry-pick 状态
    try {
      await git.raw(['cherry-pick', '--abort']);
    } catch {
      // 忽略错误，可能是没有正在进行的 cherry-pick
    }

    const results = { success: [], skipped: [], errors: [] };

    for (const sha of commitShas) {
      console.debug(`[git-cherry-pick] 开始 cherry-pick 提交: ${sha}`);
      try {
        await git.raw(['cherry-pick', sha]);
        results.success.push(sha);
        console.debug(`[git-cherry-pick] 成功 cherry-pick 提交: ${sha}`);
      } catch (error) {
        console.debug(`[git-cherry-pick] cherry-pick 提交 ${sha} 失败: ${error.message}`);

        // 检查是否是提交已存在的错误
        if (error.message.includes('empty') ||
            error.message.includes('nothing to commit') ||
            error.message.includes('already exists')) {
          console.debug(`[git-cherry-pick] 提交 ${sha} 已存在，尝试跳过`);
          try {
            await git.raw(['cherry-pick', '--skip']);
            results.skipped.push(sha);
            console.debug(`[git-cherry-pick] 已跳过提交: ${sha}`);
          } catch (skipError) {
            console.debug(`[git-cherry-pick] 跳过失败，尝试中止: ${skipError.message}`);
            try {
              await git.raw(['cherry-pick', '--abort']);
            } catch (abortError) {
              console.debug(`[git-cherry-pick] 中止失败: ${abortError.message}`);
            }
            results.skipped.push(sha);
          }
        } else {
          console.error(`[git-cherry-pick] 非预期错误，尝试中止: ${error.message}`);
          try {
            await git.raw(['cherry-pick', '--abort']);
          } catch (abortError) {
            console.debug(`[git-cherry-pick] 中止失败: ${abortError.message}`);
          }
          results.errors.push({ sha, error: error.message });
        }
      }
    }

    console.debug(`[git-cherry-pick] 完成。结果:`, results);
    return results;
  });

  // 推送分支到指定远程仓库；未指定时回退 origin。
  // 调用方（如遴选推送）会传入目标分支所属的 remote 与远程分支名，避免无脑推 origin；
  // 本地分支名与远程分支名不一致时使用 <本地分支>:<远程分支> 的 refspec 形式推送。
  ipcMain.handle('git-push', async (event, branch, remote, remoteBranch) => {
    if (!getGit()) throw new Error('未打开项目');

    const remoteName = remote || 'origin';
    const targetBranch = remoteBranch || branch;
    const refspec = targetBranch === branch ? branch : `${branch}:${targetBranch}`;

    const maxRetries = 2;
    let lastError = null;
    
    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      try {
        console.debug(`[git-push] 第 ${attempt} 次尝试推送分支 ${branch} 到 ${remoteName}/${targetBranch}`);
        
        // 使用 push 的数组参数形式，添加 --porcelain 获取标准化输出
        await getGit().push([remoteName, refspec, '--porcelain']);
        
        console.debug(`[git-push] 推送成功: ${remoteName}/${targetBranch}`);
        return { success: true, remote: remoteName, remoteBranch: targetBranch };
        
      } catch (error) {
        lastError = error;
        console.error(`[git-push] 第 ${attempt} 次推送失败: ${error.message}`);
        
        // 检查是否是认证相关错误
        const isAuthError = 
          error.message.includes('403') || 
          error.message.includes('401') ||
          error.message.includes('Authentication failed') ||
          error.message.includes('could not read Username') ||
          error.message.includes('could not read Password') ||
          error.message.includes('Invalid username or password');
        
        if (isAuthError) {
          console.debug('[git-push] 检测到认证失败');
          
          // 如果不是最后一次尝试，等待后重试
          if (attempt < maxRetries) {
            console.debug(`[git-push] 等待 1 秒后重试...`);
            await new Promise(resolve => setTimeout(resolve, 1000));
            continue;
          }
          
          // 所有重试失败，抛出详细的用户友好错误
          throw new Error(
            `推送失败：Git 认证错误\n\n` +
            `错误详情：${error.message}\n\n` +
            `可能原因：\n` +
            `• HTTPS 凭证已过期或无效\n` +
            `• Windows 凭证管理器中的凭证状态异常\n` +
            `• Git Credential Manager 进程被锁定\n\n` +
            `建议操作：\n` +
            `1. 在命令行中手动执行一次 "git push ${remoteName} ${refspec}" 完成认证\n` +
            `2. 或打开"控制面板 → 凭据管理器 → Windows 凭据"，删除相关的 Git 凭证\n` +
            `3. 或考虑改用 SSH 方式（git@host:path）替代 HTTPS 认证\n` +
            `4. 如果问题持续，尝试重启计算机清除锁定的进程句柄`
          );
        }
        
        // 非认证错误（如 non-fast-forward、网络错误等）
        if (attempt === maxRetries) {
          throw new Error(
            `推送失败: ${error.message}\n\n` +
            `请检查：\n` +
            `• 是否需要先拉取远程更新（git pull）\n` +
            `• 是否存在冲突需要手动解决\n` +
            `• 网络连接是否正常`
          );
        }
        
        // 等待后重试
        await new Promise(resolve => setTimeout(resolve, 1000));
      }
    }
    
    // 理论上不会到达这里
    throw lastError || new Error('推送失败：未知错误');
  });

  ipcMain.handle('git-create-branch', async (event, branchName, baseBranch) => {
    if (!getGit()) throw new Error('未打开项目');
    await getGit().checkoutBranch(branchName, baseBranch || 'HEAD');
    return { success: true };
  });

  // 检查远程是否已存在同名分支或路径前缀冲突；remote 未指定时回退 origin
  ipcMain.handle('git-check-branch-name-conflict', async (event, branchName, remote = 'origin') => {
    if (!getGit()) throw new Error('未打开项目');
    try {
      const git = getGit();
      const targetRemote = remote || 'origin';
      const result = await git.raw(['ls-remote', '--heads', targetRemote]);
      const remoteBranches = result
        .trim()
        .split('\n')
        .filter(line => line.trim())
        .map(line => {
          const match = line.match(/refs\/heads\/(.+)$/);
          return match ? match[1] : null;
        })
        .filter(Boolean);

      // 检查精确匹配
      if (remoteBranches.includes(branchName)) {
        return {
          conflict: true,
          type: 'exact',
          conflictingBranch: branchName,
          message: `远程已存在同名分支 ${branchName}`
        };
      }

      // 检查父级前缀冲突：已有分支是待创建分支的前缀
      // 例如：已存在 merge/lirs/develop，试图创建 merge/lirs/develop/MKR-1970
      for (const remoteBranch of remoteBranches) {
        if (branchName.startsWith(remoteBranch + '/')) {
          return {
            conflict: true,
            type: 'parent_prefix',
            conflictingBranch: remoteBranch,
            message: `无法创建分支 ${branchName}，已有父级分支 ${remoteBranch} 存在（git 不允许分支路径互为前缀）`
          };
        }
      }

      // 检查子级前缀冲突：已有分支以待创建分支为前缀
      // 例如：已存在 merge/lirs/develop/MKR-1970，试图创建 merge/lirs/develop
      for (const remoteBranch of remoteBranches) {
        if (remoteBranch.startsWith(branchName + '/')) {
          return {
            conflict: true,
            type: 'child_prefix',
            conflictingBranch: remoteBranch,
            message: `无法创建分支 ${branchName}，已有子级分支 ${remoteBranch} 存在（git 不允许分支路径互为前缀）`
          };
        }
      }

      return { conflict: false };
    } catch (error) {
      console.error(`[git-check-branch-name-conflict] 检查失败: ${error.message}`);
      return { conflict: false, error: error.message };
    }
  });

  ipcMain.handle('git-fetch-branch', async (event, branchName, remoteName = 'origin') => {
    if (!getGit()) throw new Error('未打开项目');
    const targetRemote = remoteName || 'origin';
    try {
      const git = getGit();
      // 预检远程分支是否存在
      const remote = await git.raw(['ls-remote', '--heads', targetRemote, branchName]);
      if (!remote || !remote.trim()) {
        console.debug(`[git-fetch-branch] 远程分支不存在: ${targetRemote}/${branchName}，跳过拉取`);
        return { success: true, remoteExists: false };
      }
      await git.raw(['fetch', targetRemote, branchName]);
      return { success: true, remoteExists: true };
    } catch (error) {
      console.error(`[git-fetch-branch] 拉取远程分支 ${branchName} 失败: ${error.message}`);
      throw new Error(`拉取远程分支 ${branchName} 失败: ${error.message}`);
    }
  });

  ipcMain.handle('git-delete-local-branch', async (event, branchName, force = false) => {
    if (!getGit()) throw new Error('未打开项目');
    try {
      const git = getGit();
      // 先尝试普通删除
      await git.deleteLocalBranch(branchName);
      return { success: true };
    } catch (error) {
      // 如果普通删除失败（如分支未合并），尝试强制删除
      if (force || error.message.includes('not fully merged')) {
        console.debug(`[git-delete-local-branch] 普通删除失败，强制删除分支: ${branchName}`);
        await getGit().raw(['branch', '-D', branchName]);
        return { success: true };
      }
      console.error(`[git-delete-local-branch] 删除分支 ${branchName} 失败:`, error.message);
      return { success: false, error: error.message };
    }
  });

  ipcMain.handle('git-delete-remote-branch', async (event, branchName, remote = 'origin') => {
    if (!getGit()) throw new Error('未打开项目');
    try {
      await getGit().push([remote || 'origin', '--delete', branchName]);
      return { success: true };
    } catch (error) {
      console.error(`[git-delete-remote-branch] 删除远程分支 ${branchName} 失败:`, error.message);
      return { success: false, error: error.message };
    }
  });

  ipcMain.handle('git-has-uncommitted-changes', async () => {
    if (!getGit()) throw new Error('未打开项目');

    const git = getGit();

    // 先清理任何可能的 cherry-pick 残留状态，避免干扰检测
    try {
      await git.raw(['cherry-pick', '--abort']);
    } catch {
      // 没有正在进行的 cherry-pick，忽略
    }

    const status = await git.raw(['status', '--porcelain', '.']);
    return status.trim().length > 0;
  });

  // 列出处于未解决（unmerged）状态的文件。
  // 有结果说明仓库正处于合并/cherry-pick/rebase 冲突中，此时 git stash 无法执行
  // （git 会报 "needs merge" / "could not write index"），需要提示用户先处理冲突。
  ipcMain.handle('git-get-unmerged-files', async (event, cwd) => {
    if (!getGit()) throw new Error('未打开项目');
    try {
      const output = await gitAt(cwd).raw(['diff', '--name-only', '--diff-filter=U']);
      const files = output.trim().split('\n').map((s) => s.trim()).filter(Boolean);
      console.debug(`[git-get-unmerged-files] 未解决冲突文件数: ${files.length}`);
      return { success: true, files };
    } catch (error) {
      console.error(`[git-get-unmerged-files] 获取失败: ${error.message}`);
      return { success: false, files: [], error: error.message };
    }
  });

  // 检查当前分支相对于目标远程分支是否有新的提交
  ipcMain.handle('git-check-has-new-commits', async (event, targetBranch, cwd) => {
    const timestamp = formatTimestamp();
    console.debug(`[${timestamp}] [git-check-has-new-commits] 检查是否有新提交: ${targetBranch}${cwd ? ` (cwd=${cwd})` : ''}`);

    if (!getGit()) throw new Error('未打开项目');

    try {
      const result = await gitAt(cwd).raw(['rev-list', '--count', `origin/${targetBranch}..HEAD`]);
      const count = parseInt(result.trim(), 10) || 0;
      console.debug(`[${timestamp}] [git-check-has-new-commits] 新提交数量: ${count}`);
      return { hasNewCommits: count > 0, count };
    } catch (error) {
      // 如果 origin/xxx 不存在（首次推送），说明一定有新提交
      console.debug(`[${timestamp}] [git-check-has-new-commits] 检查失败(可能是首次推送), 认为有新提交: ${error.message}`);
      return { hasNewCommits: true, count: 1 };
    }
  });

  // 检查远程分支领先本地多少提交（本地落后远程的提交数）
  ipcMain.handle('git-check-behind', async (event, targetBranch) => {
    const timestamp = formatTimestamp();
    console.debug(`[${timestamp}] [git-check-behind] 检查远程领先提交数: ${targetBranch}`);

    if (!getGit()) throw new Error('未打开项目');

    try {
      const result = await getGit().raw(['rev-list', '--count', `HEAD..origin/${targetBranch}`]);
      const count = parseInt(result.trim(), 10) || 0;
      console.debug(`[${timestamp}] [git-check-behind] 远程领先提交数: ${count}`);
      return { behind: count > 0, count };
    } catch (error) {
      // origin/xxx 不存在或引用未更新，认为无远程新提交
      console.debug(`[${timestamp}] [git-check-behind] 检查失败(可能是远程引用不存在), 认为无新提交: ${error.message}`);
      return { behind: false, count: 0 };
    }
  });

  ipcMain.handle('git-stash-create', async (event, message) => {
    if (!getGit()) throw new Error('未打开项目');
    await getGit().stash(['save', message]);
    return { success: true };
  });

  ipcMain.handle('git-stash-pop', async () => {
    if (!getGit()) throw new Error('未打开项目');
    await getGit().stash(['pop']);
    return { success: true };
  });

  ipcMain.handle('git-get-remote-url', async (event, remoteName = 'origin') => {
    if (!getGit()) throw new Error('未打开项目');
    const remotes = await getGit().getRemotes(true);
    const target = remotes.find(r => r.name === (remoteName || 'origin'))
      || remotes.find(r => r.name === 'origin');
    return target ? (target.refs.fetch || target.refs.push || '') : '';
  });

  ipcMain.handle('git-commit-exists', async (event, branch, commitHash) => {
    const timestamp = formatTimestamp();
    console.debug(`[${timestamp}] [git-commit-exists] 检查提交是否存在: ${commitHash} in ${branch}`);

    if (!getGit()) throw new Error('未打开项目');

    try {
      const result = await getGit().raw(['branch', '--contains', commitHash, '--list', branch]);
      const exists = result.trim().length > 0;
      console.debug(`[${timestamp}] [git-commit-exists] 结果: ${exists}`);
      return exists;
    } catch (error) {
      console.error(`[${timestamp}] [git-commit-exists] 检查失败:`, error.message);
      return false;
    }
  });

  ipcMain.handle('git-check-commits-in-branch', async (event, branch, commitSubjects, remote = 'origin') => {
    const timestamp = formatTimestamp();
    const targetRemote = remote || 'origin';
    console.debug(`[${timestamp}] [git-check-commits-in-branch] 通过commit信息检查提交是否存在: ${targetRemote}/${branch}`);

    if (!getGit()) throw new Error('未打开项目');

    try {
      const logOutput = await getGit().raw(['log', `${targetRemote}/${branch}`, '--format=%s', '-n', '5000']);
      const existingSubjects = new Set(logOutput.split('\n').filter(Boolean));

      const result = {};
      for (const subject of commitSubjects) {
        result[subject] = existingSubjects.has(subject);
      }
      return result;
    } catch (error) {
      console.error(`[${timestamp}] [git-check-commits-in-branch] 错误: ${error.message}`);
      throw error;
    }
  });

  ipcMain.handle('git-cherry-pick-single', async (event, sha, cwd) => {
    const timestamp = formatTimestamp();
    console.debug(`[${timestamp}] [git-cherry-pick-single] 开始 cherry-pick 单个提交: ${sha}${cwd ? ` (cwd=${cwd})` : ''}`);

    if (!getGit()) throw new Error('未打开项目');

    const git = gitAt(cwd);

    // 清理可能的 cherry-pick 残留状态
    try {
      await git.raw(['cherry-pick', '--abort']);
    } catch {
      // 无需清理，忽略
    }

    try {
      await git.raw(['cherry-pick', sha]);
      console.debug(`[${timestamp}] [git-cherry-pick-single] 成功: ${sha}`);
      return { status: 'success', sha };
    } catch (error) {
      const msg = error.message || '';

      // 已存在的提交（空操作）
      if (msg.includes('empty') || msg.includes('nothing to commit') || msg.includes('already exists')) {
        console.debug(`[${timestamp}] [git-cherry-pick-single] 提交已存在，跳过: ${sha}`);
        try { await git.raw(['cherry-pick', '--skip']); } catch {}
        return { status: 'skipped', sha };
      }

      // 检测冲突
      if (msg.includes('could not apply') || msg.includes('CONFLICT') || msg.includes('conflict')) {
        console.debug(`[${timestamp}] [git-cherry-pick-single] 检测到冲突: ${sha}`);
        try {
          const diffOutput = await git.raw(['diff', '--name-only', '--diff-filter=U']);
          const conflictedFiles = diffOutput.trim().split('\n').filter(Boolean);
          console.debug(`[${timestamp}] [git-cherry-pick-single] 冲突文件:`, conflictedFiles);
          return { status: 'conflict', sha, conflictedFiles };
        } catch (e) {
          console.error(`[${timestamp}] [git-cherry-pick-single] 获取冲突文件列表失败:`, e.message);
          return { status: 'conflict', sha, conflictedFiles: [] };
        }
      }

      // 其他错误 — 中止
      console.error(`[${timestamp}] [git-cherry-pick-single] 错误，中止: ${msg}`);
      try { await git.raw(['cherry-pick', '--abort']); } catch {}
      return { status: 'error', sha, error: msg };
    }
  });

  ipcMain.handle('git-cherry-pick-continue', async (event, cwd) => {
    const timestamp = formatTimestamp();
    console.debug(`[${timestamp}] [git-cherry-pick-continue] 继续 cherry-pick${cwd ? ` (cwd=${cwd})` : ''}`);

    const { exec } = require('child_process');

    if (!getGit() || !getProjectPath()) throw new Error('未打开项目');

    // 临时工作区里执行时，add/continue 都必须落在该工作区
    const workDir = cwd || getProjectPath();

    try {
      await gitAt(cwd).raw(['add', '-A']);
      await new Promise((resolve, reject) => {
        exec('git -c core.editor=true cherry-pick --continue', { cwd: workDir }, (err) => {
          if (err) reject(err); else resolve();
        });
      });
      console.debug(`[${timestamp}] [git-cherry-pick-continue] 成功`);
      return { success: true };
    } catch (error) {
      const msg = error.message || '';

      // 冲突解决后与目标分支内容完全一致 → git 认为这次 cherry-pick 是空的，
      // 报 "The previous cherry-pick is now empty, possibly due to conflict resolution"。
      // 遴选场景下这等价于「该提交在目标分支上没有需要应用的内容」，
      // 必须按跳过处理：否则会误判为分支失败，且残留的 cherry-pick 状态会阻塞后续操作。
      if (/previous cherry-pick is now empty/i.test(msg)
        || /empty, possibly due to conflict resolution/i.test(msg)) {
        try {
          await gitAt(cwd).raw(['cherry-pick', '--skip']);
          console.debug(`[${timestamp}] [git-cherry-pick-continue] 冲突解决后内容与目标分支一致（空提交），已跳过`);
          return {
            success: true,
            empty: true,
            message: '冲突解决后内容与目标分支一致，该提交无需应用',
          };
        } catch (skipError) {
          console.error(`[${timestamp}] [git-cherry-pick-continue] 跳过空提交失败: ${skipError.message}`);
          return { success: false, error: `跳过空提交失败: ${skipError.message}` };
        }
      }

      console.error(`[${timestamp}] [git-cherry-pick-continue] 失败: ${msg}`);
      return { success: false, error: msg };
    }
  });

  ipcMain.handle('git-cherry-pick-abort', async (event, cwd) => {
    const timestamp = formatTimestamp();
    console.debug(`[${timestamp}] [git-cherry-pick-abort] 中止 cherry-pick${cwd ? ` (cwd=${cwd})` : ''}`);

    if (!getGit()) throw new Error('未打开项目');

    try {
      await gitAt(cwd).raw(['cherry-pick', '--abort']);
      return { success: true };
    } catch (error) {
      console.error(`[${timestamp}] [git-cherry-pick-abort] 失败: ${error.message}`);
      return { success: true };
    }
  });

  // 将当前分支强制回退到指定提交（用于回滚遴选时被跳过分支上的部分 cherry-pick 提交）
  ipcMain.handle('git-reset-hard', async (event, sha, cwd) => {
    const timestamp = formatTimestamp();
    console.debug(`[${timestamp}] [git-reset-hard] 回退到提交: ${sha}${cwd ? ` (cwd=${cwd})` : ''}`);

    if (!getGit()) throw new Error('未打开项目');
    if (!sha) return { success: false, error: 'sha 不能为空' };

    const git = gitAt(cwd);

    // 先清掉可能残留的 cherry-pick 状态，否则 reset 可能被拒绝
    try {
      await git.raw(['cherry-pick', '--abort']);
    } catch {
      // 无进行中的 cherry-pick，忽略
    }

    try {
      await git.raw(['reset', '--hard', sha]);
      console.debug(`[${timestamp}] [git-reset-hard] 成功回退到 ${sha}`);
      return { success: true };
    } catch (error) {
      console.error(`[${timestamp}] [git-reset-hard] 失败: ${error.message}`);
      return { success: false, error: error.message };
    }
  });

  // 解决 merge 冲突后继续合并（用于 pull 产生的 merge 冲突）
  ipcMain.handle('git-merge-continue', async () => {
    const timestamp = formatTimestamp();
    console.debug(`[${timestamp}] [git-merge-continue] 继续 merge`);

    const { exec } = require('child_process');

    if (!getGit() || !getProjectPath()) throw new Error('未打开项目');

    try {
      await getGit().raw(['add', '-A']);
      await new Promise((resolve, reject) => {
        exec('git -c core.editor=true merge --continue', { cwd: getProjectPath() }, (err) => {
          if (err) reject(err); else resolve();
        });
      });
      console.debug(`[${timestamp}] [git-merge-continue] 成功`);
      return { success: true };
    } catch (error) {
      console.error(`[${timestamp}] [git-merge-continue] 失败: ${error.message}`);
      return { success: false, error: error.message };
    }
  });

  // 放弃 merge（用于 pull 产生的 merge 冲突）
  ipcMain.handle('git-merge-abort', async () => {
    const timestamp = formatTimestamp();
    console.debug(`[${timestamp}] [git-merge-abort] 中止 merge`);

    if (!getGit()) throw new Error('未打开项目');

    try {
      await getGit().raw(['merge', '--abort']);
      return { success: true };
    } catch (error) {
      console.error(`[${timestamp}] [git-merge-abort] 失败: ${error.message}`);
      return { success: true };
    }
  });

  ipcMain.handle('git-amend-author', async (event, authorName, authorEmail, cwd) => {
    const timestamp = formatTimestamp();
    console.debug(`[${timestamp}] [git-amend-author] 修改 HEAD author 为: ${authorName} <${authorEmail}>${cwd ? ` (cwd=${cwd})` : ''}`);

    if (!getGit()) throw new Error('未打开项目');

    try {
      await gitAt(cwd).raw([
        'commit', '--amend', '--no-edit',
        `--author=${authorName} <${authorEmail}>`
      ]);
      console.debug(`[${timestamp}] [git-amend-author] 成功`);
      return { success: true };
    } catch (error) {
      console.error(`[${timestamp}] [git-amend-author] 失败: ${error.message}`);
      return { success: false, error: error.message };
    }
  });

  ipcMain.handle('git-get-head-sha', async (event, cwd) => {
    if (!getGit()) throw new Error('未打开项目');
    const sha = (await gitAt(cwd).raw(['rev-parse', 'HEAD'])).trim();
    return { sha };
  });

  /**
   * 取两个提交之间的统一 diff（供 AI 冲突处理结果复核时展示实际改动）。
   * 只返回文本，解析交给渲染进程；超大 diff 直接截断，避免把几 MB 文本塞进 IPC。
   */
  ipcMain.handle('git-get-diff', async (event, params = {}, cwd) => {
    const timestamp = formatTimestamp();
    const { fromSha, toSha = 'HEAD', maxBytes = 400 * 1024 } = params;
    if (!getGit()) throw new Error('未打开项目');
    if (!fromSha) return { success: false, error: '缺少起始提交' };

    try {
      const diff = await gitAt(cwd).raw([
        'diff', '--no-color', '--no-ext-diff', '-U3', fromSha, toSha,
      ]);
      const truncated = diff.length > maxBytes;
      const text = truncated ? diff.slice(0, maxBytes) : diff;
      console.debug(`[${timestamp}] [git-get-diff] ${fromSha.substring(0, 8)}..${String(toSha).substring(0, 8)} → ${diff.length} 字符${truncated ? '（已截断）' : ''}`);
      return { success: true, diff: text, truncated, size: diff.length };
    } catch (error) {
      console.error(`[${timestamp}] [git-get-diff] 失败: ${error.message}`);
      return { success: false, error: error.message, diff: '' };
    }
  });
};
