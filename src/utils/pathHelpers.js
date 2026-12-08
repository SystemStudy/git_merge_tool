/**
 * 项目卡片路径展示的公共工具。
 * WelcomePage 与 ProjectPickerTab 都需要「只展示父目录名」，
 * 这里统一实现，避免两处逻辑分叉。
 */

/**
 * 从完整路径中取出父目录名（倒数第二段）。
 * 例：D:/a/b/c → b；D:/a → D:/a
 * @param {string} fullPath
 * @returns {string}
 */
export const getParentPath = (fullPath) => {
  if (!fullPath) return '';
  const parts = fullPath.replace(/\\/g, '/').replace(/\/$/, '').split('/');
  if (parts.length <= 1) return fullPath;
  return parts[parts.length - 2];
};

/**
 * 计算父目录名在完整路径中的起始下标，用于把路径命中区间平移到可见片段上。
 * 找不到时返回 -1（调用方据此不高亮）。
 * @param {string} fullPath 完整路径
 * @param {string} parentPath 父目录名（getParentPath 的返回值）
 * @returns {number}
 */
export const getParentPathOffset = (fullPath, parentPath) => {
  if (!fullPath || !parentPath) return -1;
  // 统一分隔符：替换是逐字符的，不会改变长度与下标
  const normalizedPath = fullPath.replace(/\\/g, '/').replace(/\/$/, '');
  // 用 “/父目录名” 匹配，避免与文件名/更短目录名混淆
  const index = normalizedPath.lastIndexOf(`/${parentPath}`);
  return index >= 0 ? index + 1 : -1;
};
