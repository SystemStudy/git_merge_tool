const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { simpleGit } = require('simple-git');

const registerGitHandlers = require('../public/ipc-handlers/ipc-git-operations');
const {
  PROXY_BYPASS_ARGS,
  withProxyFallback,
  snapshotRemoteRefs,
  diffRemoteRefs,
} = require('../public/ipc-handlers/git-proxy-fallback');

function makeGitEnv(t) {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'git-refresh-remote-test-'));
  t.after(() => {
    try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* ignore */ }
  });
  const git = (cwd, args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const write = (dir, file, content) => {
    const full = path.join(dir, file);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  };

  // 裸远程仓库
  const remote = path.join(tmpRoot, 'origin.git');
  fs.mkdirSync(remote, { recursive: true });
  git(remote, ['init', '--bare']);

  // 本地仓库（工具打开的项目）
  const repo = path.join(tmpRoot, 'local');
  fs.mkdirSync(repo, { recursive: true });
  git(repo, ['init']);
  git(repo, ['config', 'user.email', 'local@example.com']);
  git(repo, ['config', 'user.name', 'Local User']);
  git(repo, ['checkout', '-b', 'feature/demo']);
  write(repo, 'a.txt', 'base\n');
  git(repo, ['add', '.']);
  git(repo, ['commit', '-m', 'base commit']);
  git(repo, ['remote', 'add', 'origin', remote]);
  git(repo, ['push', '-u', 'origin', 'feature/demo']);

  // 另一个开发者（另一个克隆）向远程推送新提交
  const other = path.join(tmpRoot, 'other');
  git(tmpRoot, ['clone', '-b', 'feature/demo', remote, other]);
  git(other, ['config', 'user.email', 'other@example.com']);
  git(other, ['config', 'user.name', 'Other User']);
  write(other, 'b.txt', 'from remote\n');
  git(other, ['add', '.']);
  git(other, ['commit', '-m', 'remote new commit']);
  const remoteTip = git(other, ['rev-parse', 'HEAD']);
  git(other, ['push', 'origin', 'feature/demo']);

  return { tmpRoot, repo, remote, other, remoteTip, git, write };
}

function register(repo, gitOverride = null) {
  const handlers = {};
  registerGitHandlers(
    { handle: (name, fn) => { handlers[name] = fn; } },
    {
      getGit: () => gitOverride || simpleGit(repo),
      getProjectPath: () => repo,
      getGitAt: () => gitOverride || simpleGit(repo),
      getSettings: () => ({}),
      resolveWorktreeCwd: (cwd) => (cwd || repo),
    }
  );
  return handlers;
}

test('刷新远程提交记录：fetch 后必须按远程跟踪引用读取提交，才能看到远程新提交（本地分支不前进）', async (t) => {
  const { repo, other, remoteTip, git, write } = makeGitEnv(t);
  const handlers = register(repo);
  const branch = 'feature/demo';
  const localTipBefore = git(repo, ['rev-parse', branch]);

  // 1. 点击按钮前：探测到远程有新提交
  const probe = await handlers['git-check-remote-update'](null, { branch });
  assert.equal(probe.checked, true);
  assert.equal(probe.hasUpdate, true, '本地远程跟踪引用落后于远程时应判定有更新');
  assert.equal(probe.remote, 'origin');
  assert.equal(probe.remoteRef, `origin/${branch}`);

  // 2. 未 fetch 前：列表（读本地分支）看不到远程新提交
  const beforeCommits = await handlers['git-get-commits'](null, branch, 50, 0);
  assert.ok(!beforeCommits.some((c) => c.hash === remoteTip));

  // 3. fetch：主进程返回本次新增提交数与远程跟踪引用
  const fetched = await handlers['git-fetch'](null, probe.remote, branch);
  assert.equal(fetched.success, true);
  assert.equal(fetched.newCommits, 1, '应统计到 1 条新提交');
  assert.equal(fetched.remoteRef, `refs/remotes/origin/${branch}`);
  assert.equal(fetched.remote, 'origin');

  // 4. 根因复现：fetch 只更新远程跟踪引用，本地分支不会前进，读本地分支仍然看不到新提交
  assert.equal(git(repo, ['rev-parse', branch]), localTipBefore, 'fetch 不应修改本地分支');
  const localCommits = await handlers['git-get-commits'](null, branch, 50, 0);
  assert.ok(!localCommits.some((c) => c.hash === remoteTip), '读本地分支仍是旧记录（这就是此前刷新无效的原因）');

  // 5. 修复后的读取方式：按远程跟踪引用读取列表，能看到远程最新提交，且排在首位
  const remoteCommits = await handlers['git-get-commits'](null, fetched.remoteRef, 50, 0);
  assert.equal(remoteCommits[0].hash, remoteTip);
  assert.equal(remoteCommits.length, 2);
  assert.equal(remoteCommits[0].message, 'remote new commit');

  // 分页读取同一远程跟踪引用正常
  const secondPage = await handlers['git-get-commits'](null, fetched.remoteRef, 1, 1);
  assert.equal(secondPage.length, 1);
  assert.equal(secondPage[0].message, 'base commit');

  // 搜索用的全量提交也支持远程跟踪引用
  const allRemoteCommits = await handlers['git-get-all-commits'](null, fetched.remoteRef);
  assert.ok(allRemoteCommits.some((c) => c.hash === remoteTip));

  // 6. 刷新后再探测：跟踪引用已是最新，不再重复 fetch；但本地分支仍未变
  const probeAfter = await handlers['git-check-remote-update'](null, { branch });
  assert.equal(probeAfter.checked, true);
  assert.equal(probeAfter.hasUpdate, false);
  assert.equal(git(repo, ['rev-parse', branch]), localTipBefore);

  // 7. 重新聚焦/切回项目时 bootstrap 带 ref 读取的仍是远程最新提交
  const bootstrapped = await handlers['git-bootstrap'](null, {
    branch,
    ref: fetched.remoteRef,
    includeBranches: false,
  });
  assert.equal(bootstrapped.commitsBranch, branch);
  assert.equal(bootstrapped.commitsRef, fetched.remoteRef);
  assert.equal(bootstrapped.commits[0].hash, remoteTip);

  // 不带 ref 时保持原行为：读取本地分支
  const bootstrappedLocal = await handlers['git-bootstrap'](null, { branch, includeBranches: false });
  assert.ok(!bootstrappedLocal.commits.some((c) => c.hash === remoteTip));

  // 8. 再次产生远程新提交（另一个开发者又推了一条）：再次刷新能继续拉取并展示
  write(other, 'c.txt', 'second remote commit\n');
  git(other, ['add', '.']);
  git(other, ['commit', '-m', 'second remote commit']);
  const secondRemoteTip = git(other, ['rev-parse', 'HEAD']);
  git(other, ['push', 'origin', 'feature/demo']);

  const probeAgain = await handlers['git-check-remote-update'](null, { branch });
  assert.equal(probeAgain.hasUpdate, true);
  const fetchedAgain = await handlers['git-fetch'](null, 'origin', branch);
  assert.equal(fetchedAgain.newCommits, 1);
  const refreshedCommits = await handlers['git-get-commits'](null, fetchedAgain.remoteRef, 50, 0);
  assert.equal(refreshedCommits[0].hash, secondRemoteTip);
  assert.equal(refreshedCommits[0].message, 'second remote commit');
  assert.equal(git(repo, ['rev-parse', branch]), localTipBefore, '整个刷新过程都不修改本地分支');
});

test('代理兜底：仅当本机配置了 Git 代理且首次失败时才绕过代理直连重试一次', async () => {
  // 用假的 raw 返回控制「git config --get-regexp …proxy」的结果，避免受运行测试的机器全局 git 配置影响
  const makeFakeGit = (configOutput) => ({
    raw: async (args) => (args[0] === 'config' ? configOutput : ''),
  });
  const attempts = [];
  const run = async (prefix) => {
    attempts.push(prefix);
    if (prefix.length === 0) throw new Error("fatal: repository 'https://example.invalid/x.git' not found");
    return 'ok-via-direct';
  };

  // 没有代理配置：不重试，抛出原始错误
  await assert.rejects(() => withProxyFallback(makeFakeGit(''), run, 'test'), /not found/);
  assert.equal(attempts.length, 1);

  // 配置了本地代理（常见于本地代理工具）：首次失败后绕过代理直连重试一次
  attempts.length = 0;
  const retried = await withProxyFallback(makeFakeGit('http.proxy http://127.0.0.1:7897\nhttps.proxy http://127.0.0.1:7897\n'), run, 'test');
  assert.equal(retried, 'ok-via-direct');
  assert.equal(attempts.length, 2);
  assert.deepEqual(attempts[1], PROXY_BYPASS_ARGS);

  // 重试仍失败：抛出首次的原始错误，而不是把兜底尝试的错误当成最终原因
  const alwaysFail = async (prefix) => {
    if (prefix.length === 0) throw new Error('first error');
    throw new Error('retry error');
  };
  await assert.rejects(() => withProxyFallback(makeFakeGit('http.proxy http://127.0.0.1:7897\n'), alwaysFail, 'test'), /first error/);
});

test('刷新远程提交记录：本机 Git 代理拦截内网 GitLab（repository not found）时绕过代理直连 fetch，列表仍能更新', async (t) => {
  const { repo, remoteTip, git } = makeGitEnv(t);
  const branch = 'feature/demo';
  // 模拟本机 Git 全局配置了本地代理（该代理访问内网 GitLab 时返回 404，git 报 repository not found）
  execFileSync('git', ['config', 'http.proxy', 'http://127.0.0.1:7897'], { cwd: repo });
  execFileSync('git', ['config', 'https.proxy', 'http://127.0.0.1:7897'], { cwd: repo });

  const realGit = simpleGit(repo);
  const errorText = "fatal: repository 'https://git.landray.com.cn/mk-group/v5/aPaas/lbpm/frontend/sys-bpmn.git/' not found";
  const bypassed = [];
  // 包装真实 git：未带 -c 代理覆盖参数的 fetch / ls-remote 模拟被代理拦截直接报 not found；
  // 带 -c http.proxy= -c https.proxy= 的直连命令与其余本地命令交给真实 git 执行
  const wrappedGit = {
    fetch: async () => {
      throw new Error(errorText);
    },
    raw: async (args) => {
      const isBypass = PROXY_BYPASS_ARGS.every((value, index) => args[index] === value);
      const realArgs = isBypass ? args.slice(PROXY_BYPASS_ARGS.length) : args;
      const isNetwork = realArgs[0] === 'fetch' || realArgs[0] === 'ls-remote';
      if (isNetwork && !isBypass) throw new Error(errorText);
      if (isNetwork && isBypass) bypassed.push(realArgs);
      return realGit.raw(realArgs);
    },
  };
  const handlers = register(repo, wrappedGit);

  // 探测：首次 ls-remote 被代理拦截后自动直连重试，能正确判断远程有更新
  const probe = await handlers['git-check-remote-update'](null, { branch });
  assert.equal(probe.checked, true, '代理拦截后应绕过代理重试并成功探测');
  assert.equal(probe.hasUpdate, true);
  assert.equal(probe.remoteRef, `origin/${branch}`);
  assert.deepEqual(bypassed[0], ['ls-remote', '--heads', 'origin', branch]);

  // fetch：首次被代理拦截（simple-git fetch 抛错）→ 绕过代理直连 fetch 成功
  const beforeCommits = await handlers['git-get-commits'](null, branch, 50, 0);
  assert.ok(!beforeCommits.some((c) => c.hash === remoteTip));
  const fetched = await handlers['git-fetch'](null, 'origin', branch);
  assert.equal(fetched.success, true);
  assert.equal(fetched.newCommits, 1);
  assert.equal(fetched.updatedRefs, 1, 'raw fetch 兜底路径也应正确统计更新的远程引用数');
  assert.equal(fetched.remoteRef, `refs/remotes/origin/${branch}`);
  assert.ok(bypassed.some((args) => args[0] === 'fetch' && args[1] === 'origin'));

  // 列表按远程跟踪引用读取：能看到新提交
  const refreshedCommits = await handlers['git-get-commits'](null, fetched.remoteRef, 50, 0);
  assert.equal(refreshedCommits[0].hash, remoteTip);
  assert.ok(!(await handlers['git-get-commits'](null, branch, 50, 0)).some((c) => c.hash === remoteTip));

  // 本地引用快照工具与更新计数
  const before = await snapshotRemoteRefs(realGit);
  assert.ok(before.has(`refs/remotes/origin/${branch}`));
  assert.equal(diffRemoteRefs(before, before).length, 0);
});
