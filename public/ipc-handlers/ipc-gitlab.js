/**
 * GitLab 相关 IPC handlers
 */
const axios = require('axios');

module.exports = function registerGitLabHandlers(ipcMain) {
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
      const encodedPath = encodeURIComponent(projectPath);
      const response = await axios.get(`${serverUrl}/api/v4/projects/${encodedPath}`, {
        headers: { 'PRIVATE-TOKEN': token },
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
      // 查询该源分支（+目标分支）当前处于打开状态(opened)的合并请求。
      // GitLab 限制同一 source_branch+target_branch 仅允许一个 opened MR，
      // 因此存在 opened MR 即意味着再次创建会失败，需要复用而跳过创建。
      // scope=all 避免默认 created_by_me 范围漏掉其他人创建的 MR。
      const params = { state: 'opened', scope: 'all' };
      if (sourceBranch) params.source_branch = sourceBranch;
      if (targetBranch) params.target_branch = targetBranch;
      const response = await axios.get(
        `${serverUrl}/api/v4/projects/${projectId}/merge_requests`,
        {
          headers: { 'PRIVATE-TOKEN': token },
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
      // projectId 可以是数字 ID 或 URL 编码的项目路径
      const response = await axios.post(
        `${serverUrl}/api/v4/projects/${projectId}/merge_requests`,
        {
          source_branch: sourceBranch,
          target_branch: targetBranch,
          title: title,
          description: description,
          remove_source_branch: removeSourceBranch
        },
        {
          headers: { 'PRIVATE-TOKEN': token },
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
      const encodedPath = encodeURIComponent(projectPath);
      const response = await axios.get(
        `${serverUrl}/api/v4/projects/${encodedPath}/merge_requests/${iid}`,
        {
          headers: { 'PRIVATE-TOKEN': token },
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
      const encodedPath = encodeURIComponent(projectPath);
      const response = await axios.put(
        `${serverUrl}/api/v4/projects/${encodedPath}/merge_requests/${iid}/merge`,
        {},
        {
          headers: { 'PRIVATE-TOKEN': token },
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
