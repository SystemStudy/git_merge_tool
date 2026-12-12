/**
 * 工作区文件夹树工具。
 *
 * 数据模型（持久化在 git-merge-assistant-projects.json 的 workspaceLayout 字段）：
 *   {
 *     folders: [{ id, name, parentId, createdAt }],
 *     assignments: { [projectPath]: folderId }
 *   }
 *
 * folders 的数组顺序即同级展示顺序；parentId 为 null 表示一级文件夹。
 * 项目不直接存在树里，而是通过 assignments 归属到文件夹；没有归属的项目
 * 在界面上统一落到「未分组」。所有函数都返回新对象，方便 React 状态更新。
 */

import fuzzysort from 'fuzzysort';

const MAX_FOLDER_NAME = 60;

let folderSeed = 0;

/** 生成文件夹 id（时间戳 + 随机串，避免同一毫秒内重复） */
export function createFolderId() {
  folderSeed += 1;
  return `f_${Date.now().toString(36)}_${folderSeed.toString(36)}_${Math.random()
    .toString(36)
    .slice(2, 8)}`;
}

/** 文件夹名称的合法化处理：去首尾空格、限长 */
export function sanitizeFolderName(name) {
  return String(name == null ? '' : name)
    .trim()
    .replace(/\s+/g, ' ')
    .slice(0, MAX_FOLDER_NAME);
}

/** 空布局 */
export function emptyWorkspaceLayout() {
  return { folders: [], assignments: {} };
}

/**
 * 收敛任意来源的布局数据（启动读取、主进程回包），保证界面拿到的是安全结构。
 * @param {any} layout
 * @returns {{folders: Array, assignments: Object}}
 */
export function normalizeWorkspaceLayout(layout) {
  const source = layout && typeof layout === 'object' ? layout : {};
  const folders = [];
  const seen = new Set();

  (Array.isArray(source.folders) ? source.folders : []).forEach((folder) => {
    if (!folder || typeof folder !== 'object') return;
    const id = typeof folder.id === 'string' ? folder.id.trim() : '';
    const name = sanitizeFolderName(folder.name);
    if (!id || !name || seen.has(id)) return;
    seen.add(id);
    folders.push({
      id,
      name,
      parentId: typeof folder.parentId === 'string' && folder.parentId ? folder.parentId : null,
      createdAt: typeof folder.createdAt === 'string' ? folder.createdAt : new Date().toISOString(),
    });
  });

  const byId = new Map(folders.map((folder) => [folder.id, folder]));
  folders.forEach((folder) => {
    if (folder.parentId && (!byId.has(folder.parentId) || folder.parentId === folder.id)) {
      folder.parentId = null;
    }
  });

  // 打破环路：回溯层数超过文件夹总数说明成环，将该节点提升为一级文件夹
  folders.forEach((folder) => {
    let cursor = folder;
    let hops = 0;
    while (cursor.parentId && hops <= folders.length) {
      cursor = byId.get(cursor.parentId);
      if (!cursor) break;
      hops += 1;
    }
    if (hops > folders.length) folder.parentId = null;
  });

  const assignments = {};
  const rawAssignments = source.assignments && typeof source.assignments === 'object'
    ? source.assignments
    : {};
  Object.entries(rawAssignments).forEach(([projectPath, folderId]) => {
    if (typeof projectPath !== 'string' || !projectPath) return;
    if (typeof folderId !== 'string' || !byId.has(folderId)) return;
    assignments[projectPath] = folderId;
  });

  return { folders, assignments };
}

/**
 * 把扁平文件夹列表组装成树（children 按原数组顺序排列）。
 * @returns {Array} 根节点数组，每个节点含 children
 */
export function buildFolderTree(folders = []) {
  const nodes = new Map();
  folders.forEach((folder) => nodes.set(folder.id, { ...folder, children: [] }));

  const roots = [];
  nodes.forEach((node) => {
    if (node.parentId && nodes.has(node.parentId)) {
      nodes.get(node.parentId).children.push(node);
    } else {
      roots.push(node);
    }
  });
  return roots;
}

/** 取某文件夹的全部后代 id（不含自身） */
export function getDescendantFolderIds(folders = [], folderId) {
  const result = [];
  const stack = [folderId];
  while (stack.length > 0) {
    const current = stack.pop();
    folders.forEach((folder) => {
      if (folder.parentId === current) {
        result.push(folder.id);
        stack.push(folder.id);
      }
    });
  }
  return result;
}

/**
 * 新建文件夹。
 * @param {{folders: Array, assignments: Object}} layout
 * @param {string} name
 * @param {string|null} parentId
 * @returns {Object} 新布局（名称为空时原样返回）
 */
export function addFolder(layout, name, parentId = null) {
  const safeName = sanitizeFolderName(name);
  if (!safeName) return layout;

  const parentExists = Boolean(parentId) && layout.folders.some((folder) => folder.id === parentId);
  const folder = {
    id: createFolderId(),
    name: safeName,
    parentId: parentExists ? parentId : null,
    createdAt: new Date().toISOString(),
  };
  return { ...layout, folders: [...layout.folders, folder] };
}

/** 重命名文件夹 */
export function renameFolder(layout, folderId, name) {
  const safeName = sanitizeFolderName(name);
  if (!safeName) return layout;
  return {
    ...layout,
    folders: layout.folders.map((folder) => (
      folder.id === folderId ? { ...folder, name: safeName } : folder
    )),
  };
}

/**
 * 删除文件夹：其子文件夹与项目上移到被删除文件夹的父级。
 * @returns {Object} 新布局
 */
export function removeFolder(layout, folderId) {
  const target = layout.folders.find((folder) => folder.id === folderId);
  if (!target) return layout;

  const parentId = target.parentId || null;
  const folders = layout.folders
    .filter((folder) => folder.id !== folderId)
    .map((folder) => (
      folder.parentId === folderId ? { ...folder, parentId } : folder
    ));

  const assignments = { ...layout.assignments };
  Object.keys(assignments).forEach((projectPath) => {
    if (assignments[projectPath] !== folderId) return;
    if (parentId) {
      assignments[projectPath] = parentId;
    } else {
      delete assignments[projectPath];
    }
  });

  return { folders, assignments };
}

/** 把项目移动到指定文件夹（folderId 为 null 表示移出文件夹，回到未分组） */
export function moveProjectToFolder(layout, projectPath, folderId) {
  if (!projectPath) return layout;
  if (folderId && !layout.folders.some((folder) => folder.id === folderId)) return layout;

  const assignments = { ...layout.assignments };
  if (folderId) {
    if (assignments[projectPath] === folderId) return layout;
    assignments[projectPath] = folderId;
  } else {
    if (!(projectPath in assignments)) return layout;
    delete assignments[projectPath];
  }
  return { ...layout, assignments };
}

/**
 * 移动文件夹：同级排序 + 拖入其它文件夹的层级调整。
 *
 * @param {{folders: Array, assignments: Object}} layout
 * @param {string} sourceId 被拖拽的文件夹
 * @param {string} targetId 目标文件夹
 * @param {'before'|'after'|'inside'} position
 *        before/after：排到目标文件夹前/后（会被挂到目标所在父级）；
 *        inside：放到目标文件夹内部（成为子文件夹）。
 * @returns {Object} 新布局（非法操作原样返回）
 */
export function moveFolder(layout, sourceId, targetId, position) {
  if (!sourceId || !targetId || sourceId === targetId) return layout;

  const source = layout.folders.find((folder) => folder.id === sourceId);
  const target = layout.folders.find((folder) => folder.id === targetId);
  if (!source || !target) return layout;
  // 禁止把文件夹拖进自己的子孙节点，否则会形成环
  if (getDescendantFolderIds(layout.folders, sourceId).includes(targetId)) return layout;

  const nextParentId = position === 'inside' ? target.id : (target.parentId || null);
  if (source.parentId === nextParentId && position === 'inside') return layout;

  const moved = { ...source, parentId: nextParentId };
  const rest = layout.folders.filter((folder) => folder.id !== sourceId);
  const targetIndex = rest.findIndex((folder) => folder.id === targetId);
  if (targetIndex < 0) return layout;

  if (position === 'inside') {
    // 放到目标的最后一个直接子文件夹之后，直观地"放进去"
    let insertIndex = targetIndex;
    for (let i = targetIndex + 1; i < rest.length; i += 1) {
      if (rest[i].parentId === targetId) insertIndex = i;
    }
    rest.splice(insertIndex + 1, 0, moved);
  } else {
    rest.splice(position === 'after' ? targetIndex + 1 : targetIndex, 0, moved);
  }

  // 顺序与父级都没有变化时返回原布局，避免无意义的落库
  const unchanged = rest.length === layout.folders.length && rest.every((folder, index) => (
    folder.id === layout.folders[index].id
    && (folder.parentId || null) === (layout.folders[index].parentId || null)
  ));
  return unchanged ? layout : { ...layout, folders: rest };
}

/**
 * 在项目顺序中移动一个项目（工作区拖拽排序）。
 *
 * @param {Array<{path: string}>} projects 当前顺序
 * @param {string} sourcePath 被拖拽的项目路径
 * @param {string|null} targetPath 目标项目路径；为 null 表示移到末尾
 * @param {'before'|'after'} [position]
 * @returns {Array} 新的项目顺序（非法操作原样返回）
 */
export function moveProjectInOrder(projects, sourcePath, targetPath, position = 'after') {
  const list = Array.isArray(projects) ? projects : [];
  const fromIndex = list.findIndex((project) => project.path === sourcePath);
  if (fromIndex < 0) return list;

  const next = list.slice();
  const [moved] = next.splice(fromIndex, 1);

  if (!targetPath) {
    next.push(moved);
    return next;
  }
  if (sourcePath === targetPath) return list;

  const targetIndex = next.findIndex((project) => project.path === targetPath);
  if (targetIndex < 0) return list;

  next.splice(position === 'before' ? targetIndex : targetIndex + 1, 0, moved);

  // 顺序没有变化时返回原数组，避免无意义的落库
  const unchanged = next.every((project, index) => project.path === list[index].path);
  return unchanged ? list : next;
}

/** 项目实际所在的文件夹 id（归属文件夹不存在时视为未分组） */
export function getProjectFolderId(layout, projectPath) {
  const folderId = layout.assignments?.[projectPath];
  if (!folderId) return null;
  return layout.folders.some((folder) => folder.id === folderId) ? folderId : null;
}

/** 某个文件夹的直接子项目（保持传入项目列表的顺序） */
export function getProjectsOfFolder(projects = [], layout, folderId) {
  return projects.filter((project) => getProjectFolderId(layout, project.path) === folderId);
}

/** 未分组项目（保持传入项目列表的顺序） */
export function getUngroupedProjects(projects = [], layout) {
  return projects.filter((project) => !getProjectFolderId(layout, project.path));
}

/** 按关键字搜索文件夹名称（模糊匹配，复用 fuzzysort 的子序列规则） */
export function searchFolders(folders = [], keyword) {
  const query = (keyword || '').trim();
  if (!query) return folders.map((folder) => ({ folder, ranges: [] }));

  // 与 branchSearch.searchProjects 相同的宽松参数，避免短输入被过滤
  return fuzzysort
    .go(query, folders, { keys: ['name'], threshold: 0, limit: 0 })
    .map((result) => ({
      folder: result.obj,
      ranges: mergeIndexes(result[0]?.indexes || []),
    }));
}

/** 把命中下标合并为连续区间（左闭右开） */
function mergeIndexes(indexes = []) {
  const ranges = [];
  (indexes || []).forEach((index) => {
    const last = ranges[ranges.length - 1];
    if (last && last.end === index) {
      last.end = index + 1;
    } else {
      ranges.push({ start: index, end: index + 1 });
    }
  });
  return ranges;
}
