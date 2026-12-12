/**
 * 最近项目配置的独立存储（文件: git-merge-assistant-projects.json）
 *
 * recentProjects 从 git-merge-assistant-config.json 中拆分至此，
 * 每条只保留 path / name / lastOpened 三个字段。
 *
 * 注意：本 Store 刻意不设置 defaults。electron-store 在构造时若发现
 * defaults 与文件内容不一致会立即落盘，那样 hasProjectsFile() 永远为真，
 * 迁移判断就失效了。
 */
const fs = require('fs');
const Store = require('electron-store');

const projectStore = new Store({
  name: 'git-merge-assistant-projects'
});

/** projects 配置文件是否已存在于磁盘 */
function hasProjectsFile() {
  try {
    return fs.existsSync(projectStore.path);
  } catch (error) {
    console.debug(`[project-store] 检查配置文件失败: ${error.message}`);
    return false;
  }
}

/** 读取最近项目列表 */
function getRecentProjects() {
  const list = projectStore.get('recentProjects');
  return Array.isArray(list) ? list : [];
}

/** 写入最近项目列表 */
function setRecentProjects(projects) {
  projectStore.set('recentProjects', Array.isArray(projects) ? projects : []);
}

/**
 * 把项目加入最近列表。
 *
 * 顺序规则（与界面的工作区一致）：
 * - 新项目默认追加到列表末尾，不再插到最前；
 * - 已存在的项目只更新时间，保持用户手动拖拽后的位置；
 * - 不再限制保留条数，全部保留，由搜索框和整体滚动承载。
 */
function addRecentProject(projectPath, projectName) {
  const projects = getRecentProjects();
  const lastOpened = new Date().toISOString();
  const existingIndex = projects.findIndex(p => p.path === projectPath);

  if (existingIndex >= 0) {
    const next = projects.slice();
    next[existingIndex] = { ...next[existingIndex], name: projectName, lastOpened };
    setRecentProjects(next);
    return;
  }

  setRecentProjects([
    ...projects,
    { path: projectPath, name: projectName, lastOpened }
  ]);
}

/**
 * 按给定顺序重排最近项目（工作区手动拖拽排序）。
 *
 * 只调整已存在项目的位置，不新增/删除记录；顺序里缺失的项目
 * （例如拖拽期间另一个窗口新打开了项目）保持原有相对顺序追加到末尾，
 * 避免数据丢失。
 */
function reorderRecentProjects(orderedPaths) {
  const projects = getRecentProjects();
  if (projects.length === 0) return projects;

  const byPath = new Map(projects.map(p => [p.path, p]));
  const next = [];

  for (const projectPath of Array.isArray(orderedPaths) ? orderedPaths : []) {
    const item = byPath.get(projectPath);
    if (!item) continue;
    next.push(item);
    byPath.delete(projectPath);
  }
  for (const project of projects) {
    const item = byPath.get(project.path);
    if (item) next.push(item);
  }

  const changed = next.some((project, index) => project.path !== projects[index].path);
  if (changed) {
    setRecentProjects(next);
  }
  return next;
}

/** 从最近列表移除项目（同时清理工作区里的文件夹归属） */
function removeRecentProject(projectPath) {
  setRecentProjects(getRecentProjects().filter(p => p.path !== projectPath));

  const layout = getWorkspaceLayout();
  if (layout.assignments && projectPath in layout.assignments) {
    delete layout.assignments[projectPath];
    setWorkspaceLayout(layout);
  }
}

// ---------------- 工作区布局（文件夹树 + 项目归属） ----------------

const WORKSPACE_FOLDER_LIMIT = 500;
const WORKSPACE_ASSIGNMENT_LIMIT = 2000;
const FOLDER_NAME_LIMIT = 60;

/** 工作区布局的默认值 */
function emptyWorkspaceLayout() {
  return { folders: [], assignments: {} };
}

/**
 * 校验并收敛渲染进程提交的工作区布局，避免异常数据污染配置文件：
 * - 文件夹只保留 id / name / parentId / createdAt；
 * - 丢弃空 id、空名称、重复 id；
 * - 清理指向不存在父级的 parentId，并打破父子环路；
 * - assignments 只保留 字符串路径 -> 字符串文件夹 id 的映射。
 */
function sanitizeWorkspaceLayout(layout) {
  const source = layout && typeof layout === 'object' ? layout : {};
  const rawFolders = Array.isArray(source.folders)
    ? source.folders.slice(0, WORKSPACE_FOLDER_LIMIT)
    : [];

  const folders = [];
  const seenIds = new Set();
  for (const folder of rawFolders) {
    if (!folder || typeof folder !== 'object') continue;
    const id = typeof folder.id === 'string' ? folder.id.trim() : '';
    const name = typeof folder.name === 'string' ? folder.name.trim().slice(0, FOLDER_NAME_LIMIT) : '';
    if (!id || !name || seenIds.has(id)) continue;
    seenIds.add(id);
    folders.push({
      id,
      name,
      parentId: typeof folder.parentId === 'string' && folder.parentId ? folder.parentId : null,
      createdAt: typeof folder.createdAt === 'string' ? folder.createdAt : new Date().toISOString()
    });
  }

  // 清理无效父级
  const byId = new Map(folders.map(folder => [folder.id, folder]));
  for (const folder of folders) {
    if (folder.parentId && (!byId.has(folder.parentId) || folder.parentId === folder.id)) {
      folder.parentId = null;
    }
  }

  // 打破环路：从任一节点向上追溯，超过总数说明存在环，把该节点提升到根
  for (const folder of folders) {
    let cursor = folder;
    let hops = 0;
    while (cursor.parentId && hops <= folders.length) {
      cursor = byId.get(cursor.parentId);
      if (!cursor) break;
      hops += 1;
    }
    if (hops > folders.length) {
      folder.parentId = null;
    }
  }

  const assignments = {};
  const rawAssignments = source.assignments && typeof source.assignments === 'object'
    ? source.assignments
    : {};
  let count = 0;
  for (const [projectPath, folderId] of Object.entries(rawAssignments)) {
    if (count >= WORKSPACE_ASSIGNMENT_LIMIT) break;
    if (typeof projectPath !== 'string' || !projectPath) continue;
    if (typeof folderId !== 'string' || !byId.has(folderId)) continue;
    assignments[projectPath] = folderId;
    count += 1;
  }

  return { folders, assignments };
}

/** 读取工作区布局 */
function getWorkspaceLayout() {
  const stored = projectStore.get('workspaceLayout');
  if (!stored || typeof stored !== 'object') return emptyWorkspaceLayout();
  return sanitizeWorkspaceLayout(stored);
}

/** 写入工作区布局（落库前统一做数据校验） */
function setWorkspaceLayout(layout) {
  const sanitized = sanitizeWorkspaceLayout(layout);
  projectStore.set('workspaceLayout', sanitized);
  return sanitized;
}

/**
 * 迁移程序：把旧配置文件中的 recentProjects 拆分到独立文件。
 *
 * 触发条件（两者都满足）：
 *   1. projects 配置文件尚不存在
 *   2. 旧配置文件中仍存在 recentProjects
 *
 * 迁移时只保留 path / name / lastOpened 三个字段，历史遗留的 repos 等字段一并剔除。
 * 新文件写入并回读校验通过后，才从旧配置文件中删除 recentProjects，
 * 并顺带删除已废弃的 projectsRepos。
 *
 * @param {import('electron-store')} legacyStore 旧的应用配置 Store
 * @returns {{ migrated: boolean, reason?: string, projectCount?: number }}
 */
function migrateFromLegacyStore(legacyStore) {
  if (hasProjectsFile()) {
    return { migrated: false, reason: 'projects 配置文件已存在' };
  }

  if (!legacyStore.has('recentProjects')) {
    return { migrated: false, reason: '旧配置中不存在 recentProjects' };
  }

  const legacyProjects = legacyStore.get('recentProjects');
  // 只取需要的字段，避免把 repos 等历史遗留属性带进新配置文件
  const projects = (Array.isArray(legacyProjects) ? legacyProjects : [])
    .filter(p => p && typeof p === 'object')
    .map(({ path: projectPath, name, lastOpened }) => ({ path: projectPath, name, lastOpened }));

  console.debug(`[project-store] 开始迁移 recentProjects: ${projects.length} 条`);

  try {
    setRecentProjects(projects);

    // 回读校验：确认新文件确实落盘且条数一致，通过后才动旧配置
    const verify = getRecentProjects();
    if (!hasProjectsFile() || verify.length !== projects.length) {
      console.error('[project-store] 迁移校验失败，保留旧配置不做删除');
      return { migrated: false, reason: '新配置文件写入校验失败' };
    }

    legacyStore.delete('recentProjects');

    // projectsRepos 为已废弃配置，迁移时一并清理
    if (legacyStore.has('projectsRepos')) {
      legacyStore.delete('projectsRepos');
      console.debug('[project-store] 已删除废弃配置 projectsRepos');
    }

    console.debug(`[project-store] 迁移完成: ${projects.length} 个项目 -> ${projectStore.path}`);
    console.debug('[project-store] 已从旧配置文件中删除 recentProjects');
    return { migrated: true, projectCount: projects.length };
  } catch (error) {
    console.error(`[project-store] 迁移失败: ${error.message}`);
    return { migrated: false, reason: error.message };
  }
}

module.exports = {
  projectStore,
  hasProjectsFile,
  getRecentProjects,
  setRecentProjects,
  addRecentProject,
  removeRecentProject,
  reorderRecentProjects,
  migrateFromLegacyStore,
  getWorkspaceLayout,
  setWorkspaceLayout
};
