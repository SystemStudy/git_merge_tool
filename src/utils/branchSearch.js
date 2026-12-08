/**
 * 模糊搜索封装（fzf 风格子序列匹配）
 *
 * 用于分支名、项目名/路径等短文本列表：
 * - 子序列匹配：查询字符按顺序出现即可，不要求连续
 *   （fld → fix/lirs/dev，fiv → fix/lirs/dev）
 * - 评分排序：连续匹配、路径分隔符/词首命中优先
 * - 返回命中字符区间，供界面高亮
 *
 * 注意 fuzzysort 的默认参数会「吃掉」部分匹配：
 * - threshold 默认 0.5，会过滤掉 fiv 这类分散匹配（实测仅 0.32 分）
 * - limit 默认 10，超过 10 条的结果会被截断
 * 因此这里显式关闭阈值与条数上限。
 */
import fuzzysort from 'fuzzysort';

const SEARCH_OPTIONS = {
  threshold: 0,
  limit: 0,
};

/**
 * 把 fuzzysort 返回的命中下标合并成高亮区间（左闭右开）。
 * @param {ReadonlyArray<number>} indexes 升序命中下标
 * @returns {Array<{start: number, end: number}>}
 */
export function indexesToRanges(indexes = []) {
  const ranges = [];
  for (const index of indexes || []) {
    const last = ranges[ranges.length - 1];
    if (last && last.end === index) {
      last.end = index + 1;
    } else {
      ranges.push({ start: index, end: index + 1 });
    }
  }
  return ranges;
}

/**
 * 把「完整路径」上的命中区间裁剪/平移到界面上实际展示的片段（如父目录名）上。
 * 项目卡片只展示父目录名，但搜索针对完整路径，直接拿原下标高亮会错位。
 *
 * @param {Array<{start: number, end: number}>} ranges 完整路径上的命中区间
 * @param {number} offset 可见片段在完整路径中的起始下标（-1 表示不可见）
 * @param {number} length 可见片段长度
 * @returns {Array<{start: number, end: number}>} 以可见片段为起点的区间
 */
export function toVisibleRanges(ranges, offset, length) {
  if (!ranges?.length || offset < 0 || length <= 0) return [];
  const visibleEnd = offset + length;
  const result = [];
  for (const { start, end } of ranges) {
    const clippedStart = Math.max(start, offset);
    const clippedEnd = Math.min(end, visibleEnd);
    if (clippedStart < clippedEnd) {
      result.push({ start: clippedStart - offset, end: clippedEnd - offset });
    }
  }
  return result;
}

/**
 * 搜索分支名（不区分大小写）。
 * @param {string[]} branches 分支名列表
 * @param {string} keyword 搜索关键字
 * @returns {Array<{branch: string, score: number, ranges: Array<{start: number, end: number}>}>}
 */
export function searchBranches(branches, keyword) {
  const query = (keyword || '').trim();
  const list = branches || [];
  if (!query) {
    return list.map((branch) => ({ branch, score: 1, ranges: [] }));
  }

  return fuzzysort.go(query, list, SEARCH_OPTIONS).map((result) => ({
    branch: result.target,
    score: result.score,
    ranges: indexesToRanges(result.indexes),
  }));
}

/**
 * 搜索项目（按项目名 + 完整路径两个字段匹配，名称命中优先）。
 * @param {Array<{name: string, path: string}>} projects 项目列表
 * @param {string} keyword 搜索关键字
 * @returns {Array<{project: object, score: number, nameRanges: Array, pathRanges: Array}>}
 */
export function searchProjects(projects, keyword) {
  const query = (keyword || '').trim();
  const list = projects || [];
  if (!query) {
    return list.map((project) => ({ project, score: 1, nameRanges: [], pathRanges: [] }));
  }

  return fuzzysort.go(query, list, {
    ...SEARCH_OPTIONS,
    keys: ['name', 'path'],
  }).map((result) => ({
    project: result.obj,
    score: result.score,
    // keys 顺序与传入一致：[0] 项目名，[1] 完整路径
    nameRanges: indexesToRanges(result[0]?.indexes || []),
    pathRanges: indexesToRanges(result[1]?.indexes || []),
  }));
}
