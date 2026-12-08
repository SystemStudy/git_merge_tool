import React, { useState, useEffect, useRef, useCallback, useMemo } from 'react';

import {
  Layout,
  Button,
  Space,
  Tag,
  message,
  Drawer,
  Spin,
} from 'antd';
import {
  ReloadOutlined,
  BranchesOutlined,
  GlobalOutlined,
  CloudServerOutlined,
} from '@ant-design/icons';
import './MainWorkspace.css';
import { mergeMultiLanguageContent } from '../utils/mergeUtils';
import { performanceMonitor } from '../utils/performanceUtils';
import SettingsForm from './SettingsForm';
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
  RefreshLoadingModal,
} from './ProgressModals';
import { useDetectOperations } from '../hooks/useDetectOperations';
import { useCherryPickAndPush } from '../hooks/useCherryPickAndPush';
import { useCreateMergeBranch } from '../hooks/useCreateMergeBranch';

const { Header, Content } = Layout;

const MainWorkspace = ({ project, refreshToken, onThemeColorChange }) => {
  const [branches, setBranches] = useState([]);
  const [currentBranch, setCurrentBranch] = useState('');
  const [commits, setCommits] = useState([]);
  const [selectedCommits, setSelectedCommits] = useState([]);
  const [selectedTargetBranches, setSelectedTargetBranches] = useState([]);
  const [customBranchInputs, setCustomBranchInputs] = useState(['']); // 指定分支合并模式的动态分支输入
  const [mergeType, setMergeType] = useState('bug');
  const [loading, setLoading] = useState(false); // 遴选 / 创建合并分支操作时的按钮 loading 态
  const [refreshing, setRefreshing] = useState(false); // 刷新 / 加载提交内容时的弹窗 loading 态
  const [loadingMore, setLoadingMore] = useState(false);
  const [settings, setSettings] = useState({});
  const [settingsVisible, setSettingsVisible] = useState(false);
  const [repoManagerVisible, setRepoManagerVisible] = useState(false);
  const [searchText, setSearchText] = useState('');
  const [debouncedSearchText, setDebouncedSearchText] = useState('');
  const [showMyCommits, setShowMyCommits] = useState(false);
  const [allCommits, setAllCommits] = useState([]);
  const allCommitsLoadedRef = useRef(false);
  const isRefreshingRef = useRef(false);
  const searchHasLoadedRef = useRef(false);
  const searchDebouncerRef = useRef(null);
  const loadedViewBranchRef = useRef(null); // 记录已加载 commits 的分支；相同则跳过 viewBranch useEffect 重复加载，避免进入项目（StrictMode 双挂载）时刷新弹窗闪现
  const [initialized, setInitialized] = useState(false);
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

  // 防抖搜索：延迟500ms再触发过滤，避免每输入一个字符就触发重新渲染
  useEffect(() => {
    const timer = setTimeout(() => {
      setDebouncedSearchText(searchText);
    }, 500);
    return () => clearTimeout(timer);
  }, [searchText]);

  // custom 模式：自动将 customBranchInputs 同步到 selectedTargetBranches（去重、trim、去空）
  useEffect(() => {
    if (mergeType === 'custom') {
      const validBranches = [...new Set(
        customBranchInputs.map(b => b.trim()).filter(Boolean)
      )];
      setSelectedTargetBranches(validBranches);
    }
  }, [customBranchInputs, mergeType]);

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
    const startTime = performance.now();
    const wasSelected = selectedCommitsRef.current.has(hash);
    
    if (wasSelected) {
      setSelectedCommits(prev => prev.filter(h => h !== hash));
    } else {
      setSelectedCommits(prev => [...prev, hash]);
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

  // 冲突弹窗出现时探测本机可用的 AI CLI（一次即可，结果缓存到组件卸载）
  useEffect(() => {
    if (!conflictModal.visible || aiTools.length > 0) return;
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
  }, [conflictModal.visible, aiTools.length]);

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
    const timestamp = new Date().toISOString();
    console.log(`[${timestamp}] [useEffect init] 组件初始化，开始加载数据`);
    
    const init = async () => {
      try {
        console.log(`[${timestamp}] [init] 开始异步初始化...`);
        await loadSettings();
        console.log(`[${timestamp}] [init] 设置加载完成`);
        
        await loadCurrentUser();
        console.log(`[${timestamp}] [init] 用户配置加载完成`);
        
        await loadBranches();
        console.log(`[${timestamp}] [init] 分支加载完成`);

        const branch = await loadCurrentBranch();
        console.log(`[${timestamp}] [init] 当前分支加载完成`);

        if (branch) {
          setViewBranch(branch);
          setOriginalBranch(branch);
          // 首屏提交纳入初始化加载（静默，不弹刷新弹窗），并记录已加载分支，
          // 避免 initialized 变化触发的 viewBranch useEffect 重复加载导致刷新弹窗闪现
          loadedViewBranchRef.current = branch;
          await loadCommits(branch, true, false);
          console.log(`[${timestamp}] [init] 首屏提交记录加载完成`);
        }

        setInitialized(true);
        console.log(`[${timestamp}] [init] 初始化标志已设置`);
      } catch (error) {
        console.error(`[${timestamp}] [init] 初始化失败:`, error);
      }
    };
    init();
    // 初始化只在挂载时执行一次：loadCommits 内部读取 skipCount（响应式 state），
    // ESLint 因此要求把它加入依赖，但加进去会导致 skipCount 变化时重复执行整套初始化。
    // 处理方式与下方 viewBranch effect 一致，显式忽略该规则。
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
      setSelectedCommits([]);
      loadCommits(viewBranch, true);
      allCommitsLoadedRef.current = false;
      setAllCommits([]);
    } else {
      console.log(`[${timestamp}] [useEffect commits] 条件不满足，跳过加载`);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [viewBranch, initialized]);

  // 虚拟化列表滚动处理已集成在 List 组件中，无需额外滚动监听器

  const loadSettings = async () => {
    try {
      const settings = await window.electronAPI.settings.get();
      setSettings(settings);
    } catch (error) {
      console.error('加载设置失败:', error);
    }
  };

  const loadBranches = async () => {
    const timestamp = new Date().toISOString();
    console.log(`[${timestamp}] [loadBranches] 开始加载分支列表`);
    
    try {
      console.log(`[${timestamp}] [loadBranches] 调用 API 获取分支...`);
      const branches = await window.electronAPI.git.getBranches();
      
      console.log(`[${timestamp}] [loadBranches] 获取到 ${branches?.length || 0} 个分支`);
      console.log(`[${timestamp}] [loadBranches] 分支列表:`, branches?.slice(0, 5), branches?.length > 5 ? '...' : '');
      
      setBranches(branches);
      console.log(`[${timestamp}] [loadBranches] 分支列表已设置到状态`);
    } catch (error) {
      console.error(`[${timestamp}] [loadBranches] 加载分支失败:`, error);
      message.error('加载分支失败: ' + error.message);
    }
  };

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

  const loadCurrentUser = async () => {
    const timestamp = new Date().toISOString();
    console.log(`[${timestamp}] [loadCurrentUser] 开始获取当前用户配置`);
    
    try {
      console.log(`[${timestamp}] [loadCurrentUser] 调用 API 获取用户配置...`);
      const user = await window.electronAPI.git.getUserConfig();
      
      console.log(`[${timestamp}] [loadCurrentUser] 用户名: ${user.name}, 邮箱: ${user.email}`);
      setCurrentUser(user);
      console.log(`[${timestamp}] [loadCurrentUser] 用户配置已设置到状态`);
    } catch (error) {
      console.error(`[${timestamp}] [loadCurrentUser] 获取用户配置失败:`, error);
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
      console.log(`[${timestamp}] [loadCommits] API调用参数: branch="${branch}", limit=50, skip=${skipValue}`);
      
      const newCommits = await window.electronAPI.git.getCommits(branch, 50, skipValue);
      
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

  // 搜索防抖：统一处理防抖 + IPC 调用，用户暂停输入 300ms 后才触发
  useEffect(() => {
    if (searchHasLoadedRef.current) {
      searchHasLoadedRef.current = false;
    }
    if (searchDebouncerRef.current) {
      clearTimeout(searchDebouncerRef.current);
    }
    searchDebouncerRef.current = setTimeout(async () => {
      const activeSearch = searchText;
      if (activeSearch && viewBranch && !searchHasLoadedRef.current) {
        searchHasLoadedRef.current = true;
        try {
          const all = await window.electronAPI.git.getAllCommits(viewBranch);
          setAllCommits(all || []);
        } catch (error) {
          console.error('获取全部提交失败:', error);
        }
      } else if (!activeSearch) {
        searchHasLoadedRef.current = false;
      }
    }, 300);
    return () => clearTimeout(searchDebouncerRef.current);
  }, [searchText, viewBranch]);

  // 重新进入已打开页签（App 递增 refreshToken）、或从其他软件切回本应用时，
  // 重读仓库最新状态：本地分支列表 + 当前分支 + 以仓库真实当前分支为准的最新本地提交。
  // 静默刷新（不弹加载弹窗，本地读取很快），且不 fetch、不触碰工作区
  const refreshActiveState = async () => {
    // 刷新进行中，或正有操作在执行（遴选 / 创建合并分支 / 冲突、变更、版本检测）时跳过：
    // 这些操作会临时 checkout 目标分支，此刻读到的是临时分支而非仓库真实当前分支；
    // 操作结束后 hook 自身会重读当前分支与提交，状态依然是最新的
    if (isRefreshingRef.current || loading || conflictDetecting || changeDetecting || versionDetecting) return;
    isRefreshingRef.current = true;
    try {
      await loadBranches();

      const branch = await loadCurrentBranch();
      if (!branch) return;

      // 仓库当前分支已变化（如在终端 / IDE 中切换过分支）时，跟随真实当前分支
      if (branch !== viewBranchRef.current) {
        loadedViewBranchRef.current = branch; // 提交已在本函数内加载，阻止 viewBranch effect 重复加载
        setViewBranch(branch);
        setSelectedCommits([]);
      }

      setSearchText('');
      setShowMyCommits(false);
      setAllCommits([]);
      allCommitsLoadedRef.current = false;
      await loadCommits(branch, true, false);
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

  // 刷新远程提交记录：同步远程引用后重载分支与提交列表，不修改本地分支/工作区
  const handleRefreshRemote = async () => {
    if (isRefreshingRef.current) return;
    isRefreshingRef.current = true;
    setRefreshing(true);
    setSearchText('');
    setShowMyCommits(false);
    setAllCommits([]);
    allCommitsLoadedRef.current = false;
    try {
      try {
        await window.electronAPI.git.fetch();
      } catch (e) {
        console.warn('[handleRefreshRemote] fetch 失败:', e.message);
        message.warning('远程同步失败: ' + e.message);
      }
      await loadBranches();
      await loadCommits(viewBranch, true, false);
    } catch (e) {
      console.error('[handleRefreshRemote] 刷新远程提交记录失败:', e);
    } finally {
      setRefreshing(false);
      isRefreshingRef.current = false;
    }
  };

  // 遴选推送操作（抽取到 hook）
  const handleCherryPickAndPush = useCherryPickAndPush({
    selectedCommits,
    selectedTargetBranches,
    mergeType,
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
    currentBranch,
    currentUser,
    settings,
    viewBranch,
    setLoading,
    setMergeProgress,
    setMergeResultModal,
    setSettingsVisible,
    setConflictModal,
    handleAutoMergeLanguageFiles,
    conflictResolveRef,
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
  });

  // 普通创建合并分支：不再弹窗填写 version.json
  const handleCreateMergeBranch = () => createMergeBranchFn(false);
  // 追加 version 的创建合并分支：弹窗填写 version.json 后再执行合并
  const handleCreateMergeBranchAppendVersion = () => createMergeBranchFn(true);

  const { handleDetectConflicts, handleDetectChanges, handleDetectVersion, handleOpenInBrowser } = useDetectOperations({
    selectedCommits,
    selectedTargetBranches,
    mergeType,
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
  });

  const isDetectConflictDisabled = selectedCommits.length === 0 || selectedTargetBranches.length === 0 || conflictDetecting;

  // 优化：创建选中状态的 Set 用于快速查找
  const selectedCommitsSet = useMemo(() => {
    return new Set(selectedCommits);
  }, [selectedCommits]);

  if (!initialized) {
    return (
      <div className="loading-container">
        <Spin size="large" tip="正在加载..." />
      </div>
    );
  }

  return (
    <Layout className="main-workspace">
      <Header className="workspace-header">
        <Space>
          <span className="project-name">{project?.info?.name}</span>
          <Tag
            color="blue"
            style={{ cursor: 'pointer' }}
            onClick={() => {
              setSelectedViewBranch(viewBranch);
              setBranchSearchText('');
              setBranchSwitcherVisible(true);
            }}
          >
            <BranchesOutlined /> {viewBranch}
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
            onClick={() => {
              setSelectedViewBranch(viewBranch);
              setBranchSearchText('');
              setBranchSwitcherVisible(true);
            }}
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
          loading={refreshing}
          loadingMore={loadingMore}
          hasMoreCommits={hasMoreCommits}
          filteredCommits={filteredCommits}
          selectedCommitsSet={selectedCommitsSet}
          toggleCommitSelection={toggleCommitSelection}
          handleRefreshRemote={handleRefreshRemote}
          loadMoreCommits={loadMoreCommits}
          commitsListRef={commitsListRef}
          onClearSelection={handleClearSelection}
        />

        <OperationPanel
          mergeType={mergeType}
          setMergeType={setMergeType}
          selectedTargetBranches={selectedTargetBranches}
          setSelectedTargetBranches={setSelectedTargetBranches}
          customBranchInputs={customBranchInputs}
          setCustomBranchInputs={setCustomBranchInputs}
          branches={branches}
          settings={settings}
          loading={loading}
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

      {/* 设置抽屉 */}
      <Drawer
        title="应用设置"
        placement="right"
        width={600}
        open={settingsVisible}
        onClose={() => setSettingsVisible(false)}
        rootStyle={{ top: 80 }}
      >
        <SettingsForm
          settings={settings}
          onSave={async (newSettings) => {
            try {
              await window.electronAPI.settings.save(newSettings);
              setSettings(newSettings);
              message.success('设置已保存');
              setSettingsVisible(false);
            } catch (error) {
              message.error('保存设置失败: ' + error.message);
            }
          }}
          onThemeColorChange={onThemeColorChange}
          onSettingsChange={setSettings}
        />
      </Drawer>

      {/* 仓库管理抽屉 */}
      <Drawer
        title="仓库管理"
        placement="right"
        width={600}
        open={repoManagerVisible}
        onClose={() => setRepoManagerVisible(false)}
        rootStyle={{ top: 80 }}
      >
        <RemoteReposManager />
      </Drawer>

      {/* 所有进度/结果 Modal */}
      <RefreshLoadingModal visible={refreshing} />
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
        selectedViewBranch={selectedViewBranch}
        setSelectedViewBranch={setSelectedViewBranch}
        setViewBranch={setViewBranch}
        setSelectedCommits={setSelectedCommits}
        setSearchText={setSearchText}
        setShowMyCommits={setShowMyCommits}
        currentBranch={currentBranch}
        originalBranch={originalBranch}
      />
    </Layout>
  );
};


export default MainWorkspace;
