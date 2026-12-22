/**
 * 前端向下合并兼容检查（V5.5 → V5 及以下）的渲染层调用封装。
 *
 * 检查时机：每个目标分支 cherry-pick 完成（冲突已解决/无冲突）且跨版本基线替换完成后，
 * 由 useCherryPickLoop 在推送/创建 MR 之前调用。检查不通过时进入与冲突处理一致的手动/AI
 * 修复交互；修复改动会并入 HEAD 后重新检查，通过后才继续后续合并流程。
 */

export function getBlockingCompatFindings(result) {
  return (result?.findings || []).filter((finding) => finding && finding.severity === 'error');
}

/**
 * 对当前 HEAD 做一次 gate 检查。
 * 主进程会判断来源是否为新栈 V5.5、目标是否为旧栈；不适用时返回 status='skipped'。
 */
export async function checkFrontendCompat({ targetBranch, baseRef, ref, sourceRef }) {
  const api = typeof window !== 'undefined' ? window.electronAPI?.frontendCheck : null;
  if (!api || typeof api.run !== 'function') {
    throw new Error('前端兼容检查接口不可用，请重启应用');
  }
  const taskId = `fe-merge-check-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const response = await api.run({
    mode: 'gate',
    taskId,
    targetBranch,
    baseRef,
    ref,
    sourceRef: sourceRef || '',
  });
  if (!response || !response.success) {
    throw new Error(response?.error || '前端兼容检查失败');
  }
  if (!response.result) {
    throw new Error('前端兼容检查未返回结果');
  }
  return response.result;
}

/** 把手动/AI 修复后的工作区改动并入当前 HEAD，返回新的 HEAD sha */
export async function commitFrontendCompatFixes({ cwd = null } = {}) {
  const api = typeof window !== 'undefined' ? window.electronAPI?.frontendCheck : null;
  if (!api || typeof api.commitFixes !== 'function') {
    throw new Error('前端兼容修复保存接口不可用，请重启应用');
  }
  const response = await api.commitFixes({ cwd });
  if (!response || !response.success) {
    throw new Error(response?.error || '保存兼容修复失败');
  }
  return response;
}

/** 调用本机 AI CLI 修复兼容问题（不提交，提交由外层工具完成） */
export async function fixFrontendCompatWithAi(payload) {
  const api = typeof window !== 'undefined' ? window.electronAPI?.ai : null;
  if (!api || typeof api.fixFrontendCompat !== 'function') {
    throw new Error('AI 前端兼容修复接口不可用，请重启应用');
  }
  return api.fixFrontendCompat(payload);
}
