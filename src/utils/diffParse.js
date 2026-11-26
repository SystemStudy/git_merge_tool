/**
 * 统一 diff（git diff 文本）解析
 *
 * 用于把 `git diff` 输出渲染成类似 Git 客户端的红绿对比视图：
 *   - 按文件拆分，保留每个文件的增删统计
 *   - 每个 hunk 记录原始行号，便于左右行号列展示
 *
 * 只处理 git 默认的 unified 格式（含 ---/+++/@@），不追求覆盖所有边界情况：
 * 解析不出来时原样返回空的 lines，界面会退回纯文本展示，不会报错。
 */

/** 从 `diff --git a/x b/y` 头里取文件路径 */
function parseGitHeader(line) {
  // 常见的 a/xxx b/xxx 形式
  const matched = line.match(/^diff --git a\/(.+?) b\/(.+)$/);
  if (matched) return { oldPath: matched[1], newPath: matched[2] };
  return { oldPath: '', newPath: '' };
}

/** 去掉 git 输出里 a/ b/ 前缀 */
function stripPrefix(p) {
  if (!p) return '';
  const cleaned = p.replace(/^[ab]\//, '');
  return cleaned === '/dev/null' ? '/dev/null' : cleaned;
}

/**
 * 解析 `@@ -a,b +c,d @@`，取得两侧起始行号
 * @returns {{oldStart: number, oldLines: number, newStart: number, newLines: number, section: string}|null}
 */
function parseHunkHeader(line) {
  const matched = line.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@ ?(.*)$/);
  if (!matched) return null;
  return {
    oldStart: Number(matched[1]),
    oldLines: matched[2] === undefined ? 1 : Number(matched[2]),
    newStart: Number(matched[3]),
    newLines: matched[4] === undefined ? 1 : Number(matched[4]),
    section: matched[5] || '',
  };
}

/**
 * 解析整段 git diff 文本
 * @param {string} text - `git diff` 输出
 * @returns {Array<{
 *   path: string, oldPath: string, newPath: string,
 *   status: 'added'|'deleted'|'modified'|'renamed',
 *   additions: number, deletions: number,
 *   hunks: Array<{header: string, section: string, lines: Array<{
 *     type: 'add'|'del'|'context', text: string, oldNo: number|null, newNo: number|null
 *   }>}>
 * }>}
 */
export function parseUnifiedDiff(text) {
  const files = [];
  if (!text || typeof text !== 'string') return files;

  const lines = text.split(/\r?\n/);
  let current = null;
  let currentHunk = null;
  let oldNo = 0;
  let newNo = 0;

  const flushFile = () => {
    if (!current) return;
    // 以实际解析到的新旧路径决定状态
    const { oldPath, newPath } = current;
    if (oldPath === '/dev/null') current.status = 'added';
    else if (newPath === '/dev/null') current.status = 'deleted';
    else if (oldPath && newPath && oldPath !== newPath) current.status = 'renamed';
    else current.status = current.status || 'modified';
    files.push(current);
    current = null;
    currentHunk = null;
  };

  for (const line of lines) {
    if (line.startsWith('diff --git ')) {
      flushFile();
      const { oldPath, newPath } = parseGitHeader(line);
      current = {
        path: stripPrefix(newPath || oldPath),
        oldPath: stripPrefix(oldPath),
        newPath: stripPrefix(newPath),
        status: 'modified',
        additions: 0,
        deletions: 0,
        hunks: [],
      };
      continue;
    }

    if (!current) continue;

    // --- / +++ 只用于补充路径（/dev/null 表示新增或删除）
    if (line.startsWith('--- ')) {
      const p = stripPrefix(line.slice(4).trim());
      if (p === '/dev/null') current.oldPath = '/dev/null';
      else if (p) current.oldPath = p;
      continue;
    }
    if (line.startsWith('+++ ')) {
      const p = stripPrefix(line.slice(4).trim());
      if (p === '/dev/null') current.newPath = '/dev/null';
      else if (p) {
        current.newPath = p;
        current.path = p === '/dev/null' ? current.path : p;
      }
      continue;
    }

    if (line.startsWith('@@')) {
      const header = parseHunkHeader(line);
      if (!header) continue;
      oldNo = header.oldStart;
      newNo = header.newStart;
      currentHunk = { header: line, section: header.section, lines: [] };
      current.hunks.push(currentHunk);
      continue;
    }

    if (!currentHunk) continue;

    if (line.startsWith('+')) {
      currentHunk.lines.push({ type: 'add', text: line.slice(1), oldNo: null, newNo });
      newNo += 1;
      current.additions += 1;
    } else if (line.startsWith('-')) {
      currentHunk.lines.push({ type: 'del', text: line.slice(1), oldNo, newNo: null });
      oldNo += 1;
      current.deletions += 1;
    } else if (line.startsWith(' ')) {
      currentHunk.lines.push({ type: 'context', text: line.slice(1), oldNo, newNo });
      oldNo += 1;
      newNo += 1;
    } else if (line === '') {
      // 空行在 hunk 里表示「内容为空行的上下文行」
      currentHunk.lines.push({ type: 'context', text: '', oldNo, newNo });
      oldNo += 1;
      newNo += 1;
    }
    // 其余（\ No newline at end of file 等）忽略
  }

  flushFile();
  return files;
}

/** 把文件列表按路径索引，方便与 AI 的逐文件说明合并 */
export function indexDiffByPath(files) {
  const map = new Map();
  for (const file of files) {
    map.set(file.path, file);
    // 重命名时新旧路径都能对上
    if (file.oldPath && file.oldPath !== '/dev/null' && !map.has(file.oldPath)) {
      map.set(file.oldPath, file);
    }
  }
  return map;
}
