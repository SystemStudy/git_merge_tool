/**
 * GitLab 相关 IPC handlers
 *
 * 安全约束（重点）：
 * 渲染进程传入的 serverUrl / token 均不可信 —— 例如批量通过 MR 时，
 * 地址来自用户粘贴的链接 origin，若不校验就可能把 GitLab token 发往任意主机。
 * 因此除「用户主动配置的令牌测试」(gitlab-test-token) 外，所有请求都必须先经过
 * resolveGitlabAuth 校验：
 *   1) 服务器地址必须是设置中 gitlabServerUrl 的同 origin
 *      （协议 + 主机 + 端口，忽略大小写与尾部斜杠），不一致或配置为空直接抛错；
 *   2) token 优先使用主进程设置里的 gitlabAccessToken，未保存时才回退渲染层传入值。
 * handler 保留原有 try/catch 风格：异常统一转成 { success: false, error } 返回渲染层，
 * 不会向后端发起任何携带 token 的请求。
 */
const axios = require('axios');

/** 判断两个地址是否同 origin（协议 + 主机 + 端口），无效 URL 视为不同源 */
function isSameOrigin(a, b) {
  try {
    return new URL(a).origin.toLowerCase() === new URL(b).origin.toLowerCase();
  } catch {
    return false;
  }
}

module.exports = function registerGitLabHandlers(ipcMain, { getGit, getProjectPath, getSettings } = {}) {
  // 统一读取设置：注册时未注入 getSettings 或读取失败时按空配置处理（非测试接口会被拒绝）
  const readSettings = () => {
    try {
      return (typeof getSettings === 'function' ? getSettings() : null) || {};
    } catch {
      return {};
    }
  };

  /**
   * 校验并解析 GitLab 认证信息（安全约束见文件头注释）。
   * @param {string} rendererServerUrl 渲染进程传入的服务器地址
   * @param {string} rendererToken 渲染进程传入的 token（仅在设置中没有 token 时兜底）
   * @returns {{ serverUrl: string, token: string }}
   */
  function resolveGitlabAuth(rendererServerUrl, rendererToken) {
    const settings = readSettings();
    const configuredUrl = String(settings.gitlabServerUrl || '').trim();
    const token = String(settings.gitlabAccessToken || rendererToken || '').trim();
    const target = String(rendererServerUrl || configuredUrl || '').trim();

    // 配置为空、目标地址为空、或渲染层地址与配置不同源 → 拒绝请求（不发送 token）
    if (!configuredUrl || !target || !isSameOrigin(target, configuredUrl)) {
      throw new Error('GitLab 服务器地址与配置不一致，已拒绝请求，请检查应用设置');
    }

    // 统一用「设置里的地址」发请求（去掉尾部斜杠），不跟随渲染层指定的其它主机
    return { serverUrl: configuredUrl.replace(/\/+$/, ''), token };
  }

  // 例外：这是用户在设置里主动触发的令牌有效性测试，允许直接使用渲染层传入的
  // serverUrl / token（不强制与已保存配置一致），保持原有行为。
  ipcMain.handle('gitlab-test-token', async (event, serverUrl, token) => {
    try {
      const response = await axios.get(`${serverUrl}/api/v4/user`, {
        headers: { 'PRIVATE-TOKEN': token },
        timeout: 10000
      });
      return { success: true, user: response.data };
    } catch (error) {
      let errorMessage = '令牌验证失败';
      if (error.response) {
        switch (error.response.status) {
          case 401: errorMessage = '令牌无效或已过期'; break;
          case 403: errorMessage = '没有访问权限'; break;
          case 404: errorMessage = 'GitLab服务器地址错误'; break;
          default: errorMessage = `服务器错误: ${error.response.status}`;
        }
      } else if (error.request) {
        errorMessage = '网络连接失败';
      }
      return { success: false, error: errorMessage };
    }
  });

  ipcMain.handle('gitlab-get-project-id', async (event, serverUrl, token, projectPath) => {
    try {
      // 校验服务器地址与 token（不一致直接抛错，由下面 catch 转成 { success: false, error }）
      const auth = resolveGitlabAuth(serverUrl, token);
      const encodedPath = encodeURIComponent(projectPath);
      const response = await axios.get(`${auth.serverUrl}/api/v4/projects/${encodedPath}`, {
        headers: { 'PRIVATE-TOKEN': auth.token },
        timeout: 10000
      });
      return { success: true, projectId: response.data.id };
    } catch (error) {
      console.error('[gitlab-get-project-id] 错误:', error.response?.data || error.message);
      return { success: false, error: error.response?.data?.message || error.message };
    }
  });

  ipcMain.handle('gitlab-get-merge-requests', async (event, serverUrl, token, projectId, sourceBranch, targetBranch) => {
    try {
      // 校验服务器地址与 token（不一致直接抛错，由下面 catch 转成 { success: false, error }）
      const auth = resolveGitlabAuth(serverUrl, token);
      // 查询该源分支（+目标分支）当前处于打开状态(opened)的合并请求。
      // GitLab 限制同一 source_branch+target_branch 仅允许一个 opened MR，
      // 因此存在 opened MR 即意味着再次创建会失败，需要复用而跳过创建。
      // scope=all 避免默认 created_by_me 范围漏掉其他人创建的 MR。
      const params = { state: 'opened', scope: 'all' };
      if (sourceBranch) params.source_branch = sourceBranch;
      if (targetBranch) params.target_branch = targetBranch;
      const response = await axios.get(
        `${auth.serverUrl}/api/v4/projects/${projectId}/merge_requests`,
        {
          headers: { 'PRIVATE-TOKEN': auth.token },
          params,
          timeout: 30000
        }
      );
      console.debug(`[gitlab-get-merge-requests] 查询到 ${response.data.length} 个已存在的打开状态合并请求: source=${sourceBranch} target=${targetBranch}`);
      return { success: true, mergeRequests: response.data };
    } catch (error) {
      console.error('[gitlab-get-merge-requests] 错误:', error.response?.data || error.message);
      return { success: false, error: error.response?.data?.message || error.message };
    }
  });

  ipcMain.handle('gitlab-create-merge-request', async (event, serverUrl, token, projectId, sourceBranch, targetBranch, title, description, removeSourceBranch = true) => {
    try {
      // 校验服务器地址与 token（不一致直接抛错，由下面 catch 转成 { success: false, error }）
      const auth = resolveGitlabAuth(serverUrl, token);
      // projectId 可以是数字 ID 或 URL 编码的项目路径
      const response = await axios.post(
        `${auth.serverUrl}/api/v4/projects/${projectId}/merge_requests`,
        {
          source_branch: sourceBranch,
          target_branch: targetBranch,
          title: title,
          description: description,
          remove_source_branch: removeSourceBranch
        },
        {
          headers: { 'PRIVATE-TOKEN': auth.token },
          timeout: 30000
        }
      );
      console.debug('[gitlab-create-merge-request] 合并请求创建成功，源分支将被删除:', removeSourceBranch);
      return { success: true, mergeRequest: response.data };
    } catch (error) {
      console.error('[gitlab-create-merge-request] 错误:', error.response?.data || error.message);
      return { success: false, error: error.response?.data?.message || error.message };
    }
  });

  // 查询单个合并请求（批量通过对每个链接判断是否可合并）
  // projectPath 为 URL 中的项目路径，如 mk-group/v5/.../sys-lbpm
  ipcMain.handle('gitlab-get-merge-request', async (event, serverUrl, token, projectPath, iid) => {
    try {
      // 校验服务器地址与 token（不一致直接抛错，由下面 catch 转成 { success: false, error }）
      const auth = resolveGitlabAuth(serverUrl, token);
      const encodedPath = encodeURIComponent(projectPath);
      const response = await axios.get(
        `${auth.serverUrl}/api/v4/projects/${encodedPath}/merge_requests/${iid}`,
        {
          headers: { 'PRIVATE-TOKEN': auth.token },
          timeout: 30000
        }
      );
      return { success: true, mergeRequest: response.data };
    } catch (error) {
      console.error('[gitlab-get-merge-request] 错误:', error.response?.data || error.message);
      return {
        success: false,
        status: error.response?.status,
        error: error.response?.data?.message || error.response?.data?.error || error.message
      };
    }
  });

  // 同意合并单个合并请求（PUT /merge_requests/:iid/merge）
  ipcMain.handle('gitlab-merge-merge-request', async (event, serverUrl, token, projectPath, iid) => {
    try {
      // 校验服务器地址与 token（不一致直接抛错，由下面 catch 转成 { success: false, error }）
      const auth = resolveGitlabAuth(serverUrl, token);
      const encodedPath = encodeURIComponent(projectPath);
      const response = await axios.put(
        `${auth.serverUrl}/api/v4/projects/${encodedPath}/merge_requests/${iid}/merge`,
        {},
        {
          headers: { 'PRIVATE-TOKEN': auth.token },
          timeout: 60000
        }
      );
      return { success: true, mergeRequest: response.data };
    } catch (error) {
      const data = error.response?.data || {};
      console.error('[gitlab-merge-merge-request] 错误:', data || error.message);
      return {
        success: false,
        status: error.response?.status,
        error: data.message || data.error || error.message
      };
    }
  });
};
