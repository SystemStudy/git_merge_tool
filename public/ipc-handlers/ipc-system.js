/**
 * 系统操作相关 IPC handlers（窗口控制、设置、目录选择等）
 */
const path = require('path');
const fs = require('fs');
const { dialog, shell } = require('electron');
const archiver = require('archiver');
const { exec } = require('child_process');
const { formatTimestamp } = require('./utils');

module.exports = function registerSystemHandlers(ipcMain, { mainWindow, store, projectStore, getProjectPath, getLogFilePath, openProject, setActiveProject }) {
  // 窗口控制 — 最小化
  ipcMain.handle('window-minimize', () => {
    if (mainWindow) mainWindow.minimize();
  });

  // 窗口控制 — 最大化/还原
  ipcMain.handle('window-toggle-maximize', () => {
    if (mainWindow) {
      if (mainWindow.isMaximized()) {
        mainWindow.unmaximize();
      } else {
        mainWindow.maximize();
      }
    }
  });

  // 窗口控制 — 关闭
  ipcMain.handle('window-close', () => {
    if (mainWindow) mainWindow.close();
  });

  // 窗口控制 — 查询是否最大化
  ipcMain.handle('window-is-maximized', () => {
    return mainWindow ? mainWindow.isMaximized() : false;
  });

  // 获取最近项目列表（独立配置文件 git-merge-assistant-projects.json）
  ipcMain.handle('get-recent-projects', () => {
    return projectStore.getRecentProjects();
  });

  // 删除最近项目记录
  ipcMain.handle('remove-recent-project', (event, projectPath) => {
    projectStore.removeRecentProject(projectPath);
    return { success: true };
  });

  // 选择目录
  ipcMain.handle('select-directory', async () => {
    const result = await dialog.showOpenDialog(mainWindow, {
      properties: ['openDirectory'],
      title: '选择项目目录'
    });

    if (!result.canceled && result.filePaths.length > 0) {
      return result.filePaths[0];
    }
    return null;
  });

  // 打开项目
  ipcMain.handle('open-project', async (event, projectPath) => {
    return await openProject(projectPath);
  });

  // 切换当前激活项目（多页签模式：切换页签时同步主进程 git 上下文）
  ipcMain.handle('set-active-project', async (event, projectPath) => {
    return await setActiveProject(projectPath);
  });

  // 获取设置
  ipcMain.handle('get-settings', () => {
    return store.get('settings') || {};
  });

  // 保存设置
  ipcMain.handle('save-settings', (event, settings) => {
    store.set('settings', settings);
    return { success: true };
  });

  /** 分支配置导入导出的文件标识，避免把任意 JSON 当作配置导入 */
  const BRANCH_CONFIG_TYPE = 'landray-git-tool-branch-config';
  const BRANCH_CONFIG_FIELDS = ['testBranches', 'releaseBranches', 'bugTestBranches'];

  // 导出分支配置到 JSON 文件（不读写 store，仅落盘当前表单内容）
  ipcMain.handle('branch-config-export', async (event, config) => {
    const timestamp = formatTimestamp();
    const date = new Date().toISOString().slice(0, 10);
    try {
      const result = await dialog.showSaveDialog(mainWindow, {
        title: '导出分支配置',
        defaultPath: `git-merge-branch-config-${date}.json`,
        filters: [{ name: 'JSON 文件', extensions: ['json'] }]
      });
      if (result.canceled || !result.filePath) {
        return { success: false, canceled: true };
      }

      const payload = {
        type: BRANCH_CONFIG_TYPE,
        version: 1,
        exportedAt: new Date().toISOString(),
      };
      for (const field of BRANCH_CONFIG_FIELDS) {
        const value = config && typeof config[field] === 'string' ? config[field] : '';
        payload[field] = value;
      }

      fs.writeFileSync(result.filePath, JSON.stringify(payload, null, 2), 'utf8');
      console.debug(`[${timestamp}] [branch-config-export] 已导出到 ${result.filePath}`);
      return { success: true, path: result.filePath };
    } catch (error) {
      console.error(`[${timestamp}] [branch-config-export] 导出失败: ${error.message}`);
      return { success: false, error: error.message };
    }
  });

  // 读取分支配置文件并返回内容（只解析，不写入 store —— 需要用户自己点保存）
  ipcMain.handle('branch-config-import', async () => {
    const timestamp = formatTimestamp();
    try {
      const result = await dialog.showOpenDialog(mainWindow, {
        title: '导入分支配置',
        properties: ['openFile'],
        filters: [{ name: 'JSON 文件', extensions: ['json'] }]
      });
      if (result.canceled || !result.filePaths || result.filePaths.length === 0) {
        return { success: false, canceled: true };
      }

      const filePath = result.filePaths[0];
      const raw = fs.readFileSync(filePath, 'utf8');
      let data;
      try {
        data = JSON.parse(raw);
      } catch {
        return { success: false, error: '文件不是合法的 JSON，无法解析' };
      }
      if (!data || typeof data !== 'object') {
        return { success: false, error: '文件内容不是对象，无法识别为分支配置' };
      }
      if (!BRANCH_CONFIG_FIELDS.some((field) => typeof data[field] === 'string')) {
        return { success: false, error: '文件里没有找到分支配置字段（testBranches / releaseBranches / bugTestBranches）' };
      }

      const config = {};
      for (const field of BRANCH_CONFIG_FIELDS) {
        config[field] = typeof data[field] === 'string' ? data[field] : '';
      }
      console.debug(`[${timestamp}] [branch-config-import] 已读取 ${filePath}`);
      return { success: true, config, path: filePath };
    } catch (error) {
      console.error(`[${timestamp}] [branch-config-import] 导入失败: ${error.message}`);
      return { success: false, error: error.message };
    }
  });

  // 在浏览器中打开
  ipcMain.handle('open-external', (event, url) => {
    shell.openExternal(url);
  });

  // 显示消息框
  ipcMain.handle('show-message-box', async (event, options) => {
    return await dialog.showMessageBox(mainWindow, options);
  });

  // 显示错误框
  ipcMain.handle('show-error-box', (event, title, content) => {
    dialog.showErrorBox(title, content);
  });

  // 导出日志文件为 zip
  ipcMain.handle('export-log-zip', async (event) => {
    try {
      const logPath = getLogFilePath();
      if (!fs.existsSync(logPath)) {
        return { success: false, error: '日志文件不存在' };
      }

      // 日志按天分片，导出目录下全部 .log 文件
      const logDir = path.dirname(logPath);
      const logFiles = fs.readdirSync(logDir).filter(f => f.endsWith('.log'));

      const result = await dialog.showSaveDialog(mainWindow, {
        title: '导出日志文件',
        defaultPath: `LandrayGitTool-日志-${new Date().toISOString().slice(0, 10)}.zip`,
        filters: [{ name: 'ZIP压缩文件', extensions: ['zip'] }]
      });

      if (result.canceled) {
        return { success: false, canceled: true };
      }

      const output = fs.createWriteStream(result.filePath);
      const archive = archiver('zip', { zlib: { level: 9 } });

      return new Promise((resolve) => {
        output.on('close', () => {
          console.debug(`[export-log-zip] 日志已压缩至: ${result.filePath}`);
          resolve({ success: true, path: result.filePath });
        });

        archive.on('error', (err) => {
          console.error(`[export-log-zip] 压缩失败:`, err);
          resolve({ success: false, error: err.message });
        });

        archive.pipe(output);
        logFiles.forEach(f => archive.file(path.join(logDir, f), { name: f }));
        archive.finalize();
      });
    } catch (error) {
      console.error(`[export-log-zip] 导出失败:`, error);
      return { success: false, error: error.message };
    }
  });

  // 获取当前项目路径
  ipcMain.handle('git-get-project-path', () => {
    return getProjectPath() || '';
  });

  // 获取编辑器可执行文件路径
  function getEditorPath(editorName) {
    const programFilesDirs = [
      process.env['LOCALAPPDATA'] || '',
      process.env['PROGRAMFILES'] || 'C:\\Program Files',
      process.env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)',
    ].filter(Boolean);

    const editorPaths = {
      trae: [
        ...programFilesDirs.map(d => path.join(d, 'Trae', 'Trae.exe')),
        ...programFilesDirs.map(d => path.join(d, 'Trae', 'bin', 'trae.exe')),
        path.join(process.env['USERPROFILE'] || 'C:\\Users\\default', 'scoop', 'apps', 'trae', 'current', 'Trae.exe'),
      ],
      code: [
        ...programFilesDirs.map(d => path.join(d, 'Microsoft VS Code', 'Code.exe')),
        ...programFilesDirs.map(d => path.join(d, 'Microsoft VS Code', 'bin', 'code.cmd')),
        path.join(process.env['USERPROFILE'] || 'C:\\Users\\default', 'scoop', 'apps', 'vscode', 'current', 'Code.exe'),
      ]
    };

    const candidates = editorPaths[editorName] || [];
    return candidates.find(candidate => fs.existsSync(candidate)) || null;
  }

  ipcMain.handle('open-file-in-editor', async (event, filePath) => {
    const timestamp = formatTimestamp();
    const fullPath = path.join(getProjectPath() || '', filePath);
    console.debug(`[${timestamp}] [open-file-in-editor] 尝试打开文件: ${fullPath}`);

    if (!fs.existsSync(fullPath)) {
      return { success: false, error: '目标文件不存在，请检查文件路径' };
    }

    // 优先 Trae，降级 VS Code
    const editors = ['trae', 'code'];
    for (const editor of editors) {
      try {
        // 先尝试通过 PATH 中的命令启动
        await new Promise((resolve, reject) => {
          exec(`"${editor}" "${fullPath}"`, (err) => {
            if (err) reject(err); else resolve();
          });
        });
        console.debug(`[${timestamp}] [open-file-in-editor] 使用 ${editor}（PATH）打开成功`);
        return { success: true, editor };
      } catch {
        // 尝试通过安装路径直接启动
        const editorPath = getEditorPath(editor);
        if (editorPath) {
          try {
            await new Promise((resolve, reject) => {
              exec(`"${editorPath}" "${fullPath}"`, (err) => {
                if (err) reject(err); else resolve();
              });
            });
            console.debug(`[${timestamp}] [open-file-in-editor] 使用 ${editorPath} 打开成功`);
            return { success: true, editor };
          } catch {
            continue;
          }
        }
      }
    }

    // 最后尝试用系统默认编辑器打开
    try {
      await shell.openPath(fullPath);
      console.debug(`[${timestamp}] [open-file-in-editor] 使用系统默认程序打开成功`);
      return { success: true, editor: 'system-default' };
    } catch (e) {
      console.debug(`[${timestamp}] [open-file-in-editor] 系统默认程序打开失败: ${e.message}`);
    }

    console.debug(`[${timestamp}] [open-file-in-editor] 未检测到支持的编辑器`);
    return { success: false, error: '未检测到支持的编辑器（已检查 PATH 和常见安装路径），请手动处理冲突文件' };
  });
};
