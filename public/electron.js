const { app, BrowserWindow, ipcMain, dialog } = require('electron');
const isDev = require('electron-is-dev');
const path = require('path');
const Store = require('electron-store');
const { simpleGit } = require('simple-git');
const fs = require('fs');
const fsPromises = require('fs').promises;
const http = require('http');
const { initLogger, logRendererMessage, getLogFilePath, closeLogger } = require('./logger');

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
const registerFrontendCheckHandlers = require('./ipc-handlers/ipc-frontend-check');
const projectStore = require('./project-store');

// 禁用 git 的交互式凭证提示：在子进程环境层面关闭，避免 git 在无终端环境下阻塞等待输入
// （GIT_TERMINAL_PROMPT=0 让需要交互式凭证的操作直接失败返回错误；GIT_ASKPASS='' 禁用外部 askpass）。
// 注意：simple-git 4.x 收窄了 spawnOptions（仅透传 uid/gid），spawnOptions.env 会被静默丢弃；
// 且 4.x 默认会从子进程环境中移除所有受保护的 GIT_* 变量，只有列入 allowEnvironment 白名单的才保留。
// 因此必须写入 process.env，并在 createGitInstance 的 allowEnvironment 中放行这两个变量。
process.env.GIT_TERMINAL_PROMPT = '0';
process.env.GIT_ASKPASS = '';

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
      // 界面主题 id（见 src/themes.js）：默认玻璃拟态
      themeId: 'glassmorphism',
      // 界面字体：uiFontFamily 为空表示跟随系统/主题字体；uiFontSize 单位为 px
      uiFontFamily: '',
      uiFontSize: 14,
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

// 项目上下文切换串行队列：openProject / setActiveProject 都会改写全局
// currentGit / currentProjectPath，而它们内部有多个 await（清理 worktree、
// 校验仓库、清理遗留目录）。两个 IPC 并发时完成顺序不确定，会导致主进程
// 全局上下文与渲染层当前页签错位（甚至操作到别的项目）。这里把两者的
// 主体逻辑按 IPC 调用顺序串行执行，前序任务失败也不阻塞后续任务。
let projectSwitchChain = Promise.resolve();

function enqueueProjectSwitch(task) {
  const run = projectSwitchChain.then(task, task); // 前序失败也继续
  projectSwitchChain = run.then(() => undefined, () => undefined);
  return run;
}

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

// 等待 dev server 首次编译的最长时间（首次编译 1~2 分钟，留足余量）
const DEV_SERVER_WAIT_MS = 5 * 60 * 1000;
// electron-dev 启动器会传 --dev-server：允许在端口暂不可用时短暂重试，
// 覆盖「旧 dev server 正在退出、新 dev server 尚未监听」的端口交接竞态。
const DEV_SERVER_RETRY_MS = 15 * 1000;
const launchedByElectronDev = process.argv.includes('--dev-server');

/**
 * 探测开发服务器状态（区分「未启动」与「已启动但仍在编译」）：
 * - 'ok'      ：已收到正常响应，可以 loadURL；
 * - 'pending' ：端口可连接但请求挂起（或返回 5xx），CRA 正在首次编译；
 * - 'down'    ：连接失败，dev server 未启动。
 *
 * 只探测「可以连接」还不够：CRA 首次编译期间请求会一直挂起，
 * 若此时直接回退 build，用户会一直看到旧产物、误以为热更新失效。
 */
function probeDevServerState(url, timeoutMs = 1500) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (state) => {
      if (settled) return;
      settled = true;
      resolve(state);
    };
    const req = http.get(url, (res) => {
      res.resume();
      // 5xx 一般是编译中/编译失败的错误响应，仍按「未就绪」处理
      finish(res.statusCode >= 200 && res.statusCode < 500 ? 'ok' : 'pending');
    });
    req.on('error', () => finish('down'));
    req.setTimeout(timeoutMs, () => {
      req.destroy();
      // destroy 可能随后触发 error，但 settled 已置位，仍保持 pending
      finish('pending');
    });
  });
}

/**
 * 等待开发服务器编译期间显示的占位页：
 * 避免窗口长时间不出现、或先加载旧 build 让用户误判热更新失效。
 */
function devServerWaitingPage() {
  const html = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <title>Git合并辅助</title>
  <style>
    html, body { height: 100%; margin: 0; }
    body {
      display: flex; align-items: center; justify-content: center;
      font-family: -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif;
      background: #1b1c22; color: #e6e6e6;
    }
    .box { text-align: center; }
    .spinner {
      width: 34px; height: 34px; margin: 0 auto 18px;
      border: 3px solid rgba(255, 255, 255, 0.18);
      border-top-color: #4a9eff; border-radius: 50%;
      animation: spin 1s linear infinite;
    }
    @keyframes spin { to { transform: rotate(360deg); } }
    h2 { margin: 0 0 10px; font-size: 17px; font-weight: 500; }
    p { margin: 0; font-size: 13px; color: #9a9a9a; }
  </style>
</head>
<body>
  <div class="box">
    <div class="spinner"></div>
    <h2>正在启动开发服务器…</h2>
    <p>首次编译可能需要 1~2 分钟，完成后将自动进入应用。</p>
  </div>
</body>
</html>`;
  return 'data:text/html;charset=utf-8,' + encodeURIComponent(html);
}

// 确保窗口可见（幂等）：加载失败时 ready-to-show 可能不触发，
// 若只依赖该事件会导致窗口一直隐藏（表现为白屏）。
function ensureWindowVisible() {
  if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.isVisible()) {
    mainWindow.show();
  }
}

/**
 * 加载主界面（异步执行，不阻塞窗口创建与其他初始化）：
 * - 开发环境（未打包）：先探测 localhost:3000，可用则加载 dev server；
 *   不可用则回退加载构建产物 build/index.html；
 * - 生产环境（打包）：加载 build/index.html；
 * - 两者都不可用：弹错误框并加载内联提示页，避免用户只看到白屏无反馈。
 */
async function loadMainContent() {
  if (!mainWindow) return;
  const buildIndexPath = path.join(__dirname, '../build/index.html');
  const hasBuild = fs.existsSync(buildIndexPath);
  // 统一用 IPv4 回环地址：CRA 默认监听 0.0.0.0，避免 localhost 解析到未监听的 ::1
  const devUrl = 'http://127.0.0.1:3000';

  if (isDev) {
    let devState = await probeDevServerState(devUrl);
    if (!mainWindow) return;

    if (devState === 'down' && launchedByElectronDev) {
      // electron-dev 场景：dev server 可能刚由 npm start 启动，或旧实例正在退出。
      // 此时先短暂重试，而不是立即回退旧 build。
      console.warn('[main] 开发服务器暂不可用，等待其启动...');
      await mainWindow.loadURL(devServerWaitingPage());
      const retryDeadline = Date.now() + DEV_SERVER_RETRY_MS;
      while (Date.now() < retryDeadline) {
        await new Promise((resolve) => setTimeout(resolve, 1000));
        if (!mainWindow || mainWindow.isDestroyed()) return;
        devState = await probeDevServerState(devUrl);
        if (devState !== 'down') break;
      }
    }

    if (devState === 'pending') {
      // dev server 已启动但仍在首次编译：等待编译完成再进入开发模式。
      // 此时绝不能直接回退 build——否则窗口会一直加载旧产物，
      // 用户改代码后看不到任何热更新效果，很难察觉真正原因。
      console.warn('[main] 检测到开发服务器正在编译，等待编译完成后加载...');
      await mainWindow.loadURL(devServerWaitingPage());
      const deadline = Date.now() + DEV_SERVER_WAIT_MS;
      while (Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 1000));
        if (!mainWindow || mainWindow.isDestroyed()) return;
        devState = await probeDevServerState(devUrl);
        if (devState === 'ok') break;
        if (devState === 'down') {
          // 编译期间 dev server 被关闭：不再空等，走下面的回退逻辑
          console.warn('[main] 等待编译期间开发服务器已退出');
          break;
        }
      }
      if (devState === 'ok') {
        await mainWindow.loadURL(devUrl);
        console.log('[main] 开发服务器编译完成，已加载开发模式');
        return;
      }
    }

    if (devState === 'ok') {
      await mainWindow.loadURL(devUrl);
      return;
    }

    console.warn('[main] 未检测到开发服务器（localhost:3000），尝试加载构建产物 build/index.html');
    if (hasBuild) {
      await mainWindow.loadFile(buildIndexPath);
      console.warn('[main] 已加载构建产物。如需开发模式请使用 npm run electron-dev');
      return;
    }
    // 两者都不可用：明确提示，避免白屏无反馈
    dialog.showErrorBox(
      '无法启动界面',
      '未检测到开发服务器（localhost:3000），且未找到构建产物 build/index.html。\n\n' +
      '请使用以下任一方式启动：\n' +
      '1) 开发模式: npm run electron-dev\n' +
      '2) 先构建再运行: npm run build 然后 npm run electron'
    );
    await mainWindow.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(
      '<html><body style="font-family:sans-serif;padding:40px"><h2>无法加载界面</h2>' +
      '<p>未检测到开发服务器（localhost:3000），且未找到构建产物。</p>' +
      '<p>请使用 <code>npm run electron-dev</code> 启动开发模式，或先运行 <code>npm run build</code>。</p></body></html>'
    ));
    return;
  }

  // 生产（打包）环境：保持加载构建产物
  await mainWindow.loadFile(buildIndexPath);
}

// 创建主窗口
function createWindow() {
  const isMac = process.platform === 'darwin';

  mainWindow = new BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 1200,
    minHeight: 700,
    title: 'Git合并辅助',
    icon: path.join(__dirname, 'icon.ico'),
    // macOS 使用原生隐藏标题栏 + 交通灯融入左侧边栏；Windows/Linux 保持无边框自定义标题栏
    ...(isMac
      ? {
          titleBarStyle: 'hidden',
          trafficLightPosition: { x: 16, y: 16 },
        }
      : {
          frame: false,
          autoHideMenuBar: true,
        }),
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      enableRemoteModule: false,
      preload: path.join(__dirname, 'preload.js')
    },
    show: false,
    center: true
  });

  // 窗口准备好后显示
  mainWindow.once('ready-to-show', () => {
    ensureWindowVisible();
    if (isDev) {
      mainWindow.webContents.openDevTools();
    }
  });

  // 加载失败兜底：只记录日志并确保窗口可见（不重复弹错误框，避免与 loadMainContent 的 catch 叠加）
  mainWindow.webContents.on('did-fail-load', (event, errorCode, errorDescription, validatedURL, isMainFrame) => {
    // 只关心主框架；ERR_ABORTED(-3) 表示加载被新的导航中断，不是真正的加载失败
    if (!isMainFrame || errorCode === -3) return;
    console.error(`[main] 页面加载失败: ${errorDescription} (${errorCode}) ${validatedURL}`);
    ensureWindowVisible();
  });

  mainWindow.webContents.on('console-message', logRendererMessage);

  // 加载应用：异步执行，不阻塞窗口创建与其他初始化
  loadMainContent()
    .catch((error) => {
      console.error('[main] 界面加载失败:', error);
      dialog.showErrorBox('界面加载失败', String(error && error.message ? error.message : error));
    })
    .finally(ensureWindowVisible);

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

/**
 * 解析 git 实例：cwd 为空或就是主仓库时返回主实例；
 * 只有本会话登记过的 worktree 路径才允许创建独立实例（防止任意目录操作）。
 *
 * 安全约束：未登记的 cwd 一律抛错，绝不回退到主仓库。
 * 否则 reset --hard / cherry-pick-abort / merge-abort 等破坏性操作
 * 会因渲染进程传入的路径未被登记而静默落到当前主仓库上。
 * 各 IPC handler 已有 try/catch，异常会以 IPC 错误返回渲染层（调用方已有 catch）。
 */
function getGitAt(cwd) {
  if (!cwd) return currentGit;
  if (currentProjectPath && normalizePath(cwd) === normalizePath(currentProjectPath)) {
    return currentGit;
  }
  const registered = findRegisteredPath(worktreeRegistry, cwd);
  if (!registered) {
    throw new Error('未登记的临时工作区路径，拒绝操作: ' + cwd);
  }
  return createGitInstance(registered);
}

/**
 * 把渲染进程传入的 cwd 收敛到合法的项目/临时工作区路径。
 * 安全约束同 getGitAt：未登记路径直接抛错，不得静默使用主仓库实例。
 */
function resolveWorktreeCwd(cwd) {
  if (!cwd) return currentProjectPath;
  const registered = findRegisteredPath(worktreeRegistry, cwd);
  if (registered) return registered;
  if (currentProjectPath && normalizePath(cwd) === normalizePath(currentProjectPath)) return currentProjectPath;
  throw new Error('未登记的临时工作区路径，拒绝操作: ' + cwd);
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
    // 代理兜底重试会在网络类 git 命令上临时传入 `-c http.proxy= -c https.proxy=`（绕过本机代理直连），
    // 显式放行这两个配置键，避免 simple-git 把它们当作未列入白名单的配置而告警
    allowConfig: ['http.proxy', 'https.proxy'],
    timeout: {
      block: 60000,
    },
    // simple-git 4.x：默认移除子进程环境中的受保护 GIT_* 变量，仅保留白名单内的变量，
    // 凭证提示的禁用依赖上面 process.env 的赋值；3.x 不识别该选项，会作为未知配置被忽略。
    allowEnvironment: ['GIT_TERMINAL_PROMPT', 'GIT_ASKPASS'],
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

  // 主体逻辑入队：保证全局 Git 上下文按 IPC 调用顺序切换
  return enqueueProjectSwitch(async () => {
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
  });
}

// 切换当前激活项目（多页签模式下切换页签时调用）
// 与 openProject 的区别：不发送 project-opened 事件、不更新最近项目列表、不弹错误框
async function setActiveProject(projectPath) {
  const timestamp = formatTimestamp();
  console.debug(`[${timestamp}] [setActiveProject] 切换激活项目: ${projectPath}`);

  // 主体逻辑入队：与 openProject 共用一条串行链，避免并发改写全局上下文
  return enqueueProjectSwitch(async () => {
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
  });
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
// 只返回渲染进程真正会用的字段（名称 / 路径）：原先这里还会执行
// `git remote -v` 与 `git branch`，但结果没有任何使用方，纯属打开项目时的额外开销。
function getProjectInfo(projectPath) {
  return {
    name: path.basename(projectPath),
    path: projectPath,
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
  const getSettings = () => store.get('settings') || {};

  // 注册各模块 IPC handlers
  registerGitHandlers(ipcMain, {
    getGit,
    getProjectPath,
    getGitAt,
    resolveWorktreeCwd,
    // 首屏聚合接口会顺带返回设置，避免渲染进程再多一次 IPC
    getSettings,
  });
  registerGitVersionHandlers(ipcMain, { getGit, getProjectPath, getGitAt, resolveWorktreeCwd });
  // getSettings 用于校验渲染进程传入的 GitLab 服务器地址（token 只能发往配置的 origin）
  registerGitLabHandlers(ipcMain, { getGit, getProjectPath, getSettings });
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
  // 前端代码向下合并兼容检查（只读静态检查；不修改工作区）
  registerFrontendCheckHandlers(ipcMain, {
    getGit,
    getProjectPath,
    resolveWorktreeCwd,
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
