import React from 'react';
import './HighlightedText.css';

/**
 * 按命中区间渲染高亮文本。
 *
 * 用 React 节点拼接而不是 innerHTML/highlight()，
 * 避免分支名/项目路径中的特殊字符被当成 HTML 解析。
 *
 * @param {Object} props
 * @param {string} props.text 原始文本
 * @param {Array<{start: number, end: number}>} props.ranges 命中区间（左闭右开、按下标升序）
 * @returns {React.ReactNode}
 */
const HighlightedText = ({ text = '', ranges = [] }) => {
  if (!text || !ranges?.length) return text;

  const parts = [];
  let cursor = 0;

  ranges.forEach(({ start, end }, index) => {
    // 防御异常区间：只处理落在文本内且不重叠的部分
    const safeStart = Math.max(cursor, Math.min(start, text.length));
    const safeEnd = Math.max(safeStart, Math.min(end, text.length));
    if (safeStart > cursor) {
      parts.push(
        <React.Fragment key={`text-${index}`}>{text.slice(cursor, safeStart)}</React.Fragment>
      );
    }
    if (safeEnd > safeStart) {
      parts.push(
        <mark key={`match-${index}`} className="fuzzy-match">
          {text.slice(safeStart, safeEnd)}
        </mark>
      );
    }
    cursor = safeEnd;
  });

  if (cursor < text.length) {
    parts.push(<React.Fragment key="text-tail">{text.slice(cursor)}</React.Fragment>);
  }

  return <>{parts}</>;
};

export default HighlightedText;
