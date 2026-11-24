import React, { useState, useEffect, useRef, useCallback } from 'react';
import { Layout, message, ConfigProvider } from 'antd';
import WelcomePage from './components/WelcomePage';
import MainWorkspace from './components/MainWorkspace';
import CustomTitleBar from './components/CustomTitleBar';
import TabBar from './components/TabBar';
import ProjectPickerTab from './components/ProjectPickerTab';
import UpdateManager from './components/UpdateManager';
import './App.css';

const { Content } = Layout;

// “新建页签”的固定 key：同时最多存在一个项目选择器页签
const PICKER_KEY = '__picker__';

// 从其他软件切回本应用时触发刷新的最小间隔：连续 Alt+Tab、开关 DevTools、
// 系统对话框（选目录 / 提示框）引起的焦点往返不重复请求 Git
const FOCUS_REFRESH_THROTTLE_MS = 2000;

function App() {
  const [tabs, setTabs] = useState([]); // { key, kind: 'project' | 'picker', path, info, refreshToken }
  const [activeKey, setActiveKey] = useState(null);
  const [loading, setLoading] = useState(false);
  const [themeColor, setThemeColor] = useState('#4F46E5');
  // 主进程已同步的激活项目路径：避免重复调用 set-active-project
  const syncedPathRef = useRef(null);
  // 最新一次期望激活的项目路径：丢弃被后续页签切换取代的过期同步结果
  const desiredPathRef = useRef(null);
  // 已激活过的页签路径：首次打开时 MainWorkspace 自身会完成初始化，无需再触发刷新
  const everActiveRef = useRef(new Set());
  const tabsRef = useRef(tabs);
  tabsRef.current = tabs;
  const activeKeyRef = useRef(activeKey);
  activeKeyRef.current = activeKey;
  // 上次“切回应用”触发刷新的时间戳（节流用）
  const focusThrottleRef = useRef(0);

  // 把项目加入页签（已存在则仅激活）
  const addOrActivateTab = useCallback((path, info) => {
    setTabs(prev => {
      if (prev.some(t => t.key === path)) return prev;
      return [...prev, { key: path, kind: 'project', path, info }];
    });
    setActiveKey(path);
  }, []);

  // 递增页签的 refreshToken：通知该页签重新读取仓库最新状态（当前分支 + 最新本地提交）
  const bumpRefreshToken = useCallback((path) => {
    setTabs(prev => prev.map(t =>
      t.key === path ? { ...t, refreshToken: (t.refreshToken || 0) + 1 } : t
    ));
  }, []);

  // 把主进程 Git 上下文同步到指定项目；返回是否可就绪（失败时已提示用户）
  const ensureActiveProject = useCallback(async (path) => {
    if (syncedPathRef.current === path) return true;
    const result = await window.electronAPI?.projects.setActive(path);
    if (result && !result.success) {
      console.warn('切换激活项目失败:', result.error);
      syncedPathRef.current = null; // 允许下次重试
      message.warning('切换项目失败: ' + result.error);
      return false;
    }
    syncedPathRef.current = path;
    return true;
  }, []);

  // 项目打开成功后的公共处理：加入页签并激活；打开真实项目后移除临时的“新建页签”
  const handleProjectOpened = useCallback((data) => {
    addOrActivateTab(data.path, data.info);
    // openProject 已把主进程 git 上下文切换到该项目，记录同步状态
    syncedPathRef.current = data.path;
    setTabs(prev => prev.filter(t => t.key !== PICKER_KEY));
  }, [addOrActivateTab]);

  // 监听主进程的项目打开事件（如外部触发打开项目）
  useEffect(() => {
    const handleProjectOpenedEvent = (data) => {
      handleProjectOpened(data);
    };

    if (window.electronAPI) {
      window.electronAPI.on('project-opened', handleProjectOpenedEvent);
    }

    return () => {
      if (window.electronAPI) {
        window.electronAPI.removeAllListeners('project-opened');
      }
    };
  }, [handleProjectOpened]);

  // 切换激活页签时，同步主进程的当前项目（所有 git IPC 都基于主进程唯一的当前项目）；
  // 同步完成后递增该页签的 refreshToken，令其重新读取仓库最新状态。
  // 首次激活页签不递增：MainWorkspace 挂载时已自行完成首屏初始化
  useEffect(() => {
    const tab = tabsRef.current.find(t => t.key === activeKey);
    if (!tab || tab.kind !== 'project') return;

    const firstActivation = !everActiveRef.current.has(tab.path);
    everActiveRef.current.add(tab.path);
    desiredPathRef.current = tab.path;

    (async () => {
      const ready = await ensureActiveProject(tab.path);
      // 期间用户又切换了页签，丢弃本次过期结果，避免刷新到错误的项目
      if (desiredPathRef.current !== tab.path) return;
      if (!ready) return;
      if (!firstActivation) bumpRefreshToken(tab.path);
    })();
  }, [activeKey, bumpRefreshToken, ensureActiveProject]);

  // 从其他软件切回本应用（窗口重新获得焦点 / 从最小化、后台恢复）时，
  // 重读当前激活项目页签的仓库最新状态，避免显示其它软件改动的旧分支与旧提交
  useEffect(() => {
    const handleBackToApp = async () => {
      if (document.visibilityState === 'hidden') return;

      const tab = tabsRef.current.find(t => t.key === activeKeyRef.current);
      if (!tab || tab.kind !== 'project') return;

      const now = Date.now();
      if (now - focusThrottleRef.current < FOCUS_REFRESH_THROTTLE_MS) return;
      focusThrottleRef.current = now;

      if (!(await ensureActiveProject(tab.path))) return;
      // 期间已切换页签，放弃本次刷新（新页签会自行刷新）
      if (activeKeyRef.current !== tab.path) return;
      bumpRefreshToken(tab.path);
    };

    window.addEventListener('focus', handleBackToApp);
    document.addEventListener('visibilitychange', handleBackToApp);
    return () => {
      window.removeEventListener('focus', handleBackToApp);
      document.removeEventListener('visibilitychange', handleBackToApp);
    };
  }, [bumpRefreshToken, ensureActiveProject]);

  useEffect(() => {
    (async () => {
      try {
        const settings = await window.electronAPI.settings.get();
        if (settings && settings.themeColor) {
          setThemeColor(settings.themeColor);
        }
      } catch (e) {
        // 忽略：使用默认色
      }
    })();
  }, []);

  const handleProjectSelect = async (projectPath) => {
    setLoading(true);
    try {
      const result = await window.electronAPI.projects.open(projectPath);
      if (result.success) {
        handleProjectOpened({ path: projectPath, info: result.project });
      } else {
        message.error(result.error || '打开项目失败');
      }
    } catch (error) {
      message.error('打开项目失败: ' + error.message);
    } finally {
      setLoading(false);
    }
  };

  const handleSelectDirectory = async () => {
    try {
      const projectPath = await window.electronAPI.projects.selectDirectory();
      if (projectPath) {
        await handleProjectSelect(projectPath);
      }
    } catch (error) {
      console.error('选择目录失败:', error);
    }
  };

  // 关闭页签：关闭激活页签时激活相邻页签；全部关闭后回到主页
  const handleCloseTab = (key) => {
    const idx = tabs.findIndex(t => t.key === key);
    const nextTabs = tabs.filter(t => t.key !== key);
    setTabs(nextTabs);
    if (key === activeKey) {
      if (nextTabs.length > 0) {
        const newActive = nextTabs[Math.min(idx, nextTabs.length - 1)];
        setActiveKey(newActive.key);
      } else {
        setActiveKey(null);
      }
    }
  };

  // 点击加号：打开“新建页签”（已存在则激活）
  const handleAddTab = () => {
    const exists = tabs.some(t => t.key === PICKER_KEY);
    if (!exists) {
      setTabs(prev => [...prev, { key: PICKER_KEY, kind: 'picker' }]);
    }
    setActiveKey(PICKER_KEY);
  };

  const activeTab = tabs.find(t => t.key === activeKey) || null;
  const openedPaths = tabs.filter(t => t.kind === 'project').map(t => t.path);

  return (
    <ConfigProvider theme={{ token: { colorPrimary: themeColor, colorInfo: themeColor } }}>
      <UpdateManager />
      <Layout className="app-layout">
        <CustomTitleBar projectName={activeTab?.kind === 'project' ? activeTab?.info?.name : null} />
        <Content className="app-content">
          {tabs.length > 0 && (
            <TabBar
              tabs={tabs}
              activeKey={activeKey}
              onSelect={setActiveKey}
              onClose={handleCloseTab}
              onAdd={handleAddTab}
              style={{ '--tab-active-color': themeColor }}
            />
          )}
          <div className="workspace-tab-panels">
            {tabs.length === 0 ? (
              <WelcomePage
                onProjectSelect={handleProjectSelect}
                loading={loading}
                onThemeColorChange={setThemeColor}
              />
            ) : (
              tabs.map(tab => (
                <div
                  key={tab.key}
                  className={`workspace-tab-panel ${tab.key === activeKey ? 'workspace-tab-panel-active' : ''}`}
                >
                  {tab.kind === 'picker' ? (
                    <ProjectPickerTab
                      openedPaths={openedPaths}
                      onOpenProject={handleProjectSelect}
                      onSelectDirectory={handleSelectDirectory}
                      loading={loading}
                      onThemeColorChange={setThemeColor}
                    />
                  ) : (
                    <MainWorkspace
                      project={tab}
                      refreshToken={tab.refreshToken}
                      onThemeColorChange={setThemeColor}
                    />
                  )}
                </div>
              ))
            )}
          </div>
        </Content>
      </Layout>
    </ConfigProvider>
  );
}

export default App;
