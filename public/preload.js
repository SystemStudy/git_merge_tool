const { contextBridge, ipcRenderer } = require('electron');

// 暴露API到渲染进程
contextBridge.exposeInMainWorld('electronAPI', {
  // 运行平台标识（darwin / win32 / linux），供界面做原生适配
  platform: process.platform,

  // 项目相关
  projects: {
    getRecent: () => ipcRenderer.invoke('get-recent-projects'),
    remove: (projectPath) => ipcRenderer.invoke('remove-recent-project', projectPath),
    // 工作区手动拖拽排序：按给定路径顺序重排最近项目
    reorder: (orderedPaths) => ipcRenderer.invoke('reorder-recent-projects', orderedPaths),
    selectDirectory: () => ipcRenderer.invoke('select-directory'),
    open: (projectPath) => ipcRenderer.invoke('open-project', projectPath),
    setActive: (projectPath) => ipcRenderer.invoke('set-active-project', projectPath),
    // 工作区布局：文件夹树 + 项目归属（持久化在 git-merge-assistant-projects.json）
    getWorkspaceLayout: () => ipcRenderer.invoke('get-workspace-layout'),
    saveWorkspaceLayout: (layout) => ipcRenderer.invoke('save-workspace-layout', layout)
  },

  // 设置相关
  settings: {
    get: () => ipcRenderer.invoke('get-settings'),
    save: (settings) => ipcRenderer.invoke('save-settings', settings)
  },

  // 分支配置导入导出（导入只解析文件，不落库，由用户点保存生效）
  branchConfig: {
    exportConfig: (config) => ipcRenderer.invoke('branch-config-export', config),
    importConfig: () => ipcRenderer.invoke('branch-config-import')
  },

  // Git操作
  git: {
    // 首屏聚合加载：一次 IPC 返回启动数据（设置 / 当前分支 / 用户 / 提交列表，可按需带分支列表）
    bootstrap: (options) => ipcRenderer.invoke('git-bootstrap', options),
    getBranches: () => ipcRenderer.invoke('git-get-branches'),
    getCurrentBranch: () => ipcRenderer.invoke('git-get-current-branch'),
    getCommits: (branch, limit, skip) => ipcRenderer.invoke('git-get-commits', branch, limit, skip),
    getAllCommits: (branch) => ipcRenderer.invoke('git-get-all-commits', branch),
    getUserConfig: () => ipcRenderer.invoke('git-get-user-config'),
    // remote 可选：刷新当前查看分支时传入该分支所属远程仓库；省略时按默认远程 fetch
    // branch 可选：返回本次拉取给该分支带来的新增提交数与更新的远程引用数
    fetch: (remote, branch) => ipcRenderer.invoke('git-fetch', remote, branch),
    pull: (branch) => ipcRenderer.invoke('git-pull', branch),
    // options 可选：{ remote, remoteBranch }，用户手动指定目标分支的推送目标
    forceSyncBranch: (branch, options) => ipcRenderer.invoke('git-force-sync-branch', branch, options),
    // 当前项目的全部远程仓库（含 origin），供「指定分支合并」选择目标仓库
    getRemotes: () => ipcRenderer.invoke('git-get-remotes'),
    // 读取指定远程仓库的分支列表（实时查远程，失败回退本地远程跟踪引用）
    getRemoteBranches: (remote) => ipcRenderer.invoke('git-get-remote-branches', remote),
    checkout: (branch) => ipcRenderer.invoke('git-checkout', branch),
    cherryPick: (commitShas) => ipcRenderer.invoke('git-cherry-pick', commitShas),
    // remote/remoteBranch 省略时推送到 origin 的同名分支；
    // 遴选推送会显式传入目标仓库（指定分支合并为界面选中的仓库）与远程分支名
    push: (branch, remote, remoteBranch) => ipcRenderer.invoke('git-push', branch, remote, remoteBranch),
    createBranch: (branchName, baseBranch) => ipcRenderer.invoke('git-create-branch', branchName, baseBranch),
    deleteLocalBranch: (branchName, force) => ipcRenderer.invoke('git-delete-local-branch', branchName, force),
    deleteRemoteBranch: (branchName, remote) => ipcRenderer.invoke('git-delete-remote-branch', branchName, remote),
    hasUncommittedChanges: () => ipcRenderer.invoke('git-has-uncommitted-changes'),
    getUnmergedFiles: (cwd) => ipcRenderer.invoke('git-get-unmerged-files', cwd),
    // remote 可选：与指定远程仓库的 <remote>/<branch> 比较，省略时按 origin
    checkHasNewCommits: (targetBranch, cwd, remote) => ipcRenderer.invoke('git-check-has-new-commits', targetBranch, cwd, remote),
    stashCreate: (message) => ipcRenderer.invoke('git-stash-create', message),
    // expectedRef：创建 stash 时记录的 ref，主进程会校验 pop 的是自己创建的那条，
    // 避免并发场景下误 pop 掉别人的 stash；不传时由主进程按原行为处理
    stashPop: (expectedRef) => ipcRenderer.invoke('git-stash-pop', expectedRef || null),
    getRemoteUrl: (remoteName) => ipcRenderer.invoke('git-get-remote-url', remoteName),
    commitExists: (branch, commitHash) => ipcRenderer.invoke('git-commit-exists', branch, commitHash),
    checkCommitsInBranch: (branch, commitSubjects, remote) => ipcRenderer.invoke('git-check-commits-in-branch', branch, commitSubjects, remote),
    cherryPickSingle: (sha, cwd) => ipcRenderer.invoke('git-cherry-pick-single', sha, cwd),
    cherryPickContinue: (cwd) => ipcRenderer.invoke('git-cherry-pick-continue', cwd),
    cherryPickAbort: (cwd) => ipcRenderer.invoke('git-cherry-pick-abort', cwd),
    resetHard: (sha, cwd) => ipcRenderer.invoke('git-reset-hard', sha, cwd),
    amendAuthor: (authorName, authorEmail, cwd) => ipcRenderer.invoke('git-amend-author', authorName, authorEmail, cwd),
    detectVersion: (targetBranch, commitMessage, remote) => ipcRenderer.invoke('git-detect-version', targetBranch, commitMessage, remote),
    checkBranchNameConflict: (branchName, remote) => ipcRenderer.invoke('git-check-branch-name-conflict', branchName, remote),
    fetchBranch: (branchName, remote) => ipcRenderer.invoke('git-fetch-branch', branchName, remote),
    getConflictFileVersions: (filePaths, cwd) => ipcRenderer.invoke('git-get-conflict-file-versions', filePaths, cwd),
    writeFileAndStage: (files, cwd) => ipcRenderer.invoke('git-write-file-and-stage', files, cwd),
    getProjectPath: () => ipcRenderer.invoke('git-get-project-path'),
    // 版本基线替换 / squash 相关
    getHeadSha: (cwd) => ipcRenderer.invoke('git-get-head-sha', cwd),
    // 取两个提交之间的统一 diff（AI 冲突处理结果复核时展示实际改动）
    getDiff: (params, cwd) => ipcRenderer.invoke('git-get-diff', params, cwd),
    readPomParentVersion: (cwd) => ipcRenderer.invoke('git-read-pom-parent-version', cwd),
    listChangedJavaFiles: (beforePickSha, cwd) => ipcRenderer.invoke('git-list-changed-java-files', beforePickSha, cwd),
    applyVersionReplacement: (params, cwd) => ipcRenderer.invoke('git-apply-version-replacement', params, cwd),
    squashIntoParent: (params, cwd) => ipcRenderer.invoke('git-squash-into-parent', params, cwd),
    checkBehind: (branch) => ipcRenderer.invoke('git-check-behind', branch),
    // 合并提交：把选中的连续提交压缩成一条本地提交
    // 目标分支不是当前分支时由主进程先切换、合并完成后自动切回原分支（需工作区干净）
    squashCommits: (params) => ipcRenderer.invoke('git-squash-commits', params),
    // 合并提交前置检测：指定分支（默认当前分支）/选中提交是否已推送到远程
    getBranchPushStatus: (params) => ipcRenderer.invoke('git-get-branch-push-status', params),
    // 轻量探测远程分支是否有更新（ls-remote，不下载对象、不改引用；不执行 fetch）
    checkRemoteUpdate: (params) => ipcRenderer.invoke('git-check-remote-update', params),
    // 强制推送指定分支（默认当前分支）到远程（合并提交成功后由用户确认）
    forcePushBranch: (params) => ipcRenderer.invoke('git-force-push-branch', params),
    mergeContinue: () => ipcRenderer.invoke('git-merge-continue'),
    mergeAbort: () => ipcRenderer.invoke('git-merge-abort'),
    // 多分支并行遴选：临时工作区（worktree）生命周期与免 checkout 推送
    createWorktree: (params) => ipcRenderer.invoke('git-worktree-add', params),
    removeWorktree: (params) => ipcRenderer.invoke('git-worktree-remove', params),
    pruneWorktrees: () => ipcRenderer.invoke('git-worktree-prune'),
    pushRef: (params) => ipcRenderer.invoke('git-push-ref', params),
    updateBranchRef: (params) => ipcRenderer.invoke('git-update-branch-ref', params)
  },

  // GitLab操作
  gitlab: {
    testToken: (serverUrl, token) => ipcRenderer.invoke('gitlab-test-token', serverUrl, token),
    getProjectId: (serverUrl, token, projectPath) => ipcRenderer.invoke('gitlab-get-project-id', serverUrl, token, projectPath),
    getMergeRequests: (serverUrl, token, projectId, sourceBranch, targetBranch) =>
      ipcRenderer.invoke('gitlab-get-merge-requests', serverUrl, token, projectId, sourceBranch, targetBranch),
    createMergeRequest: (serverUrl, token, projectId, sourceBranch, targetBranch, title, description, removeSourceBranch = true) =>
      ipcRenderer.invoke('gitlab-create-merge-request', serverUrl, token, projectId, sourceBranch, targetBranch, title, description, removeSourceBranch),
    // 批量通过合并请求：按项目路径 + iid 查询详情 / 执行合并
    getMergeRequest: (serverUrl, token, projectPath, iid) =>
      ipcRenderer.invoke('gitlab-get-merge-request', serverUrl, token, projectPath, iid),
    mergeMergeRequest: (serverUrl, token, projectPath, iid) =>
      ipcRenderer.invoke('gitlab-merge-merge-request', serverUrl, token, projectPath, iid)
  },

  // 远程仓库操作（基于当前项目原生 git remote）
  remoteRepos: {
    list: () => ipcRenderer.invoke('remote-repos:list'),
    add: (params) => ipcRenderer.invoke('remote-repos:add', params),
    update: (params) => ipcRenderer.invoke('remote-repos:update', params),
    remove: (params) => ipcRenderer.invoke('remote-repos:remove', params),
    testConnection: (params) => ipcRenderer.invoke('remote-repos:test-connection', params)
  },

  // version.json 维护（入库合并到非 develop 分支时追加 relations 记录）
  versionJson: {
    // cwd 可选：多分支并行处理冲突时指向该分支的临时工作区
    appendRelation: (params, cwd) => ipcRenderer.invoke('version-json:append-relation', params, cwd),
    getCommonModules: () => ipcRenderer.invoke('version-json:get-common-modules'),
    addCommonModules: (moduleNames) => ipcRenderer.invoke('version-json:add-common-modules', moduleNames),
    removeCommonModule: (moduleName) => ipcRenderer.invoke('version-json:remove-common-module', moduleName)
  },

  // 应用自动更新（检查 / 下载 / 安装）
  update: {
    check: () => ipcRenderer.invoke('app:check-update'),
    download: () => ipcRenderer.invoke('app:download-update'),
    cancelDownload: () => ipcRenderer.invoke('app:cancel-download-update'),
    install: () => ipcRenderer.invoke('app:install-update'),
    getInfo: () => ipcRenderer.invoke('app:get-update-info')
  },

  // AI 智能解决冲突（调起本机已安装的 Claude Code / Codex CLI）
  ai: {
    detectTools: () => ipcRenderer.invoke('ai-detect-tools'),
    getPromptTemplate: () => ipcRenderer.invoke('ai-get-prompt-template'),
    testConnectivity: (toolId) => ipcRenderer.invoke('ai-test-connectivity', toolId),
    resolveConflicts: (payload) => ipcRenderer.invoke('ai-resolve-conflicts', payload),
    cancelResolve: (taskId) => ipcRenderer.invoke('ai-cancel-resolve', taskId),
    revertConflicts: (files, cwd) => ipcRenderer.invoke('ai-revert-conflicts', files, cwd),
    // 修复前端向下合并兼容检查发现的问题（不提交，由合并流程并入 HEAD 后重新检查）
    fixFrontendCompat: (payload) => ipcRenderer.invoke('ai-fix-frontend-compat', payload)
  },

  // 前端代码向下合并兼容检查（V5.5 → V5 及以下；只读静态检查）
  frontendCheck: {
    run: (params) => ipcRenderer.invoke('frontend-check:run', params),
    cancel: (taskId) => ipcRenderer.invoke('frontend-check:cancel', taskId),
    // 修复后把工作区改动并入当前 HEAD（最后一次 cherry-pick 提交），使后续推送带上修复
    commitFixes: (params) => ipcRenderer.invoke('frontend-check:commit-fixes', params)
  },

  // 系统操作
  system: {
    openExternal: (url) => ipcRenderer.invoke('open-external', url),
    showMessageBox: (options) => ipcRenderer.invoke('show-message-box', options),
    showErrorBox: (title, content) => ipcRenderer.invoke('show-error-box', title, content),
    exportLogZip: () => ipcRenderer.invoke('export-log-zip'),
    openFileInEditor: (filePath) => ipcRenderer.invoke('open-file-in-editor', filePath),
    // 读取操作系统已安装字体（应用设置 → 界面字体）；{ force: true } 时跳过主进程缓存
    listFonts: (options) => ipcRenderer.invoke('system-list-fonts', options)
  },

  // 窗口控制
  window: {
    minimize: () => ipcRenderer.invoke('window-minimize'),
    toggleMaximize: () => ipcRenderer.invoke('window-toggle-maximize'),
    close: () => ipcRenderer.invoke('window-close'),
    isMaximized: () => ipcRenderer.invoke('window-is-maximized')
  },

  // 事件监听
  // 返回取消订阅函数：调用方（组件）据此精确移除自己的监听，
  // 避免用 removeAllListeners 误删同一通道上其它组件实例的监听
  on: (channel, callback) => {
    const validChannels = ['project-opened', 'menu-refresh', 'menu-git-fetch', 'menu-git-pull', 'menu-settings', 'update:status', 'ai-resolve-progress'];
    if (!validChannels.includes(channel)) {
      return () => {};
    }
    const listener = (event, ...args) => callback(...args);
    ipcRenderer.on(channel, listener);
    return () => ipcRenderer.removeListener(channel, listener);
  },

  removeAllListeners: (channel) => {
    ipcRenderer.removeAllListeners(channel);
  }
});
