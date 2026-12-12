import React from 'react';
import { SettingOutlined } from '@ant-design/icons';
import SettingsForm from './SettingsForm';
import './SettingsView.css';

/**
 * 应用设置（画布视图）。
 *
 * 取代原先右侧抽屉：设置直接占据中间画布；
 * 底部「保存设置」提交并关闭，右侧「关闭」放弃本次未保存的调整。
 * 关闭时组件卸载，表单里未保存的改动随之丢弃。
 */
const SettingsView = ({
  settings,
  onSave,
  onCancel,
  themeId,
  onThemeChange,
  onSettingsChange,
}) => (
  <div className="settings-view">
    <div className="settings-view-header">
      <span className="settings-view-icon">
        <SettingOutlined />
      </span>
      <div className="settings-view-heading">
        <h2 className="settings-view-title">应用设置</h2>
        <p className="settings-view-desc">
          修改后点击「保存设置」生效；点击「关闭」放弃本次未保存的调整。
        </p>
      </div>
    </div>

    <div className="settings-view-body">
      <SettingsForm
        settings={settings}
        onSave={onSave}
        onCancel={onCancel}
        themeId={themeId}
        onThemeChange={onThemeChange}
        onSettingsChange={onSettingsChange}
      />
    </div>
  </div>
);

export default SettingsView;
