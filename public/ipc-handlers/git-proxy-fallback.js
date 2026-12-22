/**
 * Git 网络命令的「本机代理」兜底重试。
 *
 * 背景：开发者本机 Git 全局配置了 http.proxy / https.proxy（常见于本地代理工具）。
 * 代理无法正确访问内网 GitLab 时会返回 404，git 报 `repository 'https://...' not found`
 * （看起来像仓库不存在，其实是被代理拦截）；绕过代理直连是正常的，Git 的凭证仍可用。
 *
 * 策略：第一次按原配置执行（尊重用户的代理设置）；失败且检测到存在代理配置时，
 * 自动附带 `-c http.proxy= -c https.proxy=` 直连重试一次；仍失败则抛出首次的原始错误。
 * 没有检测到代理配置时不重试，避免对无关失败做无意义的第二次尝试。
 */

// 追加在 git 子命令之前的全局参数：空值覆盖 git config 中的 http(s).proxy（同时优先于环境变量代理）
const PROXY_BYPASS_ARGS = ['-c', 'http.proxy=', '-c', 'https.proxy='];

const PROXY_ENV_KEYS = ['http_proxy', 'https_proxy', 'HTTP_PROXY', 'HTTPS_PROXY', 'all_proxy', 'ALL_PROXY'];

/** 是否配置了 Git 代理（环境变量或 git config 中的 http.proxy / https.proxy / http.<url>.proxy 等） */
async function hasProxyConfigured(git) {
  if (PROXY_ENV_KEYS.some((key) => process.env[key])) return true;
  try {
    // 同时覆盖 http.proxy、https.proxy 以及按 URL 配置的 http.<url>.proxy
    const out = await git.raw(['config', '--get-regexp', '^https?\\..*proxy$']);
    return Boolean(out.trim());
  } catch {
    // git config --get-regexp 无匹配时退出码 1 → simple-git 抛错，视为未配置代理
    return false;
  }
}

/**
 * 运行一个网络类 git 调用；失败且本机有代理配置时自动绕过代理重试一次。
 *
 * @param {object} git simple-git 实例（用于执行命令与检测代理配置）
 * @param {(prefixArgs: string[]) => Promise<any>} run 执行函数：
 *        prefixArgs 为空数组 → 按原配置执行；为 PROXY_BYPASS_ARGS → 绕过代理直连执行
 * @param {string} label 日志前缀
 */
async function withProxyFallback(git, run, label) {
  try {
    return await run([]);
  } catch (firstError) {
    let proxyConfigured = false;
    try {
      proxyConfigured = await hasProxyConfigured(git);
    } catch {
      proxyConfigured = false;
    }
    if (!proxyConfigured) throw firstError;

    console.warn(`[${label}] 首次执行失败，检测到本机配置了 Git 代理，尝试绕过代理直连重试: ${firstError.message}`);
    try {
      return await run(PROXY_BYPASS_ARGS);
    } catch (retryError) {
      console.warn(`[${label}] 绕过代理重试仍失败: ${retryError.message}`);
      // 两次都失败：抛出首次错误（保留用户原本能看到的失败信息）
      throw firstError;
    }
  }
}

/** raw 命令的便捷包装：args 为完整的 git 子命令与参数（不含 -c 前缀） */
async function rawWithProxyFallback(git, args, label) {
  return withProxyFallback(git, (prefix) => git.raw([...prefix, ...args]), label);
}

/** 读取当前所有远程跟踪引用快照（refname → sha），用于 raw fetch 后的更新计数 */
async function snapshotRemoteRefs(git) {
  try {
    const out = await git.raw(['for-each-ref', '--format=%(refname) %(objectname)', 'refs/remotes/']);
    const map = new Map();
    for (const line of String(out || '').split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const sep = trimmed.lastIndexOf(' ');
      if (sep > 0) map.set(trimmed.slice(0, sep), trimmed.slice(sep + 1));
    }
    return map;
  } catch {
    return new Map();
  }
}

/** 对比前后快照，返回发生变化的远程引用列表（形状兼容 simple-git 的 FetchResult.updated 数组） */
function diffRemoteRefs(before, after) {
  const changed = [];
  for (const [ref, sha] of after.entries()) {
    if (before.get(ref) !== sha) changed.push({ ref, new: { hash: sha } });
  }
  for (const ref of before.keys()) {
    if (!after.has(ref)) changed.push({ ref, deleted: true });
  }
  return changed;
}

module.exports = {
  PROXY_BYPASS_ARGS,
  hasProxyConfigured,
  withProxyFallback,
  rawWithProxyFallback,
  snapshotRemoteRefs,
  diffRemoteRefs,
};
