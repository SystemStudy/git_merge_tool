import React, { useState, useEffect, useRef, useCallback, useMemo } from 'react';

import { Layout, Button, Space, Tag, Drawer } from 'antd';

import { message, modal } from '../utils/feedback';

import {
  ReloadOutlined,
  BranchesOutlined,
  GlobalOutlined,
  CloudServerOutlined,
} from '@ant-design/icons';
import './MainWorkspace.css';
import { mergeMultiLanguageContent } from '../utils/mergeUtils';
import { performanceMonitor } from '../utils/performanceUtils';
import RemoteReposManager from './RemoteReposManager';
import OperationPanel from './OperationPanel';
import CommitListPanel from './CommitListPanel';
import {
  MergeProgressModal,
  MergeResultModal,
  ConflictResolveModal,
  AiResolveProgressModal,
  AiBranchResultModal,
  CherryPickProgressModal,
  CherryPickResultModal,
  ConflictProgressModal,
  ConflictResultModal,
  ChangeDetectProgressModal,
  ChangeDetectResultModal,
  VersionDetectProgressModal,
  VersionDetectResultModal,
  BranchSwitcherModal,
  SquashCommitsModal,
  ForcePushModal,
} from './ProgressModals';
import { useDetectOperations } from '../hooks/useDetectOperations';
import { useCherryPickAndPush } from '../hooks/useCherryPickAndPush';
import { useCreateMergeBranch } from '../hooks/useCreateMergeBranch';
import { FrontendCompatModal } from './FrontendCompatModal';

const { Header, Content } = Layout;

// 指定分支合并的默认目标仓库：origin 优先（需求默认选中 origin），
// 当前项目没有 origin 时退回远程仓库列表中的第一个。
const pickTargetRemote = (list, current) => {
  const names = (list || []).map((item) => item.name);
  if (current && names.includes(current)) return current;
  if (names.includes('origin')) return 'origin';
  return names[0] || '';
};

// 把 ls-remote 探测 / fetch 返回的远程分支引用（如 origin/feature-x）转成完整的远程跟踪引用
// refs/remotes/origin/feature-x；已经是完整引用则原样返回；空值返回空串。
const toRemoteTrackingRef = (remoteRef) => {
  if (!remoteRef || typeof remoteRef !== 'string') return '';
  const trimmed = remoteRef.trim();
  if (!trimmed) return '';
  return trimmed.startsWith('refs/') ? trimmed : `refs/remotes/${trimmed}`;
};

const MainWorkspace = ({
  project,
  refreshToken,
  settingsRevision,
  onOpenSettings,
  onTaskStatus,
}) => {
  const [branches, setBranches] = useState([]);
  // 分支列表首次加载中：切换分支弹窗内显示「正在加载…」，而不是阻塞弹窗出现
  const [branchesLoading, setBranchesLoading] = useState(false);
  const [currentBranch, setCurrentBranch] = useState('');
  const [commits, setCommits] = useState([]);
  const [selectedCommits, setSelectedCommits] = useState([]);
  const [selectedTargetBranches, setSelectedTargetBranches] = useState([]);
  // 指定分支合并：目标仓库（默认 origin，其它远程仓库为候选项）与所选仓库的分支列表。
  // 目标分支只能从所选仓库的分支里多选，切换仓库时清空已选分支。
  const [targetRemote, setTargetRemote] = useState('origin');
  const [remotes, setRemotes] = useState([]);
  const [remotesLoading, setRemotesLoading] = useState(false);
  const [remoteBranches, setRemoteBranches] = useState([]);
  const [remoteBranchesLoading, setRemoteBranchesLoading] = useState(false);
  const [remoteBranchesSource, setRemoteBranchesSource] = useState('');
  const [remoteBranchesError, setRemoteBranchesError] = useState('');
  const [mergeType, setMergeType] = useState('bug');
  const [loading, setLoading] = useState(false); // 遴选 / 创建合并分支操作时的按钮 loading 态
  // 提交列表加载/刷新时的 loading 态（切换查看分支、刷新远程提交记录等都会用到）
  const [refreshing, setRefreshing] = useState(false);
  // 「刷新远程提交记录」按钮自己的 loading：只在点击该按钮触发的流程中为 true。
  // 不能直接复用上面的 refreshing——切换分支时 loadCommits 也会把它置为 true，
  // 否则一切换分支刷新按钮就跟着转圈（本次问题的根因）。
  const [remoteRefreshing, setRemoteRefreshing] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [settings, setSettings] = useState({});
  const [repoManagerVisible, setRepoManagerVisible] = useState(false);
  const [searchText, setSearchText] = useState('');
  const [debouncedSearchText, setDebouncedSearchText] = useState('');
  const [showMyCommits, setShowMyCommits] = useState(false);
  const [allCommits, setAllCommits] = useState([]);
  // 搜索全量提交拉取中：只影响提交列表内的 loading 占位，不阻塞其它区域
  const [searchLoading, setSearchLoading] = useState(false);
  // 全量提交缓存（搜索用）：{ branch, commits }，同一分支重复搜索时不再全量拉取
  const allCommitsCacheRef = useRef({ branch: '', commits: null });
  // 全量提交请求序号：响应返回时序号不一致说明已被后续请求/刷新取代，丢弃避免旧数据覆盖
  const allCommitsRequestIdRef = useRef(0);
  const isRefreshingRef = useRef(false);
  const searchDebouncerRef = useRef(null);
  const loadedViewBranchRef = useRef(null); // 记录已加载 commits 的分支；相同则跳过 viewBranch useEffect 重复加载，避免进入项目（StrictMode 双挂载）时刷新弹窗闪现
  // 提交列表当前的数据来源引用：默认与查看分支同名（本地分支）。
  // 点击「刷新远程提交记录」后会切换为该分支的远程跟踪引用（refs/remotes/<remote>/<branch>）：
  // git fetch 只更新远程跟踪引用、不会前进本地分支，若不切换数据源，fetch 到的新提交永远不会出现在列表里。
  // 切换查看分支、或本地历史被改写（合并提交）后重置回本地分支。
  const commitListSourceRef = useRef({ branch: '', ref: '' });
  // 取某个查看分支当前应读取的 git 引用：命中了远程数据源则用远程跟踪引用，否则仍读同名本地分支
  const getCommitSourceRef = useCallback((branch) => {
    const source = commitListSourceRef.current;
    return source.branch && source.branch === branch && source.ref ? source.ref : branch;
  }, []);
  // 清空全量提交缓存并作废在途请求（分支切换 / 刷新 / 提交历史变更时调用）
  const clearAllCommitsCache = useCallback(() => {
    allCommitsCacheRef.current = { branch: '', commits: null };
    allCommitsRequestIdRef.current += 1;
    setSearchLoading(false);
  }, []);
  const [initialized, setInitialized] = useState(false);
  // 首屏数据加载中：只在提交列表内显示 loading，不再遮挡整个工作区
  const [initialLoading, setInitialLoading] = useState(true);
  // 合并提交（压缩选中提交）弹窗状态
  const [squashModal, setSquashModal] = useState({
    visible: false, count: 0, title: '', description: '', shas: [],
    // 目标分支 / 是否需要在合并前临时切换分支 / 操作前仓库当前分支（合并后切回它）
    branch: '', switchNeeded: false, originalBranch: '',
    remotePushed: false, remote: '', remoteBranch: '', remoteRef: '',
  });
  const [squashing, setSquashing] = useState(false);
  // 强制推送远程分支弹窗（合并提交成功后，远程已有旧历史时询问）
  const [forcePushModal, setForcePushModal] = useState({ visible: false, input: '', branch: '', remoteRef: '', loading: false });
  // 首屏加载只发起一次（StrictMode 下 effect 会执行两次）
  const initStartedRef = useRef(false);
  // 分支列表懒加载：缓存已取到的列表与进行中的请求
  const branchesRef = useRef([]);
  const branchesRequestRef = useRef(null);
  const [viewBranch, setViewBranch] = useState(''); // 当前查看的分支（用于显示提交记录）
  const [originalBranch, setOriginalBranch] = useState(''); // 用户的初始分支（操作后恢复至此）
  const [branchSwitcherVisible, setBranchSwitcherVisible] = useState(false);
  const [selectedViewBranch, setSelectedViewBranch] = useState(''); // 弹窗中临时选中的分支
  const [branchSearchText, setBranchSearchText] = useState(''); // 分支搜索文本

  // 页签重新激活时刷新用的镜像 ref：异步回调中读取最新的查看分支 / 初始化状态
  const viewBranchRef = useRef(viewBranch);
  viewBranchRef.current = viewBranch;
  const initializedRef = useRef(initialized);
  initializedRef.current = initialized;
  // 记录已处理的 refreshToken：首次挂载（值相等）不触发刷新，仅页签重新进入时触发
  const lastRefreshTokenRef = useRef(refreshToken);

  // 点击「刷新远程提交记录」时探测远程是否有更新：ls-remote 只读 ref 广告，
  // 不执行 fetch、不下载对象；8 秒超时或失败按「无法判断」返回，由调用方回退为直接 fetch。
  const probeRemoteUpdate = useCallback(async (branch) => {
    if (!branch) return { checked: false };
    let timer = null;
    try {
      const timeoutPromise = new Promise((resolve, reject) => {
        timer = setTimeout(() => reject(new Error('探测远程分支超时')), 8000);
      });
      const result = await Promise.race([
        window.electronAPI.git.checkRemoteUpdate({ branch }),
        timeoutPromise,
      ]);
      return result || { checked: false };
    } catch (error) {
      console.warn('[probeRemoteUpdate] 探测远程更新失败:', error.message);
      return { checked: false, error: error.message };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }, []);

  // 防抖搜索：延迟500ms再触发过滤，避免每输入一个字符就触发重新渲染
  useEffect(() => {
    const timer = setTimeout(() => {
      setDebouncedSearchText(searchText);
    }, 500);
    return () => clearTimeout(timer);
  }, [searchText]);

  const [currentUser, setCurrentUser] = useState({ name: '', email: '' });
  const [hasMoreCommits, setHasMoreCommits] = useState(true);
  const [skipCount, setSkipCount] = useState(0);
  const commitsListRef = useRef(null);
  const [mergeProgress, setMergeProgress] = useState({ visible: false, current: 0, total: 0, status: '', results: [] });
  const [mergeResultModal, setMergeResultModal] = useState({ visible: false, success: false, results: [] });
  const [cherryPickProgress, setCherryPickProgress] = useState({ visible: false, current: 0, total: 0, status: '', results: [] });
  const [cherryPickResultModal, setCherryPickResultModal] = useState({ visible: false, success: false, results: [] });
  const [conflictDetecting, setConflictDetecting] = useState(false);
  const [conflictProgress, setConflictProgress] = useState({ visible: false, current: 0, total: 0, status: '' });
  const [conflictResultModal, setConflictResultModal] = useState({ visible: false, results: [] });
  const [changeDetecting, setChangeDetecting] = useState(false);
  const [changeDetectProgress, setChangeDetectProgress] = useState({ visible: false, current: 0, total: 0, status: '' });
  const [changeDetectResultModal, setChangeDetectResultModal] = useState({ visible: false, results: [], isSingleCommit: false, allExist: true, missingBySubject: {}, commitSubjects: [] });
  const [versionDetecting, setVersionDetecting] = useState(false);
  const [versionDetectProgress, setVersionDetectProgress] = useState({ visible: false, current: 0, total: 0, status: '' });
  const [versionDetectResultModal, setVersionDetectResultModal] = useState({ visible: false, results: [] });
  const [conflictModal, setConflictModal] = useState({ visible: false, files: [], branch: '', sha: '' });
  // 前端向下合并兼容检查未通过：兼容问题弹窗状态与等待用户处理的 resolver（交互与冲突处理一致）
  const [frontendCompatModal, setFrontendCompatModal] = useState({ visible: false, branch: '', result: null, attempt: 0, markedFiles: {} });
  const frontendCompatResolveRef = useRef(null);
  const [, setConflictAutoMerging] = useState(false);
  const conflictResolveRef = useRef(null);
  // AI 智能解决冲突：可用工具列表 + 执行中的进度状态
  const [aiTools, setAiTools] = useState([]);
  const [aiResolving, setAiResolving] = useState(false);
  const [aiResolve, setAiResolve] = useState({ visible: false, toolLabel: '', output: '', finished: false, error: '', summary: '', cost: null });
  // 多分支 AI 批量处理结果：按分支分组展示方案，用户可标记撤回后续做处理
  const [aiBranchResult, setAiBranchResult] = useState({ visible: false, records: [] });
  const aiBranchResultRef = useRef(null);
  // 并行处理时用户点了「取消全部」：worker 看到标记后不再启动新的分支任务
  const aiCancelRef = useRef(false);

  // 优化：使用 ref 存储 selectedCommits 的 Set 以提高查找性能
  const selectedCommitsRef = useRef(new Set());
  
  // 优化：更新 ref 当 selectedCommits 变化时
  useEffect(() => {
    selectedCommitsRef.current = new Set(selectedCommits);
  }, [selectedCommits]);
  
  // ---------------- 任务状态（左侧工作区状态灯） ----------------

  // 正在执行的任务：遴选推送 / 创建合并分支（loading）+ 三种检测 + 合并提交（可能临时切换分支）
  const isTaskRunning = Boolean(
    loading || conflictDetecting || changeDetecting || versionDetecting || squashing
  );
  // 本次任务是否已经上报过最终结果（成功/失败）；用于区分「完成」与「用户取消」
  const taskResultReportedRef = useRef(false);
  const wasTaskRunningRef = useRef(false);
  const projectPath = project?.path;

  const reportTaskResult = useCallback((success, detail) => {
    taskResultReportedRef.current = true;
    onTaskStatus?.(projectPath, success ? 'success' : 'error', detail || '');
  }, [onTaskStatus, projectPath]);

  useEffect(() => {
    if (isTaskRunning && !wasTaskRunningRef.current) {
      taskResultReportedRef.current = false;
      onTaskStatus?.(projectPath, 'running', '项目任务执行中');
    } else if (!isTaskRunning && wasTaskRunningRef.current && !taskResultReportedRef.current) {
      // 操作在校验/取消阶段提前结束：清掉黄灯，不当作成功或失败
      onTaskStatus?.(projectPath, 'idle');
    }
    wasTaskRunningRef.current = isTaskRunning;
  }, [isTaskRunning, onTaskStatus, projectPath]);

  // 设置被其他位置（应用设置抽屉）保存后，重新读取，保证分支配置/Agent 配置是最新的
  const settingsRevisionRef = useRef(settingsRevision);
  useEffect(() => {
    if (settingsRevisionRef.current === settingsRevision) return;
    settingsRevisionRef.current = settingsRevision;
    (async () => {
      try {
        const stored = await window.electronAPI.settings.get();
        setSettings(stored || {});
      } catch (error) {
        console.warn('[MainWorkspace] 重新加载设置失败:', error.message);
      }
    })();
  }, [settingsRevision]);

  // 从 commits（分页）和 allCommits（搜索全量）两个数据源查找提交
  const findCommitByHash = useCallback((hash) => {
    return commits.find(c => c.hash === hash) || allCommits.find(c => c.hash === hash);
  }, [commits, allCommits]);

  // 使用 useMemo 缓存过滤后的提交记录，依赖 debouncedSearchText（防抖后的搜索词）
  // 这里的顺序就是界面列表的显示顺序；遴选时按它的逆序执行（最早的先遴选），
  // 因此必须定义在调用各遴选 hook 之前
  const filteredCommits = useMemo(() => {
    const startTime = performance.now();
    const source = debouncedSearchText ? allCommits : commits;
    const filtered = source.filter(commit => {
      const matchesSearch = !debouncedSearchText ||
        commit.message?.toLowerCase().includes(debouncedSearchText.toLowerCase()) ||
        commit.author_name?.toLowerCase().includes(debouncedSearchText.toLowerCase()) ||
        commit.hash === debouncedSearchText;

      const matchesMyCommits = !showMyCommits ||
        commit.author_name === currentUser.name ||
        commit.author_name === currentUser.email ||
        (currentUser.name && commit.author_name?.includes(currentUser.name));

      return matchesSearch && matchesMyCommits;
    });

    const duration = performance.now() - startTime;
    if (duration > 50) {
      console.warn(`[PERFORMANCE] filteredCommits 计算耗时 ${duration.toFixed(2)}ms (过滤了 ${filtered.length} 条记录)`);
    }

    return filtered;
  }, [commits, allCommits, debouncedSearchText, showMyCommits, currentUser]);

  // 优化：使用 useCallback 缓存选择切换函数，并添加性能监控
  const toggleCommitSelection = useCallback((hash) => {
    if (!hash) return;
    const startTime = performance.now();
    const wasSelected = selectedCommitsRef.current.has(hash);
    
    if (wasSelected) {
      setSelectedCommits(prev => prev.filter(h => h !== hash));
    } else {
      // 去重防御：即使事件被触发多次（如行点击与复选框冒泡同时到达），
      // 同一 hash 也只追加一次，避免 selectedCommits 出现重复 hash
      setSelectedCommits(prev => (prev.includes(hash) ? prev : [...prev, hash]));
    }
    
    // 使用 requestAnimationFrame 测量实际渲染时间
    requestAnimationFrame(() => {
      const renderTime = performance.now() - startTime;
      
      if (renderTime > 100) {
        console.warn(`[PERFORMANCE] 选择操作响应时间: ${renderTime.toFixed(2)}ms (可能需要优化)`);
      } else if (renderTime > 50) {
        console.log(`[PERFORMANCE] 选择操作响应时间: ${renderTime.toFixed(2)}ms`);
      }
      
      // 记录到性能监控
      if (renderTime > 100) {
        performanceMonitor.record('userInteraction', renderTime);
      }
    });
  }, []);

  // 清除所有选中记录
  const handleClearSelection = useCallback(() => {
    setSelectedCommits([]);
  }, []);

  // 冲突解决相关函数
  const allFilesResolved = conflictModal.files.length > 0 && conflictModal.files.every(f => f.resolved);

  const handleOpenFile = async (filePath) => {
    const result = await window.electronAPI.system.openFileInEditor(filePath);
    if (!result.success) {
      message.error(result.error);
    }
  };

  const handleMarkResolved = (filePath) => {
    setConflictModal(prev => ({
      ...prev,
      files: prev.files.map(f => f.path === filePath ? { ...f, resolved: true } : f)
    }));
  };

  const handleConflictConfirm = () => {
    conflictResolveRef.current?.('confirm');
  };

  const handleConflictCancel = () => {
    conflictResolveRef.current?.('abort');
  };

  // ---------------- 前端向下合并兼容问题：手动 / AI 处理（交互与冲突处理一致） ----------------
  const handleFrontendCompatOpenFile = async (filePath) => {
    const result = await window.electronAPI.system.openFileInEditor(filePath);
    if (!result?.success) {
      message.error(result?.error || '打开文件失败');
    }
  };

  const handleFrontendCompatMarkResolved = (filePath) => {
    setFrontendCompatModal(prev => ({
      ...prev,
      markedFiles: { ...(prev.markedFiles || {}), [filePath]: true },
    }));
  };

  const handleFrontendCompatManualConfirm = () => {
    const resolve = frontendCompatResolveRef.current;
    frontendCompatResolveRef.current = null;
    resolve?.({ action: 'manual' });
  };

  const handleFrontendCompatAiResolve = (tool) => {
    const resolve = frontendCompatResolveRef.current;
    frontendCompatResolveRef.current = null;
    resolve?.({ action: 'ai', tool });
  };

  const handleFrontendCompatCancel = () => {
    const resolve = frontendCompatResolveRef.current;
    frontendCompatResolveRef.current = null;
    resolve?.({ action: 'abort' });
  };

  // 冲突弹窗出现时探测本机可用的 AI CLI（一次即可，结果缓存到组件卸载）
  useEffect(() => {
    if ((!conflictModal.visible && !frontendCompatModal.visible) || aiTools.length > 0) return;
    let cancelled = false;
    (async () => {
      try {
        const result = await window.electronAPI.ai.detectTools();
        if (cancelled) return;
        if (result?.success) {
          setAiTools(result.tools || []);
        } else {
          console.warn('[MainWorkspace] 探测 AI 工具失败:', result?.error);
        }
      } catch (e) {
        console.warn('[MainWorkspace] 探测 AI 工具异常:', e.message);
      }
    })();
    return () => { cancelled = true; };
  }, [conflictModal.visible, frontendCompatModal.visible, aiTools.length]);

  // 订阅主进程推送的 AI 执行活动（思考 / 工具调用 / 回答）
  useEffect(() => {
    const handleProgress = (payload) => {
      if (!payload || payload.type !== 'activity') return;
      setAiResolve(prev => {
        // 并行模式（多个分支同时处理）：进度事件带 taskId（分支名），分发到对应分支
        if (prev?.mode === 'parallel' && payload.taskId) {
          return {
            ...prev,
            branches: (prev.branches || []).map(item => (
              item.branch === payload.taskId
                ? {
                    ...item,
                    activities: [...(item.activities || []), { kind: payload.kind, text: payload.text }].slice(-200),
                  }
                : item
            )),
          };
        }
        return {
          ...prev,
          // 只保留最近 200 条，避免长时间任务把内存撑大
          activities: [...(prev.activities || []), { kind: payload.kind, text: payload.text }].slice(-200)
        };
      });
    };
    // on 返回取消订阅函数，只移除本组件自己的监听
    const unsubscribe = window.electronAPI?.on('ai-resolve-progress', handleProgress);
    return () => {
      if (typeof unsubscribe === 'function') {
        unsubscribe();
      } else {
        window.electronAPI?.removeAllListeners('ai-resolve-progress');
      }
    };
  }, []);

  // 让指定 AI 工具解决当前冲突；完成后主进程已自动 git add，这里刷新弹窗中的文件状态
  const handleAiResolve = async (tool) => {
    if (aiResolving) return;
    setAiResolving(true);
    setAiResolve({
      visible: true,
      toolLabel: tool.label,
      activities: [],
      finished: false,
      error: '',
      summary: '',
      fileNotes: [],
      cost: null,
      canRevert: false
    });

    try {
      const result = await window.electronAPI.ai.resolveConflicts({
        tool: tool.id,
        branch: conflictModal.branch,
        source: conflictModal.source || 'cherry-pick',
        // 用户在「应用设置 → Agent代理」里补充的额外要求（空则只用内置规则）
        userPrompt: settings?.aiConflictPrompt || '',
      });

      if (result?.success) {
        setAiResolve(prev => ({
          ...prev,
          finished: true,
          summary: result.summary || '',
          fileNotes: result.fileNotes || [],
          cost: typeof result.cost === 'number' ? result.cost : null,
          canRevert: true
        }));
        // AI 已把文件标记为已解决：同步弹窗中的勾选状态，用户可直接点「确认」
        setConflictModal(prev => ({
          ...prev,
          files: prev.files.map(f => ({ ...f, resolved: true }))
        }));
        if (result.remaining?.length > 0) {
          message.warning(`仍有 ${result.remaining.length} 个文件存在冲突标记，请手动检查`);
        } else {
          message.success(`AI 已解决并暂存 ${result.staged}/${result.total} 个冲突文件`);
        }
      } else {
        setAiResolve(prev => ({
          ...prev,
          finished: true,
          error: result?.error || 'AI 解决冲突失败'
        }));
        if (result?.cancelled) {
          message.info('已取消 AI 解决冲突');
        } else {
          message.error(result?.error || 'AI 解决冲突失败');
        }
      }
    } catch (e) {
      setAiResolve(prev => ({ ...prev, finished: true, error: e.message }));
      message.error('调用 AI 失败: ' + e.message);
    } finally {
      setAiResolving(false);
    }
  };

  // 取消正在执行的 AI 任务（关闭进度弹窗，冲突弹窗保持原状）
  const handleAiResolveCancel = async () => {
    // 通知并行 worker 停止领取剩余分支
    aiCancelRef.current = true;
    try {
      await window.electronAPI.ai.cancelResolve();
    } catch (e) {
      console.warn('[MainWorkspace] 取消失败:', e.message);
    }
    setAiResolve(prev => ({ ...prev, visible: false, finished: true }));
    setAiResolving(false);
  };

  // 撤销 AI 对冲突文件的改动：恢复冲突标记，回到可重新处理的状态
  const [aiReverting, setAiReverting] = useState(false);
  const handleAiRevert = async () => {
    const files = (conflictModal.files || []).map(f => f.path).filter(Boolean);
    if (files.length === 0) return;
    setAiReverting(true);
    try {
      const result = await window.electronAPI.ai.revertConflicts(files);
      if (result?.success) {
        message.success('已撤销 AI 改动，冲突文件已恢复为冲突状态');
        setConflictModal(prev => ({
          ...prev,
          files: prev.files.map(f => ({ ...f, resolved: false }))
        }));
        setAiResolve(prev => ({ ...prev, visible: false, canRevert: false }));
      } else {
        message.error('撤销失败: ' + (result?.error || '未知错误'));
      }
    } catch (e) {
      message.error('撤销失败: ' + e.message);
    } finally {
      setAiReverting(false);
    }
  };

  // 多语言文件自动合并处理（cwd 为临时工作区目录，并行遴选时传入）
  const handleAutoMergeLanguageFiles = useCallback(async (targetBranch, sha, conflictedFiles, cwd) => {
    message.info('检测到多语言文件冲突，正在执行自动合并操作');
    setConflictAutoMerging(true);

    try {
      const versionsResult = await window.electronAPI.git.getConflictFileVersions(conflictedFiles, cwd);
      if (!versionsResult.success) {
        message.warning('无法获取冲突文件版本: ' + versionsResult.error);
        return 'fallback';
      }

      const writeList = [];
      for (const file of versionsResult.files) {
        const result = mergeMultiLanguageContent(file.ours, file.theirs, file.path);

        if (result.parseError) {
          message.warning(`无法解析多语言文件 ${file.path}，切换到手动处理模式`);
          return 'fallback';
        }

        if (result.conflicts.length > 0) {
          message.warning(
            `自动合并失败，以下 key 在两个分支的值不一致：${result.conflicts.slice(0, 5).join(', ')}${result.conflicts.length > 5 ? '...' : ''}`,
            5
          );
          return 'fallback';
        }

        writeList.push({ path: file.path, content: result.mergedContent });
      }

      const writeResult = await window.electronAPI.git.writeFileAndStage(writeList, cwd);
      if (!writeResult.success) {
        message.warning('写入合并文件失败: ' + writeResult.error);
        return 'fallback';
      }

      message.success('多语言文件自动合并完成');
      return 'auto-success';
    } catch (e) {
      message.warning('自动合并出错: ' + e.message);
      return 'fallback';
    } finally {
      setConflictAutoMerging(false);
    }
  }, []);

  // 加载初始数据
  useEffect(() => {
    // StrictMode 下 effect 会执行两次（开发环境），这里只保留第一次，
    // 避免同一套首屏请求被重复发起
    if (initStartedRef.current) return;
    initStartedRef.current = true;

    (async () => {
      const timestamp = new Date().toISOString();
      console.log(`[${timestamp}] [useEffect init] 组件初始化，开始加载首屏数据`);

      try {
        // 一次 IPC 取回首屏所需数据：主进程内部并发执行 git 命令，
        // 替代原先 settings / 用户配置 / 分支 / 当前分支 / 提交 的串行请求。
        // 分支列表首屏用不到，按需懒加载（打开分支切换弹窗时再取；
        // 指定分支合并的目标分支来自目标仓库，不使用这份列表）。
        const data = await window.electronAPI.git.bootstrap();

        if (data?.settings) setSettings(data.settings);
        if (data?.user) setCurrentUser(data.user);

        const branch = data?.currentBranch || '';
        setCurrentBranch(branch);

        if (branch) {
          setViewBranch(branch);
          setOriginalBranch(branch);
          // 提交已随 bootstrap 一起返回，记录已加载分支，
          // 避免 initialized 变化触发的 viewBranch useEffect 重复加载
          loadedViewBranchRef.current = branch;
          const initialCommits = Array.isArray(data.commits) ? data.commits : [];
          setCommits(initialCommits);
          setSkipCount(initialCommits.length);
          setHasMoreCommits(initialCommits.length >= 50);
          if (data.commitsError) {
            message.error('加载提交历史失败: ' + data.commitsError);
          }
        }

        console.log(`[${timestamp}] [useEffect init] 首屏数据加载完成`);
      } catch (error) {
        console.error(`[${timestamp}] [useEffect init] 初始化失败:`, error);
        message.error('项目初始化失败: ' + (error.message || error));
        // 兜底：至少保证设置可用，操作面板不至于缺配置
        try {
          const stored = await window.electronAPI.settings.get();
          setSettings(stored || {});
        } catch {
          // 忽略：使用空设置
        }
      } finally {
        setInitialLoading(false);
        setInitialized(true);
      }
    })();
    // 初始化只在挂载时执行一次：StrictMode 双调用由 initStartedRef 拦截
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 当viewBranch变化时加载提交记录
  useEffect(() => {
    const timestamp = new Date().toISOString();
    console.log(`[${timestamp}] [useEffect commits] 检测到依赖变化`);
    console.log(`[${timestamp}] [useEffect commits] - viewBranch: ${viewBranch}`);
    console.log(`[${timestamp}] [useEffect commits] - initialized: ${initialized}`);

    if (viewBranch && initialized) {
      // 该分支的 commits 已加载过（init 首屏或上一次切换），跳过本次触发，
      // 避免进入项目（StrictMode 双挂载 / 并发 setState）时重复加载导致刷新弹窗闪现
      if (loadedViewBranchRef.current === viewBranch) {
        console.log(`[${timestamp}] [useEffect commits] 分支 ${viewBranch} 已加载，跳过本次触发`);
        return;
      }
      console.log(`[${timestamp}] [useEffect commits] 条件满足，开始加载提交记录`);
      loadedViewBranchRef.current = viewBranch;
      // 切换了查看分支：数据源回到该分支默认的本地分支（之前刷新远程带来的远程跟踪引用不再沿用）
      commitListSourceRef.current = { branch: '', ref: '' };
      setSelectedCommits([]);
      loadCommits(viewBranch, true);
      // 查看分支已切换：旧分支的全量提交缓存不再可用
      clearAllCommitsCache();
      setAllCommits([]);
    } else {
      console.log(`[${timestamp}] [useEffect commits] 条件不满足，跳过加载`);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [viewBranch, initialized]);

  // 虚拟化列表滚动处理已集成在 List 组件中，无需额外滚动监听器

  const loadBranches = async () => {
    const timestamp = new Date().toISOString();
    console.log(`[${timestamp}] [loadBranches] 开始加载分支列表`);

    try {
      const list = await window.electronAPI.git.getBranches();
      branchesRef.current = Array.isArray(list) ? list : [];
      setBranches(branchesRef.current);
      console.log(`[${timestamp}] [loadBranches] 获取到 ${branchesRef.current.length} 个分支`);
    } catch (error) {
      console.error(`[${timestamp}] [loadBranches] 加载分支失败:`, error);
      message.error('加载分支失败: ' + error.message);
    }
  };

  // 分支列表懒加载：首屏不请求，打开分支切换弹窗时再取
  const ensureBranches = useCallback(async () => {
    if (branchesRef.current.length > 0) return branchesRef.current;
    if (!branchesRequestRef.current) {
      // 弹窗里的「正在加载分支列表…」状态
      setBranchesLoading(true);
      branchesRequestRef.current = window.electronAPI.git.getBranches()
        .then((list) => {
          branchesRef.current = Array.isArray(list) ? list : [];
          setBranches(branchesRef.current);
          return branchesRef.current;
        })
        .catch((error) => {
          console.error('[ensureBranches] 加载分支失败:', error);
          message.error('加载分支失败: ' + error.message);
          return branchesRef.current;
        })
        .finally(() => {
          branchesRequestRef.current = null;
          setBranchesLoading(false);
        });
    }
    return branchesRequestRef.current;
  }, []);

  // ---------------- 指定分支合并：目标仓库 / 目标分支 ----------------

  // 异步回调里读取最新目标仓库，避免闭包拿到旧值
  const targetRemoteRef = useRef(targetRemote);
  targetRemoteRef.current = targetRemote;
  // 远程仓库请求复用（避免重复触发 getRemotes）
  const remotesRequestRef = useRef(null);
  // 远程分支请求序号：响应返回时序号不一致说明已被后续请求取代，丢弃避免旧数据覆盖
  const remoteBranchesRequestIdRef = useRef(0);
  // 已成功读取分支列表的仓库名：重复进入「指定分支合并」时不必重新查询
  const loadedRemoteBranchesRef = useRef('');

  // 读取当前项目的全部远程仓库（含 origin）
  const loadRemotes = useCallback(async () => {
    if (!remotesRequestRef.current) {
      setRemotesLoading(true);
      remotesRequestRef.current = window.electronAPI.git.getRemotes()
        .then((list) => ({ ok: true, list: Array.isArray(list) ? list : [] }))
        .catch((error) => {
          console.error('[loadRemotes] 加载远程仓库失败:', error);
          message.error('加载远程仓库失败: ' + (error.message || error));
          return { ok: false, list: [] };
        })
        .finally(() => {
          remotesRequestRef.current = null;
          setRemotesLoading(false);
        });
    }

    const result = await remotesRequestRef.current;
    // 读取失败时保留已加载的仓库与当前选择（避免一次网络抖动把选择清掉），
    // 由调用方按空列表提前返回
    if (!result?.ok) return [];

    setRemotes(result.list);
    const next = pickTargetRemote(result.list, targetRemoteRef.current);
    setTargetRemote(next);
    if (!next) {
      setRemoteBranches([]);
      setRemoteBranchesSource('');
      setRemoteBranchesError('');
      loadedRemoteBranchesRef.current = '';
    }
    return result.list;
  }, []);

  // 读取指定远程仓库的分支（先实时查远程，失败回退本地远程跟踪引用）
  const loadRemoteBranches = useCallback(async (remoteName) => {
    const requestId = remoteBranchesRequestIdRef.current + 1;
    remoteBranchesRequestIdRef.current = requestId;

    if (!remoteName) {
      setRemoteBranches([]);
      setRemoteBranchesSource('');
      setRemoteBranchesError('');
      loadedRemoteBranchesRef.current = '';
      return [];
    }

    setRemoteBranchesLoading(true);
    setRemoteBranchesError('');
    try {
      const result = await window.electronAPI.git.getRemoteBranches(remoteName);
      // 已被后续请求（切换仓库 / 再次刷新）取代，丢弃本次结果
      if (remoteBranchesRequestIdRef.current !== requestId) return [];

      if (result?.success) {
        const list = Array.isArray(result.branches) ? result.branches : [];
        loadedRemoteBranchesRef.current = remoteName;
        setRemoteBranches(list);
        setRemoteBranchesSource(result.source || 'remote');
        // 目标分支只能来自所选仓库：刷新后移除已不在该仓库的分支
        setSelectedTargetBranches(prev => prev.filter(branch => list.includes(branch)));
        return list;
      }

      // 读取失败：同一仓库的旧列表保留（配合错误提示），切换仓库后的失败则清空，
      // 避免把上一个仓库的分支当成新仓库的可选分支
      if (loadedRemoteBranchesRef.current !== remoteName) {
        setRemoteBranches([]);
        setSelectedTargetBranches([]);
      }
      setRemoteBranchesSource('');
      setRemoteBranchesError(result?.error || '读取远程仓库分支失败');
      return [];
    } catch (error) {
      if (remoteBranchesRequestIdRef.current === requestId) {
        if (loadedRemoteBranchesRef.current !== remoteName) {
          setRemoteBranches([]);
          setSelectedTargetBranches([]);
        }
        setRemoteBranchesSource('');
        setRemoteBranchesError(error.message || '读取远程仓库分支失败');
      }
      return [];
    } finally {
      if (remoteBranchesRequestIdRef.current === requestId) {
        setRemoteBranchesLoading(false);
      }
    }
  }, []);

  // 切到「指定分支合并」时按需准备目标仓库与分支列表（已加载过的仓库不重复查询）
  const ensureCustomTargets = useCallback(async () => {
    // 每次都重新读取远程仓库（一条 git remote 命令）：仓库管理里增删仓库后
    // 再次进入「指定分支合并」即可看到最新的候选项
    const list = await loadRemotes();
    const next = pickTargetRemote(list, targetRemoteRef.current);
    if (!next) return;
    if (loadedRemoteBranchesRef.current === next) return;
    await loadRemoteBranches(next);
  }, [loadRemotes, loadRemoteBranches]);

  // 手动刷新：重新读取远程仓库与所选仓库的分支
  const refreshCustomTargets = useCallback(async () => {
    const list = await loadRemotes();
    const next = pickTargetRemote(list, targetRemoteRef.current);
    if (!next) return;
    // 原仓库已不存在：目标仓库被切换，已选分支属于旧仓库，清空后重新选择
    if (next !== targetRemoteRef.current) {
      setSelectedTargetBranches([]);
      loadedRemoteBranchesRef.current = '';
    }
    await loadRemoteBranches(next);
  }, [loadRemotes, loadRemoteBranches]);

  // 切换目标仓库：已选分支属于原仓库，必须清空后重新读取新仓库的分支
  const handleTargetRemoteChange = useCallback((nextRemote) => {
    if (!nextRemote || nextRemote === targetRemoteRef.current) return;
    setTargetRemote(nextRemote);
    setSelectedTargetBranches([]);
    loadedRemoteBranchesRef.current = '';
    setRemoteBranches([]);
    setRemoteBranchesSource('');
    setRemoteBranchesError('');
    loadRemoteBranches(nextRemote);
  }, [loadRemoteBranches]);

  // 打开分支切换弹窗：立即弹出（列表内显示加载中），分支列表在后台加载/预取
  const openBranchSwitcher = () => {
    setSelectedViewBranch(viewBranch);
    setBranchSearchText('');
    setBranchSwitcherVisible(true);
    ensureBranches();
  };

  // 首屏完成后空闲时预取分支列表：第一次点「切换」通常无需等待
  useEffect(() => {
    if (!initialized) return undefined;
    const timer = setTimeout(() => {
      ensureBranches();
    }, 400);
    return () => clearTimeout(timer);
  }, [initialized, ensureBranches]);

  const loadCurrentBranch = async () => {
    const timestamp = new Date().toISOString();
    console.log(`[${timestamp}] [loadCurrentBranch] 开始获取当前分支`);
    
    try {
      console.log(`[${timestamp}] [loadCurrentBranch] 调用 API 获取当前分支...`);
      const branch = await window.electronAPI.git.getCurrentBranch();

      console.log(`[${timestamp}] [loadCurrentBranch] 当前分支: ${branch}`);
      setCurrentBranch(branch);
      console.log(`[${timestamp}] [loadCurrentBranch] 当前分支已设置到状态`);
      return branch;
    } catch (error) {
      console.error(`[${timestamp}] [loadCurrentBranch] 获取当前分支失败:`, error);
      message.error('获取当前分支失败: ' + error.message);
    }
  };

  const loadCommits = async (branch, isInitial = true, showRefreshing = true) => {
    const timestamp = new Date().toISOString();
    console.log(`[${timestamp}] [loadCommits] 开始加载提交记录`);
    console.log(`[${timestamp}] [loadCommits] 参数: branch="${branch}", isInitial=${isInitial}, showRefreshing=${showRefreshing}`);
    
    if (!branch) {
      console.warn(`[${timestamp}] [loadCommits] 警告: 分支为空，跳过加载`);
      message.warning('当前分支为空，无法加载提交记录');
      return;
    }
    
    if (isInitial) {
      if (showRefreshing) setRefreshing(true);
      setSkipCount(0);
      setHasMoreCommits(true);
    } else {
      setLoadingMore(true);
    }
    
    try {
      console.log(`[${timestamp}] [loadCommits] 调用 API 获取提交记录...`);
      const skipValue = isInitial ? 0 : skipCount;
      // 数据源引用：刷新过远程提交记录后为远程跟踪引用（refs/remotes/<remote>/<branch>），
      // 否则仍为传入的本地分支名。分页加载 / 操作后重载都走这里，保持一致。
      const sourceRef = getCommitSourceRef(branch);
      console.log(`[${timestamp}] [loadCommits] API调用参数: branch="${branch}", ref="${sourceRef}", limit=50, skip=${skipValue}`);
      
      const newCommits = await window.electronAPI.git.getCommits(sourceRef, 50, skipValue);
      
      console.log(`[${timestamp}] [loadCommits] API返回数据:`);
      console.log(`[${timestamp}] [loadCommits] - 新提交数量: ${newCommits?.length || 0}`);
      
      if (newCommits && newCommits.length > 0) {
        console.log(`[${timestamp}] [loadCommits] - 第一条提交:`, JSON.stringify(newCommits[0], null, 2));
        console.log(`[${timestamp}] [loadCommits] - 提交字段:`, Object.keys(newCommits[0]));
      }
      
      if (isInitial) {
        setCommits(newCommits || []);
        setSkipCount(newCommits?.length || 0);
      } else {
        setCommits(prev => [...prev, ...(newCommits || [])]);
        setSkipCount(prev => prev + (newCommits?.length || 0));
      }
      
      if (!newCommits || newCommits.length < 50) {
        setHasMoreCommits(false);
        console.log(`[${timestamp}] [loadCommits] 没有更多提交记录`);
      } else {
        setHasMoreCommits(true);
      }
      
      console.log(`[${timestamp}] [loadCommits] 提交记录已设置到状态`);
    } catch (error) {
      console.error(`[${timestamp}] [loadCommits] 加载提交历史失败:`, error);
      message.error('加载提交历史失败: ' + error.message);
    } finally {
      if (showRefreshing) setRefreshing(false);
      setLoadingMore(false);
      console.log(`[${timestamp}] [loadCommits] 加载完成`);
    }
  };

  const loadMoreCommits = () => {
    if (!loadingMore && hasMoreCommits && viewBranch) {
      console.log(`[loadMoreCommits] 加载更多提交...`);
      loadCommits(viewBranch, false);
    }
  };

  // ---------------- 合并提交（把选中的连续提交压缩成一条） ----------------

  const closeSquashModal = useCallback(() => {
    setSquashModal({
      visible: false, count: 0, title: '', description: '', shas: [],
      branch: '', switchNeeded: false, originalBranch: '',
      remotePushed: false, remote: '', remoteBranch: '', remoteRef: '',
    });
  }, []);

  // 打开弹窗：默认标题取最早的一条选中提交，描述取其余选中提交的标题。
  //
  // 合并提交支持目标分支不是仓库当前分支（用户通过「切换分支」仅切换了查看视图）：
  // 主进程会先 checkout 到目标分支、压缩完成后自动切回操作前的分支。
  // 因此这里不再要求 viewBranch === currentBranch，只在跨分支时让用户确认。
  const handleOpenSquashModal = useCallback(async () => {
    if (selectedCommits.length < 2) {
      message.warning('请至少选择两条提交');
      return;
    }
    if (isTaskRunning) {
      message.warning('当前有任务正在执行，请等待完成后再合并提交');
      return;
    }
    if (!viewBranch) {
      message.warning('请先选择要合并提交的分支');
      return;
    }
    // 合并后必须能切回操作前的分支；分离 HEAD 状态下没有可回退的分支名
    const switchNeeded = viewBranch !== currentBranch;
    if (switchNeeded && !currentBranch) {
      message.warning('当前处于分离 HEAD 状态，无法在合并后自动切回原分支，请先检出一个分支后再操作');
      return;
    }

    const selectedSet = new Set(selectedCommits);
    // 按列表展示顺序（新 → 旧）排列选中的提交
    const ordered = filteredCommits.filter((commit) => selectedSet.has(commit.hash));
    if (ordered.length !== selectedCommits.length) {
      message.warning('选中的提交不在当前列表中，请重新选择');
      return;
    }

    const headHash = commits[0]?.hash;
    if (!headHash || ordered[0].hash !== headHash) {
      message.warning('合并提交需要包含该分支最新的提交（列表最上方），请重新选择');
      return;
    }

    // 能在当前分页列表里定位时，先做一次连续性校验（其余情况由主进程校验）
    const indexMap = new Map(commits.map((commit, index) => [commit.hash, index]));
    const indices = ordered.map((commit) => indexMap.get(commit.hash));
    if (indices.every((index) => index !== undefined)) {
      const sorted = [...indices].sort((a, b) => a - b);
      const contiguous = sorted.every((value, i) => i === 0 || value === sorted[i - 1] + 1);
      if (!contiguous) {
        message.warning('选中的提交不连续，请选择一段连续的提交后再合并');
        return;
      }
    }

    // 前置检测：选中的提交是否已经推送到目标分支对应的远程仓库
    let pushStatus = null;
    try {
      pushStatus = await window.electronAPI.git.getBranchPushStatus({
        branch: viewBranch,
        shas: ordered.map((commit) => commit.hash),
      });
    } catch (error) {
      console.warn('[handleOpenSquashModal] 检测远程分支状态失败:', error.message);
    }

    // 目标分支不是当前分支：明确告知会临时切换、完成后自动切回
    if (switchNeeded) {
      const proceed = await new Promise((resolve) => {
        modal.confirm({
          title: '将在其他分支上合并提交',
          content: `合并提交需要先切换到 ${viewBranch}，完成后会自动切回当前分支 ${currentBranch}。`
            + '工作区存在未提交的改动时会中止操作。是否继续？',
          okText: '继续合并',
          cancelText: '取消',
          onOk: () => resolve(true),
          onCancel: () => resolve(false),
        });
      });
      if (!proceed) return;
    }

    if (pushStatus?.pushed) {
      const proceed = await new Promise((resolve) => {
        modal.confirm({
          title: '当前分支已提交到远程仓库',
          content: `选中的提交已经存在于 ${pushStatus.remoteRef}。合并提交会改写本地历史，成功后需要强制推送远程分支才能保持同步。是否继续？`,
          okText: '继续合并',
          cancelText: '取消',
          onOk: () => resolve(true),
          onCancel: () => resolve(false),
        });
      });
      if (!proceed) return;
    }

    const earliest = ordered[ordered.length - 1];
    // 描述里的其余提交按「时间从早到晚」排列（列表是新的在上，这里反转为旧的在前）
    const others = ordered.slice(0, -1).reverse();
    setSquashModal({
      visible: true,
      count: ordered.length,
      title: earliest.message || '',
      description: others.map((commit) => commit.message || '').filter(Boolean).join('\n'),
      shas: ordered.map((commit) => commit.hash),
      branch: viewBranch,
      switchNeeded,
      originalBranch: currentBranch,
      remotePushed: Boolean(pushStatus?.pushed),
      remote: pushStatus?.remote || '',
      remoteBranch: pushStatus?.remoteBranch || '',
      remoteRef: pushStatus?.remoteRef || '',
    });
  }, [selectedCommits, filteredCommits, commits, viewBranch, currentBranch, isTaskRunning]);

  const handleConfirmSquash = useCallback(async () => {
    const title = squashModal.title.trim();
    if (!title) {
      message.warning('请填写提交信息');
      return;
    }

    // 目标分支在打开弹窗时固定下来，避免期间 currentBranch / viewBranch 变化导致操作错位
    const targetBranch = squashModal.branch || viewBranch;
    setSquashing(true);
    try {
      const result = await window.electronAPI.git.squashCommits({
        branch: targetBranch,
        shas: squashModal.shas,
        title,
        description: squashModal.description.trim(),
      });

      if (!result?.success) {
        message.error('合并提交失败: ' + (result?.error || '未知错误'));
        // 主进程可能已经临时切换过分支：无论成功失败都重读仓库真实当前分支
        await loadCurrentBranch();
        return;
      }

      const headText = (result.newHead || '').slice(0, 8);
      if (result.switchedBack === false) {
        // 压缩已完成但没能切回：必须让用户知道仓库停留在目标分支上
        message.warning(
          result.warning || `已压缩为一条提交（${headText}），但自动切回原分支失败，请手动切换回原分支`
        );
      } else if (result.switched) {
        message.success(`已压缩为一条提交（${headText}），已切回原分支 ${result.originalBranch}`);
      } else {
        message.success(`已压缩为一条提交（${headText}）`);
      }
      const needForcePush = Boolean(squashModal.remotePushed);
      const forcePushRemoteRef = squashModal.remoteRef;
      closeSquashModal();
      setSelectedCommits([]);
      // 历史已改写：清空搜索/全量缓存，重读当前分支与提交列表
      setSearchText('');
      setShowMyCommits(false);
      setAllCommits([]);
      clearAllCommitsCache();
      // 本地历史已改写（压缩提交）：列表数据源回到本地分支，不再读刷新远程时的旧远程跟踪引用
      commitListSourceRef.current = { branch: '', ref: '' };
      await loadCurrentBranch();
      await loadCommits(targetBranch, true, false);

      // 远程已有这段提交：询问是否强制推送，保持远程与本地一致
      if (needForcePush) {
        setForcePushModal({
          visible: true,
          input: '',
          branch: targetBranch,
          remoteRef: forcePushRemoteRef,
          loading: false,
        });
      }
    } catch (error) {
      message.error('合并提交失败: ' + error.message);
    } finally {
      setSquashing(false);
    }
    // loadCurrentBranch / loadCommits 每次渲染都会重建，这里只在确认动作里调用，
    // 不把它们放进依赖，避免 useCallback 每轮都变化
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [squashModal, viewBranch, closeSquashModal, clearAllCommitsCache]);

  // ---------------- 强制推送远程分支 ----------------

  const closeForcePushModal = useCallback(() => {
    setForcePushModal({ visible: false, input: '', branch: '', remoteRef: '', loading: false });
  }, []);

  const handleConfirmForcePush = useCallback(async () => {
    if (forcePushModal.input.trim() !== '确认') {
      message.warning('请输入「确认」后再推送');
      return;
    }
    setForcePushModal((prev) => ({ ...prev, loading: true }));
    try {
      // 强制推送弹窗记录的是合并提交的目标分支；它可能不是仓库当前分支
      const result = await window.electronAPI.git.forcePushBranch({
        branch: forcePushModal.branch || viewBranch,
      });
      if (!result?.success) {
        message.error('强制推送失败: ' + (result?.error || '未知错误'));
        setForcePushModal((prev) => ({ ...prev, loading: false }));
        return;
      }
      message.success(`已强制推送 ${result.remoteRef || forcePushModal.remoteRef}`);
      closeForcePushModal();
    } catch (error) {
      message.error('强制推送失败: ' + error.message);
      setForcePushModal((prev) => ({ ...prev, loading: false }));
    }
  }, [forcePushModal, viewBranch, closeForcePushModal]);

  // 搜索：用户暂停输入 600ms 后才拉取全量提交（最多 10000 条），避免每个停顿都全量 IPC。
  // 命中「同分支缓存」时本地立即复用（无需防抖与请求）；请求带序号，过期响应
  // （分支已切换 / 缓存已清 / 更新的请求已发出）一律丢弃，避免旧结果覆盖新数据。
  useEffect(() => {
    if (searchDebouncerRef.current) {
      clearTimeout(searchDebouncerRef.current);
    }
    const keyword = searchText;
    if (!keyword) {
      // 清空搜索：回到分页数据源，释放全量列表并复位 loading
      setSearchLoading(false);
      setAllCommits((prev) => (prev.length > 0 ? [] : prev));
      return undefined;
    }

    const currentBranch = viewBranchRef.current;
    const cached = allCommitsCacheRef.current;
    // 缓存命中：纯本地数据，直接复用，不再发起 IPC
    if (currentBranch && cached.branch === currentBranch && Array.isArray(cached.commits)) {
      setSearchLoading(false);
      setAllCommits(cached.commits);
      return undefined;
    }

    // 缓存未命中：先进入加载态，避免防抖期间过滤结果为空时短暂显示「暂无提交记录」
    setSearchLoading(true);
    searchDebouncerRef.current = setTimeout(async () => {
      const branch = viewBranchRef.current;
      if (!branch) {
        setSearchLoading(false);
        return;
      }

      // 防御：防抖期间缓存可能已被其它路径（另一关键词 / 刷新）填充
      const cache = allCommitsCacheRef.current;
      if (cache.branch === branch && Array.isArray(cache.commits)) {
        setAllCommits(cache.commits);
        setSearchLoading(false);
        return;
      }

      const requestId = allCommitsRequestIdRef.current + 1;
      allCommitsRequestIdRef.current = requestId;
      setSearchLoading(true);
      try {
        // 搜索的全量数据源与分页列表保持一致（刷新远程提交记录后为远程跟踪引用）
        const all = await window.electronAPI.git.getAllCommits(getCommitSourceRef(branch));
        // 请求序号或查看分支已变化：本次结果已过期，丢弃
        if (allCommitsRequestIdRef.current !== requestId) return;
        if (viewBranchRef.current !== branch) return;
        const commitsAll = Array.isArray(all) ? all : [];
        allCommitsCacheRef.current = { branch, commits: commitsAll };
        setAllCommits(commitsAll);
      } catch (error) {
        if (allCommitsRequestIdRef.current === requestId) {
          console.error('获取全部提交失败:', error);
        }
      } finally {
        if (allCommitsRequestIdRef.current === requestId) {
          setSearchLoading(false);
        }
      }
    }, 600);
    return () => clearTimeout(searchDebouncerRef.current);
  }, [searchText, viewBranch, getCommitSourceRef]);

  // 重新进入已打开页签（App 递增 refreshToken）、或从其他软件切回本应用时，
  // 重读仓库最新状态：当前分支 + 当前正在查看的分支的最新本地提交。
  // 一次 bootstrap 聚合请求完成；分支列表只在之前已经加载过时才一起刷新。
  // 注意：用户手动切换过查看分支后，刷新只更新该分支的提交，不会把视图切回仓库当前分支
  // （只有点击「回到当前分支」才会跟随仓库当前分支）。
  // 静默刷新（不弹加载弹窗，本地读取很快），且不 fetch、不触碰工作区
  const refreshActiveState = async () => {
    // 刷新进行中，或正有操作在执行（遴选 / 创建合并分支 / 冲突、变更、版本检测）时跳过：
    // 这些操作会临时 checkout 目标分支，此刻读到的是临时分支而非仓库真实当前分支；
    // 操作结束后 hook 自身会重读当前分支与提交，状态依然是最新的
    // 合并提交（尤其跨分支时会临时 checkout）期间跳过：此刻读到的当前分支是临时的
    if (isRefreshingRef.current || loading || conflictDetecting || changeDetecting || versionDetecting || squashing) return;
    isRefreshingRef.current = true;
    try {
      const viewedBranch = viewBranchRef.current;
      // 之前点过「刷新远程提交记录」时列表数据源是远程跟踪引用：重新聚焦后的刷新也要继续读它，
      // 否则会退回本地分支记录，看起来像刷新远程没生效。
      const viewedSourceRef = viewedBranch ? getCommitSourceRef(viewedBranch) : '';
      const data = await window.electronAPI.git.bootstrap({
        includeBranches: branchesRef.current.length > 0,
        // 正在查看其它分支时，让主进程直接返回该分支的提交，避免视图被切回当前分支
        branch: viewedBranch || undefined,
        // 数据源与查看分支不同（远程跟踪引用）时显式指定，主进程按该引用读取提交
        ref: viewedSourceRef && viewedSourceRef !== viewedBranch ? viewedSourceRef : undefined,
      });
      if (!data) return;

      if (data.settings) setSettings(data.settings);
      if (data.user) setCurrentUser(data.user);
      if (Array.isArray(data.branches)) {
        branchesRef.current = data.branches;
        setBranches(data.branches);
      }

      // 仓库真实当前分支（用于「回到当前分支」按钮与操作逻辑）
      const repoBranch = data.currentBranch || '';
      setCurrentBranch(repoBranch);

      const commits = Array.isArray(data.commits) ? data.commits : [];
      const commitsBranch = data.commitsBranch || '';

      setSearchText('');
      setShowMyCommits(false);
      setAllCommits([]);
      // 刷新后提交历史可能已变化：全量缓存与在途请求一并作废
      clearAllCommitsCache();

      if (!viewedBranch) {
        // 还没有选择过查看分支（首屏）：跟随仓库当前分支
        if (!repoBranch) return;
        loadedViewBranchRef.current = repoBranch;
        setViewBranch(repoBranch);
        setSelectedCommits([]);
        setCommits(commits);
        setSkipCount(commits.length);
        setHasMoreCommits(commits.length >= 50);
        return;
      }

      // 保持用户切换后的查看分支，阻止 viewBranch effect 重复加载
      loadedViewBranchRef.current = viewedBranch;

      if (commitsBranch === viewedBranch) {
        // 主进程按指定分支返回了提交（正常路径）
        setCommits(commits);
        setSkipCount(commits.length);
        setHasMoreCommits(commits.length >= 50);
        if (data.commitsError) {
          console.warn('[refreshActiveState] 刷新提交记录失败:', data.commitsError);
        }
        return;
      }

      // 兜底：主进程未按查看分支返回提交（例如旧版主进程忽略了 branch 参数），
      // 显式按查看分支重新读取，避免列表内容变成仓库当前分支的提交
      await loadCommits(viewedBranch, true, false);
    } catch (e) {
      console.error('[refreshActiveState] 重新读取仓库状态失败:', e);
    } finally {
      isRefreshingRef.current = false;
    }
  };

  // 仅在页签被重新激活（refreshToken 变化）且首屏初始化完成后刷新仓库状态
  useEffect(() => {
    if (refreshToken === undefined || refreshToken === lastRefreshTokenRef.current) return;
    lastRefreshTokenRef.current = refreshToken;
    if (!initializedRef.current) return;
    refreshActiveState();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [refreshToken]);

  // 刷新远程提交记录：点击时先用 ls-remote 探测当前查看分支的远程是否有更新。
  // - 无更新：不执行 fetch，仅提示；若列表还没在看远程跟踪引用，直接切到该引用重新读取（无需联网下载）；
  // - 有更新（或无法判断）：fetch 当前分支所属 remote，再重载分支列表与提交；
  // - 关键：git fetch 只更新 refs/remotes/<remote>/<branch>，不会前进本地分支。
  //   刷新后提交列表必须按远程跟踪引用读取，否则 fetch 到的新提交不会出现在列表里
  //   （此前列表固定读本地分支，这是「点击刷新没有更新远程提交记录」的根因）。
  // - 探测与刷新期间只让刷新按钮显示 loading，不再弹出全屏加载窗。
  // - 不修改本地分支/工作区，仅更新远程跟踪引用并切换列表数据源。
  const handleRefreshRemote = async () => {
    if (isRefreshingRef.current) return;
    isRefreshingRef.current = true;
    setRefreshing(true);
    setRemoteRefreshing(true);
    try {
      const branch = viewBranchRef.current;
      if (!branch) {
        message.warning('当前无分支，无法刷新远程提交记录');
        return;
      }
      const probe = await probeRemoteUpdate(branch);

      // 远程确实没有新提交：不 fetch。但如果列表还在看本地分支（或旧的远程引用），
      // 直接切到已同步的远程跟踪引用重新读取，保证展示的是远程最新提交记录。
      if (probe?.checked && !probe.hasUpdate) {
        const remoteRef = probe.remoteExists ? toRemoteTrackingRef(probe.remoteRef) : '';
        const currentSource = commitListSourceRef.current;
        const isShowingSameSource = currentSource.branch === branch && currentSource.ref === remoteRef;
        if (remoteRef && !isShowingSameSource && viewBranchRef.current === branch) {
          commitListSourceRef.current = { branch, ref: remoteRef };
          setSelectedCommits([]);
          setSearchText('');
          setShowMyCommits(false);
          setAllCommits([]);
          clearAllCommitsCache();
          await loadCommits(branch, true, false);
        }
        message.info('当前远程仓库无更新');
        return;
      }

      // 确认远程有更新（或无法判断）：清空搜索/过滤/选中与全量缓存，开始同步
      setSelectedCommits([]);
      setSearchText('');
      setShowMyCommits(false);
      setAllCommits([]);
      clearAllCommitsCache();

      const remoteName = probe?.checked && probe.remote ? probe.remote : undefined;
      let fetchResult = null;
      let fetchError = '';
      try {
        // 传入当前查看分支，主进程会统计本次拉取给该分支带来的新提交数
        fetchResult = await window.electronAPI.git.fetch(remoteName, branch);
        if (fetchResult?.success === false) {
          fetchError = fetchResult.error || 'fetch 返回失败';
        }
      } catch (e) {
        fetchError = e?.message || String(e);
        console.warn('[handleRefreshRemote] fetch 失败:', fetchError);
      }

      if (fetchError) {
        message.warning('远程同步失败: ' + fetchError);
        return;
      }

      // 告知用户本次成功拉取的数据量（fetch 失败时已有 warning，不再提示成功）
      if (fetchResult?.success) {
        const newCommits = Number(fetchResult.newCommits) || 0;
        const updatedRefs = Number(fetchResult.updatedRefs) || 0;
        if (newCommits > 0) {
          message.success(
            `已拉取 ${newCommits} 条新提交` +
            (updatedRefs > 1 ? `，同步 ${updatedRefs} 个远程引用` : '')
          );
        } else if (fetchResult.initialSync) {
          message.success('已首次同步远程分支');
        } else if (updatedRefs > 0) {
          message.success(`已同步 ${updatedRefs} 个远程引用（当前分支无新提交）`);
        } else {
          message.info('远程仓库已同步');
        }
      }

      // 切换提交列表的数据源到远程跟踪引用，让本次 fetch 到的新提交出现在列表里。
      // - 探测成功且远程分支存在：使用该分支的 refs/remotes/<remote>/<branch>；
      // - 探测成功但远程分支已删除：回到本地分支，不把列表设为一个已不存在的远程引用；
      // - 探测失败/无法判断：使用主进程 fetch 后解析到的远程跟踪引用；解析不到则保持/回到本地分支。
      if (viewBranchRef.current === branch) {
        let nextRemoteRef = '';
        if (probe?.checked) {
          nextRemoteRef = probe.remoteExists ? toRemoteTrackingRef(probe.remoteRef) : '';
        } else {
          nextRemoteRef = toRemoteTrackingRef(fetchResult?.remoteRef || '');
        }
        commitListSourceRef.current = nextRemoteRef ? { branch, ref: nextRemoteRef } : { branch: '', ref: '' };
        if (probe?.checked && probe.remoteExists === false) {
          message.info(`远程分支 ${probe.remote}/${probe.remoteBranch} 不存在，已显示本地提交记录`);
        }
      }

      // 分支列表与当前查看分支的提交并发刷新。
      // 探测/请求期间用户已切换查看分支时，提交列表交给切换逻辑自己加载，
      // 避免用旧分支的数据覆盖新视图。
      const [list] = await Promise.all([
        window.electronAPI.git.getBranches(),
        branch && viewBranchRef.current === branch
          ? loadCommits(branch, true, false)
          : Promise.resolve(),
      ]);
      branchesRef.current = Array.isArray(list) ? list : [];
      setBranches(branchesRef.current);
    } catch (e) {
      console.error('[handleRefreshRemote] 刷新远程提交记录失败:', e);
    } finally {
      setRefreshing(false);
      setRemoteRefreshing(false);
      isRefreshingRef.current = false;
    }
  };

  // 遴选推送操作（抽取到 hook）
  const handleCherryPickAndPush = useCherryPickAndPush({
    selectedCommits,
    selectedTargetBranches,
    mergeType,
    // 指定分支合并的推送目标由界面选中的目标仓库决定
    targetRemote,
    currentBranch,
    currentUser,
    viewBranch,
    setLoading,
    setCherryPickProgress,
    setCherryPickResultModal,
    setSelectedCommits,
    setConflictModal,
    handleAutoMergeLanguageFiles,
    conflictResolveRef,
    setFrontendCompatModal,
    frontendCompatResolveRef,
    loadCurrentBranch,
    loadCommits,
    findCommitByHash,
    commitList: filteredCommits,
    settings,
    setSettings,
    // 冲突分支统一处理时选中「AI 自动处理」后，遴选循环需要这些回调来驱动 AI 进度弹窗
    aiTools,
    setAiTools,
    setAiResolve,
    setAiResolving,
    // AI 批量处理完所有冲突分支后，按分支展示处理结果并允许撤回
    setAiBranchResult,
    aiBranchResultRef,
    // 用户点了「取消全部」后，并行 worker 不再启动新的分支
    aiCancelRef,
    // 任务结束时上报状态灯结果（成功 / 失败）
    onTaskResult: reportTaskResult,
  });

  // 跨仓库功能占位：逻辑待补
  const handleCrossRepoPlaceholder = () => {
    message.info('跨仓库功能开发中，敬请期待');
  };

  // 创建合并分支操作（抽取到 hook）
  const createMergeBranchFn = useCreateMergeBranch({
    selectedCommits,
    selectedTargetBranches,
    mergeType,
    targetRemote,
    currentBranch,
    currentUser,
    settings,
    viewBranch,
    setLoading,
    setMergeProgress,
    setMergeResultModal,
    openSettings: onOpenSettings,
    setConflictModal,
    handleAutoMergeLanguageFiles,
    conflictResolveRef,
    setFrontendCompatModal,
    frontendCompatResolveRef,
    findCommitByHash,
    commitList: filteredCommits,
    loadCurrentBranch,
    loadBranches,
    setSettings,
    // 冲突分支统一处理（与遴选推送一致）：先收集全部冲突分支，再手动/AI 并行处理
    aiTools,
    setAiTools,
    setAiResolve,
    setAiResolving,
    setAiBranchResult,
    aiBranchResultRef,
    aiCancelRef,
    // 任务结束时上报状态灯结果（成功 / 失败）
    onTaskResult: reportTaskResult,
  });

  // 普通创建合并分支：不再弹窗填写 version.json
  const handleCreateMergeBranch = () => createMergeBranchFn(false);
  // 追加 version 的创建合并分支：弹窗填写 version.json 后再执行合并
  const handleCreateMergeBranchAppendVersion = () => createMergeBranchFn(true);

  const { handleDetectConflicts, handleDetectChanges, handleDetectVersion, handleOpenInBrowser } = useDetectOperations({
    selectedCommits,
    selectedTargetBranches,
    mergeType,
    targetRemote,
    currentBranch,
    currentUser,
    findCommitByHash,
    commitList: filteredCommits,
    loadCurrentBranch,
    setConflictDetecting,
    setConflictProgress,
    setConflictResultModal,
    setChangeDetecting,
    setChangeDetectProgress,
    setChangeDetectResultModal,
    setVersionDetecting,
    setVersionDetectProgress,
    setVersionDetectResultModal,
    // 任务互斥：任一任务（遴选 / 创建合并分支 / 三种检测）进行中，
    // 检测入口先做拦截，避免与批量操作并发执行互相打断 Git 上下文
    // （参数名为跨文件契约 operationBusy，useDetectOperations 内按可选 prop 处理）
    operationBusy: isTaskRunning,
    onTaskResult: reportTaskResult,
  });

  const isDetectConflictDisabled = selectedCommits.length === 0 || selectedTargetBranches.length === 0 || conflictDetecting;

  // 优化：创建选中状态的 Set 用于快速查找
  const selectedCommitsSet = useMemo(() => {
    return new Set(selectedCommits);
  }, [selectedCommits]);

  return (
    <Layout className="main-workspace">
      <Header className="workspace-header">
        <Space>
          <span className="project-name">{project?.info?.name}</span>
          <Tag
            color="blue"
            style={{ cursor: 'pointer' }}
            onClick={openBranchSwitcher}
          >
            <BranchesOutlined /> {viewBranch || (initialLoading ? '加载中…' : '未知分支')}
          </Tag>
          {viewBranch !== currentBranch && (
            <Button
              size="small"
              icon={<ReloadOutlined />}
              onClick={() => {
                setViewBranch(currentBranch);
                setSelectedCommits([]);
                setSearchText('');
                setShowMyCommits(false);
              }}
            >
              回到当前分支
            </Button>
          )}
          <Button
            size="small"
            icon={<BranchesOutlined />}
            onClick={openBranchSwitcher}
          >
            切换
          </Button>
        </Space>
        <Space>
          <Button icon={<GlobalOutlined />} onClick={handleOpenInBrowser}>
            浏览器打开
          </Button>
          <Button icon={<CloudServerOutlined />} onClick={() => setRepoManagerVisible(true)}>
            仓库管理
          </Button>
        </Space>
      </Header>

      <Content className="workspace-content">
        <CommitListPanel
          searchText={searchText}
          setSearchText={setSearchText}
          showMyCommits={showMyCommits}
          setShowMyCommits={setShowMyCommits}
          loading={refreshing || initialLoading || searchLoading}
          loadingMore={loadingMore}
          hasMoreCommits={hasMoreCommits}
          filteredCommits={filteredCommits}
          selectedCommitsSet={selectedCommitsSet}
          toggleCommitSelection={toggleCommitSelection}
          handleRefreshRemote={handleRefreshRemote}
          loadMoreCommits={loadMoreCommits}
          commitsListRef={commitsListRef}
          onClearSelection={handleClearSelection}
          onSquashCommits={handleOpenSquashModal}
          remoteRefreshing={remoteRefreshing}
        />

        <OperationPanel
          mergeType={mergeType}
          setMergeType={setMergeType}
          selectedTargetBranches={selectedTargetBranches}
          setSelectedTargetBranches={setSelectedTargetBranches}
          // 指定分支合并：目标仓库 + 只来自该仓库的目标分支
          targetRemote={targetRemote}
          remotes={remotes}
          remotesLoading={remotesLoading}
          remoteBranches={remoteBranches}
          remoteBranchesLoading={remoteBranchesLoading}
          remoteBranchesSource={remoteBranchesSource}
          remoteBranchesError={remoteBranchesError}
          onTargetRemoteChange={handleTargetRemoteChange}
          onRequireCustomTargets={ensureCustomTargets}
          onRefreshCustomTargets={refreshCustomTargets}
          settings={settings}
          loading={loading}
          // 任务互斥：检测进行中禁用批量操作按钮（workspaceHelpers 不改，由面板内 cloneElement 实现）
          operationBusy={isTaskRunning}
          handleCherryPickAndPush={handleCherryPickAndPush}
          handleCreateMergeBranch={handleCreateMergeBranch}
          handleCreateMergeBranchAppendVersion={handleCreateMergeBranchAppendVersion}
          handleDetectConflicts={handleDetectConflicts}
          handleDetectChanges={handleDetectChanges}
          handleDetectVersion={handleDetectVersion}
          conflictDetecting={conflictDetecting}
          changeDetecting={changeDetecting}
          versionDetecting={versionDetecting}
          selectedCommitsCount={selectedCommits.length}
          isDetectConflictDisabled={isDetectConflictDisabled}
          handleCrossRepoPlaceholder={handleCrossRepoPlaceholder}
        />
      </Content>

      {/* 仓库管理抽屉 */}
      <Drawer
        title="仓库管理"
        placement="right"
        width={600}
        open={repoManagerVisible}
        onClose={() => setRepoManagerVisible(false)}
        rootStyle={{ top: window.electronAPI?.platform === 'darwin' ? 56 : 80 }}
      >
        <RemoteReposManager />
      </Drawer>

      {/* 所有进度/结果 Modal */}
      <MergeProgressModal mergeProgress={mergeProgress} />
      <MergeResultModal mergeResultModal={mergeResultModal} setMergeResultModal={setMergeResultModal} selectedCommits={selectedCommits} findCommitByHash={findCommitByHash} />
      <ConflictResolveModal
        conflictModal={conflictModal}
        allFilesResolved={allFilesResolved}
        handleConflictConfirm={handleConflictConfirm}
        handleConflictCancel={handleConflictCancel}
        handleOpenFile={handleOpenFile}
        handleMarkResolved={handleMarkResolved}
        aiTools={aiTools}
        aiResolving={aiResolving}
        onAiResolve={handleAiResolve}
      />
      <FrontendCompatModal
        frontendCompatModal={frontendCompatModal}
        aiTools={aiTools}
        aiResolving={aiResolving}
        onOpenFile={handleFrontendCompatOpenFile}
        onMarkResolved={handleFrontendCompatMarkResolved}
        onConfirmManual={handleFrontendCompatManualConfirm}
        onAiResolve={handleFrontendCompatAiResolve}
        onCancel={handleFrontendCompatCancel}
      />
      <AiResolveProgressModal
        aiResolve={aiResolve}
        onCancel={handleAiResolveCancel}
        onClose={() => setAiResolve(prev => ({ ...prev, visible: false }))}
        onRevert={handleAiRevert}
        reverting={aiReverting}
      />
      <AiBranchResultModal
        aiBranchResult={aiBranchResult}
        onConfirm={(revertedBranches) => {
          setAiBranchResult(prev => ({ ...prev, visible: false }));
          aiBranchResultRef.current?.({ reverted: revertedBranches });
        }}
      />
      <CherryPickProgressModal cherryPickProgress={cherryPickProgress} />
      <CherryPickResultModal cherryPickResultModal={cherryPickResultModal} setCherryPickResultModal={setCherryPickResultModal} projectName={project?.info?.name} />
      <ConflictProgressModal conflictProgress={conflictProgress} />
      <ConflictResultModal conflictResultModal={conflictResultModal} setConflictResultModal={setConflictResultModal} />
      <ChangeDetectProgressModal changeDetectProgress={changeDetectProgress} />
      <ChangeDetectResultModal changeDetectResultModal={changeDetectResultModal} setChangeDetectResultModal={setChangeDetectResultModal} />
      <VersionDetectProgressModal versionDetectProgress={versionDetectProgress} />
      <VersionDetectResultModal versionDetectResultModal={versionDetectResultModal} setVersionDetectResultModal={setVersionDetectResultModal} />
      {/* 分支切换 Modal */}
      <BranchSwitcherModal
        branchSwitcherVisible={branchSwitcherVisible}
        setBranchSwitcherVisible={setBranchSwitcherVisible}
        branchSearchText={branchSearchText}
        setBranchSearchText={setBranchSearchText}
        branches={branches}
        branchesLoading={branchesLoading}
        selectedViewBranch={selectedViewBranch}
        setSelectedViewBranch={setSelectedViewBranch}
        setViewBranch={setViewBranch}
        setSelectedCommits={setSelectedCommits}
        setSearchText={setSearchText}
        setShowMyCommits={setShowMyCommits}
        currentBranch={currentBranch}
        originalBranch={originalBranch}
      />

      {/* 合并提交（压缩选中提交）Modal */}
      <SquashCommitsModal
        open={squashModal.visible}
        count={squashModal.count}
        title={squashModal.title}
        description={squashModal.description}
        loading={squashing}
        switchNeeded={squashModal.switchNeeded}
        targetBranch={squashModal.branch}
        switchBackBranch={squashModal.originalBranch}
        onChangeTitle={(value) => setSquashModal((prev) => ({ ...prev, title: value }))}
        onChangeDescription={(value) => setSquashModal((prev) => ({ ...prev, description: value }))}
        onOk={handleConfirmSquash}
        onCancel={closeSquashModal}
      />

      {/* 强制推送远程分支（合并提交成功后询问） */}
      <ForcePushModal
        open={forcePushModal.visible}
        remoteRef={forcePushModal.remoteRef}
        input={forcePushModal.input}
        loading={forcePushModal.loading}
        onChangeInput={(value) => setForcePushModal((prev) => ({ ...prev, input: value }))}
        onOk={handleConfirmForcePush}
        onCancel={closeForcePushModal}
      />
    </Layout>
  );
};


export default MainWorkspace;
