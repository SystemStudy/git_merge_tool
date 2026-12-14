import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Dropdown, Input, Popconfirm, Tooltip } from 'antd';

import { modal } from '../utils/feedback';
import {
  CaretDownOutlined,
  CaretRightOutlined,
  DeleteOutlined,
  EditOutlined,
  FolderAddOutlined,
  FolderOpenOutlined,
  FolderOutlined,
  InboxOutlined,
  MoreOutlined,
  PlusOutlined,
  ProjectOutlined,
  SearchOutlined,
} from '@ant-design/icons';
import HighlightedText from './HighlightedText';
import TaskStatusLight from './TaskStatusLight';
import { searchProjects } from '../utils/branchSearch';
import {
  addFolder,
  buildFolderTree,
  getProjectFolderId,
  getProjectsOfFolder,
  getUngroupedProjects,
  moveFolder,
  moveProjectInOrder,
  moveProjectToFolder,
  removeFolder,
  renameFolder,
  sanitizeFolderName,
  searchFolders,
} from '../utils/workspaceTree';
import './WorkspaceTree.css';

const DRAG_MIME_PROJECT = 'application/x-git-merge-project';
const DRAG_MIME_FOLDER = 'application/x-git-merge-folder';
const ROW_INDENT = 14;
const ROW_BASE_PADDING = 6;

/**
 * 工作区：文件夹树 + 最近项目。
 *
 * - 标题右侧为搜索与新建文件夹按钮；
 * - 项目可拖入任意层级的文件夹，拖到「未分组」移出文件夹；
 * - 文件夹与项目都支持拖拽排序：
 *   拖到行的上/下边缘 = 排到该行前/后，拖到文件夹行中间 = 放进该文件夹；
 * - 文件夹悬浮显示「+」（新建子文件夹）与「…」（重命名 / 删除）；
 * - 项目行显示任务状态灯，已打开的项目高亮。
 */
const WorkspaceTree = ({
  projects = [],
  layout,
  onLayoutChange,
  onReorderProjects,
  statuses = {},
  activePath,
  onSelectProject,
  onRemoveProject,
  loading = false,
}) => {
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchText, setSearchText] = useState('');
  const [collapsedIds, setCollapsedIds] = useState(() => new Set());
  const [ungroupedCollapsed, setUngroupedCollapsed] = useState(false);

  // 拖拽来源（项目路径 / 文件夹 id）与当前可放置位置
  const [dragSource, setDragSource] = useState(null); // { kind: 'project'|'folder', id }
  const dragSourceRef = useRef(null);
  const [dropHint, setDropHint] = useState(null); // { key, zone: 'before'|'after'|'inside' }

  // 新建 / 重命名输入框：用 ref 记录进行中的编辑，避免 Enter 与 blur 重复提交
  const [draft, setDraft] = useState(null); // { parentId: string|null }
  const draftRef = useRef(null);
  const [draftName, setDraftName] = useState('');
  const [renaming, setRenaming] = useState(null); // { id, name }
  const renamingRef = useRef(null);

  const isSearching = searchText.trim().length > 0;
  const folderTree = useMemo(() => buildFolderTree(layout.folders), [layout.folders]);
  const ungroupedProjects = useMemo(() => getUngroupedProjects(projects, layout), [projects, layout]);

  const matchedProjects = useMemo(
    () => (isSearching ? searchProjects(projects, searchText) : []),
    [projects, searchText, isSearching]
  );
  const matchedFolders = useMemo(
    () => (isSearching ? searchFolders(layout.folders, searchText) : []),
    [layout.folders, searchText, isSearching]
  );

  // ---------- 折叠 ----------
  const toggleFolder = (folderId) => {
    setCollapsedIds((prev) => {
      const next = new Set(prev);
      if (next.has(folderId)) next.delete(folderId);
      else next.add(folderId);
      return next;
    });
  };

  const expandFolder = (folderId) => {
    setCollapsedIds((prev) => {
      if (!prev.has(folderId)) return prev;
      const next = new Set(prev);
      next.delete(folderId);
      return next;
    });
  };

  // ---------- 新建文件夹 ----------
  const startCreateFolder = (parentId) => {
    if (parentId) expandFolder(parentId);
    const next = { parentId: parentId || null };
    draftRef.current = next;
    setDraft(next);
    setDraftName('');
  };

  const cancelCreateFolder = () => {
    draftRef.current = null;
    setDraft(null);
    setDraftName('');
  };

  const commitCreateFolder = () => {
    const current = draftRef.current;
    if (!current) return;
    draftRef.current = null;
    const name = sanitizeFolderName(draftName);
    if (name) {
      onLayoutChange((prev) => addFolder(prev, name, current.parentId));
      if (current.parentId) expandFolder(current.parentId);
    }
    setDraft(null);
    setDraftName('');
  };

  // ---------- 重命名 ----------
  const startRename = (folder) => {
    const next = { id: folder.id, name: folder.name };
    renamingRef.current = next;
    setRenaming(next);
  };

  const cancelRename = () => {
    renamingRef.current = null;
    setRenaming(null);
  };

  const commitRename = () => {
    const current = renamingRef.current;
    if (!current) return;
    renamingRef.current = null;
    const name = sanitizeFolderName(current.name);
    if (name && name !== current.name) {
      onLayoutChange((prev) => renameFolder(prev, current.id, name));
    }
    setRenaming(null);
  };

  // ---------- 删除 ----------
  const confirmDeleteFolder = (folder) => {
    modal.confirm({
      title: `删除文件夹「${folder.name}」`,
      content: '文件夹内的子文件夹与项目会移动到上一级，项目记录本身不会被删除。',
      okText: '删除',
      cancelText: '取消',
      okButtonProps: { danger: true },
      onOk: () => onLayoutChange((prev) => removeFolder(prev, folder.id)),
    });
  };

  // ---------- 拖拽排序 / 归组 ----------

  const endDrag = useCallback(() => {
    dragSourceRef.current = null;
    setDragSource(null);
    setDropHint(null);
  }, []);

  // 拖拽在窗口外松手等异常情况下 dragend 可能收不到，这里兜底清理拖拽状态
  useEffect(() => {
    window.addEventListener('dragend', endDrag);
    window.addEventListener('drop', endDrag);
    return () => {
      window.removeEventListener('dragend', endDrag);
      window.removeEventListener('drop', endDrag);
    };
  }, [endDrag]);

  const beginDrag = (event, kind, id) => {
    // 在输入框里拖选文字时不触发整行拖拽
    if (event.target.closest?.('input, textarea')) {
      event.preventDefault();
      return;
    }
    const source = { kind, id };
    dragSourceRef.current = source;
    setDragSource(source);
    setDropHint(null);
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData(
      kind === 'project' ? DRAG_MIME_PROJECT : DRAG_MIME_FOLDER,
      id
    );
    if (kind === 'project') event.dataTransfer.setData('text/plain', id);
  };

  /**
   * 根据鼠标在行内的位置推断放置意图：
   * - 项目行：上/下半区 → 排到此行前/后；
   * - 文件夹行：项目拖入 → 放进文件夹；文件夹拖入 → 上下边缘排序，中间放进文件夹。
   */
  const resolveDropZone = (event, rowKind) => {
    const source = dragSourceRef.current;
    if (!source) return null;
    const rect = event.currentTarget.getBoundingClientRect();
    const ratio = rect.height > 0 ? (event.clientY - rect.top) / rect.height : 0.5;

    if (source.kind === 'project') {
      if (rowKind === 'project') return ratio < 0.5 ? 'before' : 'after';
      if (rowKind === 'folder' || rowKind === 'ungrouped') return 'inside';
      return null;
    }
    if (source.kind === 'folder') {
      // 文件夹拖到项目行上没有可表达的含义
      if (rowKind !== 'folder') return null;
      if (ratio < 0.3) return 'before';
      if (ratio > 0.7) return 'after';
      return 'inside';
    }
    return null;
  };

  const handleRowDragOver = (event, target) => {
    const source = dragSourceRef.current;
    if (!source) return;
    if (source.kind === target.kind && source.id === target.id) return;

    const zone = resolveDropZone(event, target.kind);
    if (!zone) return; // 不 preventDefault：保持禁止放置

    event.preventDefault();
    event.stopPropagation();
    event.dataTransfer.dropEffect = 'move';
    setDropHint((prev) => (
      prev && prev.key === target.key && prev.zone === zone ? prev : { key: target.key, zone }
    ));
  };

  const handleRowDragLeave = (event, key) => {
    // 子元素之间的移动不清理高亮
    if (event.currentTarget.contains(event.relatedTarget)) return;
    setDropHint((prev) => (prev && prev.key === key ? null : prev));
  };

  const notifyReorder = (nextProjects) => {
    if (!onReorderProjects) return;
    const before = projects.map((project) => project.path).join('\u0000');
    const after = nextProjects.map((project) => project.path).join('\u0000');
    if (before === after) return;
    onReorderProjects(nextProjects.map((project) => project.path));
  };

  const applyProjectDrop = (draggedPath, target, zone) => {
    if (target.kind === 'project') {
      if (target.id === draggedPath) return;
      // 拖到其它分组的项目之间：先归入该分组，再按位置排序
      const targetFolderId = getProjectFolderId(layout, target.id);
      if (targetFolderId !== getProjectFolderId(layout, draggedPath)) {
        onLayoutChange((prev) => moveProjectToFolder(prev, draggedPath, targetFolderId));
      }
      notifyReorder(moveProjectInOrder(projects, draggedPath, target.id, zone));
      return;
    }
    if (target.kind === 'folder') {
      expandFolder(target.id);
      onLayoutChange((prev) => moveProjectToFolder(prev, draggedPath, target.id));
      return;
    }
    if (target.kind === 'ungrouped') {
      onLayoutChange((prev) => moveProjectToFolder(prev, draggedPath, null));
      notifyReorder(moveProjectInOrder(projects, draggedPath, null));
    }
  };

  const handleRowDrop = (event, target) => {
    event.preventDefault();
    event.stopPropagation();

    // 优先用 dragstart 记录的来源；万一状态丢失（例如拖拽期间重渲染），
    // 从 dataTransfer 兜底读取，保证放置行为不丢
    let source = dragSourceRef.current;
    if (!source) {
      const projectPath = event.dataTransfer?.getData(DRAG_MIME_PROJECT) || '';
      const folderId = event.dataTransfer?.getData(DRAG_MIME_FOLDER) || '';
      if (projectPath) source = { kind: 'project', id: projectPath };
      else if (folderId) source = { kind: 'folder', id: folderId };
    }

    const hint = dropHint;
    endDrag();
    if (!source) return;
    const zone = hint && hint.key === target.key ? hint.zone : 'inside';

    if (source.kind === 'project') {
      applyProjectDrop(source.id, target, zone);
      return;
    }
    if (source.kind === 'folder' && target.kind === 'folder') {
      onLayoutChange((prev) => moveFolder(prev, source.id, target.id, zone));
    }
  };

  /** 行上的放置高亮类名 */
  const dropClass = (key) => (dropHint?.key === key ? `drop-${dropHint.zone}` : '');

  /** 外部（例如从别处拖入文件）不参与排序，只保留项目/文件夹的内部拖拽 */
  const dragHandlers = (target, enabled) => (enabled ? {
    onDragOver: (event) => handleRowDragOver(event, target),
    onDragLeave: (event) => handleRowDragLeave(event, target.key),
    onDrop: (event) => handleRowDrop(event, target),
  } : {});

  // ---------- 渲染：项目行 ----------
  const renderProjectRow = (project, { depth = 0, nameRanges = [], reorderable = true } = {}) => {
    const status = statuses[project.path];
    const active = activePath === project.path;
    const dragging = dragSource?.kind === 'project' && dragSource.id === project.path;
    const paddingLeft = ROW_BASE_PADDING + depth * ROW_INDENT;
    const target = { kind: 'project', id: project.path, key: `p:${project.path}` };
    return (
      <div
        key={project.path}
        className={[
          'workspace-row project-row',
          active ? 'is-active' : '',
          dragging ? 'is-dragging' : '',
          dropClass(target.key),
        ].filter(Boolean).join(' ')}
        style={{ paddingLeft }}
        title={project.path}
        draggable={reorderable}
        onDragStart={reorderable ? (event) => beginDrag(event, 'project', project.path) : undefined}
        onDragEnd={reorderable ? endDrag : undefined}
        {...dragHandlers(target, reorderable)}
        onClick={() => onSelectProject(project)}
      >
        <span className="row-icon">
          <ProjectOutlined />
        </span>
        <span className="row-label">
          <HighlightedText text={project.name || project.path} ranges={nameRanges} />
        </span>
        <TaskStatusLight
          status={status?.state}
          detail={status?.message}
          className="row-status"
        />
        <span className="row-actions" onClick={(event) => event.stopPropagation()}>
          <Popconfirm
            title="从工作区移除"
            description="仅移除最近项目记录，不会删除本地项目文件。"
            okText="移除"
            cancelText="取消"
            onConfirm={() => onRemoveProject(project)}
          >
            <Tooltip title="从工作区移除" mouseEnterDelay={0.4}>
              <button type="button" className="row-action-btn row-action-danger">
                <DeleteOutlined />
              </button>
            </Tooltip>
          </Popconfirm>
        </span>
      </div>
    );
  };

  // ---------- 渲染：文件夹行 ----------
  const renderFolderActions = (folder) => (
    <span className="row-actions" onClick={(event) => event.stopPropagation()}>
      <Tooltip title="新建子文件夹" mouseEnterDelay={0.4}>
        <button
          type="button"
          className="row-action-btn"
          onClick={() => startCreateFolder(folder.id)}
        >
          <PlusOutlined />
        </button>
      </Tooltip>
      <Dropdown
        trigger={['click']}
        menu={{
          items: [
            { key: 'rename', icon: <EditOutlined />, label: '重命名' },
            { type: 'divider' },
            { key: 'delete', icon: <DeleteOutlined />, label: '删除文件夹', danger: true },
          ],
          onClick: ({ key, domEvent }) => {
            if (domEvent) domEvent.stopPropagation();
            if (key === 'rename') startRename(folder);
            if (key === 'delete') confirmDeleteFolder(folder);
          },
        }}
      >
        <button type="button" className="row-action-btn">
          <MoreOutlined />
        </button>
      </Dropdown>
    </span>
  );

  const renderInlineFolderInput = (depth, { placeholder }) => {
    const paddingLeft = ROW_BASE_PADDING + depth * ROW_INDENT;
    return (
      <div className="workspace-row folder-draft-row" style={{ paddingLeft }}>
        <span className="row-caret" />
        <span className="row-icon">
          <FolderOutlined />
        </span>
        <Input
          className="workspace-inline-input"
          size="small"
          autoFocus
          value={draftName}
          placeholder={placeholder}
          onChange={(event) => setDraftName(event.target.value)}
          onClick={(event) => event.stopPropagation()}
          onPressEnter={commitCreateFolder}
          onBlur={commitCreateFolder}
          onKeyDown={(event) => {
            if (event.key === 'Escape') {
              event.preventDefault();
              cancelCreateFolder();
            }
          }}
        />
      </div>
    );
  };

  // ---------- 渲染：文件夹（递归） ----------
  const renderFolderNode = (folder, depth) => {
    const collapsed = collapsedIds.has(folder.id);
    const paddingLeft = ROW_BASE_PADDING + depth * ROW_INDENT;
    const childProjects = getProjectsOfFolder(projects, layout, folder.id);
    const hasChildren = folder.children.length > 0 || childProjects.length > 0;
    const isRenaming = renaming?.id === folder.id;
    const dragging = dragSource?.kind === 'folder' && dragSource.id === folder.id;
    const target = { kind: 'folder', id: folder.id, key: `f:${folder.id}` };

    return (
      <React.Fragment key={folder.id}>
        <div
          className={[
            'workspace-row folder-row',
            dragging ? 'is-dragging' : '',
            dropClass(target.key),
          ].filter(Boolean).join(' ')}
          style={{ paddingLeft }}
          onClick={() => {
            if (isRenaming) return;
            toggleFolder(folder.id);
          }}
          draggable={!isRenaming}
          onDragStart={!isRenaming ? (event) => beginDrag(event, 'folder', folder.id) : undefined}
          onDragEnd={endDrag}
          {...dragHandlers(target, true)}
        >
          <span className="row-caret">
            {collapsed ? <CaretRightOutlined /> : <CaretDownOutlined />}
          </span>
          <span className="row-icon">
            {collapsed ? <FolderOutlined /> : <FolderOpenOutlined />}
          </span>
          {isRenaming ? (
            <Input
              className="workspace-inline-input"
              size="small"
              autoFocus
              value={renaming.name}
              onClick={(event) => event.stopPropagation()}
              onChange={(event) => {
                const next = { ...renamingRef.current, name: event.target.value };
                renamingRef.current = next;
                setRenaming(next);
              }}
              onPressEnter={commitRename}
              onBlur={commitRename}
              onKeyDown={(event) => {
                if (event.key === 'Escape') {
                  event.preventDefault();
                  cancelRename();
                }
              }}
            />
          ) : (
            <span className="row-label">
              <HighlightedText text={folder.name} ranges={folder.searchRanges} />
            </span>
          )}
          {!isRenaming && renderFolderActions(folder)}
        </div>

        {!collapsed && (
          <>
            {draft?.parentId === folder.id && renderInlineFolderInput(depth + 1, {
              placeholder: '子文件夹名称',
            })}
            {folder.children.map((child) => renderFolderNode(child, depth + 1))}
            {childProjects.map((project) => renderProjectRow(project, { depth: depth + 1 }))}
            {!hasChildren && draft?.parentId !== folder.id && (
              <div
                className={`workspace-hint-row ${dropClass(target.key)}`.trim()}
                style={{ paddingLeft: ROW_BASE_PADDING + (depth + 1) * ROW_INDENT }}
                {...dragHandlers(target, true)}
              >
                拖入项目到此文件夹
              </div>
            )}
          </>
        )}
      </React.Fragment>
    );
  };

  // ---------- 渲染：搜索结果 ----------
  const renderSearchResults = () => {
    if (matchedFolders.length === 0 && matchedProjects.length === 0) {
      return <div className="workspace-empty">未找到匹配的项目或文件夹</div>;
    }

    return (
      <>
        {matchedFolders.map(({ folder, ranges }) => (
          <div
            key={folder.id}
            className="workspace-row folder-row search-folder-row"
            style={{ paddingLeft: ROW_BASE_PADDING }}
            onClick={() => {
              expandFolder(folder.id);
              setSearchOpen(false);
              setSearchText('');
            }}
          >
            <span className="row-icon">
              <FolderOutlined />
            </span>
            <span className="row-label">
              <HighlightedText text={folder.name} ranges={ranges} />
            </span>
            <span className="row-kind">文件夹</span>
          </div>
        ))}
        {matchedProjects.map(({ project, nameRanges }) => renderProjectRow(project, {
          depth: 0,
          nameRanges,
          reorderable: !isSearching,
        }))}
      </>
    );
  };

  // ---------- 渲染：未分组 ----------
  const renderUngrouped = () => {
    const target = { kind: 'ungrouped', id: 'ungrouped', key: 'ungrouped' };
    return (
      <div className="workspace-group">
        <div
          className={`workspace-row folder-row ungrouped-row ${dropClass(target.key)}`.trim()}
          style={{ paddingLeft: ROW_BASE_PADDING }}
          onClick={() => setUngroupedCollapsed((prev) => !prev)}
          {...dragHandlers(target, true)}
        >
          <span className="row-caret">
            {ungroupedCollapsed ? <CaretRightOutlined /> : <CaretDownOutlined />}
          </span>
          <span className="row-icon">
            <InboxOutlined />
          </span>
          <span className="row-label">未分组</span>
          {ungroupedProjects.length > 0 && (
            <span className="row-count">{ungroupedProjects.length}</span>
          )}
        </div>
        {!ungroupedCollapsed && ungroupedProjects.map((project) => (
          renderProjectRow(project, { depth: 1 })
        ))}
      </div>
    );
  };

  return (
    <div className="workspace-tree">
      <div className="workspace-head">
        <span className="workspace-title">工作区</span>
        <div className="workspace-actions">
          <Tooltip title={searchOpen ? '关闭搜索' : '搜索项目'} mouseEnterDelay={0.4}>
            <button
              type="button"
              className={`workspace-action-btn ${searchOpen ? 'is-active' : ''}`}
              onClick={() => {
                setSearchOpen((prev) => !prev);
                if (searchOpen) setSearchText('');
              }}
            >
              <SearchOutlined />
            </button>
          </Tooltip>
          <Tooltip title="新建文件夹" mouseEnterDelay={0.4}>
            <button
              type="button"
              className="workspace-action-btn"
              onClick={() => startCreateFolder(null)}
            >
              <FolderAddOutlined />
            </button>
          </Tooltip>
        </div>
      </div>

      {searchOpen && (
        <div className="workspace-search">
          <Input
            size="small"
            autoFocus
            allowClear
            prefix={<SearchOutlined />}
            placeholder="搜索项目 / 文件夹"
            value={searchText}
            onChange={(event) => setSearchText(event.target.value)}
          />
        </div>
      )}

      <div className="workspace-scroll">
        {loading && projects.length === 0 && (
          <div className="workspace-empty">正在加载项目...</div>
        )}

        {!loading && projects.length === 0 && (
          <div className="workspace-empty">
            暂无最近项目
            <br />
            点击上方「选择项目目录」开始
          </div>
        )}

        {isSearching && renderSearchResults()}

        {!isSearching && (
          <>
            {draft?.parentId === null && renderInlineFolderInput(0, { placeholder: '文件夹名称' })}
            {folderTree.map((folder) => renderFolderNode(folder, 0))}
            {renderUngrouped()}
          </>
        )}
      </div>
    </div>
  );
};

export default WorkspaceTree;
