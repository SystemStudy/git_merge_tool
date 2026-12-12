/**
 * 系统操作相关 IPC handlers（窗口控制、设置、目录选择等）
 */
const path = require('path');
const fs = require('fs');
const { dialog, shell } = require('electron');
const archiver = require('archiver');
const { exec, execFile } = require('child_process');
const { formatTimestamp } = require('./utils');

// ---------------- 系统字体枚举（应用设置 → 界面字体） ----------------

// 字体列表整个进程生命周期内基本不变，读取一次后缓存，避免每次打开设置都启动外部命令
let fontCache = null;

/** 执行外部命令并按 UTF-8 取回 stdout；失败/超时返回空串 */
function runCommand(file, args, timeout = 15000) {
  return new Promise((resolve) => {
    execFile(file, args, { timeout, windowsHide: true, maxBuffer: 8 * 1024 * 1024 }, (error, stdout) => {
      resolve(error ? '' : String(stdout || ''));
    });
  });
}

/**
 * 规范化字体家族名：去掉注册表里的格式后缀、控制字符，按大小写去重并排序。
 */
function normalizeFontNames(rawNames) {
  const seen = new Set();
  const fonts = [];
  for (const raw of rawNames) {
    const name = String(raw || '')
      .replace(/\((TrueType|OpenType|Type 1|Adobe Type 1)([^)]*)\)/gi, '')
      .replace(/[\u0000-\u001f\u007f]/g, '')
      .trim();
    if (!name || name.length > 80) continue;
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    fonts.push(name);
  }
  return fonts.sort((a, b) => a.localeCompare(b, 'zh-Hans-CN', { sensitivity: 'base' }));
}

/**
 * Windows：优先用 GDI+ 枚举已安装的字体家族（准确，不会把 Bold/Italic 当成家族名）；
 * 失败时回退到注册表字体表项。脚本内强制 UTF-8 输出，避免中文家族名乱码。
 */
async function listFontsWindows() {
  const script = [
    '$OutputEncoding = [Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
    'try {',
    '  Add-Type -AssemblyName System.Drawing -ErrorAction Stop',
    '  [System.Drawing.FontFamily]::Families | ForEach-Object { $_.Name }',
    '} catch {',
    "  $keys = @('HKLM:\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Fonts','HKCU:\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Fonts')",
    '  foreach ($k in $keys) {',
    '    if (Test-Path $k) {',
    "      (Get-ItemProperty $k).PSObject.Properties | Where-Object { $_.Name -notmatch '^(PS|\\()' } | ForEach-Object { $_.Name }",
    '    }',
    '  }',
    '}',
  ].join('\n');

  const out = await runCommand('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], 20000);
  const names = out.split(/\r?\n/).flatMap((line) => line.split(/\s*&\s*/));
  return { fonts: normalizeFontNames(names), source: 'windows' };
}

/** macOS：优先 fontconfig（若安装），否则解析 system_profiler 的字体信息 */
async function listFontsMac() {
  const fcOut = await runCommand('fc-list', [':', 'family'], 10000);
  if (fcOut.trim()) {
    return {
      fonts: normalizeFontNames(fcOut.split(/\r?\n/).flatMap((line) => line.split(','))),
      source: 'fontconfig',
    };
  }
  const out = await runCommand('system_profiler', ['SPFontsDataType'], 30000);
  const names = [...out.matchAll(/^\s*Family:\s*(.+)$/gm)].map((match) => match[1]);
  return { fonts: normalizeFontNames(names), source: 'system_profiler' };
}

/** Linux：fontconfig */
async function listFontsLinux() {
  const out = await runCommand('fc-list', [':', 'family'], 10000);
  return {
    fonts: normalizeFontNames(out.split(/\r?\n/).flatMap((line) => line.split(','))),
    source: 'fontconfig',
  };
}

async function listSystemFonts(force = false) {
  if (fontCache && !force) return fontCache;

  let result = { fonts: [], source: 'unknown' };
  try {
    if (process.platform === 'win32') result = await listFontsWindows();
    else if (process.platform === 'darwin') result = await listFontsMac();
    else result = await listFontsLinux();
  } catch (error) {
    console.error(`[system-list-fonts] 读取系统字体失败: ${error.message}`);
  }

  fontCache = { success: true, fonts: result.fonts, source: result.source };
  return fontCache;
}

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

  // 按给定顺序重排最近项目（工作区手动拖拽排序，只调整顺序不增删记录）
  ipcMain.handle('reorder-recent-projects', (event, orderedPaths) => {
    return { success: true, projects: projectStore.reorderRecentProjects(orderedPaths) };
  });

  // 读取工作区布局（文件夹树 + 项目归属）
  ipcMain.handle('get-workspace-layout', () => {
    return projectStore.getWorkspaceLayout();
  });

  // 保存工作区布局（主进程统一做数据校验后落库）
  ipcMain.handle('save-workspace-layout', (event, layout) => {
    return { success: true, layout: projectStore.setWorkspaceLayout(layout) };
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

  // 读取当前操作系统已安装的字体（应用设置里的界面字体下拉）
  // options.force=true 时跳过进程内缓存，重新读取（设置页的「刷新字体」按钮）
  ipcMain.handle('system-list-fonts', async (event, options = {}) => {
    try {
      const result = await listSystemFonts(Boolean(options?.force));
      console.debug(`[system-list-fonts] 读取到 ${result.fonts.length} 个字体（${result.source}）`);
      return result;
    } catch (error) {
      console.error(`[system-list-fonts] 读取系统字体失败: ${error.message}`);
      return { success: false, fonts: [], error: error.message };
    }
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
