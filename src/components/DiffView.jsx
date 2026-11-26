/**
 * Git 风格的 diff 展示组件
 *
 * 用于「AI 冲突处理结果」复核：展开某个文件时直接看到实际改动（红绿行 + 行号），
 * 而不是读 AI 的文字描述——判断合并是否正确，看 diff 比看说明直观得多。
 */
import React from 'react';
import { Tag } from 'antd';
import { parseUnifiedDiff } from '../utils/diffParse';

/** 单个文件最多渲染的行数，避免超大 diff 拖垮弹窗 */
const MAX_LINES_PER_FILE = 400;

const MONO = 'Monaco, Consolas, "Courier New", monospace';

/** 行底色：加行淡绿、删行淡红，与主流 Git 客户端观感一致 */
const LINE_BG = {
  add: '#e6ffec',
  del: '#ffebe9',
  context: '#ffffff',
};

/** 状态标签 */
function StatusTag({ status }) {
  if (status === 'added') return <Tag color="success">新增</Tag>;
  if (status === 'deleted') return <Tag color="error">删除</Tag>;
  if (status === 'renamed') return <Tag color="warning">重命名</Tag>;
  return <Tag>修改</Tag>;
}

/**
 * 单个文件的 diff 渲染
 * @param {Object} props
 * @param {Object} props.file - parseUnifiedDiff 产出的单个文件对象
 * @param {boolean} [props.showPath] - 是否自带头部路径。
 *        在折叠面板里路径已由面板标题展示，这里不重复；独立展示整段 diff 时需要打开。
 */
export function FileDiff({ file, showPath = false }) {
  if (!file) return null;

  const totalLines = file.hunks.reduce((sum, hunk) => sum + hunk.lines.length, 0);
  const overLimit = totalLines > MAX_LINES_PER_FILE;
  let rendered = 0;

  return (
    <div>
      {showPath ? (
        <div
          style={{
            fontFamily: MONO,
            fontSize: 12,
            color: '#1f2328',
            marginBottom: 6,
            wordBreak: 'break-all',
          }}
        >
          {file.path}
        </div>
      ) : null}
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 8,
          flexWrap: 'wrap',
          marginBottom: 6,
          fontSize: 12,
          color: '#595959',
        }}
      >
        <StatusTag status={file.status} />
        <span style={{ color: '#389e0d' }}>+{file.additions}</span>
        <span style={{ color: '#cf1322' }}>-{file.deletions}</span>
        {file.oldPath && file.oldPath !== file.newPath && file.oldPath !== '/dev/null' ? (
          <span style={{ color: '#8c8c8c' }}>（原 {file.oldPath}）</span>
        ) : null}
        {overLimit ? (
          <span style={{ color: '#d46b08' }}>
            改动较多，仅显示前 {MAX_LINES_PER_FILE} 行（共 {totalLines} 行）
          </span>
        ) : null}
      </div>

      <div
        style={{
          border: '1px solid #d9d9d9',
          borderRadius: 6,
          overflow: 'auto',
          maxHeight: 420,
          background: '#fff',
        }}
      >
        <table
          style={{
            borderCollapse: 'collapse',
            width: '100%',
            fontFamily: MONO,
            fontSize: 12,
            lineHeight: '20px',
            tableLayout: 'auto',
          }}
        >
          <tbody>
            {file.hunks.map((hunk, hunkIndex) => (
              <React.Fragment key={hunkIndex}>
                {/* hunk 头：与 Git 客户端一致，用淡蓝底显示 @@ 段 */}
                <tr>
                  <td
                    colSpan={3}
                    style={{
                      background: '#f1f8ff',
                      color: '#57606a',
                      padding: '2px 8px',
                      borderTop: hunkIndex === 0 ? 'none' : '1px solid #e5e7eb',
                      borderBottom: '1px solid #e5e7eb',
                      whiteSpace: 'pre-wrap',
                      wordBreak: 'break-all',
                    }}
                  >
                    {hunk.header}
                  </td>
                </tr>
                {hunk.lines.map((line, lineIndex) => {
                  if (rendered >= MAX_LINES_PER_FILE) return null;
                  rendered += 1;
                  return (
                    <tr key={lineIndex} style={{ background: LINE_BG[line.type] }}>
                      <td style={gutterStyle}>{line.oldNo === null ? '' : line.oldNo}</td>
                      <td style={{ ...gutterStyle, borderRight: '1px solid #e5e7eb' }}>
                        {line.newNo === null ? '' : line.newNo}
                      </td>
                      <td
                        style={{
                          padding: '0 8px',
                          whiteSpace: 'pre-wrap',
                          wordBreak: 'break-all',
                          color: line.type === 'context' ? '#3f3f46' : '#1f2328',
                        }}
                      >
                        <span
                          style={{
                            display: 'inline-block',
                            width: 12,
                            color: line.type === 'add' ? '#1a7f37' : line.type === 'del' ? '#cf222e' : '#8c8c8c',
                            userSelect: 'none',
                          }}
                        >
                          {line.type === 'add' ? '+' : line.type === 'del' ? '-' : ' '}
                        </span>
                        {line.text || ' '}
                      </td>
                    </tr>
                  );
                })}
              </React.Fragment>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

const gutterStyle = {
  width: 1,
  minWidth: 40,
  padding: '0 6px',
  textAlign: 'right',
  color: '#8c8c8c',
  background: '#f6f8fa',
  userSelect: 'none',
  verticalAlign: 'top',
  whiteSpace: 'nowrap',
};

/**
 * 整段 diff 文本渲染（多文件依次展示）
 * 没有改动时给出明确提示，避免用户以为没加载出来。
 */
export function DiffView({ diffText, emptyText = '该分支没有文件改动' }) {
  const files = React.useMemo(() => parseUnifiedDiff(diffText), [diffText]);

  if (files.length === 0) {
    return (
      <div style={{ padding: '10px 12px', color: '#8c8c8c', fontSize: 13, background: '#fafafa', borderRadius: 6 }}>
        {emptyText}
      </div>
    );
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
      {files.map((file) => (
        <FileDiff key={file.path} file={file} showPath />
      ))}
    </div>
  );
}

export default DiffView;
