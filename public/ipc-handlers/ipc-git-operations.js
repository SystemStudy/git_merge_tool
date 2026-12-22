/**
 * Git 操作相关 IPC handlers
 */
const { formatTimestamp } = require('./utils');
const {
  PROXY_BYPASS_ARGS,
  withProxyFallback,
  rawWithProxyFallback,
  snapshotRemoteRefs,
  diffRemoteRefs,
} = require('./git-proxy-fallback');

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
 * 解析「指定本地分支」对应的远程跟踪引用（不要求该分支已 checkout）：
 * 优先分支 upstream 配置，其次任意 remote 下的同名远程分支。
 * 返回 { remoteRef, remote, remoteBranch, source }，没有远程对应时各字段为空串。
 *
 * 供 git-get-branch-push-status / git-force-push-branch 使用：
 * 合并提交支持在「仅查看」的分支上临时切换后执行，结束后切回原分支，
 * 因此远程状态与强制推送都必须能按指定分支解析，而不能只看当前 HEAD。
 *
 * ⚠️ 与文件顶部同名风格的三参 resolveBranchRemote(git, branch, override) 是【两个不同的函数】：
 *   - resolveBranchRemote(git, branch, override)：
 *       按「调用方传入的目标分支」解析推送目标，返回 { ok, remote, remoteBranch, source, remotes }，
 *       供 git-force-sync-branch 等需要知道「推送目标」的 handler 使用（失败时 ok=false 并带 code）；
 *   - resolveBranchRemoteRef(git, branch)（本函数）：
 *       解析指定分支的远程跟踪引用，返回 { remoteRef, remote, remoteBranch, source }，无 ok 字段。
 */
async function resolveBranchRemoteRef(git, branch) {
  if (!branch) return { remoteRef: '', remote: '', remoteBranch: '', source: '' };

  let upstream = null;
  try {
    upstream = await getBranchUpstream(git, branch);
  } catch (e) {
    console.debug(`[resolveBranchRemoteRef] 读取分支 ${branch} 的 upstream 失败: ${e.message}`);
  }
  if (upstream) {
    return {
      remoteRef: `${upstream.remote}/${upstream.remoteBranch}`,
      remote: upstream.remote,
      remoteBranch: upstream.remoteBranch,
      source: 'upstream',
    };
  }

  try {
    const out = (await git.raw(['for-each-ref', '--format=%(refname:short)', `refs/remotes/*/${branch}`])).trim();
    const remoteRef = out.split('\n').map((line) => line.trim()).filter(Boolean)[0] || '';
    if (remoteRef) {
      const slash = remoteRef.indexOf('/');
      if (slash > 0) {
        return {
          remoteRef,
          remote: remoteRef.slice(0, slash),
          remoteBranch: remoteRef.slice(slash + 1),
          source: 'tracking',
        };
      }
    }
  } catch (e) {
    console.debug(`[resolveBranchRemoteRef] 查找分支 ${branch} 的远程跟踪引用失败: ${e.message}`);
  }

  return { remoteRef: '', remote: '', remoteBranch: '', source: '' };
}

/**
 * 解析「当前已 checkout 分支」对应的远程跟踪引用。
 * 返回 { branch, remoteRef, remote, remoteBranch }，没有远程对应时各字段为空串。
 */
async function resolveCurrentBranchRemote(git) {
  const branch = await readCurrentBranch(git);
  if (!branch) return { branch: '', remoteRef: '', remote: '', remoteBranch: '' };
  const { remoteRef, remote, remoteBranch } = await resolveBranchRemoteRef(git, branch);
  return { branch, remoteRef, remote, remoteBranch };
}

/**
 * 判断本地是否存在指定分支（refs/heads/<branch>）。
 * 合并提交的历史改写只对本地分支有意义，远程分支名不能直接 reset/commit。
 */
async function hasLocalBranch(git, branch) {
  if (!branch) return false;
  try {
    const out = (await git.raw(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`])).trim();
    return Boolean(out);
  } catch {
    return false;
  }
}

/**
 * 读取 refs/stash 当前指向的 sha；仓库还没有任何 stash 时返回空串
 * （refs/stash 不存在时 git rev-parse --verify 以非 0 退出）。
 * 用于 stash 创建前后的对比，以及 pop 前的一致性校验。
 */
async function readStashRef(git) {
  try {
    return (await git.raw(['rev-parse', '--verify', 'refs/stash'])).trim();
  } catch {
    return '';
  }
}

/**
 * 取当前工作区的未合并（冲突）文件列表。
 */
async function listUnmergedFiles(git) {
  const output = await git.raw(['diff', '--name-only', '--diff-filter=U']);
  return output.split('\n').map((s) => s.trim()).filter(Boolean);
}

/**
 * 只把未合并（冲突）文件标记为已解决：逐个精确 `git add -- <file>`。
 * 不能使用 `git add -A`——那会把工作区里其他无关改动与未跟踪文件一并并入本次
 * cherry-pick / merge 提交，污染目标分支的提交内容。
 * 删除类冲突（deleted by us / deleted by them）同样由 `git add -- <file>` 标记解决。
 * @returns {Promise<string[]>} 实际 add 的文件列表；为空表示没有未合并文件，调用方跳过 add
 */
async function stageUnmergedFiles(git) {
  const files = await listUnmergedFiles(git);
  for (const file of files) {
    await git.raw(['add', '--', file]);
  }
  return files;
}

module.exports = function registerGitHandlers(
  ipcMain,
  { getGit, getProjectPath, getGitAt, getSettings, resolveWorktreeCwd }
) {
  // cwd 为空时走主仓库实例；传入临时工作区路径时走该工作区的独立实例。
  // 只对并行遴选需要的 handler 开放 cwd，其余仍固定操作主仓库。
  const gitAt = (cwd) => (cwd && getGitAt ? getGitAt(cwd) : getGit());

  /**
   * 把 handler 收到的 cwd 解析为「已登记的工作区根目录」（用作 child_process 的 cwd）。
   * 优先使用 electron.js 注入的 resolveWorktreeCwd：未登记的路径直接抛错、cwd 为空时返回当前项目路径，
   * 避免裸用未校验的 cwd 执行 git 命令。
   * 未注入时（防御性回退）退回旧的 cwd || getProjectPath() 行为并打印一次警告。
   */
  let warnedNoResolveWorktreeCwd = false;
  const resolveCwd = (cwd) => {
    if (typeof resolveWorktreeCwd === 'function') return resolveWorktreeCwd(cwd);
    if (!warnedNoResolveWorktreeCwd) {
      warnedNoResolveWorktreeCwd = true;
      console.warn('[ipc-git-operations] 未注入 resolveWorktreeCwd，回退到 cwd || getProjectPath()');
    }
    return cwd || getProjectPath();
  };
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

  // 当前项目的全部远程仓库（含 origin），供「指定分支合并」选择目标仓库。
  // 与 remote-repos:list（已过滤 origin，供仓库管理抽屉用）不同，这里包含 origin，
  // 并按 origin 优先、其余按名称排序返回，界面直接用作候选项。
  ipcMain.handle('git-get-remotes', async () => {
    const timestamp = formatTimestamp();
    if (!getGit()) throw new Error('未打开项目');

    const remotes = await getGit().getRemotes(true);
    const list = remotes
      .map((remote) => ({
        name: remote.name,
        url: (remote.refs && (remote.refs.fetch || remote.refs.push)) || ''
      }))
      .sort((a, b) => {
        if (a.name === 'origin') return -1;
        if (b.name === 'origin') return 1;
        return a.name.localeCompare(b.name);
      });
    console.debug(`[${timestamp}] [git-get-remotes] 共 ${list.length} 个远程仓库: ${list.map((r) => r.name).join(', ')}`);
    return list;
  });

  /**
   * 读取指定远程仓库的分支列表（「指定分支合并」的目标分支只来自这里）。
   *
   * 优先用 ls-remote --heads 实时查询远程（列表最准确，能看到尚未 fetch 的新分支），
   * 查询失败（网络 / 凭证 / 仓库不存在）时回退到本地远程跟踪引用 refs/remotes/<remote>/*，
   * 并在返回里标注 source=local + warning，由界面提示列表可能不是最新。
   */
  ipcMain.handle('git-get-remote-branches', async (event, remoteName) => {
    const timestamp = formatTimestamp();
    if (!getGit()) throw new Error('未打开项目');

    const git = getGit();
    const remote = typeof remoteName === 'string' ? remoteName.trim() : '';
    if (!remote) {
      return { success: false, source: '', branches: [], error: '未指定目标仓库' };
    }

    const remoteNames = (await git.getRemotes()).map((r) => r.name);
    if (!remoteNames.includes(remote)) {
      return { success: false, source: '', branches: [], error: `远程仓库 ${remote} 不存在于当前项目` };
    }

    const normalize = (rawBranches) => [...new Set(
      rawBranches.map((branch) => branch.trim()).filter(Boolean)
    )].sort((a, b) => a.localeCompare(b));

    // 1) 实时查询远程分支（ls-remote 只读 ref 广告，不下载对象、不改引用）
    let remoteError = '';
    try {
      const output = await rawWithProxyFallback(git, ['ls-remote', '--heads', remote], 'git-get-remote-branches');
      const branches = normalize(
        output
          .split('\n')
          .map((line) => line.trim())
          .filter(Boolean)
          .map((line) => (line.split(/\s+/)[1] || '').replace(/^refs\/heads\//, ''))
      );
      console.debug(`[${timestamp}] [git-get-remote-branches] ${remote} 实时分支数: ${branches.length}`);
      return { success: true, source: 'remote', branches };
    } catch (error) {
      remoteError = error.message;
      console.warn(`[${timestamp}] [git-get-remote-branches] 实时查询 ${remote} 失败，回退本地远程跟踪引用: ${remoteError}`);
    }

    // 2) 回退：本地远程跟踪引用（可能因未 fetch 而滞后）
    try {
      const prefix = `refs/remotes/${remote}/`;
      const output = await git.raw(['for-each-ref', '--format=%(refname)', prefix]);
      const branches = normalize(
        output
          .split('\n')
          .map((line) => line.trim())
          .filter((ref) => ref.startsWith(prefix))
          .map((ref) => ref.slice(prefix.length))
          // refs/remotes/<remote>/HEAD 是符号引用，不是真实分支
          .filter((branch) => branch && branch !== 'HEAD')
      );
      console.debug(`[${timestamp}] [git-get-remote-branches] ${remote} 回退本地分支数: ${branches.length}`);
      return {
        success: true,
        source: 'local',
        branches,
        warning: `实时查询远程仓库 ${remote} 失败（${remoteError}），已回退到本地缓存的远程分支列表，可能不是最新`
      };
    } catch (error) {
      console.error(`[${timestamp}] [git-get-remote-branches] 回退本地远程分支也失败: ${error.message}`);
      return {
        success: false,
        source: '',
        branches: [],
        error: remoteError || error.message || '读取远程仓库分支失败'
      };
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
   * options.ref 指定读取提交时实际使用的 git 引用（如 refs/remotes/origin/xxx）：
   * 「刷新远程提交记录」后列表数据源是远程跟踪引用时传入，保证重新聚焦/切回项目
   * 重新读取的仍是远程最新记录，而不是回退到本地分支。
   */
  ipcMain.handle('git-bootstrap', async (event, options = {}) => {
    const timestamp = formatTimestamp();
    const includeBranches = Boolean(options?.includeBranches);
    const requestedBranch = typeof options?.branch === 'string' ? options.branch.trim() : '';
    const requestedRef = typeof options?.ref === 'string' ? options.ref.trim() : '';
    console.debug(
      `[${timestamp}] [git-bootstrap] 开始加载数据, includeBranches=${includeBranches}, branch=${requestedBranch || '(当前分支)'}, ref=${requestedRef || '(同 branch)'}`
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
          commits = await readCommits(git, requestedRef || commitsBranch, 50, 0);
        } catch (error) {
          commitsError = error.message;
          console.error(`[${timestamp}] [git-bootstrap] 读取提交失败: ${error.message}`);
        }
      }

      console.debug(
        `[${timestamp}] [git-bootstrap] 完成，用时 ${Date.now() - startedAt}ms，分支=${commitsBranch || '-'}，引用=${requestedRef || commitsBranch || '-'}，提交 ${commits.length} 条`
      );

      return {
        success: true,
        settings: typeof getSettings === 'function' ? getSettings() : {},
        currentBranch: branch,
        commitsBranch,
        commitsRef: requestedRef || commitsBranch,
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

  // 可选 remote：刷新当前查看分支时传入该分支所属远程仓库，
  // 省略时保持原行为（git fetch，按仓库默认远程配置）。
  // 可选 branch：传入后统计本次 fetch 给该分支带来多少条新提交、更新了多少远程引用，
  // 供界面在刷新成功后提示「拉取了多少数据」。
  ipcMain.handle('git-fetch', async (event, remote, branch) => {
    if (!getGit()) throw new Error('未打开项目');
    const git = getGit();
    const remoteName = typeof remote === 'string' ? remote.trim() : '';
    const targetBranch = typeof branch === 'string' ? branch.trim() : '';

    // fetch 前快照远程引用：若首次 fetch 被本机代理拦截而走绕过代理的 raw fetch，
    // 用前后快照统计更新的引用（simple-git 的 FetchResult.updated 只覆盖常规 fetch 路径）
    const remoteRefsBefore = await snapshotRemoteRefs(git);

    // fetch 前记录目标分支的远程跟踪引用（没有则说明是首次同步）
    let trackingRef = '';
    let trackingBefore = '';
    let resolvedRemote = '';
    let resolvedRemoteBranch = '';
    if (targetBranch) {
      const remoteInfo = await resolveBranchRemoteRef(git, targetBranch);
      if (remoteInfo.remote && remoteInfo.remoteBranch) {
        resolvedRemote = remoteInfo.remote;
        resolvedRemoteBranch = remoteInfo.remoteBranch;
        trackingRef = `refs/remotes/${remoteInfo.remote}/${remoteInfo.remoteBranch}`;
        try {
          trackingBefore = (await git.raw(['rev-parse', '--verify', '--quiet', trackingRef])).trim();
        } catch {
          trackingBefore = '';
        }
      }
    }

    // 本机 Git 代理可能拦截内网 GitLab（表现为 repository not found）；失败时自动绕过代理重试一次
    const fetchResult = await withProxyFallback(
      git,
      async (prefix) => {
        if (prefix.length === 0) return git.fetch(remoteName || undefined);
        await git.raw([...prefix, 'fetch', ...(remoteName ? [remoteName] : [])]);
        const remoteRefsAfter = await snapshotRemoteRefs(git);
        return { updated: diffRemoteRefs(remoteRefsBefore, remoteRefsAfter) };
      },
      'git-fetch'
    );

    // fetch 后读取跟踪引用的新值，计算目标分支新增提交数
    let trackingAfter = '';
    if (trackingRef) {
      try {
        trackingAfter = (await git.raw(['rev-parse', '--verify', '--quiet', trackingRef])).trim();
      } catch {
        trackingAfter = '';
      }
    }

    let newCommits = 0;
    let initialSync = false;
    if (!trackingBefore && trackingAfter) {
      // 首次同步：没有旧引用可比较，只标记类型，不报整个历史长度
      initialSync = true;
    } else if (trackingBefore && trackingAfter && trackingBefore !== trackingAfter) {
      try {
        newCommits = Number(
          (await git.raw(['rev-list', '--count', `${trackingBefore}..${trackingAfter}`])).trim()
        ) || 0;
      } catch {
        newCommits = 0;
      }
    }

    // simple-git 会把 git fetch 输出解析为 updated 数组（每个被更新的远程引用一项）
    const updated = Array.isArray(fetchResult?.updated) ? fetchResult.updated : [];
    return {
      success: true,
      remote: resolvedRemote || remoteName,
      remoteBranch: resolvedRemoteBranch || targetBranch,
      // 远程跟踪引用（refs/remotes/<remote>/<branch>）：fetch 只更新它、不前进本地分支。
      // 界面刷新远程提交记录后按它读取提交，才能看到本次 fetch 到的新提交。
      remoteRef: trackingRef,
      branch: targetBranch,
      updatedRefs: updated.length,
      newCommits,
      initialSync,
    };
  });

  /**
   * 轻量探测指定分支的远程是否已更新（不执行 fetch、不下载对象、不改任何引用）。
   *
   * params.branch：要探测的分支，省略时用仓库当前分支。
   * 流程：
   *   1. 解析分支的远程跟踪引用（upstream → 同名远程分支）；
   *   2. `git ls-remote --heads <remote> <remoteBranch>` 只读取远程 ref 广告；
   *   3. 与本地 refs/remotes/<remote>/<remoteBranch> 比较 sha。
   *
   * 返回 { success, checked, hasUpdate, remote, remoteBranch, remoteRef,
   *        remoteExists, remoteSha, trackingSha, reason, error }
   * - checked=false 表示「无法判断」（无分支 / 无远程 / ls-remote 失败），
   *   调用方应放行刷新按钮，回退到直接 fetch 的行为；
   * - 远程分支被删除（remoteSha 为空）且本地还有旧跟踪引用时，同样算 hasUpdate=true，
   *   让用户有机会刷新掉过期的视图。
   */
  ipcMain.handle('git-check-remote-update', async (event, params = {}) => {
    const timestamp = formatTimestamp();
    if (!getGit()) throw new Error('未打开项目');
    const git = getGit();
    const requestedBranch = typeof params?.branch === 'string' ? params.branch.trim() : '';
    const targetBranch = requestedBranch || (await readCurrentBranch(git));

    const emptyResult = {
      success: true,
      checked: false,
      hasUpdate: false,
      remote: '',
      remoteBranch: '',
      remoteRef: '',
      remoteExists: false,
      remoteSha: '',
      trackingSha: '',
    };
    if (!targetBranch) {
      return { ...emptyResult, reason: 'no-branch' };
    }

    const { remote, remoteBranch, remoteRef } = await resolveBranchRemoteRef(git, targetBranch);
    if (!remote || !remoteBranch) {
      return { ...emptyResult, reason: 'no-remote', branch: targetBranch };
    }

    // 本地跟踪引用是「上次同步时的远程快照」，可能不存在（从未 fetch 过该分支）
    let trackingSha = '';
    try {
      trackingSha = (await git.raw([
        'rev-parse',
        '--verify',
        '--quiet',
        `refs/remotes/${remote}/${remoteBranch}`,
      ])).trim();
    } catch {
      trackingSha = '';
    }

    // 只查询目标分支，只做 ref 广告，不下载对象
    let remoteSha = '';
    try {
      const output = await rawWithProxyFallback(git, ['ls-remote', '--heads', remote, remoteBranch], 'git-check-remote-update');
      const line = output.split('\n').map((s) => s.trim()).filter(Boolean)[0] || '';
      remoteSha = line.split(/\s+/)[0] || '';
    } catch (error) {
      console.debug(`[${timestamp}] [git-check-remote-update] ls-remote 失败: ${error.message}`);
      return {
        ...emptyResult,
        branch: targetBranch,
        remote,
        remoteBranch,
        remoteRef,
        trackingSha,
        reason: 'ls-remote-failed',
        error: error.message,
      };
    }

    const remoteExists = Boolean(remoteSha);
    // 远程分支还在：sha 与本地快照不同（含本地暂无快照）即视为有更新；
    // 远程分支已删除：本地仍有旧快照时也提示可刷新
    const hasUpdate = remoteExists ? remoteSha !== trackingSha : Boolean(trackingSha);

    console.debug(
      `[${timestamp}] [git-check-remote-update] 分支 ${targetBranch} -> ${remoteRef || '-'}，` +
      `本地=${trackingSha ? trackingSha.substring(0, 8) : '(无)'}，远程=${remoteSha ? remoteSha.substring(0, 8) : '(不存在)'}，` +
      `hasUpdate=${hasUpdate}`
    );

    return {
      success: true,
      checked: true,
      hasUpdate,
      branch: targetBranch,
      remote,
      remoteBranch,
      remoteRef,
      remoteExists,
      remoteSha,
      trackingSha,
    };
  });

  /**
   * 合并提交（压缩）：把选中的连续若干条提交压缩成一条本地提交。
   *
   * params: { branch, shas: [最新 → 最早], title, description }
   * - 只允许压缩「目标分支」末端的一段连续提交（最新提交必须是该分支 HEAD）；
   * - 目标分支就是当前分支时直接在原地压缩（行为与原先一致）；
   * - 目标分支不是当前分支时（用户在「切换分支」里仅切换了查看视图）：
   *     先记录操作前的当前分支 → checkout 目标分支 → 压缩 → 最后一定切回操作前分支。
   *     切回放在 finally 语义里，压缩失败也会切回，绝不把用户仓库留在别的分支上；
   *     因为要真实 checkout，执行前要求工作区没有未提交的改动；
   * - 使用 reset --soft + commit 实现，不 rebase；成功后目标分支历史被改写；
   * - 只改写本地历史，不自动推送；
   * - 出现异常时回滚 HEAD（reset --soft 回原 HEAD），不破坏工作区。
   *
   * 返回 { success, newHead, branch, originalBranch, switched, switchedBack, warning }
   * - switched：是否发生了临时切换（目标分支 !== 操作前分支）；
   * - switchedBack：当前是否已回到操作前分支；false 时调用方必须提示用户手动切回。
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
    const targetBranch = typeof branch === 'string' ? branch.trim() : '';
    if (!targetBranch) {
      return { success: false, error: '分支名称不能为空' };
    }

    const git = getGit();
    // 操作前仓库当前 checkout 的分支：跨分支压缩结束后要切回它
    const originalBranch = await readCurrentBranch(git);
    const needSwitch = targetBranch !== originalBranch;
    let switched = false;          // 是否已切到目标分支
    let switchedBack = !needSwitch; // 当前是否已回到操作前分支
    let switchBackError = '';

    // 切回操作前的分支：只在确实切过去之后执行，且所有路径统一调用一次
    const switchBack = async () => {
      if (!switched) {
        switchedBack = true;
        return;
      }
      try {
        await git.raw(['checkout', originalBranch]);
        switched = false;
        switchedBack = true;
        console.debug(`[${timestamp}] [git-squash-commits] 已切回原分支: ${originalBranch}`);
      } catch (error) {
        switchedBack = false;
        switchBackError = error.message;
        console.error(`[${timestamp}] [git-squash-commits] 切回原分支 ${originalBranch} 失败: ${error.message}`);
      }
    };

    // 在目标分支上完成校验与压缩。校验失败直接返回结果，异常交给外层汇总
    const performSquash = async () => {
      if (needSwitch) {
        if (!originalBranch) {
          return {
            success: false,
            error: '当前处于分离 HEAD 状态，无法在其它分支合并后自动切回，请先检出一个分支',
          };
        }
        // 历史改写只对本地分支有意义；远程分支名不能直接 reset/commit
        if (!(await hasLocalBranch(git, targetBranch))) {
          return {
            success: false,
            error: `${targetBranch} 不是本地分支，无法合并提交`,
          };
        }
        // 切换分支会把工作区一起带过去：要求已跟踪文件没有改动，
        // 避免改动被带到目标分支、或切回时因冲突而失败。
        // 未跟踪文件允许存在：若与目标分支同名文件冲突，checkout 会直接失败且不改变当前分支。
        const dirty = (await git.raw(['status', '--porcelain', '--untracked-files=no'])).trim();
        if (dirty) {
          return {
            success: false,
            error: '工作区存在未提交的改动，合并提交需要临时切换到目标分支，请先提交或暂存改动后再操作',
          };
        }
        try {
          await git.raw(['checkout', targetBranch]);
        } catch (error) {
          return {
            success: false,
            error: `切换到分支 ${targetBranch} 失败: ${error.message}`,
          };
        }
        switched = true;
        console.debug(`[${timestamp}] [git-squash-commits] 已临时切换到 ${targetBranch}，完成后将切回 ${originalBranch}`);
      }

      // 1. 必须已在目标分支上（历史改写只对已 checkout 的分支生效）
      const currentBranch = await readCurrentBranch(git);
      if (currentBranch !== targetBranch) {
        return {
          success: false,
          error: `当前分支不是 ${targetBranch}，请先切换到该分支再合并提交`,
        };
      }

      // 2. 最新选中的提交必须是目标分支 HEAD（只支持压缩分支末端的一段连续提交）
      const originalHead = (await git.raw(['rev-parse', 'HEAD'])).trim();
      if (originalHead !== shas[0]) {
        return {
          success: false,
          error: '合并提交需要包含该分支最新的提交（列表最上方），请重新选择',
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
      try {
        await git.raw(commitArgs);
      } catch (commitError) {
        // reset --soft 已把 HEAD 移到基点：恢复回操作前的 HEAD，
        // 索引与工作区内容保持不变，用户不会有任何改动丢失
        try {
          await git.raw(['reset', '--soft', originalHead]);
          console.debug(`[${timestamp}] [git-squash-commits] 已回滚到 ${originalHead.substring(0, 8)}`);
        } catch (rollbackError) {
          console.error(`[${timestamp}] [git-squash-commits] 回滚失败: ${rollbackError.message}`);
        }
        throw commitError;
      }

      const newHead = (await git.raw(['rev-parse', 'HEAD'])).trim();
      console.debug(`[${timestamp}] [git-squash-commits] 成功: ${shas.length} 条 -> ${newHead.substring(0, 8)}`);
      return { success: true, newHead };
    };

    let result;
    try {
      result = await performSquash();
    } catch (error) {
      console.error(`[${timestamp}] [git-squash-commits] 失败: ${error.message}`);
      result = { success: false, error: error.message };
    }

    // 无论压缩成功还是失败，都切回操作前的分支
    await switchBack();

    const baseResult = {
      ...result,
      branch: targetBranch,
      originalBranch,
      switched: needSwitch,
      switchedBack,
    };

    if (needSwitch && !switchedBack) {
      const detail = `自动切回原分支 ${originalBranch} 失败：${switchBackError || '未知错误'}，请手动切换回该分支`;
      return {
        ...baseResult,
        warning: `合并提交${result.success ? '已完成' : '未完成'}，但${detail}`,
        error: result.success ? '' : `${result.error || '合并提交失败'}；${detail}`,
      };
    }

    return baseResult;
  });

  /**
   * 查询指定分支（默认当前分支）是否已提交到远程仓库（合并提交的前置检测）。
   * params.branch 可选：用户切换查看视图后合并提交时传入正在查看的分支，
   *   按该分支解析远程跟踪引用，而不是只认当前 HEAD 所在分支；
   * params.shas 可选：传入后按「最早的一条选中提交」判断是否已经在远程，
   *   因为压缩改写的是这段提交，只要它们已在远程就需要强制推送。
   * 不要求目标分支已 checkout，只读本地引用，不发起网络请求。
   */
  ipcMain.handle('git-get-branch-push-status', async (event, params = {}) => {
    if (!getGit()) throw new Error('未打开项目');
    const git = getGit();
    const requestedBranch = typeof params?.branch === 'string' ? params.branch.trim() : '';
    // 未指定分支时沿用旧行为：检测当前已 checkout 的分支
    const targetBranch = requestedBranch || (await readCurrentBranch(git));
    if (!targetBranch) {
      return { success: true, branch: '', remoteRef: '', remote: '', remoteBranch: '', pushed: false, ahead: 0, behind: 0 };
    }
    const { remoteRef, remote, remoteBranch } = await resolveBranchRemoteRef(git, targetBranch);

    const shas = Array.isArray(params?.shas) ? params.shas.filter(Boolean) : [];
    // 未传 shas 时检查分支本身（指定分支）或 HEAD（当前分支），
    // 不能对未 checkout 的分支使用 HEAD
    const target = shas.length > 0
      ? shas[shas.length - 1]
      : (requestedBranch ? targetBranch : 'HEAD');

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
        // 用目标分支引用比较：指定分支不一定是当前分支，不能用 HEAD
        const counts = (await git.raw(['rev-list', '--left-right', '--count', `${targetBranch}...${remoteRef}`]))
          .trim()
          .split(/\s+/);
        ahead = Number(counts[0]) || 0;
        behind = Number(counts[1]) || 0;
      } catch {
        // 忽略：仅用于展示
      }
    }

    return { success: true, branch: targetBranch, remoteRef, remote, remoteBranch, pushed, ahead, behind };
  });

  /**
   * 强制推送指定分支到远程（合并提交成功后询问用户是否执行）。
   *
   * params.branch：要推送的分支，省略时推送当前分支。
   * - 目标分支就是当前分支：沿用原行为，按当前分支的 upstream / 同名远程分支解析；
   * - 目标分支不是当前分支（合并提交执行完已切回原分支）：按该本地分支自己的远程跟踪引用
   *   推送 `refs/heads/<branch>`，不需要为了推送再 checkout 一次；
   * 使用 --force-with-lease，远程在此期间被别人更新时会拒绝。
   */
  ipcMain.handle('git-force-push-branch', async (event, params = {}) => {
    const timestamp = formatTimestamp();
    if (!getGit()) throw new Error('未打开项目');

    const git = getGit();
    const expectedBranch = typeof params?.branch === 'string' ? params.branch.trim() : '';
    const currentBranch = await readCurrentBranch(git);
    const targetBranch = expectedBranch || currentBranch;

    if (!targetBranch) {
      return { success: false, error: '当前没有可推送的分支（可能处于分离 HEAD 状态）' };
    }

    let remote = '';
    let remoteBranch = '';
    let remoteRef = '';
    if (targetBranch === currentBranch) {
      ({ remote, remoteBranch, remoteRef } = await resolveCurrentBranchRemote(git));
    } else {
      // 目标分支不是当前分支：确认它是本地分支，再按它自己的远程跟踪引用推送
      if (!(await hasLocalBranch(git, targetBranch))) {
        return { success: false, error: `本地不存在分支 ${targetBranch}，无法强制推送` };
      }
      ({ remote, remoteBranch, remoteRef } = await resolveBranchRemoteRef(git, targetBranch));
    }

    if (!remote || !remoteBranch) {
      return { success: false, error: `未找到分支 ${targetBranch} 对应的远程分支，无法强制推送` };
    }

    // 当前分支可以用 HEAD；其它分支按本地分支引用推送（历史已在合并提交时改写）
    const refspec = targetBranch === currentBranch
      ? `HEAD:${remoteBranch}`
      : `refs/heads/${targetBranch}:refs/heads/${remoteBranch}`;

    try {
      await rawWithProxyFallback(git, ['push', '--force-with-lease', remote, refspec], 'git-force-push-branch');
      console.debug(`[${timestamp}] [git-force-push-branch] 强制推送成功: ${remote}/${remoteBranch}（分支 ${targetBranch}）`);
      return { success: true, branch: targetBranch, remote, remoteBranch, remoteRef };
    } catch (error) {
      console.error(`[${timestamp}] [git-force-push-branch] 失败: ${error.message}`);
      return {
        success: false,
        error: error.message,
        branch: targetBranch,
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
      const remote = await rawWithProxyFallback(getGit(), ['ls-remote', '--heads', 'origin', branch], 'git-pull');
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
      await withProxyFallback(
        git,
        async (prefix) => {
          if (prefix.length === 0) return git.pull('origin', branch);
          return git.raw([...prefix, 'pull', 'origin', branch]);
        },
        'git-pull'
      );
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
      await rawWithProxyFallback(git, ['fetch', remoteName, remoteBranch], 'git-force-sync-branch');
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
        await withProxyFallback(
          getGit(),
          async (prefix) => {
            if (prefix.length === 0) return getGit().push([remoteName, refspec, '--porcelain']);
            return getGit().raw([...prefix, 'push', remoteName, refspec, '--porcelain']);
          },
          'git-push'
        );
        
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
      const result = await rawWithProxyFallback(git, ['ls-remote', '--heads', targetRemote], 'git-check-branch-name-conflict');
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
      const remote = await rawWithProxyFallback(git, ['ls-remote', '--heads', targetRemote, branchName], 'git-fetch-branch');
      if (!remote || !remote.trim()) {
        console.debug(`[git-fetch-branch] 远程分支不存在: ${targetRemote}/${branchName}，跳过拉取`);
        return { success: true, remoteExists: false };
      }
      await rawWithProxyFallback(git, ['fetch', targetRemote, branchName], 'git-fetch-branch');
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
      await withProxyFallback(
        getGit(),
        async (prefix) => {
          if (prefix.length === 0) return getGit().push([remote || 'origin', '--delete', branchName]);
          return getGit().raw([...prefix, 'push', remote || 'origin', '--delete', branchName]);
        },
        'git-delete-remote-branch'
      );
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

  // 检查当前分支相对于目标远程分支是否有新的提交。
  // remote 未指定时回退 origin：指定分支合并可能推送到 origin 之外的仓库，
  // 必须用同一个远程引用做比较，否则会把「该仓库已包含提交」误判成有新提交（或反之）。
  ipcMain.handle('git-check-has-new-commits', async (event, targetBranch, cwd, remote = 'origin') => {
    const timestamp = formatTimestamp();
    const targetRemote = remote || 'origin';
    console.debug(`[${timestamp}] [git-check-has-new-commits] 检查是否有新提交: ${targetRemote}/${targetBranch}${cwd ? ` (cwd=${cwd})` : ''}`);

    if (!getGit()) throw new Error('未打开项目');

    try {
      const result = await gitAt(cwd).raw(['rev-list', '--count', `${targetRemote}/${targetBranch}..HEAD`]);
      const count = parseInt(result.trim(), 10) || 0;
      console.debug(`[${timestamp}] [git-check-has-new-commits] 新提交数量: ${count}`);
      return { hasNewCommits: count > 0, count };
    } catch (error) {
      // 如果 <remote>/xxx 不存在（首次推送），说明一定有新提交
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

  /**
   * 创建 stash（包含未跟踪文件），并通过 refs/stash 的前后 sha 变化确认是否真的创建成功。
   *
   * 背景：`git stash save` 在「只有未跟踪文件」时退出码为 0 却不会创建 stash，
   * 渲染进程据 `git status --porcelain` 误判已暂存，收尾无条件 pop 会把用户既有的 stash 弹出来。
   * 因此改用 `git stash push -u -m <message>`（-u 把未跟踪文件也纳入），并通过 sha 变化判断结果。
   *
   * 返回：{ success: true, stashed: true, stashRef: <新 sha> } 表示确实新建了 stash；
   *       { success: true, stashed: false, stashRef: null } 表示没有产生新 stash。
   * git 执行失败仍按原契约 throw，由渲染层 catch。
   */
  ipcMain.handle('git-stash-create', async (event, message) => {
    if (!getGit()) throw new Error('未打开项目');
    const git = getGit();

    const beforeRef = await readStashRef(git);

    const args = ['stash', 'push', '-u'];
    if (typeof message === 'string' && message.trim()) {
      args.push('-m', message);
    }
    await git.raw(args);

    const afterRef = await readStashRef(git);
    const stashed = Boolean(afterRef) && afterRef !== beforeRef;
    console.debug(
      `[git-stash-create] ${stashed ? '已创建 stash' : '未创建 stash'}: ${beforeRef ? beforeRef.substring(0, 8) : '(空)'} → ${afterRef ? afterRef.substring(0, 8) : '(空)'}`
    );
    return stashed
      ? { success: true, stashed: true, stashRef: afterRef }
      : { success: true, stashed: false, stashRef: null };
  });

  /**
   * 恢复 stash。支持可选的 expectedRef（git-stash-create 返回的 stashRef）：
   * 传了 expectedRef 时先校验 refs/stash 仍是同一个 stash，不一致说明期间已被其他操作改变
   * （如用户手动 stash / 渲染层误判），此时不执行 pop，避免误恢复/丢弃用户既有 stash。
   */
  ipcMain.handle('git-stash-pop', async (event, expectedRef) => {
    if (!getGit()) throw new Error('未打开项目');
    const git = getGit();

    if (expectedRef) {
      const currentRef = await readStashRef(git);
      if (currentRef !== expectedRef) {
        console.debug(`[git-stash-pop] refs/stash 已变化(${currentRef ? currentRef.substring(0, 8) : '(空)'} != ${expectedRef.substring(0, 8)})，取消 pop`);
        return { success: false, error: '暂存内容已被其他操作改变，为避免误恢复已取消' };
      }
    }

    await git.stash(['pop']);
    return { success: true };
  });

  // 读取指定远程仓库的地址；未指定时读 origin。
  // 显式指定了仓库名却找不到时返回空串（调用方据此报错），
  // 不能静默回退 origin——否则会为目标仓库创建到错误仓库的合并请求。
  ipcMain.handle('git-get-remote-url', async (event, remoteName) => {
    if (!getGit()) throw new Error('未打开项目');
    const remotes = await getGit().getRemotes(true);
    const wanted = remoteName || 'origin';
    const target = remotes.find(r => r.name === wanted);
    if (!target) {
      console.warn(`[git-get-remote-url] 远程仓库 ${wanted} 不存在`);
      return '';
    }
    return target.refs.fetch || target.refs.push || '';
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

    // 临时工作区里执行时，add/continue 都必须落在该工作区。
    // workDir 统一经 resolveWorktreeCwd 收敛（未登记的路径直接抛错），不能裸用渲染进程传入的 cwd。
    const workDir = resolveCwd(cwd);

    try {
      // 只把未合并（冲突）文件标记为已解决：add -A 会把工作区里无关改动/未跟踪文件并入本次提交
      const stagedFiles = await stageUnmergedFiles(gitAt(cwd));
      if (stagedFiles.length === 0) {
        console.debug(`[${timestamp}] [git-cherry-pick-continue] 无未合并文件，跳过 git add`);
      }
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
      // 只把未合并（冲突）文件标记为已解决：add -A 会把工作区里无关改动/未跟踪文件并入本次 merge 提交
      const stagedFiles = await stageUnmergedFiles(getGit());
      if (stagedFiles.length === 0) {
        console.debug(`[${timestamp}] [git-merge-continue] 无未合并文件，跳过 git add`);
      }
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
