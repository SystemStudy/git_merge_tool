import React, { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import { App as AntApp, ConfigProvider, Layout, theme as antdTheme } from 'antd';
import { BranchesOutlined } from '@ant-design/icons';
import MainWorkspace from './components/MainWorkspace';
import WorkspaceErrorBoundary from './components/WorkspaceErrorBoundary';
import CustomTitleBar from './components/CustomTitleBar';
import AppSidebar, { BATCH_MR_VIEW_KEY } from './components/AppSidebar';
import BatchMergeRequestsView from './components/BatchMergeRequestsView';
import SettingsView from './components/SettingsView';
import UpdateManager from './components/UpdateManager';
import { useWorkspaceLayout } from './hooks/useWorkspaceLayout';
import { getTheme, DEFAULT_THEME_ID } from './themes';
import { bindFeedback, message } from './utils/feedback';
import './App.css';
import './theme.css';

const { Content } = Layout;

/**
 * 把 antd App 上下文里的 message / modal 实例注册到 utils/feedback，
 * 让业务代码里的提示与确认弹窗跟随当前主题（静态方法不消费 ConfigProvider）。
 */
const FeedbackBridge = () => {
  const { message: messageApi, modal: modalApi } = AntApp.useApp();
  useEffect(() => {
    bindFeedback({ message: messageApi, modal: modalApi });
  }, [messageApi, modalApi]);
  return null;
};

// 从其他软件切回本应用时触发刷新的最小间隔：连续 Alt+Tab、开关 DevTools、
// 系统对话框（选目录 / 提示框）引起的焦点往返不重复请求 Git
const FOCUS_REFRESH_THROTTLE_MS = 2000;

// 「打开中」锁的占位值：选择目录对话框期间还没有最终路径，但同样不允许并发打开其它项目
const SELECTING_DIRECTORY_LOCK = '__selecting_directory__';

function App() {
  // 当前画布内容：{ kind: 'project', path } | { kind: 'batch-mr' } | { kind: 'settings' } | null
  const [activeView, setActiveView] = useState(null);
  // 已在本会话打开过的项目（面板保持挂载，切换时保留选择/滚动/后台任务状态）
  const [openProjects, setOpenProjects] = useState([]);
  // 批量合并请求视图一旦打开就保持挂载，切换到项目时任务继续在后台执行
  const [batchMrMounted, setBatchMrMounted] = useState(false);

  const [recentProjects, setRecentProjects] = useState([]);
  const [projectsLoading, setProjectsLoading] = useState(true);
  const [selectingDirectory, setSelectingDirectory] = useState(false);
  const [settings, setSettings] = useState({});
  const [settingsRevision, setSettingsRevision] = useState(0);
  // 每个项目/功能的任务状态：key -> { state: 'running'|'success'|'error', message, updatedAt }
  const [statuses, setStatuses] = useState({});
  // 应用窗口是否处于聚焦状态：状态灯只在「用户没在看这个视图」时显示，
  // 窗口失焦（切到其它软件）时即使正在看该项目也要显示执行中 / 完成状态。
  const [windowFocused, setWindowFocused] = useState(() => (
    typeof document === 'undefined'
      ? true
      : document.visibilityState !== 'hidden' && document.hasFocus()
  ));
  // 页签重新进入时的刷新令牌：path -> number
  const [refreshTokens, setRefreshTokens] = useState({});

  // 当前主题 id（见 src/themes.js）：默认玻璃拟态，启动时从设置里恢复
  const [themeId, setThemeId] = useState(DEFAULT_THEME_ID);
  const currentTheme = getTheme(themeId);
  // 界面字体设置（应用设置 → 字体）：字体为空表示跟随主题默认字体，字号单位 px
  const uiFontFamily = typeof settings.uiFontFamily === 'string' ? settings.uiFontFamily.trim() : '';
  const uiFontSize = Math.min(20, Math.max(10, Math.round(Number(settings.uiFontSize) || 14)));
  const fontStack = useMemo(() => {
    const base = currentTheme.antd.fontFamily || 'sans-serif';
    return uiFontFamily ? `"${uiFontFamily}", ${base}` : base;
  }, [currentTheme, uiFontFamily]);
  const themeConfig = useMemo(() => ({
    algorithm: currentTheme.dark ? antdTheme.darkAlgorithm : antdTheme.defaultAlgorithm,
    token: {
      ...currentTheme.antd,
      // 字体 / 字号来自应用设置，覆盖主题默认值（antd 组件与自定义样式保持一致）
      fontFamily: fontStack,
      fontSize: uiFontSize,
    },
  }), [currentTheme, fontStack, uiFontSize]);

  const { layout: workspaceLayout, updateLayout } = useWorkspaceLayout();

  // 主进程已同步的激活项目路径：避免重复调用 set-active-project
  const syncedPathRef = useRef(null);
  // 最新一次期望激活的项目路径：丢弃被后续切换取代的过期同步结果
  const desiredPathRef = useRef(null);
  // 「打开中」锁：非 null 表示已有一次 projects.open 正在执行（值为项目路径或目录选择占位值），
  // 防止并发打开导致主进程 Git 上下文与界面画布错位
  const openingProjectPathRef = useRef(null);
  // 本次打开/选择目录期望触发的 project-opened 事件路径：用于丢弃非预期的打开事件
  const pendingOpenPathRef = useRef(null);
  // 最近一次在途的 set-active-project 目标：切换速度快于 IPC 返回时，
  // 即使 syncedPathRef 恰好等于目标路径也要重新同步，保证主进程上下文最终落到最新期望
  const pendingActivePathRef = useRef(null);
  // 已激活过的项目：首次打开时 MainWorkspace 自身会完成初始化，无需再触发刷新
  const everActiveRef = useRef(new Set());
  const activeViewRef = useRef(activeView);
  activeViewRef.current = activeView;
  const openProjectsRef = useRef(openProjects);
  openProjectsRef.current = openProjects;
  const statusesRef = useRef(statuses);
  statusesRef.current = statuses;
  const windowFocusedRef = useRef(windowFocused);
  windowFocusedRef.current = windowFocused;
  // 上次「切回应用」触发刷新的时间戳（节流用）
  const focusThrottleRef = useRef(0);

  // ---------------- 设置 ----------------

  const loadSettings = useCallback(async () => {
    try {
      const stored = await window.electronAPI.settings.get();
      setSettings(stored || {});
      if (stored?.themeId) setThemeId(stored.themeId);
    } catch (error) {
      // 忽略：使用默认主题与默认设置
    }
  }, []);

  useEffect(() => {
    loadSettings();
  }, [loadSettings]);

  const isMac = window.electronAPI?.platform === 'darwin';

  // 把主题的 CSS 变量写到 <html> 上：自定义样式全部引用 --app-* 变量，
  // 写入根节点后弹层（Drawer / Modal 渲染在 body 下）也能读到同一套变量。
  // 字体设置（字体族 / 字号）最后覆盖主题默认值，保证两处来源一致。
  useEffect(() => {
    const root = document.documentElement;
    Object.entries(currentTheme.vars).forEach(([name, value]) => {
      root.style.setProperty(name, value);
    });
    root.style.setProperty('--app-font', fontStack);
    root.style.setProperty('--app-font-size', `${uiFontSize}px`);
    root.setAttribute('data-theme', currentTheme.id);
    root.setAttribute('data-platform', window.electronAPI?.platform || '');
  }, [currentTheme, fontStack, uiFontSize]);

  // 打开设置前所在的画布内容：保存 / 关闭后回到这里
  const settingsReturnViewRef = useRef(null);

  // 打开应用设置：作为画布视图展示，并记住返回位置
  const openSettingsView = useCallback(() => {
    const current = activeViewRef.current;
    if (current?.kind === 'settings') return;
    settingsReturnViewRef.current = current || null;
    setActiveView({ kind: 'settings' });
  }, []);

  // 关闭应用设置：不保存本次调整（表单随组件卸载丢弃），回到进入设置前的画布
  const closeSettingsView = useCallback(() => {
    const returnView = settingsReturnViewRef.current;
    settingsReturnViewRef.current = null;
    // 返回的项目可能已在设置打开期间被移出工作区
    if (returnView?.kind === 'project') {
      const exists = openProjectsRef.current.some((item) => item.path === returnView.path);
      setActiveView(exists ? returnView : null);
      return;
    }
    setActiveView(returnView || null);
  }, []);

  const handleSaveSettings = useCallback(async (newSettings) => {
    try {
      await window.electronAPI.settings.save(newSettings);
      setSettings(newSettings);
      if (newSettings.themeId) setThemeId(newSettings.themeId);
      // 通知已挂载的项目面板重新读取设置（分支列表 / Agent 配置等）
      setSettingsRevision((prev) => prev + 1);
      message.success('设置已保存');
      closeSettingsView();
    } catch (error) {
      message.error('保存设置失败: ' + error.message);
    }
  }, [closeSettingsView]);

  // ---------------- 最近项目 ----------------

  const loadRecentProjects = useCallback(async () => {
    try {
      const list = await window.electronAPI.projects.getRecent();
      setRecentProjects(Array.isArray(list) ? list : []);
    } catch (error) {
      console.error('加载最近项目失败:', error);
    } finally {
      setProjectsLoading(false);
    }
  }, []);

  useEffect(() => {
    loadRecentProjects();
  }, [loadRecentProjects]);

  // ---------------- 画布 / 主进程 Git 上下文 ----------------

  // 把项目加入画布（已存在则只更新激活视图）
  const openProjectInCanvas = useCallback((path, info) => {
    if (!path) return;
    setOpenProjects((prev) => {
      if (prev.some((item) => item.path === path)) {
        return prev.map((item) => (
          item.path === path && info ? { ...item, info: { ...item.info, ...info } } : item
        ));
      }
      return [...prev, { path, info: info || { name: path } }];
    });
    setActiveView({ kind: 'project', path });
  }, []);

  // 把主进程 Git 上下文同步到指定项目；返回是否可就绪（失败时已提示用户）
  const ensureActiveProject = useCallback(async (path) => {
    // 已同步且没有其它在途同步时直接可用；若有在途同步（可能是其它项目的过期请求），
    // 仍要重新同步一次，避免「A -> B -> A」快速切换时主进程上下文停在 B
    if (syncedPathRef.current === path && pendingActivePathRef.current === null) return true;
    pendingActivePathRef.current = path;
    const result = await window.electronAPI?.projects.setActive(path);
    if (pendingActivePathRef.current === path) pendingActivePathRef.current = null;
    if (result && !result.success) {
      console.warn('切换激活项目失败:', result.error);
      syncedPathRef.current = null; // 允许下次重试
      message.warning('切换项目失败: ' + result.error);
      return false;
    }
    // 请求期间用户已切换到其它项目：本次结果已过期。此时不能写 syncedPathRef，
    // 否则会把主进程实际激活的项目记成旧项目，导致后续 git IPC 落到错误的上下文。
    // 最新一次切换会由它自己的 ensureActiveProject 完成同步（必要时会重新下发 set-active）。
    if (desiredPathRef.current !== path) {
      console.warn('[App] 丢弃过期的项目激活结果:', path, '当前期望:', desiredPathRef.current);
      return false;
    }
    syncedPathRef.current = path;
    return true;
  }, []);

  // 递增项目的 refreshToken：通知该面板重新读取仓库最新状态
  const bumpRefreshToken = useCallback((path) => {
    setRefreshTokens((prev) => ({ ...prev, [path]: (prev[path] || 0) + 1 }));
  }, []);

  // 监听主进程的项目打开事件（选择目录、外部触发打开都会走这里）
  useEffect(() => {
    const handleProjectOpenedEvent = (data) => {
      if (!data?.path) return;
      // 事件必须与本次预期打开的项目一致才切换画布：主进程 openProject 已串行化，
      // 但窗口丢弃/迟到的事件若直接覆盖，会让界面切到非预期项目、与 Git 上下文错位。
      const expected = pendingOpenPathRef.current || activeViewRef.current?.path;
      if (expected && expected !== data.path) {
        console.warn('[App] 忽略非当前预期的 project-opened 事件:', data.path, '当前预期:', expected);
        // 仍刷新最近项目列表（主进程确实打开了该项目），但不切换视图、不覆盖同步记录
        loadRecentProjects();
        return;
      }
      // openProject 内部已把主进程 git 上下文切到该项目，这里同步记录，
      // 避免随后的激活 effect 再调用一次 set-active-project
      syncedPathRef.current = data.path;
      openProjectInCanvas(data.path, data.info);
      loadRecentProjects();
    };
    const unsubscribe = window.electronAPI?.on?.('project-opened', handleProjectOpenedEvent);
    return () => {
      if (typeof unsubscribe === 'function') unsubscribe();
    };
  }, [openProjectInCanvas, loadRecentProjects]);

  // 切换激活项目时同步主进程的当前项目（所有 git IPC 都基于主进程唯一的当前项目）；
  // 同步完成后递增 refreshToken，令面板重新读取仓库最新状态。
  // 首次激活不递增：MainWorkspace 挂载时已自行完成首屏初始化。
  // 依赖只用「项目路径」而非 activeView 对象：重复点击同一项目不会触发多余刷新。
  const activeProjectPath = activeView?.kind === 'project' ? activeView.path : null;
  useEffect(() => {
    const path = activeProjectPath;
    if (!path) return;

    const firstActivation = !everActiveRef.current.has(path);
    everActiveRef.current.add(path);
    desiredPathRef.current = path;

    (async () => {
      const ready = await ensureActiveProject(path);
      // 期间用户又切换了视图，丢弃本次过期结果，避免刷新到错误的项目
      if (desiredPathRef.current !== path) return;
      if (!ready) return;
      if (!firstActivation) bumpRefreshToken(path);
    })();
  }, [activeProjectPath, bumpRefreshToken, ensureActiveProject]);

  // 跟踪应用窗口的聚焦状态（含最小化 / 切到其它软件 / DevTools 抢焦点）。
  // 状态灯是否显示依赖它：窗口失焦时，即使正停留在该项目上也要显示任务状态。
  useEffect(() => {
    const syncWindowFocus = () => {
      setWindowFocused(
        document.visibilityState !== 'hidden' && document.hasFocus()
      );
    };
    syncWindowFocus();
    window.addEventListener('focus', syncWindowFocus);
    window.addEventListener('blur', syncWindowFocus);
    document.addEventListener('visibilitychange', syncWindowFocus);
    return () => {
      window.removeEventListener('focus', syncWindowFocus);
      window.removeEventListener('blur', syncWindowFocus);
      document.removeEventListener('visibilitychange', syncWindowFocus);
    };
  }, []);

  // 从其他软件切回本应用时，重读当前激活项目的仓库最新状态
  useEffect(() => {
    const handleBackToApp = async () => {
      if (document.visibilityState === 'hidden') return;
      const view = activeViewRef.current;
      if (!view || view.kind !== 'project') return;

      const now = Date.now();
      if (now - focusThrottleRef.current < FOCUS_REFRESH_THROTTLE_MS) return;
      focusThrottleRef.current = now;

      if (!(await ensureActiveProject(view.path))) return;
      // 期间已切换视图，放弃本次刷新（新视图会自行刷新）
      if (activeViewRef.current?.path !== view.path) return;
      bumpRefreshToken(view.path);
    };

    window.addEventListener('focus', handleBackToApp);
    document.addEventListener('visibilitychange', handleBackToApp);
    return () => {
      window.removeEventListener('focus', handleBackToApp);
      document.removeEventListener('visibilitychange', handleBackToApp);
    };
  }, [bumpRefreshToken, ensureActiveProject]);

  // 正在执行任务的项目：只要有一个项目处于 running，就禁止切换 Git 上下文，
  // 否则后台任务后续的 git 命令会落到另一个项目上。
  const findRunningProject = useCallback(() => {
    const entries = Object.entries(statusesRef.current || {});
    const running = entries.find(([key, value]) => (
      key !== BATCH_MR_VIEW_KEY && value?.state === 'running'
    ));
    return running ? running[0] : null;
  }, []);

  const canSwitchToProject = useCallback((path) => {
    const runningPath = findRunningProject();
    if (runningPath && runningPath !== path) {
      message.warning('当前有项目正在执行任务，请等待完成后再切换或打开其它项目');
      return false;
    }
    return true;
  }, [findRunningProject]);

  // 打开最近项目：已挂载的直接切换视图；未挂载的先通知主进程打开
  const handleSelectProject = useCallback(async (projectOrPath) => {
    const projectPath = typeof projectOrPath === 'string' ? projectOrPath : projectOrPath?.path;
    if (!projectPath) return;

    if (activeViewRef.current?.kind === 'project' && activeViewRef.current.path === projectPath) {
      return;
    }
    if (!canSwitchToProject(projectPath)) return;

    if (openProjectsRef.current.some((item) => item.path === projectPath)) {
      setActiveView({ kind: 'project', path: projectPath });
      return;
    }

    // 「打开中」锁：主进程 openProject 已是串行队列，渲染层也不允许并发发起，
    // 否则后发起的打开可能先返回，界面画布与 Git 上下文会错位
    if (openingProjectPathRef.current) {
      message.warning('正在打开项目，请稍候');
      return;
    }

    openingProjectPathRef.current = projectPath;
    pendingOpenPathRef.current = projectPath;
    try {
      const result = await window.electronAPI.projects.open(projectPath);
      if (result.success) {
        // openProject 内部已切换主进程 git 上下文；画布与最近项目主要由
        // 'project-opened' 事件刷新，这里再显式打开一次作为兜底（幂等）
        desiredPathRef.current = projectPath;
        syncedPathRef.current = projectPath;
        openProjectInCanvas(projectPath, result.project);
      } else {
        message.error(result.error || '打开项目失败');
      }
    } catch (error) {
      message.error('打开项目失败: ' + error.message);
    } finally {
      openingProjectPathRef.current = null;
      pendingOpenPathRef.current = null;
    }
  }, [canSwitchToProject, openProjectInCanvas]);

  // 左上角「选择项目目录」：与原欢迎页按钮行为一致
  const handleSelectDirectory = useCallback(async () => {
    if (!canSwitchToProject(null)) return;
    // 与最近项目打开共用「打开中」锁：目录选择对话框期间也不允许并发打开，
    // 避免两次 openProject 的结果在画布上互相覆盖
    if (openingProjectPathRef.current) {
      message.warning('正在打开项目，请稍候');
      return;
    }

    openingProjectPathRef.current = SELECTING_DIRECTORY_LOCK;
    pendingOpenPathRef.current = null;
    setSelectingDirectory(true);
    try {
      const projectPath = await window.electronAPI.projects.selectDirectory();
      if (!projectPath) return;
      // 记下本次期望打开的路径：project-opened 事件与它一致时才切换画布
      pendingOpenPathRef.current = projectPath;
      const result = await window.electronAPI.projects.open(projectPath);
      if (result.success) {
        // 画布与最近项目由 'project-opened' 事件刷新，这里显式打开作为兜底（幂等）
        desiredPathRef.current = projectPath;
        syncedPathRef.current = projectPath;
        openProjectInCanvas(projectPath, result.project);
      } else {
        message.error(result.error || '打开项目失败');
      }
    } catch (error) {
      message.error('打开项目失败: ' + error.message);
    } finally {
      openingProjectPathRef.current = null;
      pendingOpenPathRef.current = null;
      setSelectingDirectory(false);
    }
  }, [canSwitchToProject, openProjectInCanvas]);

  // ---------------- 任务状态 ----------------

  /**
   * 判断某个状态 key（项目路径 / 批量合并请求视图）是否正被用户看着：
   * 应用窗口聚焦，且当前画布就是该项目或该功能视图。
   * 此时不需要状态灯——用户能直接看到任务结果弹窗与进度。
   */
  const isFocusedViewKey = useCallback((key) => {
    if (!key) return false;
    // 直接读取实时焦点（而不是 state）：任务可能恰好在窗口失焦的同一刻结束，
    // 此时 state 还没随 blur 事件重渲染，用 state 会误判成「用户正看着」
    const windowIsFocused = typeof document === 'undefined'
      ? windowFocusedRef.current
      : document.visibilityState !== 'hidden' && document.hasFocus();
    if (!windowIsFocused) return false;
    const view = activeViewRef.current;
    if (!view) return false;
    if (view.kind === 'project') return view.path === key;
    if (view.kind === 'batch-mr') return key === BATCH_MR_VIEW_KEY;
    return false;
  }, []);

  /**
   * 写入任务状态。
   * dismissed=true 表示这盏「完成灯」已经不需要再提示用户（例如任务结束时用户正看着该项目）：
   * 状态本身仍保留（视图内展示、执行中互斥判断需要它），但侧边栏不再显示完成灯。
   */
  const recordTaskStatus = useCallback((key, state, detail, dismissed = false) => {
    if (!key) return;
    if (!state || state === 'idle') {
      setStatuses((prev) => {
        if (!(key in prev)) return prev;
        const next = { ...prev };
        delete next[key];
        return next;
      });
      return;
    }
    setStatuses((prev) => ({
      ...prev,
      [key]: {
        state,
        message: detail || '',
        updatedAt: Date.now(),
        dismissed: Boolean(dismissed),
      },
    }));
  }, []);

  /**
   * 把已结束（成功 / 异常）的状态标记为「已看过」，不再在侧边栏显示。
   * 执行中的状态不处理：它既用于状态灯，也用于「有任务在执行时禁止切换 Git 上下文」。
   */
  const dismissSettledStatus = useCallback((key) => {
    if (!key) return;
    setStatuses((prev) => {
      const current = prev[key];
      if (!current || current.state === 'running' || current.dismissed) return prev;
      return { ...prev, [key]: { ...current, dismissed: true } };
    });
  }, []);

  const handleProjectTaskStatus = useCallback((path, state, detail) => {
    // 任务在「用户正看着该项目」时结束：直接标记为已看过，
    // 否则之后切走会冒出一盏早已在结果弹窗里看过的旧灯
    const dismissed = state !== 'running'
      && state !== 'idle'
      && isFocusedViewKey(path);
    recordTaskStatus(path, state, detail, dismissed);
  }, [isFocusedViewKey, recordTaskStatus]);

  const handleBatchTaskStatus = useCallback((state, detail) => {
    const dismissed = state !== 'running'
      && state !== 'idle'
      && isFocusedViewKey(BATCH_MR_VIEW_KEY);
    recordTaskStatus(BATCH_MR_VIEW_KEY, state, detail, dismissed);
  }, [isFocusedViewKey, recordTaskStatus]);

  // 重新获取焦点（切回项目 / 切回批量视图 / 窗口重新聚焦）后，
  // 自动清除对应视图残留的完成状态灯
  useEffect(() => {
    if (!windowFocused) return;
    const view = activeView;
    if (view?.kind === 'project') {
      dismissSettledStatus(view.path);
    } else if (view?.kind === 'batch-mr') {
      dismissSettledStatus(BATCH_MR_VIEW_KEY);
    }
  }, [windowFocused, activeView, dismissSettledStatus]);

  // 侧边栏（项目行 + 批量合并请求入口）显示的状态：
  // 已看过（dismissed）与当前正在查看的视图都不出灯——其余项目 / 窗口失焦时照常显示
  const visibleStatuses = useMemo(() => {
    const focusedKey = (() => {
      if (!windowFocused) return null;
      if (activeView?.kind === 'project') return activeView.path;
      if (activeView?.kind === 'batch-mr') return BATCH_MR_VIEW_KEY;
      return null;
    })();
    const next = {};
    Object.entries(statuses).forEach(([key, value]) => {
      if (!value) return;
      if (value.dismissed) return;
      if (key === focusedKey) return;
      next[key] = value;
    });
    return next;
  }, [statuses, windowFocused, activeView]);

  // ---------------- 工作区操作 ----------------

  const handleRemoveProject = useCallback(async (projectOrPath) => {
    const projectPath = typeof projectOrPath === 'string' ? projectOrPath : projectOrPath?.path;
    if (!projectPath) return;
    if (statusesRef.current[projectPath]?.state === 'running') {
      message.warning('该项目正在执行任务，请等待完成后再移除');
      return;
    }

    try {
      await window.electronAPI.projects.remove(projectPath);
      setRecentProjects((prev) => prev.filter((item) => item.path !== projectPath));
      setOpenProjects((prev) => prev.filter((item) => item.path !== projectPath));
      setStatuses((prev) => {
        if (!(projectPath in prev)) return prev;
        const next = { ...prev };
        delete next[projectPath];
        return next;
      });
      setActiveView((prev) => (
        prev?.kind === 'project' && prev.path === projectPath ? null : prev
      ));
      if (syncedPathRef.current === projectPath) syncedPathRef.current = null;
      message.success('已从工作区移除');
    } catch (error) {
      message.error('移除项目失败: ' + error.message);
    }
  }, []);

  const handleSelectBatchMr = useCallback(() => {
    setBatchMrMounted(true);
    setActiveView({ kind: 'batch-mr' });
  }, []);

  // 工作区拖拽排序：先乐观更新界面，再异步落库（主进程只调整顺序，不增删项目）
  const handleReorderProjects = useCallback((orderedPaths) => {
    if (!Array.isArray(orderedPaths) || orderedPaths.length === 0) return;

    setRecentProjects((prev) => {
      const byPath = new Map(prev.map((item) => [item.path, item]));
      const next = [];
      orderedPaths.forEach((projectPath) => {
        const item = byPath.get(projectPath);
        if (item) {
          next.push(item);
          byPath.delete(projectPath);
        }
      });
      // 顺序里缺失的项目保持原有相对顺序追加到末尾，避免数据丢失
      prev.forEach((item) => {
        if (byPath.has(item.path)) next.push(item);
      });
      return next;
    });

    const reorder = window.electronAPI?.projects?.reorder;
    if (typeof reorder === 'function') {
      reorder(orderedPaths).catch((error) => {
        console.warn('[App] 保存项目排序失败:', error.message);
        message.warning('项目排序保存失败，重启后可能丢失');
      });
    }
  }, []);

  // ---------------- 渲染 ----------------

  const activeProject = activeView?.kind === 'project'
    ? openProjects.find((item) => item.path === activeView.path)
    : null;
  const titleProjectName = activeView?.kind === 'batch-mr'
    ? '合并请求批量'
    : activeView?.kind === 'settings'
      ? '应用设置'
      : activeProject?.info?.name || null;

  return (
    <ConfigProvider theme={themeConfig}>
      {/* antd App 提供带主题上下文的 message / modal 实例（静态方法不消费 ConfigProvider） */}
      <AntApp>
        <FeedbackBridge />
        <UpdateManager />
        <Layout className="app-layout">
        {/* macOS 使用原生交通灯融入侧边栏，不再渲染 Windows 风格顶部栏 */}
        {!isMac && <CustomTitleBar projectName={titleProjectName} />}
        <Content className="app-content">
          <div className="app-shell">
            <AppSidebar
              activeView={activeView}
              recentProjects={recentProjects}
              projectsLoading={projectsLoading}
              layout={workspaceLayout}
              onLayoutChange={updateLayout}
              onReorderProjects={handleReorderProjects}
              // 只传「需要提示」的状态：当前正在查看的项目/视图不出灯
              statuses={visibleStatuses}
              onSelectProject={handleSelectProject}
              onSelectBatchMr={handleSelectBatchMr}
              onSelectDirectory={handleSelectDirectory}
              selectingDirectory={selectingDirectory}
              onOpenSettings={openSettingsView}
              onRemoveProject={handleRemoveProject}
            />

            <main className="app-main">
              <div className="canvas-stack">
                {openProjects.map((project) => (
                  <div
                    key={project.path}
                    className={`canvas-panel ${
                      activeView?.kind === 'project' && activeView.path === project.path
                        ? 'is-active'
                        : ''
                    }`}
                  >
                    <WorkspaceErrorBoundary viewName={project.info?.name || '项目工作区'}>
                      <MainWorkspace
                        project={project}
                        refreshToken={refreshTokens[project.path]}
                        settingsRevision={settingsRevision}
                        onOpenSettings={openSettingsView}
                        onTaskStatus={handleProjectTaskStatus}
                      />
                    </WorkspaceErrorBoundary>
                  </div>
                ))}

                {batchMrMounted && (
                  <div className={`canvas-panel ${activeView?.kind === 'batch-mr' ? 'is-active' : ''}`}>
                    <WorkspaceErrorBoundary viewName="合并请求批量">
                      <BatchMergeRequestsView
                        settings={settings}
                        status={statuses[BATCH_MR_VIEW_KEY]}
                        onStatusChange={handleBatchTaskStatus}
                      />
                    </WorkspaceErrorBoundary>
                  </div>
                )}

                {/* 应用设置：画布视图；关闭即卸载，未保存的调整随之丢弃 */}
                {activeView?.kind === 'settings' && (
                  <div className="canvas-panel is-active">
                    <WorkspaceErrorBoundary viewName="应用设置">
                      <SettingsView
                        settings={settings}
                        onSave={handleSaveSettings}
                        onCancel={closeSettingsView}
                        themeId={themeId}
                        onThemeChange={setThemeId}
                        onSettingsChange={setSettings}
                      />
                    </WorkspaceErrorBoundary>
                  </div>
                )}

                {!activeView && (
                  <div className="canvas-empty">
                    <span className="canvas-empty-icon">
                      <BranchesOutlined />
                    </span>
                    <div className="canvas-empty-title">从左侧工作区选择项目</div>
                    <div className="canvas-empty-desc">
                      或点击「选择项目目录」打开一个新的 Git 项目
                    </div>
                  </div>
                )}
              </div>
            </main>
          </div>
        </Content>
        </Layout>
      </AntApp>
    </ConfigProvider>
  );
}

export default App;
