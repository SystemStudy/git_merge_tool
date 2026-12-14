# Git合并辅助工具 - Electron + React 版本

基于 Electron 和 React 技术栈开发的 Git 合并辅助桌面应用程序，完整迁移原 landray-idea-webstorm 插件功能。

## 功能特性

### 核心功能
- **可视化分支合并界面** - 直观查看和管理 Git 分支
- **智能提交历史管理** - 分页加载、搜索过滤、作者筛选
- **多目标分支支持** - 支持同时向多个分支创建合并分支
- **GitLab 深度集成** - 自动创建合并请求(MR)
- **Cherry-pick 功能** - 精确选择提交进行合并，支持批量操作
- **智能 Stash 管理** - 自动检测、创建、恢复未提交更改
- **冲突检测** - 提前检测合并冲突

### 项目管理
- **目录选择** - 从本地文件系统选择 Git 项目目录
- **项目记忆** - 自动记录最近打开的项目
- **快速访问** - 从历史记录快速重新打开项目
- **记录管理** - 支持删除项目记录（不影响本地文件）

## 技术栈

- **Electron** - 跨平台桌面应用框架
- **React 18** - 用户界面开发
- **Ant Design** - UI 组件库
- **simple-git** - Git 操作库
- **electron-store** - 本地数据持久化

## 安装和运行

### 开发环境

```bash
# 进入项目目录
cd git-merge-assistant

# 安装依赖
npm install

# 启动开发服务器（同时启动 React 和 Electron）
npm run electron-dev
```

- `npm run electron-dev` 会同时启动 React dev server（`http://localhost:3000`）和 Electron。
- 若已单独运行 `npm start`，另开一个终端执行 `npm run electron` 即可（Electron 会加载该开发服务器）。
- Electron 启动时会先探测 `http://localhost:3000`：探测到开发服务器就加载它；探测不到会自动回退加载
  `build/index.html`（启动日志会给出提示），不会再出现白屏。

### 运行构建产物

```bash
# 先构建 React 产物（输出到 build/ 目录）
npm run build

# 再启动 Electron（加载 build/index.html）
npm run electron
```

开发服务器未启动时，`npm run electron` 会自动回退加载构建产物；若开发服务器与构建产物都不可用，
应用会弹出「无法启动界面」错误框并显示说明页，而不是白屏无反馈。

### Windows 控制台中文乱码

- 日志文件本身是 UTF-8 编码，路径为 `%APPDATA%\LandrayGitTool\logs`（按天分片，如 `2025-01-01.log`），
  用文本编辑器打开时中文显示正常。
- PowerShell 默认代码页为 936（GBK），用它解码 UTF-8 的控制台输出就会产生乱码——这是控制台解码问题，
  与代码本身无关。
- 解决方式：在 PowerShell 中先执行 `chcp 65001` 切换到 UTF-8 代码页，再启动应用；或使用 Windows Terminal
  并把终端编码设置为 UTF-8。

### 生产构建

```bash
# 构建 Windows 安装包（NSIS，正式版）
npm run electron-build-win

# 构建 macOS 应用（DMG + ZIP，正式版）
npm run electron-build-mac

# 构建所有平台
npm run electron-pack

# 开发环境更新源服务器（localhost:8899 托管 dist/，模拟生产更新服务器）
npm run update-server
```

构建完成后，安装包位于 `dist` 目录（安装版 + 更新元数据）：
- **Windows**
  - `LandrayGitTool-Setup-1.0.0.exe` - NSIS 安装程序
  - `latest.yml` - 更新元数据（electron-updater 使用）
- **macOS**
  - `LandrayGitTool-1.0.0.dmg` - DMG 安装包
  - `LandrayGitTool-1.0.0-mac.zip` - ZIP 压缩包（自动更新使用）
  - `latest-mac.yml` - 更新元数据（electron-updater 使用）

### 自动更新

- 应用启动后约 8 秒静默检查更新；发现新版本会弹窗提示，网络不可达时静默忽略（下次启动再检查）
- 设置抽屉 → "检查更新"按钮可手动检查（网络不可达时会提示）
- 只发布正式版：固定走 latest 通道（`latest.yml`），不提供测试版通道
- 生产更新源：`https://mkenv.ywork.me/mkenv/gitMergeVersion/`（构建产物需手动上传；该源**必须仅内网可达，禁止公网部署**）
- 开发环境使用本地更新源：先 `npm run electron-build-win` 构建，再 `npm run update-server`（localhost:8899）

## 安全说明

本工具为**公司内部使用**的 Git 合并辅助工具，**仅限内网使用，不对外网分发、不对外网提供服务**。

- 安装包（`dist/` 产物）仅在内部内网流转，**不得上传公共渠道**（GitHub Releases、公开网盘、应用商店等），
  也不得提供给公司外部人员；
- 自动更新源（`https://mkenv.ywork.me/mkenv/gitMergeVersion/`）**必须仅内网可达，禁止公网部署**。

两项已评审但决定**暂不修复**的风险（自动更新代码签名校验关闭、electron-builder 打包白名单缺陷）
及其风险接受条件、使用约束，以及“未来需外网分发前的强制修复清单”，统一记录在
[CLAUDE.md 的「安全边界与已知豁免」章节](CLAUDE.md#安全边界与已知豁免)中，请务必阅读。

> 若未来需要对外分发，必须先完成：恢复更新包签名校验、修正打包白名单、保持关闭 sourcemap、复核依赖漏洞。

## 使用说明

### 首次使用

1. 启动应用后，点击"选择项目目录"按钮
2. 在文件浏览器中选择一个 Git 仓库目录
3. 应用会自动加载项目信息并显示提交历史

### 主要操作流程

1. **选择提交** - 在提交列表中勾选要合并的提交
2. **选择合并类型** - 提测/入库/Bug提测/自定义/临时选择
3. **选择目标分支** - 勾选要合并到的目标分支
4. **执行操作** - 点击"遴选&Push"或"创建合并分支"

### 设置配置

点击右上角的"设置"按钮，可以配置：

- **GitLab 设置** - 服务器地址和访问令牌
- **分支配置** - 各类型对应的目标分支列表
- **常规设置** - 业务线、默认选项等

### 菜单功能

- **文件** → 打开项目 / 刷新 / 退出
- **Git 操作** → Fetch / Pull
- **设置** → 应用设置
- **帮助** → 使用说明 / 关于

## 项目结构

```
git-merge-assistant/
├── public/                 # 静态资源
│   ├── electron.js        # Electron 主进程
│   ├── preload.js         # 预加载脚本
│   └── index.html         # HTML 模板
├── src/
│   ├── components/        # React 组件
│   │   ├── AppSidebar.jsx      # 左侧边栏（选择目录 / 额外功能 / 工作区 / 设置）
│   │   ├── WorkspaceTree.jsx   # 工作区文件夹树（拖放归属、状态灯）
│   │   ├── TaskStatusLight.jsx # 任务状态灯（执行中 / 完成 / 异常）
│   │   ├── BatchMergeRequestsView.jsx # 合并请求批量通过（画布视图）
│   │   └── MainWorkspace.js    # 项目工作区（画布内容）
│   ├── hooks/             # 业务逻辑 hooks
│   ├── utils/             # 工具函数
│   ├── App.js             # 应用入口（侧边栏 + 画布布局）
│   ├── index.js           # 渲染进程入口
│   └── index.css          # 全局样式
├── package.json           # 项目配置
└── README.md              # 说明文档
```

## 与原插件功能对比

| 功能 | 原 IDEA 插件 | Electron 版本 |
|------|-------------|---------------|
| 项目选择 | WebStorm 工作空间 | 文件系统目录选择 |
| 项目记忆 | IDE 最近项目 | electron-store 持久化 |
| 分支管理 | ✓ | ✓ |
| 提交历史 | ✓ | ✓ |
| Cherry-pick | ✓ | ✓ |
| 创建合并分支 | ✓ | ✓ |
| GitLab MR | ✓ | ✓ |
| 冲突检测 | ✓ | ✓ |
| Stash 管理 | ✓ | ✓ |

## 系统要求

### Windows
- Windows 10 或更高版本
- 已安装 Git
- 网络连接（用于 GitLab 集成）

### macOS
- macOS 10.13 (High Sierra) 或更高版本
- 已安装 Git
- 网络连接（用于 GitLab 集成）

## 注意事项

1. **删除项目记录** - 仅移除软件中的记录，不会删除本地实际项目文件
2. **GitLab 令牌** - 需要具有 `api` 权限的 Personal Access Token
3. **首次使用** - 建议先配置 GitLab 设置以使用完整功能

## 开发计划

- [ ] 深色主题支持
- [ ] 多语言支持
- [ ] 更多 Git 托管平台集成（GitHub、Gitee 等）
- [ ] 提交对比视图
- [ ] 分支图形化展示

## 许可证

MIT License

## 作者

蓝凌软件
