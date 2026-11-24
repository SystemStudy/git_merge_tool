/**
 * AI 相关 IPC 调用的错误格式化
 *
 * 最常见的场景：开发模式下渲染进程会热更新，但 Electron 主进程不会重启。
 * 此时前端已经有「Agent代理」页签，主进程却还没注册 ai-* handler，
 * 调用会抛 "No handler registered for 'ai-detect-tools'"——对用户完全不可读。
 * 这里统一翻译成可操作的提示。
 */

/** 主进程尚未加载该 IPC（通常是需要重启应用） */
const NO_HANDLER_RE = /No handler registered for ['"]([^'"]+)['"]/i;
/** preload 未更新，渲染进程拿不到 electronAPI.ai */
const NOT_EXPOSED_RE = /Cannot read propert(y|ies) of (undefined|null)/i;

/**
 * @param {unknown} error - 捕获到的异常
 * @param {string} [fallback] - 无法识别时的兜底文案
 * @returns {string} 可直接展示给用户的错误信息
 */
export const formatAiIpcError = (error, fallback = '调用 AI 功能失败') => {
  const msg = error?.message || String(error || '');

  const noHandler = msg.match(NO_HANDLER_RE);
  if (noHandler) {
    return `当前运行的应用主进程还没有加载「${noHandler[1]}」功能。请完全退出应用后重新启动（开发模式下主进程代码不会热更新，修改 public/ 下的代码必须重启 Electron）。`;
  }

  if (NOT_EXPOSED_RE.test(msg)) {
    return '当前运行的界面版本不支持 AI 功能（preload 未更新）。请完全退出应用后重新启动。';
  }

  return msg ? `${fallback}：${msg}` : fallback;
};

/** 当前错误是否属于「需要重启应用」这一类 */
export const isRestartRequiredError = (error) => {
  const msg = error?.message || String(error || '');
  return NO_HANDLER_RE.test(msg) || NOT_EXPOSED_RE.test(msg);
};
