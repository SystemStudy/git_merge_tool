import { useCallback, useEffect, useRef, useState } from 'react';
import { message } from '../utils/feedback';

import {
  emptyWorkspaceLayout,
  normalizeWorkspaceLayout,
} from '../utils/workspaceTree';

/**
 * 工作区布局状态（文件夹树 + 项目归属）。
 *
 * - 挂载时从主进程读取并归一化；
 * - 所有修改通过 updateLayout 应用，先更新界面再异步落库；
 * - updateLayout 支持函数式更新，并在内部用 ref 读取最新布局，
 *   避免连续拖拽/建文件夹时基于过期闭包覆盖数据。
 */
export function useWorkspaceLayout() {
  const [layout, setLayout] = useState(emptyWorkspaceLayout);
  const [loaded, setLoaded] = useState(false);
  const layoutRef = useRef(layout);
  layoutRef.current = layout;

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const stored = await window.electronAPI?.projects?.getWorkspaceLayout?.();
        if (!cancelled) {
          setLayout(normalizeWorkspaceLayout(stored));
        }
      } catch (error) {
        console.warn('[useWorkspaceLayout] 读取工作区布局失败:', error.message);
      } finally {
        if (!cancelled) setLoaded(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const updateLayout = useCallback((updater) => {
    const previous = layoutRef.current;
    const next = typeof updater === 'function' ? updater(previous) : updater;
    if (!next || next === previous) return previous;

    layoutRef.current = next;
    setLayout(next);

    const save = window.electronAPI?.projects?.saveWorkspaceLayout;
    if (typeof save === 'function') {
      save(next)
        .then((result) => {
          if (result && result.success === false) {
            message.warning('工作区布局保存失败，重启后可能丢失');
          }
        })
        .catch((error) => {
          console.warn('[useWorkspaceLayout] 保存工作区布局失败:', error.message);
          message.warning('工作区布局保存失败，重启后可能丢失');
        });
    }
    return next;
  }, []);

  return { layout, layoutLoaded: loaded, updateLayout };
}
