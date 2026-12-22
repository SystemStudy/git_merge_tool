# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.
始终使用中文和我对话
## Build & Run Commands

```bash
# Install dependencies
npm install

# Development (React hot-reload + Electron)
# 用 GET 等待 dev server 首次编译完成再启动 Electron（http:// 的 HEAD 探测会被
# history fallback 提前放行）；--dev-server 允许主进程在端口暂不可用时短暂重试，
# 避免端口交接竞态导致直接回退旧 build/index.html
npm run electron-dev

# Start Electron alone (reuses an already-running React dev server on localhost:3000;
# if the dev server is down, falls back to build/index.html instead of a white screen)
npm run electron

# Build React app
npm run build

# Build Windows installer (NSIS, stable channel)
npm run electron-build-win

# Build macOS DMG + ZIP (stable channel)
npm run electron-build-mac

# 开发环境更新源服务器（localhost:8899 托管 dist/，模拟生产更新服务器）
npm run update-server

# Run tests
npm test
```

> 提示：Windows PowerShell 控制台中文乱码源自代码页 936（GBK）解码 UTF-8 日志（日志文件本身为 UTF-8，
> 位于 `%APPDATA%\LandrayGitTool\logs`），执行 `chcp 65001` 后重跑即可正常显示。

## Architecture

Three-layer Electron app for Git branch merge operations with GitLab MR integration:

### 1. Electron Main Process (`public/electron.js`)
- All Git operations via `simple-git` (cherry-pick, push, fetch, checkout, stash, branch management)
- `electron-store` for settings persistence (recent projects, GitLab config, branch presets)
- GitLab API integration via `axios` (create MR, test token)
- Console logger (`build/logger.js`) hijacks `console.*` and writes to temp directory
- Build output goes to `build/`; final packages go to `dist/`

### 2. Preload Bridge (`public/preload.js`)
- `contextBridge.exposeInMainWorld('electronAPI', ...)` provides a typed API surface
- Categories: `projects`, `settings`, `git`, `gitlab`, `system`, `on` (event listeners)
- All IPCs are invoke/handle pattern (async, promise-based)

### 3. React Renderer (`src/`)
- **`App.js`** — 侧边栏 + 画布布局：左侧固定 `AppSidebar`，中间画布只呈现当前选中的项目或功能；
  打开过的项目面板保持挂载（`display:none` 切换），因此切换视图不会丢失选择、也不打断后台任务
- 布局为「无缝」风格：shell 无内边距/间距，侧边栏与画布 flush 相接；区域之间用
  `--app-section-bg`（各主题定义、与底色接近的分割色）+ `--app-border` 细分隔线区分，不使用留白
- **`AppSidebar`** — 品牌 / 「选择项目目录」/ 额外功能区（合并请求批量）/ 工作区（`WorkspaceTree`）/ 应用设置
- **`SettingsView`** — 应用设置作为画布视图展示（不再用右侧抽屉）：底部「保存设置」+ 右侧「关闭」，
  关闭即卸载组件、放弃本次未保存的调整，并回到进入设置前的画布（项目内的 `onOpenSettings` 也走这里）
- 界面字体：`settings.uiFontFamily`（空=跟随主题/系统）与 `settings.uiFontSize`（px，10–20）；
  系统字体由主进程 `system-list-fonts` 读取（Windows 用 GDI+ 字体家族，失败回退注册表；macOS/Linux 用 fontconfig）
- 全局反馈统一走 `src/utils/feedback.js`：`message` / `modal` 由 `<AntApp>`（antd App）+ `FeedbackBridge`
  绑定，拿到的实例消费 ConfigProvider 主题（静态 `message.xxx` / `Modal.confirm` 不跟随主题）；
  `modal.*` 会自动追加 `app-themed-modal` class
- 弹窗样式统一用 `components/AppModal.css`（`.app-themed-modal`）：背景/边框/圆角/字号全部引用 `--app-*`
  变量，合并提交、强制推送、分支切换、确认框、toast 均与当前主题一致
- 字体应用的落点：antd `ConfigProvider` token（fontFamily/fontSize）、`:root` 的 `--app-font` / `--app-font-size`；
  自定义样式统一用 `var(--app-font-size)` 及 `calc(...)` 派生字号，未显式设置字号的文本继承 `body`
- **`WorkspaceTree`** — 最近项目按文件夹分组，支持拖放归属、文件夹/项目拖拽排序（拖到行边缘排序、拖到文件夹中间放入）、
  新建子文件夹、重命名/删除、搜索；每行显示任务状态灯（黄=执行中，绿=完成，红=异常），
  但**正在被查看的项目/视图不出灯**：只有切到其它项目、或应用窗口失焦时才显示；
  切回项目 / 窗口重新聚焦时完成灯自动清除（`statuses[key].dismissed`）
- 最近项目顺序由用户手动拖拽决定：新项目追加到末尾，打开已存在的项目不会自动置顶
  （`public/project-store.js` 的 `addRecentProject` / `reorderRecentProjects`）
- **`BatchMergeRequestsView`** — 合并请求批量通过（原弹窗改为画布视图），挂载后常驻，可后台执行
- **`MainWorkspace`** — 单个项目的核心工作区：提交列表（分页、搜索、作者过滤）、合并类型选择
  （bug/test/release/custom）、目标分支勾选，以及遴选推送、创建合并分支、检测冲突/变更/版本
- 「指定分支合并」(custom) 的目标仓库与目标分支：分支区域前先选目标仓库（`git-get-remotes`，
  默认 origin，项目其它远程仓库为候选项，**不再自动识别分支所属仓库**），目标分支只从该仓库读取
  （`git-get-remote-branches`：`ls-remote --heads` 实时查询，失败回退 `refs/remotes/<remote>/*`
  并在界面提示可能滞后），只能多选、默认不选，切换仓库即清空；推送与创建合并请求一律使用
  选中的仓库 + 选中的分支（MR 的项目路径按该仓库 URL 解析）
- 任务状态由其操作 hooks 通过 `onTaskResult` 回调上报到 `App`，再写入左侧状态灯；
  状态灯只在「用户没在看该视图」时显示：窗口聚焦且画布就是该项目/该功能时隐藏，
  任务在该视图内结束则直接标记 `dismissed`（不产生旧灯），窗口重新聚焦或切回时清除完成灯
- 合并提交（压缩）：选中 ≥2 条且包含最新提交的连续提交后，工具栏出现「合并提交」；弹窗默认
  标题=最早选中提交的标题、描述=其余选中提交标题；主进程 `git-squash-commits` 用
  `git reset --soft <earliest>^` + `commit` 压缩（暂存区需干净、不自动推送），失败会回滚 HEAD
- 合并提交支持「切换分支」视图下操作：目标分支不是仓库当前分支时，主进程先记录操作前分支 →
  `checkout` 目标分支 → 压缩 → 无论成功失败都切回操作前分支（跨分支时要求工作区无未提交改动；
  目标分支必须是本地分支）；渲染层跨分支时先弹确认，弹窗内提示「先切换、完成后自动切回」
- 合并提交的远程联动：`git-get-branch-push-status` 判断选中提交是否已推送（用
  `git branch -r --contains`，不要用 `merge-base --is-ancestor`——simple-git 会吞掉退出码 1），
  检测的目标分支由参数指定（默认当前分支），未 checkout 的分支也能检测；
  已推送时先确认再压缩，压缩成功后弹「强制推送远程分支」：必须输入「确认」才能确定，
  主进程 `git-force-push-branch` 用 `--force-with-lease` 推送指定分支（非当前分支时按
  `refs/heads/<branch>` 推送，无需为了推送再 checkout）

### 工作区布局持久化
- 文件夹树与项目归属保存在 `git-merge-assistant-projects.json` 的 `workspaceLayout` 字段
  （`public/project-store.js`，写入前统一做数据校验/环路清理）
- 渲染进程通过 `projects.getWorkspaceLayout / saveWorkspaceLayout` 读写（见 `public/preload.js`）

### 首屏加载
- 打开项目后 `MainWorkspace` 只发一次 `git.bootstrap`（`git-bootstrap` IPC）：主进程并发执行
  `git branch -a` / `git config` / `rev-parse`，再读取提交列表，一次返回设置、当前分支、用户、提交
- 分支列表首屏不请求：首屏完成后空闲 400ms 在后台预取；打开分支切换弹窗时**立即弹出**，
  列表内显示“正在加载分支列表…”，数据返回后填充（不再等 IPC 才弹窗）
- 分支切换弹窗使用 `react-window` 虚拟列表（固定行高 44），上千分支也只渲染可见行；
  键盘上下移动通过 `listRef.scrollToRow` 保证选中项可见
- 当前分支用 `git rev-parse --abbrev-ref HEAD`，不再用会扫描工作区的 `git status`
- 提交记录不读取 `%b` 正文（无使用方）；`openProject` 的 `getProjectInfo` 只返回名称/路径
- 首屏期间渲染骨架（头部/操作面板），只在提交列表内加载中，不再整屏 Spin
- `bootstrap` 支持 `branch` 参数：用户手动切换查看分支后，窗口重新聚焦 / 切回项目触发的刷新
  会带着该分支读取提交，不会把视图切回仓库当前分支；只有点击「回到当前分支」才跟随仓库当前分支
- 「刷新远程提交记录」点击时先用主进程 `git-check-remote-update`（`git ls-remote --heads`
  与本地 `refs/remotes/<remote>/<branch>` 比较 sha，不 fetch、不下载对象、不改引用）探测
  当前查看分支：远程无更新则消息提示且不 fetch；有更新（或无法判断：无远程 / 探测失败 /
  8 秒超时）时执行 `git fetch <remote>` 并重载分支与提交；fetch 成功后提示本次拉取到的新提交数
  （对比当前查看分支的远程跟踪引用 fetch 前后）与更新的远程引用数；探测与同步期间不弹加载窗，
  只在刷新按钮上显示 loading。**注意：`git fetch` 只更新 `refs/remotes/<remote>/<branch>`，
  不会前进本地分支**；因此刷新后（以及远程无更新但列表还在看本地分支时）提交列表、分页加载、
  全量搜索与重新聚焦后的 bootstrap 都按远程跟踪引用读取（`commitListSourceRef` + bootstrap 的
  `ref` 参数），否则 fetch 到的新提交不会出现在列表里。刷新不修改本地分支/工作区；切换查看分支、
  合并提交（改写本地历史）后数据源重置回本地分支
- Git 网络命令的「本机代理」兜底（`public/ipc-handlers/git-proxy-fallback.js`）：开发者本机 Git
  全局配置的 `http.proxy`/`https.proxy`（如本地代理工具）可能拦截内网 GitLab（返回 404，git 报
  `repository '...' not found`），而绕过代理直连正常。网络类 git 命令（ls-remote、fetch、push、
  pull、force-sync、worktree push-ref、前端检查预检 fetch、远程仓库连接测试等）首次按原配置执行，
  失败且检测到存在代理配置时自动附带 `-c http.proxy= -c https.proxy=` 直连重试一次，仍失败才抛首次错误；
  `createGitInstance` 的 `allowConfig` 已放行这两个配置键。没有代理配置时不重试

### Key Dependencies
- 主进程运行时依赖（保留在 `dependencies`，会随安装包分发）：`simple-git` (Git)、`electron-store` (config)、
  `axios` (GitLab API)、`archiver` (log export as ZIP)、`electron-updater`、`electron-log`、`electron-is-dev`
- 渲染层/构建/测试依赖（放在 `devDependencies`，由 webpack 打进 `build/`，不随安装包分发）：
  `react`、`react-dom`、`react-router-dom`、`antd`、`react-window`、`fuzzysort`、`web-vitals`、
  `react-scripts`、`@testing-library/*`
- 打包机上必须安装 devDependencies（用 `npm ci --include=dev`，不要 `--omit=dev`），否则 `npm run build` 找不到 `react-scripts`

### Git Merge Flow
Three merge types configured in settings (each has target branch lists):
1. **提测 (test)** → cherry-pick + push to smoke branches
2. **入库 (release)** → create merge branch + push + auto GitLab MR
3. **Bug提测 (bug)** → cherry-pick + push to bugfix branches

## 安全边界与已知豁免

> **适用前提（重要）**：LandrayGitTool 是蓝凌软件**内部使用**的 Git 合并辅助工具，
> **不对外网分发、不对外网提供服务**。本章节记录的所有安全决策都只在这个前提下成立。

### 使用边界（必须遵守）

- 安装包（`dist/` 产物）**仅在内部内网流转**，不得上传到公共渠道（GitHub Releases、公开网盘、
  应用商店、论坛等），也不得提供给公司外部人员。
- 自动更新源（`package.json` → `build.publish.url`，当前为
  `https://mkenv.ywork.me/mkenv/gitMergeVersion/`）**必须仅内网可达，禁止公网部署**；
  `latest.yml` 等更新元数据与安装包同源存放。
- 工具会把 GitLab Personal Access Token 等敏感配置持久化在本机（electron-store），
  且日志可能被导出（`archiver` 打包日志 ZIP）；对外提供任何截图/日志/安装包前先脱敏。

### 已评审但决定暂不修复的风险

#### 1. 自动更新代码签名校验被关闭（P0-1，风险接受）

- 现状：`public/ipc-handlers/ipc-updater.js` 中 `autoUpdater.verifyUpdateCodeSignature = async () => null`，
  即 electron-updater 不校验更新包的数字签名，内网更新源下发的任何包都会被接受。
- 决定：**暂不修复**。理由：公司内部使用工具，更新源在公司内网，暂不引入代码签名证书与签名发布流水线。
- 风险接受条件：更新服务器仅内网可达（见「使用边界」），更新源与安装包一律不得暴露到公网。
- 风险后果提示：内网一旦被攻破或更新源被篡改，存在下发恶意更新包进而执行任意代码的风险；
  在非内网环境（含办公网以外的网络）不具备任何安全性保证。

#### 2. electron-builder 打包白名单缺陷，工程目录可能被打进安装包（P0-2，风险接受）

- 现状：`package.json` 的 `build.files` 配置不完整（`build/**/*` + `node_modules/**/*`），
  可能导致源码、日志等本不该分发的内容随安装包一起进入 asar。
- 决定：**暂不修复**。理由：内部工具、不对外分发，接受该风险。
- 风险接受条件：安装包仅在内网流转、不得上传公共渠道（见「使用边界」）。
- 风险后果提示：安装包体积偏大，asar 内可能包含源码/日志等内部信息，不要对外提供安装包。

### 对外分发前的强制修复清单

如未来需要外网分发 / 对外提供服务，**必须先完成以下修复**，不得带着上述豁免对外发布：

1. 恢复自动更新签名校验：`verifyUpdateCodeSignature` 使用真实校验逻辑，并配置代码签名证书与发布签名流水线；
2. 修正 `electron-builder` 的 `build.files` 白名单：只打入运行必需产物（`build/**/*` + 生产依赖），排除源码/日志；
3. 保持生产构建关闭 sourcemap（`.env.production` 中 `GENERATE_SOURCEMAP=false`，不得改回 `true`）；
4. 复核依赖安全（`npm audit`），确认无 high/critical 已知漏洞；
5. 更新源改为公网可用的 HTTPS + 签名校验链路，并补充更新包完整性校验。

### 本次已完成的加固

- 生产构建关闭 sourcemap：新增 `.env.production`（`GENERATE_SOURCEMAP=false`），避免 `.map`（含完整源码）
  随安装包分发（此前 asar 内约 2,519 个 `.map`、约 66.62MiB）。
- 升级存在已知 high/critical 漏洞的运行时依赖：`simple-git` 升至 `^4.0.1`、`axios` 升至 `^1.20.0`。
- 依赖分类修正：仅主进程真实 `require` 的 7 个包保留在 `dependencies`，渲染层/构建/测试依赖移入
  `devDependencies`，避免被 electron-builder 当作生产依赖打进安装包。
