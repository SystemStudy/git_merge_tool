# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.
始终使用中文和我对话
## Build & Run Commands

```bash
# Install dependencies
npm install

# Development (React hot-reload + Electron)
npm run electron-dev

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
  新建子文件夹、重命名/删除、搜索；每行显示任务状态灯（黄=执行中，绿=完成，红=异常）
- 最近项目顺序由用户手动拖拽决定：新项目追加到末尾，打开已存在的项目不会自动置顶
  （`public/project-store.js` 的 `addRecentProject` / `reorderRecentProjects`）
- **`BatchMergeRequestsView`** — 合并请求批量通过（原弹窗改为画布视图），挂载后常驻，可后台执行
- **`MainWorkspace`** — 单个项目的核心工作区：提交列表（分页、搜索、作者过滤）、合并类型选择
  （bug/test/release/custom）、目标分支勾选，以及遴选推送、创建合并分支、检测冲突/变更/版本
- 任务状态由其操作 hooks 通过 `onTaskResult` 回调上报到 `App`，再写入左侧状态灯
- 合并提交（压缩）：选中 ≥2 条且包含最新提交的连续提交后，工具栏出现「合并提交」；弹窗默认
  标题=最早选中提交的标题、描述=其余选中提交标题；主进程 `git-squash-commits` 用
  `git reset --soft <earliest>^` + `commit` 压缩（仅当前已 checkout 分支、暂存区需干净、不自动推送），
  失败会回滚 HEAD
- 合并提交的远程联动：`git-get-branch-push-status` 判断选中提交是否已推送（用
  `git branch -r --contains`，不要用 `merge-base --is-ancestor`——simple-git 会吞掉退出码 1）；
  已推送时先确认再压缩，压缩成功后弹「强制推送远程分支」：必须输入「确认」才能确定，
  主进程 `git-force-push-branch` 用 `--force-with-lease` 推送当前分支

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

### Key Dependencies
- `antd` (UI components), `react-window` (virtualized lists), `simple-git` (Git), `electron-store` (config), `axios` (GitLab API), `archiver` (log export as ZIP)

### Git Merge Flow
Three merge types configured in settings (each has target branch lists):
1. **提测 (test)** → cherry-pick + push to smoke branches
2. **入库 (release)** → create merge branch + push + auto GitLab MR
3. **Bug提测 (bug)** → cherry-pick + push to bugfix branches
