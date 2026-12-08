import React, { useState, useEffect } from 'react';
import { Form, Input, Button, Alert, Tabs, message, Divider, Space } from 'antd';
import { ExportOutlined, DownloadOutlined, ImportOutlined } from '@ant-design/icons';
import AgentSettingsPanel from './AgentSettingsPanel';


const THEME_COLORS = [
  { name: '靛蓝', value: '#4F46E5' },
  { name: '蓝色', value: '#1677FF' },
  { name: '青色', value: '#13C2C2' },
  { name: '翠绿', value: '#10B981' },
  { name: '橙色', value: '#F59E0B' },
  { name: '黄色', value: '#EAB308' },
  { name: '玫红', value: '#EB2F96' },
];

const SettingsForm = ({ settings, onSave, onThemeColorChange, onSettingsChange }) => {
  const [form] = Form.useForm();
  const [testResult, setTestResult] = useState(null);
  const [themeColor, setThemeColor] = useState(settings.themeColor || '#4F46E5');
  // AI 附加要求不在 Form 字段里，随底部「保存设置」一起提交
  const [aiConflictPrompt, setAiConflictPrompt] = useState(settings.aiConflictPrompt || '');
  // 多分支冲突并行处理时的并发数（默认 2，避免同时拉起过多 AI 实例触发限流）
  const [aiConflictConcurrency, setAiConflictConcurrency] = useState(settings.aiConflictConcurrency || 2);
  // 当前应用版本（主进程 app.getVersion()）：显示在「检查更新」按钮下方
  const [appVersion, setAppVersion] = useState({ loading: true, version: '' });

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

  const handleThemeColorSelect = async (newColor) => {
    setThemeColor(newColor);
    const newSettings = { ...settings, themeColor: newColor };
    // 同步父组件 settings state（避免 Drawer 重开时 UI 回退）
    if (onSettingsChange) {
      onSettingsChange(newSettings);
    }
    if (onThemeColorChange) {
      onThemeColorChange(newColor);
    }
    // 即时持久化到 electron-store
    try {
      await window.electronAPI.settings.save(newSettings);
    } catch (err) {
      message.error('主题色保存失败: ' + err.message);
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
      themeColor,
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
      initialValues={{ ...settings, themeColor }}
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
              <Form.Item label="主题颜色">
                <div style={{ display: 'flex', gap: '12px', flexWrap: 'wrap' }}>
                  {THEME_COLORS.map((c) => {
                    const selected = themeColor === c.value;
                    return (
                      <div
                        key={c.value}
                        onClick={() => handleThemeColorSelect(c.value)}
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          gap: '8px',
                          padding: '6px 14px',
                          borderRadius: '20px',
                          cursor: 'pointer',
                          border: selected ? `2px solid ${c.value}` : '1px solid #d9d9d9',
                          backgroundColor: selected ? `${c.value}14` : '#fff',
                          transition: 'all 0.2s',
                          userSelect: 'none',
                        }}
                      >
                        <span
                          style={{
                            display: 'inline-block',
                            width: '16px',
                            height: '16px',
                            borderRadius: '50%',
                            backgroundColor: c.value,
                            flexShrink: 0,
                          }}
                        />
                        <span style={{ lineHeight: '16px' }}>{c.name}</span>
                      </div>
                    );
                  })}
                </div>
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

      <Form.Item>
        <Button type="primary" htmlType="submit" block>
          保存设置
        </Button>
      </Form.Item>
    </Form>
  );
};

export default SettingsForm;
