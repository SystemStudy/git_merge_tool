import React, { useState, useEffect, useMemo } from 'react';
import { Form, Input, InputNumber, Button, Alert, Tabs, Divider, Space, Select } from 'antd';
import { message } from '../utils/feedback';

import { ExportOutlined, DownloadOutlined, ImportOutlined, ReloadOutlined } from '@ant-design/icons';
import AgentSettingsPanel from './AgentSettingsPanel';
import { THEMES, DEFAULT_THEME_ID } from '../themes';

// 界面字号允许范围（px）
const FONT_SIZE_MIN = 10;
const FONT_SIZE_MAX = 20;
const FONT_SIZE_DEFAULT = 14;


const SettingsForm = ({ settings, onSave, onCancel, themeId: activeThemeId, onThemeChange, onSettingsChange }) => {
  const [form] = Form.useForm();
  const [testResult, setTestResult] = useState(null);
  // 当前主题：默认玻璃拟态，抽屉打开时跟随应用当前主题
  const [themeId, setThemeId] = useState(activeThemeId || settings.themeId || DEFAULT_THEME_ID);
  // AI 附加要求不在 Form 字段里，随底部「保存设置」一起提交
  const [aiConflictPrompt, setAiConflictPrompt] = useState(settings.aiConflictPrompt || '');
  // 多分支冲突并行处理时的并发数（默认 2，避免同时拉起过多 AI 实例触发限流）
  const [aiConflictConcurrency, setAiConflictConcurrency] = useState(settings.aiConflictConcurrency || 2);
  // 当前应用版本（主进程 app.getVersion()）：显示在「检查更新」按钮下方
  const [appVersion, setAppVersion] = useState({ loading: true, version: '' });
  // 系统已安装字体（主进程读取，进程内缓存）：界面字体下拉的数据源
  const [fontList, setFontList] = useState({ loading: true, fonts: [], error: '' });

  const loadFonts = async (force = false) => {
    setFontList((prev) => ({ ...prev, loading: true, error: '' }));
    try {
      const result = await window.electronAPI?.system?.listFonts?.(force ? { force: true } : undefined);
      const fonts = Array.isArray(result?.fonts) ? result.fonts : [];
      setFontList({
        loading: false,
        fonts,
        error: fonts.length === 0 ? (result?.error || '未能读取到系统字体，将使用默认字体') : '',
      });
    } catch (error) {
      setFontList({ loading: false, fonts: [], error: '读取系统字体失败: ' + (error.message || error) });
    }
  };

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const info = await window.electronAPI?.update?.getInfo?.();
        if (!cancelled) {
          setAppVersion({ loading: false, version: info?.currentVersion || '' });
        }
      } catch (error) {
        console.warn('[SettingsForm] 获取当前版本失败:', error.message || error);
        if (!cancelled) {
          setAppVersion({ loading: false, version: '' });
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  // 首次挂载时读取系统字体（主进程有缓存，重复打开设置很快）
  useEffect(() => {
    loadFonts();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 字体下拉选项：首项为「默认（跟随系统）」，其余按字体本身渲染预览
  const fontOptions = useMemo(() => [
    { value: '', label: '默认（跟随系统）' },
    ...fontList.fonts.map((name) => ({
      value: name,
      label: <span style={{ fontFamily: `"${name}"` }}>{name}</span>,
    })),
  ], [fontList.fonts]);

  const handleTestToken = async () => {
    const values = form.getFieldsValue();
    if (!values.gitlabServerUrl || !values.gitlabAccessToken) {
      message.warning('请先填写GitLab地址和令牌');
      return;
    }

    try {
      const result = await window.electronAPI.gitlab.testToken(
        values.gitlabServerUrl,
        values.gitlabAccessToken
      );
      setTestResult(result);
      if (result.success) {
        message.success('令牌验证成功');
      } else {
        message.error(result.error);
      }
    } catch (error) {
      message.error('测试失败: ' + error.message);
    }
  };

  // 切换主题：立即生效并落库（不需要点「保存设置」）
  const handleThemeChange = async (newThemeId) => {
    setThemeId(newThemeId);
    const newSettings = { ...settings, themeId: newThemeId };
    // 同步父组件 settings state（避免设置视图重开时 UI 回退）
    if (onSettingsChange) {
      onSettingsChange(newSettings);
    }
    if (onThemeChange) {
      onThemeChange(newThemeId);
    }
    // 即时持久化到 electron-store，下次启动沿用
    try {
      await window.electronAPI.settings.save(newSettings);
    } catch (err) {
      message.error('主题设置保存失败: ' + (err.message || err));
    }
  };

  const handleExportLog = async () => {
    try {
      await window.electronAPI.system.exportLogZip();
      message.success('日志导出完成');
    } catch (error) {
      message.error('导出失败: ' + error.message);
    }
  };

  const handleFinish = (values) => {
    const newSettings = {
      ...settings,
      ...values,
      themeId,
      // 字体：空字符串表示跟随系统；字号限定在允许范围内并取整
      uiFontFamily: typeof values.uiFontFamily === 'string' ? values.uiFontFamily : '',
      uiFontSize: Math.min(
        FONT_SIZE_MAX,
        Math.max(FONT_SIZE_MIN, Math.round(Number(values.uiFontSize) || FONT_SIZE_DEFAULT))
      ),
      aiConflictPrompt,
      aiConflictConcurrency: Math.max(1, Math.min(Number(aiConflictConcurrency) || 2, 4)),
    };
    onSave(newSettings);
  };

  const handleCheckUpdate = async () => {
    try {
      await window.electronAPI.update.check();
    } catch (error) {
      message.error('检查更新失败: ' + (error.message || error));
    }
  };

  // 导入分支配置：只填入表单，不落库（需用户点「保存设置」）
  const handleImportBranches = async () => {
    try {
      const result = await window.electronAPI.branchConfig.importConfig();
      if (!result || result.canceled) return;
      if (!result.success) {
        message.error('导入失败: ' + (result.error || '未知错误'));
        return;
      }
      form.setFieldsValue({
        testBranches: result.config.testBranches,
        releaseBranches: result.config.releaseBranches,
        bugTestBranches: result.config.bugTestBranches,
      });
      message.success('已导入到表单，请点底部「保存设置」使其生效');
    } catch (error) {
      message.error('导入失败: ' + error.message);
    }
  };

  // 导出分支配置：导出当前表单里的内容（未保存的修改也会一并导出）
  const handleExportBranches = async () => {
    try {
      const values = form.getFieldsValue(['testBranches', 'releaseBranches', 'bugTestBranches']);
      const result = await window.electronAPI.branchConfig.exportConfig(values);
      if (!result || result.canceled) return;
      if (result.success) {
        message.success(`已导出到 ${result.path}`);
      } else {
        message.error('导出失败: ' + (result.error || '未知错误'));
      }
    } catch (error) {
      message.error('导出失败: ' + error.message);
    }
  };

  return (
    <Form
      form={form}
      layout="vertical"
      initialValues={{
        ...settings,
        themeId,
        // 设置里没有字号时回落到默认值，避免输入框为空
        uiFontSize: Number(settings.uiFontSize) || FONT_SIZE_DEFAULT,
      }}
      onFinish={handleFinish}
    >
      <Tabs defaultActiveKey="general" items={[
        {
          key: 'general',
          label: '常规设置',
          children: (
            <>
              <Form.Item
                label="GitLab服务器地址"
                name="gitlabServerUrl"
                rules={[{ required: true, message: '请输入GitLab地址' }]}
              >
                <Input placeholder="https://git.landray.com.cn/" />
              </Form.Item>
              <Form.Item
                label="GitLab访问令牌"
                name="gitlabAccessToken"
              >
                <Input.Password placeholder="输入您的Personal Access Token" />
              </Form.Item>
              <Button onClick={handleTestToken} style={{ marginTop: 8 }}>测试令牌</Button>
              {testResult && (
                <Alert
                  style={{ marginTop: 16 }}
                  type={testResult.success ? 'success' : 'error'}
                  message={testResult.success ? '验证成功' : '验证失败'}
                  description={testResult.success ? `用户: ${testResult.user?.name}` : testResult.error}
                />
              )}
              <Divider />
              <Form.Item label="主题">
                <Select
                  value={themeId}
                  onChange={handleThemeChange}
                  style={{ width: 280 }}
                  options={THEMES.map((theme) => ({
                    value: theme.id,
                    label: `${theme.name}（${theme.en}）`,
                  }))}
                />
                <div style={{ marginTop: 6, fontSize: 12, color: 'var(--app-text-tertiary)' }}>
                  选择后立即切换并自动保存，无需点击底部「保存设置」。
                </div>
              </Form.Item>

              <Form.Item
                label="界面字体"
                extra={fontList.error || '读取当前系统已安装的字体；选择「默认（跟随系统）」使用主题自带字体。'}
              >
                {/* 外层只负责 label/说明；内层 noStyle 绑定表单值，
                    刷新按钮与下拉并排时不能让 Form.Item 直接包裹 Space.Compact */}
                <div className="settings-font-field">
                  <Form.Item name="uiFontFamily" noStyle>
                    <Select
                      showSearch
                      allowClear
                      placeholder={fontList.loading ? '正在读取系统字体...' : '默认（跟随系统）'}
                      options={fontOptions}
                      loading={fontList.loading}
                      filterOption={(input, option) => String(option?.value || '')
                        .toLowerCase()
                        .includes(input.toLowerCase())}
                      notFoundContent={fontList.loading ? '正在读取...' : '无匹配字体'}
                      style={{ width: '100%' }}
                    />
                  </Form.Item>
                  <Button
                    icon={<ReloadOutlined />}
                    onClick={() => loadFonts(true)}
                    loading={fontList.loading}
                    title="重新读取系统字体"
                  />
                </div>
              </Form.Item>

              <Form.Item
                label="字体大小"
                name="uiFontSize"
                extra={`单位 px，范围 ${FONT_SIZE_MIN}–${FONT_SIZE_MAX}；影响界面文字与组件字号。`}
              >
                <InputNumber
                  min={FONT_SIZE_MIN}
                  max={FONT_SIZE_MAX}
                  step={1}
                  precision={0}
                  addonAfter="px"
                  style={{ width: 160 }}
                />
              </Form.Item>

              <Divider />

              <Form.Item label="日志管理">
                <Button icon={<ExportOutlined />} onClick={handleExportLog}>
                  导出当前日志
                </Button>
              </Form.Item>

              <Divider />

              <Form.Item label="检查更新">
                <Button icon={<DownloadOutlined />} onClick={handleCheckUpdate}>
                  检查更新
                </Button>
                <div style={{ marginTop: 8, fontSize: 12, color: '#8c8c8c' }}>
                  {appVersion.loading
                    ? '当前版本：读取中...'
                    : appVersion.version
                      ? `当前版本：v${appVersion.version}`
                      : '当前版本：未知'}
                </div>
              </Form.Item>
            </>
          ),
        },
        {
          key: 'branches',
          label: '分支配置',
          children: (
            <>
              <div style={{ marginBottom: 16 }}>
                <Space wrap>
                  <Button icon={<ImportOutlined />} onClick={handleImportBranches}>
                    导入分支配置
                  </Button>
                  <Button icon={<ExportOutlined />} onClick={handleExportBranches}>
                    导出分支配置
                  </Button>
                </Space>
                <div style={{ marginTop: 6, fontSize: 12, color: '#8c8c8c' }}>
                  导入只会填入下面的输入框，需点击底部「保存设置」后才会生效。
                </div>
              </div>

              <Form.Item
                label="需求提测目标分支 (每行一个)"
                name="testBranches"
              >
                <Input.TextArea rows={4} />
              </Form.Item>
              <Form.Item
                label="入库目标分支 (每行一个)"
                name="releaseBranches"
              >
                <Input.TextArea rows={4} />
              </Form.Item>
              <Form.Item
                label="bugfix 目标分支 (每行一个)"
                name="bugTestBranches"
              >
                <Input.TextArea rows={4} />
              </Form.Item>
            </>
          ),
        },
        {
          key: 'agent',
          label: 'Agent代理',
          children: (
            <AgentSettingsPanel
              aiPrompt={aiConflictPrompt}
              onAiPromptChange={setAiConflictPrompt}
              concurrency={aiConflictConcurrency}
              onConcurrencyChange={setAiConflictConcurrency}
            />
          ),
        }
      ]} />

      {/* 底部操作：保存后生效；关闭直接放弃本次未保存的调整 */}
      <Form.Item className="settings-form-actions">
        <div className="settings-form-actions-row">
          <Button type="primary" htmlType="submit" className="settings-form-action-btn">
            保存设置
          </Button>
          <Button onClick={onCancel} className="settings-form-action-btn">
            关闭
          </Button>
        </div>
      </Form.Item>
    </Form>
  );
};

export default SettingsForm;
