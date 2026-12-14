/**
 * Git 版本替换相关 IPC handlers
 */
const path = require('path');
const fs = require('fs');
const { exec } = require('child_process');
const { formatTimestamp } = require('./utils');
const { transformInstanceofPatterns } = require('./instanceof-transform');

// sp 系列分支的版本前缀偏移：stable/spN/… 对应 V5.0.(N + 11)，如 sp4 → V5.0.15、sp5 → V5.0.16
const SP_BRANCH_PATTERN = /^stable\/sp(\d+)\//i;
const SP_TO_MINOR_OFFSET = 11;
// 其余按目录前缀显式指定的分支 → tag pattern（分支名统一转小写后比较）
// 需要新增版本线时在这里加一行，如 'stable/v6.0/': 'V6.0.0.R.*'
const BRANCH_PREFIX_TAG_PATTERNS = {
  'stable/v5.5/': 'V5.5.0.R.*'
};
// 无法从分支名推导版本段的分支（如裸 smoke）退回通用前缀
const TAG_PATTERN_FALLBACK = 'V5.*';

/**
 * 由目标分支名推导 tag 查询 pattern（含通配符，供 `git tag -l` / `git describe --match` 使用）。
 * 按目录前缀匹配，同一目录下的 develop / smoke / bugfix 命中同一版本段。
 * @param {string} targetBranch 目标分支名，如 'stable/sp5/develop'、'stable/v5.5/develop'
 * @returns {string} 如 'V5.0.16*'、'V5.5.0.R.*'；无法推导时返回 'V5.*'
 */
function resolveTagPattern(targetBranch) {
  if (typeof targetBranch !== 'string' || !targetBranch) return TAG_PATTERN_FALLBACK;

  const matched = targetBranch.match(SP_BRANCH_PATTERN);
  if (matched) {
    const sp = Number(matched[1]);
    return Number.isInteger(sp) && sp >= 1
      ? `V5.0.${sp + SP_TO_MINOR_OFFSET}*`
      : TAG_PATTERN_FALLBACK;
  }

  const normalized = targetBranch.toLowerCase();
  for (const [prefix, pattern] of Object.entries(BRANCH_PREFIX_TAG_PATTERNS)) {
    if (normalized.startsWith(prefix)) return pattern;
  }

  return TAG_PATTERN_FALLBACK;
}

module.exports = function registerGitVersionHandlers(
  ipcMain,
  { getGit, getProjectPath, getGitAt, resolveWorktreeCwd }
) {
  // cwd 为空时走主仓库；临时工作区（并行遴选）传入该工作区的独立实例与根目录
  const gitAt = (cwd) => (cwd && getGitAt ? getGitAt(cwd) : getGit());

  /**
   * 把 handler 收到的 cwd 解析为「已登记的工作区根目录」，用作写文件的根目录与 exec 的 cwd。
   * 优先使用 electron.js 注入的 resolveWorktreeCwd：未登记的路径直接抛错、cwd 为空时返回当前项目路径，
   * 避免裸用未校验的 cwd 写文件/执行 git 命令。
   * 未注入时（防御性回退）退回旧的 cwd || getProjectPath() 行为并打印一次警告。
   */
  let warnedNoResolveWorktreeCwd = false;
  const dirAt = (cwd) => {
    if (typeof resolveWorktreeCwd === 'function') return resolveWorktreeCwd(cwd);
    if (!warnedNoResolveWorktreeCwd) {
      warnedNoResolveWorktreeCwd = true;
      console.warn('[ipc-git-version] 未注入 resolveWorktreeCwd，回退到 cwd || getProjectPath()');
    }
    return cwd || getProjectPath();
  };
  ipcMain.handle('git-detect-version', async (event, targetBranch, commitMessage, remote = 'origin') => {
    const timestamp = formatTimestamp();
    const tagPattern = resolveTagPattern(targetBranch);
    console.debug(`[${timestamp}] [git-detect-version] 检测版本: branch=${targetBranch}, remote=${remote || 'origin'}, pattern=${tagPattern}, message=${commitMessage}`);

    if (!getGit()) throw new Error('未打开项目');

    try {
      const git = getGit();
      const branchRef = `${remote || 'origin'}/${targetBranch}`;

      const logOutput = await git.raw([
        'log', branchRef, '--format=%H%n%s', '-n', '5000', '--no-merges'
      ]);

      const lines = logOutput.trim().split('\n').filter(Boolean);
      const matchingShas = [];
      for (let i = 0; i < lines.length - 1; i += 2) {
        if (lines[i + 1] === commitMessage) {
          matchingShas.push(lines[i]);
        }
      }

      console.debug(`[${timestamp}] [git-detect-version] 找到 ${matchingShas.length} 条匹配记录`);

      const tagMap = new Map();

      for (const sha of matchingShas) {
        try {
          const tagOutput = await git.raw([
            'tag', '--contains', sha, '-l', tagPattern
          ]);
          const tagNames = tagOutput.trim().split('\n').filter(Boolean);

          for (const tagName of tagNames) {
            if (!tagMap.has(tagName)) {
              const dateOutput = await git.raw([
                'log', '-1', '--format=%ai', tagName
              ]);
              tagMap.set(tagName, {
                tag: tagName,
                tagDate: dateOutput.trim()
              });
            }
          }
        } catch (e) {
          // 该提交未找到匹配的 tag
        }
      }

      // 只保留最早（日期最小）的一条匹配 tag，即该提交首次出现的版本
      const allMatched = Array.from(tagMap.values());
      allMatched.sort((a, b) => a.tagDate.localeCompare(b.tagDate));
      const matchedTag = allMatched.length > 0 ? allMatched[0] : null;

      // 获取分支当前最新的匹配 tag（从分支顶端往前找）
      let latestTag = null;
      try {
        const latestTagOutput = await git.raw([
          'describe', '--tags', '--match', tagPattern, '--abbrev=0', branchRef
        ]);
        const latestTagName = latestTagOutput.trim();
        const latestDateOutput = await git.raw([
          'log', '-1', '--format=%ai', latestTagName
        ]);
        latestTag = {
          tag: latestTagName,
          tagDate: latestDateOutput.trim()
        };
      } catch (e) {
        // 该分支无匹配的 V5.*.R.* tag
      }

      console.debug(`[${timestamp}] [git-detect-version] matchedTag: ${matchedTag?.tag}, latestTag: ${latestTag?.tag}`);
      return { matchedTag, latestTag, tagPattern };
    } catch (error) {
      console.error(`[${timestamp}] [git-detect-version] 错误: ${error.message}`);
      throw error;
    }
  });

  // 获取冲突文件的 ours/theirs 干净版本（用于多语言自动合并）
  ipcMain.handle('git-get-conflict-file-versions', async (event, filePaths, cwd) => {
    const timestamp = formatTimestamp();
    console.debug(`[${timestamp}] [git-get-conflict-file-versions] 获取冲突文件版本: ${filePaths.length} 个文件${cwd ? ` (cwd=${cwd})` : ''}`);

    if (!getGit() || !getProjectPath()) throw new Error('未打开项目');

    try {
      const git = gitAt(cwd);
      const files = [];
      for (const filePath of filePaths) {
        let ours = '';
        let theirs = '';
        try {
          ours = await git.raw(['show', `:2:${filePath}`]);
        } catch {
          // 文件在ours侧不存在（如新文件），保持空字符串
        }
        try {
          theirs = await git.raw(['show', `:3:${filePath}`]);
        } catch {
          // 文件在theirs侧不存在，保持空字符串
        }
        files.push({ path: filePath, ours, theirs });
      }
      console.debug(`[${timestamp}] [git-get-conflict-file-versions] 成功获取 ${files.length} 个文件版本`);
      return { success: true, files };
    } catch (error) {
      console.error(`[${timestamp}] [git-get-conflict-file-versions] 失败: ${error.message}`);
      return { success: false, error: error.message };
    }
  });

  // 写入文件内容并 git add
  ipcMain.handle('git-write-file-and-stage', async (event, files, cwd) => {
    const timestamp = formatTimestamp();
    console.debug(`[${timestamp}] [git-write-file-and-stage] 写入并暂存 ${files.length} 个文件${cwd ? ` (cwd=${cwd})` : ''}`);

    if (!getGit() || !getProjectPath()) throw new Error('未打开项目');

    try {
      const git = gitAt(cwd);
      const baseDir = dirAt(cwd);
      for (const { path: filePath, content } of files) {
        const absPath = path.join(baseDir, filePath);
        fs.writeFileSync(absPath, content, 'utf-8');
        await git.raw(['add', filePath]);
        console.debug(`[${timestamp}] [git-write-file-and-stage] 已处理: ${filePath}`);
      }
      return { success: true };
    } catch (error) {
      console.error(`[${timestamp}] [git-write-file-and-stage] 失败: ${error.message}`);
      return { success: false, error: error.message };
    }
  });

  // 读取工作区 pom.xml 的 parent.version（判断当前代码基线版本）
  // 返回 { success, version?, error? }；error: 'no-pom' | 'no-parent-version' | 其他
  ipcMain.handle('git-read-pom-parent-version', async (event, cwd) => {
    if (!getProjectPath()) throw new Error('未打开项目');
    const pomPath = path.join(dirAt(cwd), 'pom.xml');
    if (!fs.existsSync(pomPath)) {
      return { success: false, error: 'no-pom' };
    }
    try {
      const content = fs.readFileSync(pomPath, 'utf-8');
      const parentMatch = content.match(/<parent>([\s\S]*?)<\/parent>/);
      if (!parentMatch) {
        return { success: false, error: 'no-parent-version' };
      }
      const versionMatch = parentMatch[1].match(/<version>([^<]+)<\/version>/);
      if (!versionMatch) {
        return { success: false, error: 'no-parent-version' };
      }
      return { success: true, version: versionMatch[1].trim() };
    } catch (error) {
      console.error('[git-read-pom-parent-version] 失败:', error.message);
      return { success: false, error: error.message };
    }
  });

  // 列出 sinceSha..HEAD 之间改动且后缀为 .java 的文件（本次遴选涉及的 java 文件）
  ipcMain.handle('git-list-changed-java-files', async (event, sinceSha, cwd) => {
    if (!getGit()) throw new Error('未打开项目');
    if (!sinceSha) throw new Error('基点 sha 不能为空');
    try {
      const out = await gitAt(cwd).raw(['diff', '--name-only', sinceSha, 'HEAD']);
      const files = out.trim().split('\n').filter(f => f && f.endsWith('.java'));
      return { success: true, files };
    } catch (error) {
      console.error('[git-list-changed-java-files] 失败:', error.message);
      return { success: false, error: error.message, files: [] };
    }
  });

  // 对指定 java 文件应用版本基线替换（javax↔jakarta, fastjson↔fastjson2）并 git add
  // params: { files: string[], direction: 'forward' | 'reverse' }
  // forward  = V5→V5.5（javax.→jakarta., com.alibaba.fastjson.→com.alibaba.fastjson2.）
  // reverse  = V5.5→V5（反向）
  ipcMain.handle('git-apply-version-replacement', async (event, params, cwd) => {
    const timestamp = formatTimestamp();
    const { files, direction } = params || {};
    if (!getGit() || !getProjectPath()) throw new Error('未打开项目');
    if (!Array.isArray(files) || files.length === 0) {
      return { success: true, changedFiles: [], totalReplacements: 0 };
    }
    if (direction !== 'forward' && direction !== 'reverse') {
      return { success: false, error: 'direction 必须是 forward 或 reverse' };
    }

    // V5→V5.5 升级需要替换的 javax 包名（参考 MKV55UpgradeTools.java）
    const PKGS = ['activation', 'annotation', 'batch', 'cjb', 'decorator', 'el', 'enterprise',
      'faces', 'inject', 'interceptor', 'jms', 'json', 'jsvs', 'mail', 'managementj2ee', 'resource',
      'security', 'servlet', 'transaction', 'validation', 'websocket', 'ws', 'xml'];

    const pairs = [];
    for (const pkg of PKGS) {
      if (direction === 'forward') {
        pairs.push([`javax.${pkg}.`, `jakarta.${pkg}.`]);
      } else {
        pairs.push([`jakarta.${pkg}.`, `javax.${pkg}.`]);
      }
    }
    if (direction === 'forward') {
      pairs.push(['com.alibaba.fastjson.', 'com.alibaba.fastjson2.']);
    } else {
      pairs.push(['com.alibaba.fastjson2.', 'com.alibaba.fastjson.']);
    }

    const changedFiles = [];
    let totalReplacements = 0;
    try {
      const git = gitAt(cwd);
      const baseDir = dirAt(cwd);
      for (const filePath of files) {
        const absPath = path.join(baseDir, filePath);
        if (!fs.existsSync(absPath)) continue;
        let content;
        try {
          content = fs.readFileSync(absPath, 'utf-8');
        } catch {
          continue;
        }
        let result = content;
        for (const [from, to] of pairs) {
          if (result.includes(from)) {
            result = result.split(from).join(to);
          }
        }
        // JDK21→JDK8 降级：reverse 方向额外转换 instanceof 模式匹配（Java 16+ 语法，JDK8 不支持）
        if (direction === 'reverse') {
          const tr = transformInstanceofPatterns(result);
          if (tr.count > 0) {
            result = tr.content;
            console.debug(`[${timestamp}] [git-apply-version-replacement] instanceof 降级: ${filePath} 转换 ${tr.count} 处`);
          }
          for (const sk of tr.skipped) {
            console.debug(`[${timestamp}] [git-apply-version-replacement] instanceof 跳过: ${filePath} (${sk.expr} instanceof ${sk.type} ${sk.var}) 原因: ${sk.reason}`);
          }
        }
        if (result !== content) {
          fs.writeFileSync(absPath, result, 'utf-8');
          await git.raw(['add', filePath]);
          changedFiles.push(filePath);
          totalReplacements++;
          console.debug(`[${timestamp}] [git-apply-version-replacement] 替换: ${filePath}`);
        }
      }
      console.debug(`[${timestamp}] [git-apply-version-replacement] direction=${direction}, 改动文件 ${changedFiles.length} 个`);
      return { success: true, changedFiles, totalReplacements };
    } catch (error) {
      console.error(`[${timestamp}] [git-apply-version-replacement] 失败: ${error.message}`);
      return { success: false, error: error.message, changedFiles, totalReplacements };
    }
  });

  // Squash into Parent：把当前工作区改动作为 fixup 提交，autosquash 合并进最后一个遴选 commit
  // params: { beforePickSha } —— 遴选前 HEAD（forceSync/createBranch 后的 sha），作为 rebase 基点
  // 失败时尝试 rebase --abort / --skip 回退，不抛异常，返回 { success:false, aborted:true }
  ipcMain.handle('git-squash-into-parent', async (event, params, cwd) => {
    const timestamp = formatTimestamp();
    const { beforePickSha } = params || {};
    if (!getGit() || !getProjectPath()) throw new Error('未打开项目');
    if (!beforePickSha) return { success: false, error: 'beforePickSha 不能为空' };

    const git = gitAt(cwd);
    const projectPath = dirAt(cwd);

    const runExec = (cmd) => new Promise((resolve, reject) => {
      exec(cmd, { cwd: projectPath }, (err, stdout, stderr) => {
        if (err) reject(new Error(`${err.message}${stderr ? `\n${stderr}` : ''}`));
        else resolve(stdout);
      });
    });

    try {
      // 1. 只暂存工作区中「已修改的跟踪文件」：逐个精确 git add，不用 add -A，
      //    避免把与本次版本替换无关的其他改动/未跟踪文件卷进 fixup 提交
      //    （版本替换、冲突解决写入的文件在上游流程中已各自 add 过）。
      const modifiedFiles = (await git.raw(['diff', '--name-only']))
        .split('\n')
        .map((file) => file.trim())
        .filter(Boolean);
      if (modifiedFiles.length === 0) {
        console.debug(`[${timestamp}] [git-squash-into-parent] 没有需要暂存的改动，跳过 git add`);
      }
      for (const file of modifiedFiles) {
        await git.raw(['add', '--', file]);
      }
      // 2. 创建 fixup commit（基于 HEAD，core.editor=true 避免编辑器交互）
      await runExec('git -c core.editor=true commit --fixup=HEAD');
      // 3. autosquash rebase：sequence.editor=true 自动确认 todo 列表，把 fixup 合并进对应遴选 commit
      await runExec(`git -c core.editor=true -c sequence.editor=true rebase -i --autosquash ${beforePickSha}`);
      console.debug(`[${timestamp}] [git-squash-into-parent] squash 成功，基点 ${beforePickSha.substring(0, 8)}`);
      return { success: true };
    } catch (error) {
      console.debug(`[${timestamp}] [git-squash-into-parent] 失败: ${error.message}，尝试回退`);
      try {
        await runExec('git -c core.editor=true rebase --abort');
        console.debug(`[${timestamp}] [git-squash-into-parent] rebase --abort 成功`);
      } catch (abortErr) {
        console.debug(`[${timestamp}] [git-squash-into-parent] rebase --abort 失败: ${abortErr.message}，尝试 --skip`);
        try {
          await runExec('git -c core.editor=true rebase --skip');
        } catch (skipErr) {
          console.debug(`[${timestamp}] [git-squash-into-parent] rebase --skip 失败: ${skipErr.message}`);
        }
      }
      return { success: false, error: error.message, aborted: true };
    }
  });
};
