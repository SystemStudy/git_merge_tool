import React, { useState, useEffect } from 'react';
import {
  Button,
  Typography,
  Space,
  Empty,
  Tag,
  Spin,
  Input,
  Popconfirm,
  Drawer,
  message
} from 'antd';
import {
  FolderOpenOutlined,
  HistoryOutlined,
  SearchOutlined,
  DeleteOutlined,
  SettingOutlined
} from '@ant-design/icons';
import SettingsForm from './SettingsForm';
import HighlightedText from './HighlightedText';
import { searchProjects, toVisibleRanges } from '../utils/branchSearch';
import { getParentPath, getParentPathOffset } from '../utils/pathHelpers';
import './ProjectPickerTab.css';

const { Title, Text } = Typography;

/**
 * 新建页签（空白页签）：显示最近项目中“还未打开”的项目
 * 点击某个项目后，该页签会变成对应项目的工作区页签
 */
const ProjectPickerTab = ({ openedPaths, onOpenProject, onSelectDirectory, loading, onThemeColorChange }) => {
  const [recentProjects, setRecentProjects] = useState([]);
  const [projectsLoading, setProjectsLoading] = useState(true);
  const [searchText, setSearchText] = useState('');
  // 应用设置抽屉（页签打开后主界面没有设置入口，这里补一个）
  const [settingsVisible, setSettingsVisible] = useState(false);
  const [settings, setSettings] = useState({});

  useEffect(() => {
    loadRecentProjects();
    loadSettings();
  }, []);

  const loadRecentProjects = async () => {
    try {
      setProjectsLoading(true);
      const projects = await window.electronAPI.projects.getRecent();
      setRecentProjects(projects);
    } catch (error) {
      console.error('加载最近项目失败:', error);
    } finally {
      setProjectsLoading(false);
    }
  };

  const loadSettings = async () => {
    try {
      const stored = await window.electronAPI.settings.get();
      setSettings(stored || {});
    } catch (error) {
      console.error('加载设置失败:', error);
    }
  };

  const handleSaveSettings = async (newSettings) => {
    try {
      await window.electronAPI.settings.save(newSettings);
      setSettings(newSettings);
      message.success('设置已保存');
      setSettingsVisible(false);
    } catch (error) {
      message.error('保存设置失败: ' + error.message);
    }
  };

  // 从最近项目记录中移除（只删除记录，不删除磁盘上的项目）
  const handleRemoveProject = async (projectPath, e) => {
    e.stopPropagation();
    try {
      await window.electronAPI.projects.remove(projectPath);
      await loadRecentProjects();
    } catch (error) {
      console.error('删除项目记录失败:', error);
      message.error('删除项目记录失败: ' + error.message);
    }
  };

  const formatDate = (dateString) => {
    if (!dateString) return '';
    const date = new Date(dateString);
    return date.toLocaleDateString('zh-CN') + ' ' + date.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
  };

  // 只显示还未打开的项目
  const unopenedProjects = recentProjects.filter(
    (project) => !openedPaths.includes(project.path)
  );

  // 模糊搜索：项目名 + 完整路径，名称命中优先（输入 gmt 可匹配 git_merge_tool）
  const filteredProjects = searchProjects(unopenedProjects, searchText);

  return (
    <div className="project-picker">
      <div className="project-picker-header">
        <div>
          <Title level={4} className="project-picker-title">
            <HistoryOutlined /> 选择要打开的项目
          </Title>
          <Text type="secondary" className="project-picker-subtitle">
            以下为最近使用且还未打开的项目，点击后将在新页签中打开
          </Text>
        </div>
        <Space>
          <Input
            prefix={<SearchOutlined />}
            placeholder="搜索项目..."
            value={searchText}
            onChange={(e) => setSearchText(e.target.value)}
            allowClear
            style={{ width: 220 }}
          />
          <Button
            icon={<SettingOutlined />}
            onClick={() => setSettingsVisible(true)}
          >
            应用设置
          </Button>
          <Button
            type="primary"
            icon={<FolderOpenOutlined />}
            onClick={onSelectDirectory}
            loading={loading}
          >
            选择项目目录
          </Button>
        </Space>
      </div>

      <div className="project-picker-body">
        <Spin spinning={projectsLoading}>
          {filteredProjects.length > 0 ? (
            <div className="picker-projects-grid">
              {filteredProjects.map(({ project, nameRanges, pathRanges }) => {
                // 路径命中区间按完整路径计算，这里平移到卡片上实际展示的父目录名
                const parentPath = getParentPath(project.path);
                const parentStart = getParentPathOffset(project.path, parentPath);
                const visiblePathRanges = toVisibleRanges(pathRanges, parentStart, parentPath.length);
                return (
                  <div
                    key={project.path}
                    className="picker-project-card"
                    onClick={() => onOpenProject(project.path)}
                  >
                    <div className="picker-project-card-header">
                      <span className="picker-project-card-name">
                        <HighlightedText text={project.name} ranges={nameRanges} />
                      </span>
                      <Tag color="blue">Git</Tag>
                    </div>
                    <Text type="secondary" className="picker-project-card-path">
                      <HighlightedText text={parentPath} ranges={visiblePathRanges} />
                    </Text>
                    <div className="picker-project-card-footer">
                      <Text type="secondary" className="picker-project-card-time">
                        {formatDate(project.lastOpened)}
                      </Text>
                      <Popconfirm
                        title="删除记录"
                        description="确定要从记录中移除此项目吗？"
                        onConfirm={(e) => handleRemoveProject(project.path, e)}
                        okText="确定"
                        cancelText="取消"
                      >
                        <Button
                          type="text"
                          danger
                          size="small"
                          icon={<DeleteOutlined />}
                          onClick={(e) => e.stopPropagation()}
                        />
                      </Popconfirm>
                    </div>
                  </div>
                );
              })}
            </div>
          ) : (
            <div className="project-picker-empty">
              <Empty
                image={Empty.PRESENTED_IMAGE_SIMPLE}
                description={
                  searchText
                    ? '未找到匹配的项目'
                    : unopenedProjects.length === 0
                      ? '最近的项目均已打开，可通过“选择项目目录”打开其他项目'
                      : '暂无最近打开的项目'
                }
              />
            </div>
          )}
        </Spin>
      </div>

      {/* 应用设置抽屉（与首页 WelcomePage 的设置入口一致） */}
      <Drawer
        title="应用设置"
        placement="right"
        width={600}
        open={settingsVisible}
        onClose={() => setSettingsVisible(false)}
        rootStyle={{ top: 40 }}
      >
        <SettingsForm
          settings={settings}
          onSave={handleSaveSettings}
          onThemeColorChange={onThemeColorChange}
          onSettingsChange={setSettings}
        />
      </Drawer>
    </div>
  );
};

export default ProjectPickerTab;
