const { app, BrowserWindow, ipcMain, dialog } = require('electron');
const isDev = require('electron-is-dev');
const path = require('path');
const Store = require('electron-store');
const simpleGit = require('simple-git');
const fsPromises = require('fs').promises;
const { initLogger, getLogFilePath, closeLogger } = require('./logger');

// IPC handler 模块
const registerGitHandlers = require('./ipc-handlers/ipc-git-operations');
const registerGitVersionHandlers = require('./ipc-handlers/ipc-git-version');
const registerGitLabHandlers = require('./ipc-handlers/ipc-gitlab');
const registerSystemHandlers = require('./ipc-handlers/ipc-system');
const registerRemoteRepoHandlers = require('./ipc-handlers/ipc-remote-repos');
const registerVersionJsonHandlers = require('./ipc-handlers/ipc-version-json');
const registerUpdaterHandlers = require('./ipc-handlers/ipc-updater');
const registerAiConflictHandlers = require('./ipc-handlers/ipc-ai-conflict');
const registerWorktreeHandlers = require('./ipc-handlers/ipc-worktree');
const projectStore = require('./project-store');

initLogger();

// 初始化配置存储
// 注意: recentProjects 已拆分到 git-merge-assistant-projects.json，此处不再声明其
// defaults，避免迁移后被重新写回本文件；projectsRepos 为已废弃字段，同样不再声明
const store = new Store({
  name: 'git-merge-assistant-config',
  defaults: {
    remoteRepos: [],
    settings: {
      testBranches: 'smoke\nstable/v5.5/smoke\nstable/sp4/smoke\nstable/sp3/smoke\nstable/sp2/smoke\nstable/sp1/smoke',
      releaseBranches: 'develop\nstable/v5.5/develop\nstable/sp4/develop\nstable/sp3/develop\nstable/sp2/develop\nstable/sp1/develop',
      bugTestBranches: 'smoke\nstable/v5.5/bugfix\nstable/sp4/bugfix\nstable/sp3/bugfix\nstable/sp2/bugfix\nstable/sp1/bugfix',
      customBranches: '',
      gitlabServerUrl: 'https://git.landray.com.cn/',
      gitlabAccessToken: '',
      businessLine: 'MK',
      defaultPushSourceEnabled: true,
      defaultDeleteSourceEnabled: true,
      authorReplaceEmail: '',        // author 邮箱不合规时的默认替换邮箱
      themeColor: '#4F46E5',
      // 多分支冲突 AI 并行处理的最大并发数（1-4），默认 2 以免触发接口限流
      aiConflictConcurrency: 2,
    }
  }
});

// 一次性迁移：清理历史版本遗留的 Claude 配置字段
{
  const legacySettings = store.get('settings') || {};
  const claudeKeys = ['claudeUseLocalConfig', 'claudeModel', 'claudeApiUrl', 'claudeApiKey', 'claudeModelSupports1M'];
  if (claudeKeys.some(k => k in legacySettings)) {
    claudeKeys.forEach(k => delete legacySettings[k]);
    store.set('settings', legacySettings);
  }
}

// 一次性迁移：把 recentProjects 拆分到 git-merge-assistant-projects.json。
// 仅在新配置文件不存在、且旧配置中仍留有 recentProjects 时执行。
{
  const result = projectStore.migrateFromLegacyStore(store);
  if (result.migrated) {
    console.debug(`[migration] 项目配置迁移成功: ${result.projectCount} 个项目`);
  } else {
    console.debug(`[migration] 项目配置无需迁移: ${result.reason}`);
  }
}

let mainWindow = null;
let currentGit = null;
let currentProjectPath = null;
let updateController = null; // 自动更新控制器（ipc-updater 注册后赋值）

// 多分支并行遴选时创建的临时工作区（git worktree）路径登记表。
// 只允许对这些路径做 git 操作与删除，避免渲染进程误传任意目录。
const worktreeRegistry = new Set();
const { normalizePath, findRegisteredPath, worktreeRoot } = require('./ipc-handlers/ipc-worktree');

function formatTimestamp() {
  const now = new Date();
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  const hours = String(now.getHours()).padStart(2, '0');
  const minutes = String(now.getMinutes()).padStart(2, '0');
  const seconds = String(now.getSeconds()).padStart(2, '0');
  return `${year}-${month}-${day} ${hours}:${minutes}:${seconds}`;
}

// 创建主窗口
function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 1200,
    minHeight: 700,
    title: 'Git合并辅助',
    icon: path.join(__dirname, 'icon.ico'),
    frame: false,
    autoHideMenuBar: true,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      enableRemoteModule: false,
      preload: path.join(__dirname, 'preload.js')
    },
    show: false,
    center: true
  });

  // 加载应用
  const startUrl = isDev 
    ? 'http://localhost:3000' 
    : `file://${path.join(__dirname, '../build/index.html')}`;
  
  mainWindow.loadURL(startUrl);

  // 窗口准备好后显示
  mainWindow.once('ready-to-show', () => {
    mainWindow.show();
    if (isDev) {
      mainWindow.webContents.openDevTools();
    }
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  mainWindow.webContents.on('console-message', (event, level, message, line, sourceId) => {
    const levelMap = { 0: 'LOG', 1: 'WARN', 2: 'ERROR', 3: 'INFO', 4: 'DEBUG' };
    const levelName = levelMap[level] || 'LOG';
    const prefix = `[Renderer] ${sourceId}:${line}`;
    switch (levelName) {
      case 'ERROR':
        console.error(prefix, message);
        break;
      case 'WARN':
        console.debug(prefix, message);
        break;
      default:
        console.debug(prefix, message);
    }
  });
}

/**
 * 解析 git 实例：cwd 为空或就是主仓库时返回主实例；
 * 只有本会话登记过的 worktree 路径才允许创建独立实例（防止任意目录操作）。
 */
function getGitAt(cwd) {
  if (!cwd) return currentGit;
  if (currentProjectPath && normalizePath(cwd) === normalizePath(currentProjectPath)) {
    return currentGit;
  }
  const registered = findRegisteredPath(worktreeRegistry, cwd);
  if (!registered) {
    console.warn(`[getGitAt] 未登记的临时工作区路径，回退主仓库: ${cwd}`);
    return currentGit;
  }
  return createGitInstance(registered);
}

/** 把渲染进程传入的 cwd 收敛到合法的项目/临时工作区路径 */
function resolveWorktreeCwd(cwd) {
  if (!cwd) return currentProjectPath;
  const registered = findRegisteredPath(worktreeRegistry, cwd);
  if (registered) return registered;
  if (currentProjectPath && normalizePath(cwd) === normalizePath(currentProjectPath)) return currentProjectPath;
  console.warn(`[resolveWorktreeCwd] 未登记的路径，回退主仓库: ${cwd}`);
  return currentProjectPath;
}

/** 切换/关闭项目前清理遗留的临时工作区（先 prune 再删目录） */
async function disposeWorktrees() {
  if (worktreeRegistry.size === 0) return;
  try {
    if (currentGit) await currentGit.raw(['worktree', 'prune']);
  } catch {
    // 忽略：旧项目可能已被移动/删除
  }
  for (const wtPath of worktreeRegistry) {
    try {
      await fsPromises.rm(wtPath, { recursive: true, force: true });
    } catch {
      // 忽略：交给系统临时目录清理
    }
  }
  worktreeRegistry.clear();
}

/**
 * 清理磁盘上遗留的临时工作区目录。
 *
 * 应用被强制关闭/崩溃时，并行遴选创建的 worktree 来不及走移除流程，
 * 会在临时目录里留下完整的一份工作区副本，同时 .git/worktrees 里残留元数据
 * （残留元数据还会让后续 worktree 操作报 "already registered"）。
 * 每次打开项目时兜底清理一次，只动本工具自己的 worktreeRoot。
 */
async function cleanupOrphanWorktrees() {
  const root = worktreeRoot();
  let entries = [];
  try {
    if (!fs.existsSync(root)) return;
    entries = fs.readdirSync(root);
  } catch {
    return;
  }
  if (entries.length === 0) return;

  // 先让 git 忘掉已失效的工作区记录（元数据残留会导致后续 add 失败）
  try {
    if (currentGit) await currentGit.raw(['worktree', 'prune']);
  } catch {
    // 忽略：仓库可能已不可用
  }

  let removed = 0;
  for (const name of entries) {
    try {
      await fsPromises.rm(path.join(root, name), { recursive: true, force: true });
      removed += 1;
    } catch {
      // 忽略：文件可能仍被占用，留给系统临时目录清理
    }
  }
  console.debug(`[cleanupOrphanWorktrees] 已清理 ${removed}/${entries.length} 个遗留临时工作区`);
}

// 创建绑定到指定项目路径的 simple-git 实例（各模块共用的超时与环境配置）
function createGitInstance(projectPath) {
  return simpleGit(projectPath, {
    config: [],
    timeout: {
      block: 60000,
    },
    spawnOptions: {
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: '0',
        GIT_ASKPASS: '',
      }
    }
  });
}

// 打开项目
async function openProject(projectPath) {
  const timestamp = formatTimestamp();
  console.debug(`[${timestamp}] [openProject] 开始打开项目: ${projectPath}`);

  try {
    // 切换项目前清理上一项目遗留的临时工作区
    await disposeWorktrees();

    // 检查是否为Git仓库
    console.debug(`[${timestamp}] [openProject] 检查是否为Git仓库...`);
    const isGitRepo = await checkGitRepository(projectPath);

    if (!isGitRepo) {
      console.error(`[${timestamp}] [openProject] 错误: 选中的目录不是Git仓库`);
      dialog.showErrorBox('错误', '选中的目录不是Git仓库');
      return { success: false, error: '不是Git仓库' };
    }

    // 初始化Git
    console.debug(`[${timestamp}] [openProject] 初始化Git仓库...`);
    currentGit = createGitInstance(projectPath);
    currentProjectPath = projectPath;

    // 兜底清理上次异常退出遗留的临时工作区（含 .git/worktrees 元数据）
    await cleanupOrphanWorktrees();

    // 获取项目信息
    console.debug(`[${timestamp}] [openProject] 获取项目信息...`);
    const projectInfo = await getProjectInfo(projectPath);
    console.debug(`[${timestamp}] [openProject] 项目信息:`, JSON.stringify(projectInfo, null, 2));
    
    // 添加到最近项目列表
    console.debug(`[${timestamp}] [openProject] 添加到最近项目列表...`);
    addToRecentProjects(projectPath, projectInfo.name);

    // 通知渲染进程
    console.debug(`[${timestamp}] [openProject] 发送项目打开事件到渲染进程`);
    mainWindow.webContents.send('project-opened', {
      path: projectPath,
      info: projectInfo
    });

    console.debug(`[${timestamp}] [openProject] 项目打开成功`);
    return { success: true, project: projectInfo };
  } catch (error) {
    console.error(`[${timestamp}] [openProject] 打开项目失败:`, error);
    dialog.showErrorBox('错误', `打开项目失败: ${error.message}`);
    return { success: false, error: error.message };
  }
}

// 切换当前激活项目（多页签模式下切换页签时调用）
// 与 openProject 的区别：不发送 project-opened 事件、不更新最近项目列表、不弹错误框
async function setActiveProject(projectPath) {
  const timestamp = formatTimestamp();
  console.debug(`[${timestamp}] [setActiveProject] 切换激活项目: ${projectPath}`);

  try {
    // 切换激活项目前清理上一项目遗留的临时工作区
    await disposeWorktrees();

    // 项目已在本会话中打开过，通常无需重新校验；
    // 仍做一次轻量校验，防止项目目录在页签存活期间被删除导致后续操作指向无效路径
    const isGitRepo = await checkGitRepository(projectPath);
    if (!isGitRepo) {
      console.error(`[${timestamp}] [setActiveProject] 错误: 项目目录已不可用`);
      return { success: false, error: '项目目录已不可用' };
    }

    currentGit = createGitInstance(projectPath);
    currentProjectPath = projectPath;
    console.debug(`[${timestamp}] [setActiveProject] 激活项目切换完成`);
    return { success: true };
  } catch (error) {
    console.error(`[${timestamp}] [setActiveProject] 切换激活项目失败:`, error);
    return { success: false, error: error.message };
  }
}

// 检查是否为Git仓库
async function checkGitRepository(dirPath) {
  try {
    const gitDir = path.join(dirPath, '.git');
    await fsPromises.access(gitDir);
    return true;
  } catch {
    let currentDir = path.dirname(dirPath);
    while (currentDir !== path.dirname(currentDir)) {
      try {
        const gitDir = path.join(currentDir, '.git');
        await fsPromises.access(gitDir);
        return true;
      } catch {
        currentDir = path.dirname(currentDir);
      }
    }
    return false;
  }
}

// 获取项目信息
async function getProjectInfo(projectPath) {
  const git = simpleGit(projectPath, {
    config: [],
    timeout: {
      block: 60000,
    },
    spawnOptions: {
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: '0',
        GIT_ASKPASS: '',
      }
    }
  });
  const remotes = await git.getRemotes(true);
  const branchSummary = await git.branchLocal();
  
  return {
    name: path.basename(projectPath),
    path: projectPath,
    currentBranch: branchSummary.current,
    branches: branchSummary.all,
    remotes: remotes
  };
}

// 添加到最近项目列表（存储在独立的 git-merge-assistant-projects.json 中）
function addToRecentProjects(projectPath, projectName) {
  projectStore.addRecentProject(projectPath, projectName);
}

// IPC通信处理（薄层：委托给各模块注册函数）
function setupIpcHandlers() {
  // 共享依赖上下文
  const getGit = () => currentGit;
  const getProjectPath = () => currentProjectPath;

  // 注册各模块 IPC handlers
  registerGitHandlers(ipcMain, { getGit, getProjectPath, getGitAt });
  registerGitVersionHandlers(ipcMain, { getGit, getProjectPath, getGitAt });
  registerGitLabHandlers(ipcMain, { getGit, getProjectPath });
  registerSystemHandlers(ipcMain, {
    mainWindow,
    store,
    projectStore,
    getProjectPath,
    getLogFilePath,
    openProject,
    setActiveProject
  });
  registerRemoteRepoHandlers(ipcMain, { getGit });
  registerVersionJsonHandlers(ipcMain, { getGit, getProjectPath, getGitAt, resolveWorktreeCwd });
  registerWorktreeHandlers(ipcMain, {
    getGit,
    getProjectPath,
    registry: worktreeRegistry
  });
  registerAiConflictHandlers(ipcMain, {
    getGit,
    getProjectPath,
    getGitAt,
    resolveWorktreeCwd,
    getWindow: () => mainWindow
  });
  updateController = registerUpdaterHandlers(ipcMain, {
    getWindow: () => mainWindow
  });
}

// 应用生命周期
app.whenReady().then(() => {
  createWindow();
  setupIpcHandlers();

  // 启动后延迟静默检查更新：网络不可达时静默结束（仅日志），下次启动再检查
  setTimeout(() => {
    if (updateController) {
      updateController.checkForUpdatesSilently();
    }
  }, 8000);

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });
});

app.on('window-all-closed', () => {
  closeLogger();
  app.quit();
  // 如果 3 秒后进程仍未退出（有挂起的异步操作），强制退出
  setTimeout(() => {
    app.exit(0);
  }, 3000);
});
