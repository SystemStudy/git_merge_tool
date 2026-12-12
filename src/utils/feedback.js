/**
 * 全局反馈（message / modal）桥接。
 *
 * antd 的静态方法 `message.xxx()` / `Modal.confirm()` 不消费 ConfigProvider 的上下文，
 * 因此弹窗与提示会退回 antd 默认主题（默认蓝色主色、默认字体），与当前主题风格不一致。
 *
 * 这里改用官方推荐的 `App` 组件方案：App.js 内用 `<App>`（antd）包裹整个应用，
 * 由 FeedbackBridge 通过 `App.useApp()` 取出带上下文的 message / modal 实例绑定到这里；
 * 业务代码统一从本模块导入 message / modal，拿到的就是当前主题下的实例。
 * 绑定发生前（极早期调用）退回 antd 静态方法，保证不会报错。
 */
import { Modal as StaticModal, message as staticMessage } from 'antd';

let messageApi = null;
let modalApi = null;

/** 由 App.js 的 FeedbackBridge 调用，把带主题上下文的实例注册进来 */
export function bindFeedback({ message: messageInstance, modal: modalInstance }) {
  messageApi = messageInstance || null;
  modalApi = modalInstance || null;
}

const MESSAGE_METHODS = ['success', 'info', 'warning', 'error', 'loading'];

/** 语义化提示（与 antd 静态 API 用法一致，但跟随当前主题） */
export const message = MESSAGE_METHODS.reduce((api, method) => {
  api[method] = (...args) => {
    const target = messageApi || staticMessage;
    return target[method](...args);
  };
  return api;
}, {});

// open / destroy 为特殊签名，单独转发
message.open = (...args) => (messageApi || staticMessage).open(...args);
message.destroy = (...args) => (messageApi || staticMessage).destroy(...args);

const MODAL_METHODS = ['confirm', 'info', 'success', 'error', 'warning'];

// 确认类弹窗统一带上主题化 class（样式见 components/AppModal.css）
const THEMED_MODAL_CLASS = 'app-themed-modal';

/**
 * 确认/提示弹窗（与 antd Modal 静态 API 用法一致，但跟随当前主题）。
 * 调用方传入的配置会合并 className，保证弹窗样式与主题一致。
 */
export const modal = MODAL_METHODS.reduce((api, method) => {
  api[method] = (...args) => {
    const target = modalApi || StaticModal;
    const merged = args.map((arg) => {
      if (arg && typeof arg === 'object' && !Array.isArray(arg) && !arg.$$typeof) {
        const existing = arg.rootClassName || arg.className || '';
        return { ...arg, rootClassName: [THEMED_MODAL_CLASS, existing].filter(Boolean).join(' ') };
      }
      return arg;
    });
    return target[method](...merged);
  };
  return api;
}, {});
