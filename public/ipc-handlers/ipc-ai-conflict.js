/**
 * AI 智能解决冲突 IPC handlers
 *
 * 冲突时调起本机已安装的 AI 命令行工具（Claude Code / Codex），在仓库根目录内让它们
 * 自行阅读冲突文件、决定合并策略并写回文件；完成后由本模块把冲突文件 git add 标记为已解决。
 *
 * 设计要点：
 * - 只 spawn 用户本机已安装的 CLI，不内置任何模型 SDK，不联网下载运行时；
 * - 任务描述（prompt）一律通过 stdin 传给子进程，命令行只包含固定参数，
 *   避免冲突文件名等用户数据进入 shell 解析（Windows 下 .cmd 必须走 shell）；
 * - 工作目录锁定当前仓库根，AI 只能在本仓库内活动；
 * - 每个工具同时只允许一个任务在跑，可随时取消（结束整个进程树）。
 */
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { formatTimestamp } = require('./utils');

/** DSH 配置根目录（默认 ~/.dsh，可被 DSH_HOME 覆盖） */
function dshHome() {
  return process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
}

/**
 * 定位 Desktop 版 DSH 的运行时。
 *
 * 优先用 Desktop 内置的 DSH：它与用户日常使用的版本、profile、凭证完全一致；
 * PATH 里可能另装了一份更旧的独立版，直接调用会造成行为与版本不一致。
 * 调用方式：用 Desktop 的 Electron 以 `ELECTRON_RUN_AS_NODE=1` 执行 asar 内的 CLI 入口。
 * @returns {{exe: string, binJs: string}|null}
 */
function locateDesktopDsh() {
  // 从 DSH 环境启动时可直接拿到路径，避免目录猜测
  const envExe = process.env.DSH_NODE_EXECUTABLE;
  const envInstall = process.env.DSH_INSTALL_DIR;
  if (envExe && envInstall) {
    const binJs = path.join(envInstall, 'lib', 'bin.js');
    try {
      if (fs.existsSync(envExe)) {
        return { exe: envExe, binJs };
      }
    } catch {
      // 落回目录探测
    }
  }

  if (process.platform === 'darwin') {
    const appRoots = ['/Applications', path.join(os.homedir(), 'Applications')];
    const appNames = ['DeepSeek Harness', 'DeepSeek', 'DSH'];
    for (const root of appRoots) {
      for (const appName of appNames) {
        const contentsDir = path.join(root, `${appName}.app`, 'Contents');
        const exe = path.join(contentsDir, 'MacOS', appName);
        const binJs = path.join(
          contentsDir,
          'Resources',
          'app.asar',
          'dsh',
          'node_modules',
          '@deepseek-ai',
          'dsh',
          'lib',
          'bin.js'
        );
        try {
          if (fs.existsSync(exe)) {
            return { exe, binJs };
          }
        } catch {
          // 继续尝试下一个候选
        }
      }
    }
    return null;
  }

  const dirs = [
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs', 'DeepSeek'),
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs', 'DeepSeek Harness'),
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'DeepSeek'),
    process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'DeepSeek'),
    process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'DeepSeek Harness'),
    'D:\\Application\\DeepSeek',
    'C:\\Application\\DeepSeek',
    'D:\\Program Files\\DeepSeek',
    'C:\\Program Files\\DeepSeek',
  ].filter(Boolean);
  const exeNames = ['DeepSeek Harness.exe', 'DeepSeek.exe', 'deepseek-harness.exe'];

  for (const dir of dirs) {
    for (const name of exeNames) {
      const exe = path.join(dir, name);
      const binJs = path.join(dir, 'resources', 'app.asar', 'dsh', 'node_modules',
        '@deepseek-ai', 'dsh', 'lib', 'bin.js');
      try {
        // 只判断可执行文件是否存在：bin.js 位于 asar 归档内，
        // 普通 fs 无法穿透 asar（只有 Electron/asar-aware 运行时才行），
        // 因此归档内入口是否有效交给 --version 探测确认。
        if (fs.existsSync(exe)) {
          return { exe, binJs };
        }
      } catch {
        // 继续尝试下一个候选
      }
    }
  }
  return null;
}

/**
 * 读取 DSH 凭证库中 refs 段的明文键值。
 *
 * 背景：DSH 的凭证由 Desktop 进程在启动时注入环境变量，而本工具是独立进程，
 * 直接 spawn `dsh headless` 拿不到凭证，会报 MISSING_CREDENTIAL。
 * 这里只补环境里缺失的键，且仅用于子进程环境，不写日志、不回传渲染进程。
 */
function readDshCredentialRefs() {
  const result = {};
  try {
    const file = path.join(dshHome(), '.credentials.yaml');
    if (!fs.existsSync(file)) return result;
    const text = fs.readFileSync(file, 'utf8');
    let inRefs = false;
    for (const line of text.split(/\r?\n/)) {
      if (/^refs:\s*$/.test(line)) {
        inRefs = true;
        continue;
      }
      // 顶格的新键（如 records:）表示 refs 段结束
      if (/^[A-Za-z]/.test(line)) {
        inRefs = false;
        continue;
      }
      if (!inRefs) continue;
      const matched = line.match(/^\s+([A-Za-z_][A-Za-z0-9_]*):\s*(.+?)\s*$/);
      if (matched) {
        result[matched[1]] = matched[2].replace(/^['"]|['"]$/g, '');
      }
    }
  } catch {
    // 凭证读取失败不阻断：子进程会给出更具体的错误
  }
  return result;
}

/** 把 cordis.patch.yml 按顶层 `- ` 条目切分（够用的轻量解析，不引 YAML 依赖） */
function splitTopLevelEntries(text) {
  const entries = [];
  let current = null;
  for (const line of text.split(/\r?\n/)) {
    if (/^-\s/.test(line)) {
      if (current) entries.push(current.join('\n'));
      current = [line];
    } else if (current) {
      current.push(line);
    }
  }
  if (current) entries.push(current.join('\n'));
  return entries;
}

/**
 * 为 `dsh headless` 准备 provider 补丁文件。
 *
 * headless profile 默认只含 dsh-base + dsh-headless，没有模型 provider 配置，
 * 直接用会报 no API key for provider route "deepseek-official"。
 * 这里复用用户其它 profile（当前 profile → desktop → web）里已有的
 * llm-pi-ai 与 agent-default-model 两段配置，写成临时 --patch 文件，不修改用户 profile。
 * @returns {string|null} patch 文件路径；无需补丁或找不到配置时返回 null
 */
function ensureDshProviderPatch() {
  try {
    const base = dshHome();
    const headlessPatch = path.join(base, 'profiles', 'headless', 'cordis.patch.yml');
    // 用户已在 headless profile 里配好 provider，直接用即可
    if (fs.existsSync(headlessPatch)) {
      const text = fs.readFileSync(headlessPatch, 'utf8');
      if (/id:\s*llm-pi-ai/.test(text) && /id:\s*agent-default-model/.test(text)) {
        return null;
      }
    }

    const profileOrder = [process.env.DSH_PROFILE, 'desktop', 'web'].filter(Boolean);
    for (const profileName of profileOrder) {
      const file = path.join(base, 'profiles', profileName, 'cordis.patch.yml');
      if (!fs.existsSync(file)) continue;
      const entries = splitTopLevelEntries(fs.readFileSync(file, 'utf8'))
        .filter((entry) => /^-\s*id:\s*(llm-pi-ai|agent-default-model)\b/m.test(entry));
      if (entries.length < 2) continue;

      // 文件名加随机后缀：多分支并行时每个任务都要有独立的 patch 文件
      const patchFile = path.join(os.tmpdir(), `dsh-merge-conflict-patch-${process.pid}-${crypto.randomUUID().slice(0, 8)}.yml`);
      fs.writeFileSync(patchFile, `${entries.join('\n')}\n`, 'utf8');
      return patchFile;
    }
  } catch {
    // 生成补丁失败时退回不带补丁调用，由 CLI 报出真实原因
  }
  return null;
}

/** AI 工具默认超时：冲突文件较多时 CLI 可能跑很久，留足时间但避免无限挂起 */
const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;

/**
 * 当前正在执行的任务表：key 为任务 id（并行分支时用分支名），
 * value 为 { tool, cancelled, cancel() }。多分支并行遴选时允许多个任务同时存在，
 * 每个任务在各自独立的临时工作区（worktree）里运行，互不干扰。
 */
const activeTasks = new Map();

/**
 * AI 工具定义：列出可执行文件候选名与固定命令行参数。
 * 参数固定不代表用户输入，用户可控的只有 prompt（走 stdin）与工作目录。
 */
const TOOL_DEFS = [
  {
    id: 'claude-code',
    label: 'Claude Code',
    // Windows 的 npm 全局安装会生成同名 .cmd 包装脚本
    command: 'claude',
    buildArgs: () => ([
      '-p',
      '--permission-mode', 'acceptEdits',
      // 允许读写文件与执行命令：部分冲突需要跑构建/测试才能判断取舍
      '--allowedTools', 'Read', 'Edit', 'Write', 'Grep', 'Glob', 'Bash',
      // 非交互会话不应等待用户回答
      '--disallowedTools', 'AskUserQuestion',
      // 流式事件：执行过程中就能看到思考与工具调用，而不是结束后才吐一行 JSON
      // （stream-json 必须配合 --verbose 使用）
      '--output-format', 'stream-json',
      '--verbose',
    ]),
    /**
     * 连通性探测参数：只做一次最小对话，不读写任何文件。
     * dontAsk 模式下不授予任何工具权限，因此不会触碰工作区。
     * 探测不需要过程展示，用单次 json 输出最省事。
     */
    buildProbeArgs: () => ([
      '-p',
      '--permission-mode', 'dontAsk',
      '--disallowedTools', 'AskUserQuestion',
      '--output-format', 'json',
    ]),
    /** 从 CLI 输出中解析最终结果（stream-json 为 JSONL，最后一条 result 事件即结论） */
    parseOutput: (stdout) => {
      const lines = String(stdout).split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      for (let i = lines.length - 1; i >= 0; i -= 1) {
        try {
          const parsed = JSON.parse(lines[i]);
          // stream-json 用 type=result；连通性探测用的单次 json 输出没有 type，靠 subtype 识别
          if (parsed && (parsed.type === 'result' || (!parsed.type && 'subtype' in parsed))) {
            const ok = parsed.subtype === 'success' && parsed.is_error !== true;
            return {
              ok,
              summary: typeof parsed.result === 'string' ? parsed.result : '',
              detail: ok ? '' : `subtype=${parsed.subtype || 'unknown'}`,
              cost: parsed.total_cost_usd,
              durationMs: parsed.duration_ms,
            };
          }
        } catch {
          // 非 JSON 行，继续向前找
        }
      }
      return { ok: false, summary: '', detail: '未从 CLI 输出中解析到结果' };
    },
  },
  {
    id: 'codex',
    label: 'Codex (ChatGPT CLI)',
    command: 'codex',
    buildArgs: ({ cwd }) => ([
      // --ask-for-approval 是 codex 顶层参数，必须位于 exec 子命令之前
      '--ask-for-approval', 'never',
      'exec',
      '-C', cwd,
      // 允许在工作区内改文件、执行命令；越界（写工作区外、联网）仍需审批
      '--sandbox', 'workspace-write',
      '--json',
      // 末尾的 - 表示 prompt 从 stdin 读取，避免任务内容进入命令行被 shell 解析
      '-',
    ]),
    /**
     * 连通性探测参数：只读沙箱 + 最小对话。
     * --skip-git-repo-check 允许在非 git 目录下跑探测，避免依赖当前打开的项目。
     */
    buildProbeArgs: ({ cwd }) => ([
      '--ask-for-approval', 'never',
      'exec',
      '-C', cwd,
      '--sandbox', 'read-only',
      '--skip-git-repo-check',
      '--json',
      '-',
    ]),
    parseOutput: (stdout) => {
      // codex exec --json 输出 JSONL 事件流，取最后一条 agent 消息作为总结
      const lines = String(stdout).split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      let summary = '';
      let ok = false;
      for (const line of lines) {
        let event;
        try {
          event = JSON.parse(line);
        } catch {
          continue;
        }
        const type = event.type || event.msg?.type || '';
        const item = event.item || event.msg?.item;
        const itemText = item && (item.type === 'agent_message' || item.type === 'assistant_message')
          ? (item.text || item.message || '')
          : '';
        const text = event.message || event.text || event.msg?.message || itemText || '';
        if (typeof text === 'string' && text.trim()) {
          summary = text.trim();
        }
        if (type === 'turn.completed' || type === 'task_complete') {
          ok = true;
        }
        if (type === 'error' || type === 'turn.failed') {
          ok = false;
          summary = summary || (event.error?.message || 'Codex 执行失败');
        }
      }
      if (!summary && lines.length > 0) {
        summary = lines[lines.length - 1].slice(0, 2000);
      }
      return { ok, summary, detail: ok ? '' : 'Codex 未报告成功完成' };
    },
  },
  {
    id: 'dsh',
    label: 'DSH (DeepSeek Harness)',
    command: 'dsh',
    /**
     * `dsh headless` 一次回答一个任务后退出；不带位置参数时从 stdin 读取任务文本。
     * --json 输出 NDJSON 运行事件，便于实时展示思考与工具调用。
     * headless profile 缺 provider 配置时，用 --patch 临时补上（不改用户 profile）。
     * prefixArgs 用于 Desktop 内置版：先传 asar 内的 CLI 入口。
     */
    buildArgs: ({ patchFile, prefixArgs = [] }) => ([
      ...prefixArgs,
      'headless',
      ...(patchFile ? ['--patch', patchFile] : []),
      '--json',
    ]),
    buildProbeArgs: ({ patchFile, prefixArgs = [] }) => ([
      ...prefixArgs,
      'headless',
      ...(patchFile ? ['--patch', patchFile] : []),
      '--json',
    ]),
    parseOutput: (stdout) => {
      const lines = String(stdout).split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      let finalText = '';
      let completed = false;
      let failure = '';
      for (const line of lines) {
        let event;
        try {
          event = JSON.parse(line);
        } catch {
          continue;
        }
        if (event.type === 'final' && typeof event.text === 'string') {
          finalText = event.text;
        }
        if (event.type === 'status' && event.phase === 'turn_end') {
          const kind = event.reason?.kind;
          if (kind === 'completed') {
            completed = true;
          } else {
            failure = event.reason?.error?.message || `turn_end:${kind || 'unknown'}`;
          }
        }
      }
      return {
        ok: completed,
        summary: finalText,
        detail: completed ? '' : (failure || 'DSH 未正常完成'),
      };
    },
  },
];

/**
 * 返回常见 CLI 安装目录，用于补偿 Electron 从 GUI 启动（尤其是 macOS 双击 .app）
 * 时未继承完整用户 PATH 的问题。
 */
function getCommonToolDirs() {
  const home = os.homedir();
  if (process.platform === 'win32') {
    return [
      process.env.APPDATA && path.join(process.env.APPDATA, 'npm'),
      process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'npm'),
      process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'nodejs'),
      process.env['ProgramFiles(x86)'] && path.join(process.env['ProgramFiles(x86)'], 'nodejs'),
      'D:\\nodejs',
      'C:\\nodejs',
      process.env.USERPROFILE && path.join(process.env.USERPROFILE, 'AppData', 'Roaming', 'npm'),
      process.env.USERPROFILE && path.join(process.env.USERPROFILE, '.local', 'bin'),
    ].filter(Boolean);
  }

  const dirs = [
    '/opt/homebrew/bin',
    '/opt/homebrew/sbin',
    '/usr/local/bin',
    '/usr/bin',
    home && path.join(home, '.local', 'bin'),
    home && path.join(home, '.npm-global', 'bin'),
    home && path.join(home, '.volta', 'bin'),
    home && path.join(home, '.asdf', 'shims'),
    home && path.join(home, '.mise', 'shims'),
    home && path.join(home, '.fnm', 'current', 'bin'),
    home && path.join(home, 'bin'),
  ].filter(Boolean);

  // 兼容 nvm 安装的全局 CLI（按版本目录倒序优先取较新版本）
  if (home) {
    const nvmRoot = path.join(home, '.nvm', 'versions', 'node');
    try {
      if (fs.existsSync(nvmRoot)) {
        const versions = fs.readdirSync(nvmRoot).sort().reverse();
        for (const ver of versions) {
          const binDir = path.join(nvmRoot, ver, 'bin');
          if (fs.existsSync(binDir)) dirs.push(binDir);
        }
      }
    } catch {
      // 忽略 nvm 目录扫描异常
    }
  }

  return dirs;
}

/**
 * 构造补全 PATH 后的子进程环境变量。
 * macOS 双击 .app 启动时 process.env.PATH 仅含 /usr/bin:/bin:/usr/sbin:/sbin，
 * 不仅找不到 /opt/homebrew/bin 下的 CLI，CLI 内部调用 node/git/rg 等子命令也会失败。
 */
function buildAugmentedEnv(baseEnv, resolvedCommand) {
  const env = { ...(baseEnv || process.env) };
  const pathKey = process.platform === 'win32'
    ? (Object.keys(env).find((k) => k.toLowerCase() === 'path') || 'Path')
    : 'PATH';
  const existing = String(env[pathKey] || '')
    .split(path.delimiter)
    .filter(Boolean);
  const seen = new Set(existing);
  const extra = [];

  if (resolvedCommand && path.isAbsolute(resolvedCommand)) {
    const cmdDir = path.dirname(resolvedCommand);
    if (cmdDir && !seen.has(cmdDir)) {
      seen.add(cmdDir);
      extra.push(cmdDir);
    }
  }
  for (const dir of getCommonToolDirs()) {
    if (seen.has(dir)) continue;
    try {
      if (fs.existsSync(dir)) {
        seen.add(dir);
        extra.push(dir);
      }
    } catch {
      // 忽略无权限目录
    }
  }

  if (extra.length > 0) {
    env[pathKey] = [...existing, ...extra].join(path.delimiter);
  }
  return env;
}

/**
 * 生成探测候选：命令名本身（依赖 PATH）+ 常见安装位置。
 * Electron 从 GUI 启动时未必继承完整的用户 PATH，因此需要回退到已知安装目录。
 */
function buildCandidates(command) {
  const names = process.platform === 'win32'
    ? [`${command}.cmd`, `${command}.exe`, command]
    : [command];
  const dirs = getCommonToolDirs();

  const candidates = [];
  // PATH 优先：直接给命令名，交给 shell 解析
  candidates.push(...names.map((name) => ({ cmd: name, fromPath: true })));
  for (const dir of dirs) {
    for (const name of names) {
      const full = path.join(dir, name);
      if (fs.existsSync(full)) {
        candidates.push({ cmd: full, fromPath: false });
      }
    }
  }

  // 兜底：若全局 npm 包 @deepseek-ai/dsh 已安装但 bin 软链缺失（如安装中断遗留临时软链），直接回退到包入口脚本
  if (command === 'dsh' && process.platform !== 'win32') {
    const home = os.homedir();
    const dshEntryCandidates = [
      '/opt/homebrew/lib/node_modules/@deepseek-ai/dsh/lib/bin.js',
      '/usr/local/lib/node_modules/@deepseek-ai/dsh/lib/bin.js',
      home && path.join(home, '.npm-global', 'lib', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'),
    ].filter(Boolean);
    for (const entry of dshEntryCandidates) {
      if (fs.existsSync(entry) && !candidates.some((c) => c.cmd === entry)) {
        candidates.push({ cmd: entry, fromPath: false });
      }
    }
  }

  return candidates;
}

/**
 * 解析 CLI 实际可执行路径：
 * 优先检查当前 PATH；若不在 PATH 中（如 macOS GUI 启动），回退到 buildCandidates 命中的绝对路径。
 */
function resolveExecutable(command) {
  if (!command || /[\\/]/.test(command)) return command;
  const names = process.platform === 'win32'
    ? [`${command}.cmd`, `${command}.exe`, command]
    : [command];
  const pathKey = process.platform === 'win32'
    ? (Object.keys(process.env).find((k) => k.toLowerCase() === 'path') || 'Path')
    : 'PATH';
  const pathDirs = String(process.env[pathKey] || '')
    .split(path.delimiter)
    .filter(Boolean);

  for (const dir of pathDirs) {
    for (const name of names) {
      try {
        if (fs.existsSync(path.join(dir, name))) {
          return command;
        }
      } catch {
        // 继续尝试下一个目录
      }
    }
  }

  const fallback = buildCandidates(command).find((c) => !c.fromPath);
  return fallback ? fallback.cmd : command;
}

/**
 * 是否需要经由 shell 启动。
 *
 * Windows 下 .cmd/.bat 包装脚本必须走 shell；纯命令名（如 `claude`）也依赖 shell 做 PATH 解析。
 * 但可执行文件用绝对路径时不能走 shell —— 路径含空格（如 "DeepSeek Harness.exe"）会被拆断。
 */
function needsShell(cmd) {
  if (process.platform !== 'win32') return false;
  if (/\.(cmd|bat)$/i.test(cmd)) return true;
  if (!/[\\/]/.test(cmd)) return true;
  return false;
}

/**
 * 执行一次探测命令并返回结果（用于 --version 验证工具是否真的可用）。
 */
function runOnce(cmd, args, { timeoutMs = 20000, env } = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(cmd, args, {
        shell: needsShell(cmd),
        windowsHide: true,
        ...(env ? { env } : {}),
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      resolve({ ok: false, error: error.message });
      return;
    }

    let stdout = '';
    let stderr = '';
    let finished = false;
    const timer = setTimeout(() => {
      if (!finished) {
        try { child.kill(); } catch { /* ignore */ }
      }
    }, timeoutMs);

    child.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
    child.on('error', (error) => {
      finished = true;
      clearTimeout(timer);
      resolve({ ok: false, error: error.message });
    });
    child.on('close', (code) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      resolve({ ok: code === 0, code, stdout, stderr });
    });
  });
}

/**
 * 探测本机可用的 AI CLI。
 * 每个工具依次尝试候选路径，能成功输出版本号才认为可用。
 */
async function detectTools() {
  const results = [];
  for (const def of TOOL_DEFS) {
    let found = null;

    // DSH 统一用 Desktop 内置运行时：与用户日常使用的版本、profile、凭证保持一致。
    // 内置版可用时不再考虑 PATH 上可能更旧的独立安装。
    if (def.id === 'dsh') {
      const desktop = locateDesktopDsh();
      if (desktop) {
        const probe = await runOnce(desktop.exe, [desktop.binJs, '--version'], {
          timeoutMs: 30000,
          env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
        });
        if (probe.ok && String(probe.stdout).trim()) {
          found = {
            id: def.id,
            label: def.label,
            command: desktop.exe,
            fromPath: false,
            hosted: 'desktop',
            version: String(probe.stdout).trim().split(/\r?\n/)[0].slice(0, 120),
          };
        }
      }
    }

    if (!found) {
      for (const candidate of buildCandidates(def.command)) {
        const probe = await runOnce(candidate.cmd, ['--version'], {
          timeoutMs: 20000,
          env: candidate.fromPath ? process.env : buildAugmentedEnv(process.env, candidate.cmd),
        });
        if (probe.ok && String(probe.stdout).trim()) {
          found = {
            id: def.id,
            label: def.label,
            command: candidate.cmd,
            fromPath: candidate.fromPath,
            // DSH 标记为独立安装，界面上据此提示与 Desktop 版本不一致
            hosted: def.id === 'dsh' ? 'standalone' : undefined,
            version: String(probe.stdout).trim().split(/\r?\n/)[0].slice(0, 120),
          };
          break;
        }
      }
    }

    results.push(found || { id: def.id, label: def.label, available: false });
  }
  return results.map((item) => ({ ...item, available: Boolean(item.command) }));
}

/**
 * 内置规则（写死在代码里，用户不可修改）。
 *
 * 这些是保证外层工具有正确行为的前提条件，例如必须消除冲突标记、
 * 不许代替工具执行 git 提交等。用户的「附加提示词」只能在其基础上补充，
 * 不能覆盖这部分。
 */
const BUILTIN_RULES = `请完成以下工作：
1. 逐个阅读这些文件，理解冲突双方的改动意图（<<<<<<< 、======= 、>>>>>>> 标记之间）；
2. 判断并写出正确的合并结果，保留双方的有效改动；如果双方意图冲突，选择更符合代码上下文的一方；
3. 确认文件中不再残留任何冲突标记；
4. 只修改上面列出的文件，不要修改无关文件，不要新建文件；
5. 不要执行 git add、git commit、git merge --continue 或切换分支 —— 暂存与提交由外层工具负责；
6. 不要修改 .git 目录下的任何内容。

【输出格式要求】完成后，请严格按下面的格式逐文件说明，不要增删标题层级：
### <该文件的相对路径（与上面列出的完全一致）>
<这个文件你是怎么合并的、为什么这样取舍，2-4 句中文>

### <下一个文件的相对路径>
<说明>

每个冲突文件都要有一段，路径必须是文件相对路径本身。`;

/**
 * 组装最终发给 AI 的提示词。
 *
 * 三个工具对「系统提示词」的支持不一致（Claude/Codex 支持，DSH 的 headless 不支持），
 * 为保证行为一致，这里统一拼成一条用户提示词：
 *   动态上下文（冲突来源 + 文件清单） + 内置规则 + 用户附加要求
 *
 * @param {object} params
 * @param {string[]} params.conflictFiles - 冲突文件（相对仓库根）
 * @param {string} params.branch - 目标分支
 * @param {string} params.source - 'merge' | 'cherry-pick'
 * @param {string} [params.userPrompt] - 用户在设置里补充的额外要求（可为空）
 */
function buildPrompt({ conflictFiles, branch, source, userPrompt }) {
  const fileList = conflictFiles.map((file) => `- ${file}`).join('\n');
  const context = source === 'merge'
    ? `当前正处于 git merge（合并 ${branch}）产生的合并冲突状态。`
    : `当前正处于 git cherry-pick（遴选到 ${branch}）产生的冲突状态。`;

  const parts = [
    context,
    '',
    `以下 ${conflictFiles.length} 个文件存在未解决的冲突：`,
    fileList,
    '',
    BUILTIN_RULES,
  ];

  // 用户的额外要求放在最后：既作为补充说明，也避免与内置规则的编号混在一起
  if (typeof userPrompt === 'string' && userPrompt.trim()) {
    parts.push(
      '',
      '【额外要求】以下是使用者补充的说明，请在不违反上述规则的前提下遵循：',
      userPrompt.trim(),
    );
  }

  return parts.join('\n');
}

const FRONTEND_COMPAT_BUILTIN_RULES = `请按目标旧栈实际版本的 API / 依赖规范修复上面列出的前端兼容问题：
1. 逐个阅读相关文件，修复静态检查报出的错误（import、API 调用、package.json 依赖/脚本/构建配置等）；
2. 严格以目标分支合并前的 package.json 依赖版本与构建配置为准：不要升级 React、react-router-dom、react-redux、redux、antd、@lui/*、@ekp-infra/*、@lpack/*、typescript、@reduxjs/toolkit 等依赖，不要新增依赖；
3. 如果 package.json / lpack.config 等配置文件被带入了 V5.5 的新栈依赖升级、pnpm 脚本、packageManager、workspace: 协议、pm 配置等，按目标基线恢复为旧栈兼容写法；
4. 只修改与上面错误相关的文件，不要修改无关文件，不要新建无关文件；
5. 不要执行 git add、git commit、git reset 或切换分支 —— 重新检查、暂存与提交由外层工具负责；
6. 不要修改 .git 目录下的任何内容。

【输出格式要求】完成后，请严格按下面的格式逐文件说明，不要增删标题层级：
### <该文件的相对路径>
<这个文件改了什么、为什么，2-4 句中文>

### <下一个文件的相对路径>
<说明>`;

/** 组装「修复前端向下合并兼容问题」发给 AI 的提示词 */
function buildFrontendCompatPrompt({ findings = [], branch = '', profile = null, targetManifestText = '', userPrompt = '' }) {
  const items = findings.slice(0, 60).map((finding, index) => {
    const location = finding.file
      ? `${finding.file}${finding.line ? `:${finding.line}` : ''}`
      : '(未指定文件)';
    const parts = [
      `${index + 1}. ${location} ${finding.title || ''}`.trim(),
      finding.message ? `说明：${finding.message}` : '',
      finding.suggestion ? `建议：${finding.suggestion}` : '',
      finding.snippet ? `代码片段：${String(finding.snippet).slice(0, 240)}` : '',
    ].filter(Boolean);
    return parts.join('\n   ');
  }).join('\n');

  const versionBits = profile ? [
    ['包管理器', profile.packageManager],
    ['React', profile.react],
    ['react-dom', profile.reactDom],
    ['react-router-dom', profile.reactRouterDom],
    ['react-redux', profile.reactRedux],
    ['redux', profile.redux],
    ['@rematch/core', profile.rematch],
    ['@reduxjs/toolkit', profile.toolkit],
    ['antd', profile.antd],
    ['TypeScript', profile.typescript],
    ['@ekp-infra/common', profile.common],
  ].filter(([, value]) => value).map(([name, value]) => `${name}: ${value}`).join('；') : '';

  const parts = [
    `当前正在把较新栈（V5.5）代码回移到目标旧栈分支 ${branch || ''}。静态前端兼容检查发现以下 ${findings.length} 项错误：`,
    '',
    items,
    '',
    versionBits ? `目标分支基线版本：${versionBits}` : '',
    targetManifestText
      ? `【目标分支合并前的 package.json（依赖版本、scripts、packageManager 以它为准）】\n${targetManifestText}`
      : '',
    '',
    FRONTEND_COMPAT_BUILTIN_RULES,
  ];

  if (typeof userPrompt === 'string' && userPrompt.trim()) {
    parts.push(
      '',
      '【额外要求】以下是使用者补充的说明，请在不违反上述规则的前提下遵循：',
      userPrompt.trim(),
    );
  }
  return parts.join('\n');
}

/** 统一创建 AI 活动推送函数（冲突处理与前端兼容修复共用协议） */
function createAiProgressSender({ event, getWindow, timestamp, taskId, logLabel }) {
  let progressCount = 0;
  const startedAt = Date.now();
  return (data) => {
    progressCount += 1;
    if (progressCount <= 3 || progressCount % 10 === 0) {
      console.debug(`[${timestamp}] [${logLabel}] 推送 #${progressCount} ${data.kind} (${taskId}) @+${Date.now() - startedAt}ms`);
    }
    try {
      const target = event?.sender;
      if (target && !target.isDestroyed()) {
        target.send('ai-resolve-progress', { ...data, taskId });
      } else {
        const win = getWindow?.();
        if (win && !win.isDestroyed()) {
          win.webContents.send('ai-resolve-progress', { ...data, taskId });
        } else {
          console.warn(`[${timestamp}] [${logLabel}] 无可用的渲染进程，丢弃活动: ${data.kind}`);
        }
      }
    } catch (error) {
      console.error(`[${timestamp}] [${logLabel}] 推送活动失败: ${error.message}`);
    }
  };
}

/** 删除本次运行生成的临时 provider 补丁文件（用户 profile 未被修改） */
function cleanupPatchFile(patchFile) {
  if (!patchFile) return;
  try {
    fs.unlinkSync(patchFile);
  } catch {
    // 文件可能已被清理，忽略
  }
}

/**
 * 为指定工具组装子进程上下文与参数。
 * DSH 走 Desktop 内置运行时，并需要额外准备 provider 补丁与凭证注入；其余工具用固定命令。
 */
function prepareInvocation(def, cwd) {
  const context = { cwd, patchFile: null, prefixArgs: [] };
  let env;
  let command = def.command;

  if (def.id === 'dsh') {
    const desktop = locateDesktopDsh();
    if (desktop) {
      // 用 Desktop 的 Electron 当 Node 用，执行 asar 内的 DSH CLI，保证版本与日常使用一致
      context.prefixArgs = [desktop.binJs];
      command = desktop.exe;
      context.desktopHosted = true;
    } else {
      command = resolveExecutable(def.command);
    }
    context.patchFile = ensureDshProviderPatch();
    // DSH 正常情况下由 Desktop 进程注入凭证；本工具是独立进程，需要自行补齐
    env = buildAugmentedEnv(process.env, command);
    if (context.desktopHosted) {
      env.ELECTRON_RUN_AS_NODE = '1';
    }
    const refs = readDshCredentialRefs();
    for (const [key, value] of Object.entries(refs)) {
      if (!env[key]) env[key] = value;
    }
  } else {
    command = resolveExecutable(def.command);
    env = buildAugmentedEnv(process.env, command);
  }
  return { context, env, command };
}

/**
 * 启动一次 AI 解决冲突任务。
 * @param {object} params
 * @param {'claude-code'|'codex'|'dsh'} params.tool - 使用哪个 CLI
 * @param {string[]} params.conflictFiles - 需要解决的冲突文件（相对仓库根）
 * @param {string} params.branch - 目标分支名（用于提示文案）
 * @param {string} params.source - 'merge' | 'cherry-pick'
 * @param {string} params.cwd - 仓库根目录
 * @param {(payload: object) => void} params.onProgress - 进度回调
 * @param {string} [params.userPrompt] - 用户附加要求（为空则只用内置规则）
 * @param {string} [params.taskId] - 任务标识（并行分支时用分支名，用于取消与进度区分）
 * @returns {Promise<{success: boolean, summary?: string, error?: string, cancelled?: boolean}>}
 */
function runAiResolve({ tool, conflictFiles, branch, source, cwd, onProgress, userPrompt, taskId, promptOverride }, timeoutMs = DEFAULT_TIMEOUT_MS) {
  const def = TOOL_DEFS.find((item) => item.id === tool);
  if (!def) {
    return Promise.resolve({ success: false, error: `不支持的 AI 工具: ${tool}` });
  }

  // 没有传 taskId 时生成一个，保证 activeTasks 里始终有记录（兼容旧调用）
  const taskKey = taskId || `task-${Date.now()}-${crypto.randomUUID().slice(0, 8)}`;

  const { context, env, command } = prepareInvocation(def, cwd);
  const args = def.buildArgs(context);
  const prompt = typeof promptOverride === 'string' && promptOverride.trim()
    ? promptOverride
    : buildPrompt({ conflictFiles, branch, source, userPrompt });

  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(command, args, {
        cwd,
        shell: needsShell(command),
        windowsHide: true,
        ...(env ? { env } : {}),
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (error) {
      resolve({ success: false, error: `启动 ${def.label} 失败: ${error.message}` });
      return;
    }

    let stdout = '';
    let stderr = '';
    let settled = false;
    let cancelled = false;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      activeTasks.delete(taskKey);
      cleanupPatchFile(context.patchFile);
      resolve(result);
    };

    const timer = setTimeout(() => {
      cancelled = true;
      try { child.kill(); } catch { /* ignore */ }
      finish({ success: false, error: `执行超时（超过 ${Math.round(timeoutMs / 60000)} 分钟），已终止`, stdout, stderr });
    }, timeoutMs);

    activeTasks.set(taskKey, {
      tool,
      cancelled: false,
      cancel() {
        cancelled = true;
        try { child.kill(); } catch { /* ignore */ }
      },
    });

    // 把冲突文件与任务描述通过 stdin 交给 CLI（含换行，不需要额外转义）
    try {
      child.stdin.write(prompt);
      child.stdin.end();
    } catch (error) {
      finish({ success: false, error: `写入任务描述失败: ${error.message}` });
      return;
    }

    // 实时把 CLI 输出解析成可读活动推给界面：
    // stream-json / codex --json 都是「一行一个 JSON 事件」，需要按行切分后逐条翻译，
    // 直接推原始 JSON 用户看不懂，也没法感知 AI 正在做什么
    let lineBuffer = '';
    const handleLine = (rawLine) => {
      const line = rawLine.trim();
      if (!line) return;
      let event = null;
      try {
        event = JSON.parse(line);
      } catch {
        // 非结构化输出（第三方日志、警告等）原样展示，避免丢失线索
        onProgress?.({ type: 'activity', kind: 'raw', text: line.slice(0, 500) });
        return;
      }
      const described = describeEvent(event);
      if (!described) return;
      const activities = Array.isArray(described) ? described : [described];
      for (const activity of activities) {
        if (!activity || !activity.text) continue;
        onProgress?.({ type: 'activity', kind: activity.kind, text: activity.text });
      }
    };

    child.stdout.on('data', (chunk) => {
      const text = chunk.toString();
      stdout += text;
      lineBuffer += text;
      const lines = lineBuffer.split(/\r?\n/);
      lineBuffer = lines.pop() ?? '';
      for (const line of lines) handleLine(line);
    });
    child.stderr.on('data', (chunk) => {
      // stderr 只留作排错，不推给界面：其中多为 MCP 连接、模型提示等噪音
      stderr += chunk.toString();
    });

    child.on('error', (error) => {
      finish({ success: false, error: `无法启动 ${def.label}: ${error.message}（请确认已安装并登录）` });
    });

    child.on('close', (code) => {
      // 冲刷最后一段可能没有换行结尾的缓冲
      if (lineBuffer.trim()) handleLine(lineBuffer);
      if (cancelled) {
        finish({ success: false, cancelled: true, error: '已取消', stdout, stderr });
        return;
      }
      const parsed = def.parseOutput(stdout);
      if (code !== 0 && !parsed.ok) {
        const reason = stderr.trim().split(/\r?\n/).slice(-5).join('\n') || `退出码 ${code}`;
        finish({
          success: false,
          error: `${def.label} 执行失败：${reason}`,
          summary: parsed.summary,
          stdout,
          stderr,
        });
        return;
      }
      finish({
        success: parsed.ok,
        summary: parsed.summary,
        error: parsed.ok ? undefined : `${def.label} 未成功完成：${parsed.detail}`,
        cost: parsed.cost,
        durationMs: parsed.durationMs,
        stdout,
        stderr,
      });
    });
  });
}

/**
 * 连通性测试：真实发起一次最小对话，验证「装了」之外还能「用」。
 * 只有能拿到成功结果才算连通；登录失效、网络不通、余额不足都会走到失败分支。
 * @param {'claude-code'|'codex'} toolId
 * @param {string} cwd - 探测使用的工作目录（只读/无需文件，仅用于满足 CLI 对目录的要求）
 * @returns {Promise<{id: string, ok: boolean, message: string, durationMs: number, cost?: number}>}
 */
function testConnectivity(toolId, cwd) {
  const def = TOOL_DEFS.find((item) => item.id === toolId);
  if (!def) {
    return Promise.resolve({ id: toolId, ok: false, message: `不支持的 AI 工具: ${toolId}`, durationMs: 0 });
  }

  const started = Date.now();
  // 探测提示词固定且极短：不读取任何文件，只验证认证与网络链路
  const prompt = '只回复两个字：可用';

  return (async () => {
    const { context, env, command } = prepareInvocation(def, cwd);

    // 先确认命令本身可执行：未安装时 Windows shell 的中文报错是本地化编码（GBK），
    // 直接当连通性失败会把乱码抛给用户，这里先给出准确结论。
    // Desktop 内置版需要先透传 CLI 入口，再传 --version。
    const precheck = await runOnce(command, [...(context.prefixArgs || []), '--version'], {
      timeoutMs: 30000,
      env,
    });
    cleanupPatchFile(context.patchFile);
    context.patchFile = null;
    if (!precheck.ok) {
      return {
        id: toolId,
        ok: false,
        message: context.desktopHosted
          ? 'DSH Desktop 内置运行时无法启动，请确认 Desktop 应用安装完整'
          : `未找到可执行的 ${def.command} 命令，可能未安装或未加入 PATH`,
        durationMs: Date.now() - started,
      };
    }

    // 版本探测会消耗 patch 文件，重新生成一份给真正的探测调用使用
    if (def.id === 'dsh') {
      context.patchFile = ensureDshProviderPatch();
    }
    const args = def.buildProbeArgs(context);
    return new Promise((resolve) => {
      let child;
      try {
        child = spawn(command, args, {
          cwd,
          shell: needsShell(command),
          windowsHide: true,
          ...(env ? { env } : {}),
          stdio: ['pipe', 'pipe', 'pipe'],
        });
      } catch (error) {
        resolve({ id: toolId, ok: false, message: `启动失败: ${error.message}`, durationMs: Date.now() - started });
        return;
      }

      let stdout = '';
      let stderr = '';
      let settled = false;
      const finish = (result) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        cleanupPatchFile(context.patchFile);
        resolve({ ...result, durationMs: Number(result.durationMs ?? (Date.now() - started)) });
      };

      // 探测超时比正式任务短：只需一次极小的往返
      const timer = setTimeout(() => {
        try { child.kill(); } catch { /* ignore */ }
        finish({
          id: toolId,
          ok: false,
          message: '探测超时（90 秒内无响应），可能网络不可达或需要登录',
        });
      }, 90000);

      try {
        child.stdin.write(prompt);
        child.stdin.end();
      } catch (error) {
        finish({ id: toolId, ok: false, message: `写入探测内容失败: ${error.message}` });
        return;
      }

      child.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
      child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });

      child.on('error', (error) => {
        finish({ id: toolId, ok: false, message: `无法启动 ${def.label}: ${error.message}` });
      });

      child.on('close', (code) => {
        const parsed = def.parseOutput(stdout);
        if (parsed.ok) {
          finish({ id: toolId, ok: true, message: parsed.summary || '连接正常', cost: parsed.cost });
          return;
        }

        // 失败时 stderr 通常比结构化输出更能说明原因；但 Windows 下中文报错是 GBK，
        // 按 UTF-8 解码会出现替换字符，此时退回结构化结论，避免把乱码展示给用户
        const stderrTail = stderr.trim().split(/\r?\n/).filter(Boolean).slice(-3).join(' ');
        const garbled = stderrTail.includes('\uFFFD');
        finish({
          id: toolId,
          ok: false,
          message: (!garbled && stderrTail) || parsed.detail || `退出码 ${code}`,
        });
      });
    });
  })();
}

/**
 * 把 CLI 的一行结构化事件翻译成界面可读的「活动」。
 * 只保留用户能理解的信息（思考、工具调用、回答），过滤 thinking_tokens 这类计数噪音。
 * 各工具的 JSON 形态不同，这里按类型统一收口：
 * - Claude Code（stream-json）：system / assistant(message.content) / user(tool_result) / result
 * - Codex（exec --json）：item.* / msg.*
 * - DSH（headless --json）：thinking / text / tool_call / tool_result / status / final
 * @param {object} event - 已解析的 JSON 事件
 * @returns {{kind: string, text: string}|Array|null} 无展示价值时返回 null
 */
function describeEvent(event) {
  if (!event || typeof event !== 'object') return null;

  // ---- DSH headless 事件 ----
  if (event.type === 'thinking' && typeof event.text === 'string' && event.text.trim()) {
    return { kind: 'thinking', text: event.text.trim() };
  }
  if (event.type === 'text' && typeof event.text === 'string' && event.text.trim()) {
    // 与 Claude 的 assistant.text 同义：模型对用户的可见输出
    return { kind: 'text', text: event.text.trim() };
  }
  if (event.type === 'tool_call') {
    return { kind: 'tool', text: describeDshTool(event.tool, event.input) };
  }
  if (event.type === 'tool_result') {
    const raw = typeof event.result === 'string' ? event.result : '';
    // DSH 的 read 结果带 xml 包装，取 <content> 里的首个非空行更有信息量
    const contentMatch = raw.match(/<content>([\s\S]*?)<\/content>/);
    const body = (contentMatch ? contentMatch[1] : raw).trim();
    const firstLine = body.split(/\r?\n/).find((l) => l.trim()) || '';
    if (event.status === 'error') {
      return { kind: 'raw', text: `工具失败：${(firstLine || '未知错误').slice(0, 160)}` };
    }
    return firstLine ? { kind: 'result', text: `工具返回：${firstLine.slice(0, 160)}` } : null;
  }
  if (event.type === 'final') {
    // 最终答案由结果区展示，过程日志里不重复
    return null;
  }

  // 思考 token 计数是高频噪音（一次运行上百条），不展示
  if (event.type === 'system') {
    if (event.subtype === 'init') {
      const model = event.model ? `，模型 ${event.model}` : '';
      return { kind: 'system', text: `会话已启动${model}` };
    }
    return null;
  }

  // DSH 的阶段事件只保留「开始处理」一条，其余（step_start/step_end 等）会刷屏
  if (event.type === 'status') {
    return event.phase === 'turn_start'
      ? { kind: 'system', text: '开始处理冲突' }
      : null;
  }

  if (event.type === 'assistant') {
    const blocks = event.message?.content || [];
    const parts = [];
    for (const block of blocks) {
      if (block.type === 'thinking' && block.thinking) {
        parts.push({ kind: 'thinking', text: String(block.thinking).trim() });
      } else if (block.type === 'text' && block.text) {
        parts.push({ kind: 'text', text: String(block.text).trim() });
      } else if (block.type === 'tool_use') {
        parts.push({ kind: 'tool', text: describeToolUse(block.name, block.input) });
      }
    }
    return parts.length > 0 ? parts : null;
  }

  if (event.type === 'user') {
    const blocks = event.message?.content || [];
    const results = [];
    for (const block of blocks) {
      if (block.type !== 'tool_result') continue;
      const content = typeof block.content === 'string'
        ? block.content
        : Array.isArray(block.content)
          ? block.content.map((c) => c.text || '').join('\n')
          : '';
      const firstLine = String(content).trim().split(/\r?\n/).find((l) => l.trim()) || '';
      if (firstLine) {
        results.push({ kind: 'result', text: `工具返回：${firstLine.slice(0, 160)}` });
      }
    }
    return results.length > 0 ? results : null;
  }

  // codex exec --json 的事件流（item.* / msg.* 结构），字段随版本略有差异，这里做宽松识别
  const item = event.item || event.msg?.item;
  if (item && typeof item === 'object') {
    const type = item.type || event.msg?.type || '';
    const text = item.text || item.message || '';
    if (type === 'agent_message' || type === 'assistant_message') {
      return text ? { kind: 'text', text: String(text).trim() } : null;
    }
    if (type === 'reasoning' || type === 'thinking') {
      return text ? { kind: 'thinking', text: String(text).trim() } : null;
    }
    if (type === 'command_execution' || type === 'exec_command') {
      return { kind: 'tool', text: `执行命令 ${String(item.command || '').slice(0, 160)}` };
    }
    if (type === 'file_change' || type === 'apply_patch') {
      const files = Array.isArray(item.files) ? item.files.join(', ') : (item.path || '');
      return { kind: 'tool', text: `修改文件 ${String(files).slice(0, 160)}` };
    }
    if (type === 'error') {
      return { kind: 'raw', text: String(item.message || 'Codex 报错').slice(0, 300) };
    }
  }

  return null;
}

/** 把 DSH 的工具调用翻译成中文动作描述（工具名为小写，如 read/edit/bash） */
function describeDshTool(tool, input) {
  const detail = input && typeof input === 'object' ? input : {};
  const pick = (...keys) => {
    for (const key of keys) {
      if (typeof detail[key] === 'string' && detail[key].trim()) return detail[key].trim();
    }
    return '';
  };

  switch (String(tool || '').toLowerCase()) {
    case 'read':
      return `读取文件 ${pick('file_path', 'path')}`;
    case 'write':
      return `写入文件 ${pick('file_path', 'path')}`;
    case 'edit':
    case 'apply_patch':
      return `修改文件 ${pick('file_path', 'path')}`;
    case 'bash':
    case 'shell':
    case 'pwsh':
    case 'powershell':
    case 'terminal':
    case 'exec':
      return `执行命令 ${pick('command', 'script', 'cmd').slice(0, 160)}`;
    case 'grep':
      return `搜索内容 ${pick('pattern', 'query')}`;
    case 'glob':
      return `查找文件 ${pick('pattern')}`;
    default:
      return `调用工具 ${tool || '未知'}`;
  }
}

/** 把工具调用翻译成中文动作描述 */
function describeToolUse(name, input) {
  const detail = input && typeof input === 'object' ? input : {};
  const pick = (...keys) => {
    for (const key of keys) {
      if (typeof detail[key] === 'string' && detail[key].trim()) return detail[key].trim();
    }
    return '';
  };

  switch (name) {
    case 'Read':
      return `读取文件 ${pick('file_path', 'path')}`;
    case 'Write':
      return `写入文件 ${pick('file_path', 'path')}`;
    case 'Edit':
    case 'NotebookEdit':
      return `修改文件 ${pick('file_path', 'path', 'notebook_path')}`;
    case 'Bash':
    case 'PowerShell':
      return `执行命令 ${pick('command', 'script').slice(0, 160)}`;
    case 'Grep':
      return `搜索内容 ${pick('pattern')}`;
    case 'Glob':
      return `查找文件 ${pick('pattern')}`;
    default:
      return `调用工具 ${name || '未知'}`;
  }
}

/**
 * 把 AI 的总结按 `### <文件路径>` 切分成「每个冲突文件一段」，供界面折叠展示。
 * AI 不一定严格遵循格式，因此解析失败时退回整段展示，保证信息不丢。
 * @param {string} summary - CLI 返回的最终文本
 * @param {string[]} conflictFiles - 已知的冲突文件路径（相对仓库根）
 * @returns {Array<{path: string, detail: string}>}
 */
function splitSummaryByFile(summary, conflictFiles) {
  const text = String(summary || '').trim();
  if (!text) return [];

  const known = new Set(conflictFiles || []);
  const re = /^###\s+(.+?)\s*$/gm;
  const headings = [];
  let match;
  while ((match = re.exec(text)) !== null) {
    headings.push({ title: match[1].trim(), start: match.index, bodyStart: re.lastIndex });
  }

  // 没有三级标题，或标题与冲突文件完全对不上 → 整体作为一段
  const valid = headings.filter((h) => {
    const title = h.title.replace(/^`|`$/g, '').replace(/^\.\//, '');
    return known.has(title) || (conflictFiles || []).some((f) => f.endsWith(title) || title.endsWith(f));
  });
  if (valid.length === 0) {
    return [{ path: '', detail: text }];
  }

  return valid.map((h, index) => {
    const end = index + 1 < valid.length ? valid[index + 1].start : text.length;
    const title = h.title.replace(/^`|`$/g, '').replace(/^\.\//, '');
    const matchedFile = known.has(title)
      ? title
      : (conflictFiles || []).find((f) => f.endsWith(title) || title.endsWith(f)) || title;
    return {
      path: matchedFile,
      detail: text.slice(h.bodyStart, end).trim(),
    };
  });
}

/** 内容校验时允许读取的最大文件字节数：超过则跳过标记扫描，保留原有 add 行为 */
const CONFLICT_CONTENT_MAX_BYTES = 5 * 1024 * 1024;

/** 冲突标记行首：<<<<<<< / ======= / >>>>>>>（兼容 CRLF 与行尾空格） */
const CONFLICT_MARKER_RE = /^(?:<{7}|={7}|>{7})(?: |\r?$)/m;

/**
 * 校验冲突文件内容是否仍残留冲突标记。
 *
 * 背景：`git add` 之后 `git diff --diff-filter=U` 天然为空，无法再据此判断文件
 * 是否真的合并完成，必须在 add 之前直接读文件内容确认。
 *
 * @param {string} repoRoot - 仓库根目录（git 输出的是相对它的路径）
 * @param {string} file - 冲突文件相对路径（来自 git diff 输出）
 * @returns {{exists: boolean, hasMarkers: boolean, skipped: boolean, addAllowed: boolean, reason?: string}}
 *   exists=false 表示工作区文件不存在（删除冲突）；skipped=true 表示未做内容扫描；
 *   addAllowed=false 表示读不到内容，出于安全不应继续 add。
 */
function inspectConflictMarkers(repoRoot, file) {
  if (!repoRoot || typeof repoRoot !== 'string') {
    return { exists: true, hasMarkers: false, skipped: true, addAllowed: false, reason: '仓库路径未知，未暂存' };
  }

  let absPath;
  let stat;
  try {
    absPath = path.resolve(repoRoot, file);
    stat = fs.statSync(absPath);
  } catch (error) {
    if (error.code === 'ENOENT') {
      // 删除冲突：工作区文件已不存在，交给 git add 记录删除
      return { exists: false, hasMarkers: false, skipped: false, addAllowed: true };
    }
    return {
      exists: true,
      hasMarkers: false,
      skipped: true,
      addAllowed: false,
      reason: `内容读取失败，未暂存 (${error.message})`,
    };
  }

  if (!stat.isFile()) {
    // 子模块（gitlink）等非普通文件不做内容扫描
    return { exists: true, hasMarkers: false, skipped: true, addAllowed: true, reason: '非普通文件，跳过内容校验' };
  }
  if (stat.size > CONFLICT_CONTENT_MAX_BYTES) {
    return {
      exists: true,
      hasMarkers: false,
      skipped: true,
      addAllowed: true,
      reason: `文件超过 ${CONFLICT_CONTENT_MAX_BYTES / 1024 / 1024}MB，跳过内容校验`,
    };
  }

  let text;
  try {
    text = fs.readFileSync(absPath, 'utf8');
  } catch (error) {
    return {
      exists: true,
      hasMarkers: false,
      skipped: true,
      addAllowed: false,
      reason: `内容读取失败，未暂存 (${error.message})`,
    };
  }

  return { exists: true, hasMarkers: CONFLICT_MARKER_RE.test(text), skipped: false, addAllowed: true };
}

module.exports = function registerAiConflictHandlers(ipcMain, { getGit, getProjectPath, getGitAt, resolveWorktreeCwd, getWindow }) {
  // 并行遴选时 cwd 是某个临时工作区；串行/手动模式仍为主仓库
  const cwdOf = (cwd) => (resolveWorktreeCwd ? resolveWorktreeCwd(cwd) : (cwd || getProjectPath()));
  const gitAt = (cwd) => (cwd && getGitAt ? getGitAt(cwd) : getGit());
  // 返回内置规则文本，供设置页展示（用户可据此写自己的补充要求）
  ipcMain.handle('ai-get-prompt-template', async () => {
    return {
      success: true,
      builtin: BUILTIN_RULES,
    };
  });

  // 探测本机安装了哪些可用的 AI CLI
  ipcMain.handle('ai-detect-tools', async () => {
    const timestamp = formatTimestamp();
    try {
      const tools = await detectTools();
      const available = tools.filter((t) => t.available).map((t) => `${t.label}(${t.version})`);
      console.debug(`[${timestamp}] [ai-detect-tools] 可用工具: ${available.length ? available.join(', ') : '无'}`);
      return { success: true, tools };
    } catch (error) {
      console.error(`[${timestamp}] [ai-detect-tools] 探测失败: ${error.message}`);
      return { success: false, error: error.message, tools: [] };
    }
  });

  // 连通性测试：真实调用一次最小对话，确认已登录且网络可达
  ipcMain.handle('ai-test-connectivity', async (event, toolId) => {
    const timestamp = formatTimestamp();
    const def = TOOL_DEFS.find((item) => item.id === toolId);
    if (!def) {
      return { success: false, error: `不支持的 AI 工具: ${toolId}` };
    }
    if (activeTasks.size > 0) {
      return { success: false, error: '有 AI 任务正在执行，请稍后再测试' };
    }
    // 优先在已打开的项目里探测；没有打开项目时退回系统临时目录
    const cwd = getProjectPath() || os.tmpdir();
    console.debug(`[${timestamp}] [ai-test-connectivity] 开始探测 ${toolId}，cwd=${cwd}`);
    const result = await testConnectivity(toolId, cwd);
    console.debug(`[${timestamp}] [ai-test-connectivity] ${toolId} → ${result.ok ? '可用' : '不可用'}: ${result.message}`);
    return { success: true, result };
  });

  // 让 AI 解决指定工作区（主仓库或临时 worktree）的冲突；
  // 完成后自动把冲突文件标记为已解决（git add）。多分支并行时每个任务在各自的 worktree 里运行。
  ipcMain.handle('ai-resolve-conflicts', async (event, payload = {}) => {
    const timestamp = formatTimestamp();
    const { tool } = payload;

    if (!getGit() || !getProjectPath()) {
      return { success: false, error: '未打开项目' };
    }

    // cwd 是已登记的临时工作区；串行/手动模式不传，回退主仓库
    const cwd = cwdOf(payload.cwd);
    const git = gitAt(cwd);
    // 并行分支用分支名作为任务标识，进度事件与取消都按它区分
    const taskId = payload.taskId || `ai-${payload.branch || 'conflict'}-${Date.now()}`;

    // 冲突文件以 git 实际状态为准，不信任渲染进程传入的列表
    let conflictFiles = [];
    try {
      const output = await git.raw(['diff', '--name-only', '--diff-filter=U']);
      conflictFiles = String(output).split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    } catch (error) {
      return { success: false, error: `读取冲突文件失败: ${error.message}` };
    }
    if (conflictFiles.length === 0) {
      return { success: false, error: '当前没有未解决的冲突文件' };
    }

    // 进度推送优先用发起调用的渲染进程 sender，比按窗口查找更直接可靠；
    // 窗口级兜底用于 sender 已失效的极端情况
    let progressCount = 0;
    const startedAt = Date.now();
    const send = (data) => {
      progressCount += 1;
      // 前 3 条与每 10 条记录一次，确认推送是否实时（相对开始时间）
      if (progressCount <= 3 || progressCount % 10 === 0) {
        console.debug(`[${timestamp}] [ai-resolve-conflicts] 推送 #${progressCount} ${data.kind} (${taskId}) @+${Date.now() - startedAt}ms`);
      }
      try {
        const target = event?.sender;
        if (target && !target.isDestroyed()) {
          target.send('ai-resolve-progress', { ...data, taskId });
        } else {
          const win = getWindow?.();
          if (win && !win.isDestroyed()) {
            win.webContents.send('ai-resolve-progress', { ...data, taskId });
          } else {
            console.warn(`[${timestamp}] [ai-resolve-conflicts] 无可用的渲染进程，丢弃活动: ${data.kind}`);
          }
        }
      } catch (error) {
        console.error(`[${timestamp}] [ai-resolve-conflicts] 推送活动失败: ${error.message}`);
      }
    };

    console.debug(`[${timestamp}] [ai-resolve-conflicts] 工具=${tool}, 冲突文件 ${conflictFiles.length} 个, taskId=${taskId}, cwd=${cwd}`);

    const result = await runAiResolve({
      tool,
      conflictFiles,
      branch: payload.branch || '',
      source: payload.source || 'cherry-pick',
      cwd,
      taskId,
      onProgress: (data) => send(data),
      userPrompt: payload.userPrompt,
    });

    console.debug(`[${timestamp}] [ai-resolve-conflicts] 已推送 ${progressCount} 条活动事件 (${taskId})`);

    if (!result.success) {
      console.error(`[${timestamp}] [ai-resolve-conflicts] 失败: ${result.error}`);
      return { success: false, error: result.error, cancelled: result.cancelled, summary: result.summary, taskId };
    }

    // AI 只负责写文件；标记为已解决由本工具完成（用户已确认要自动 add）。
    // 关键：add 之前必须先校验文件内容——`git add` 之后 `git diff --diff-filter=U`
    // 天然为空，若只看 git 状态，带 <<<<<<< 的文件会被当成已解决提交并推送。
    let staged = 0;
    const stageErrors = [];
    const unresolvedByContent = [];

    // AI 可能已自行 add 过部分文件：先取一次最新 unmerged 集合，
    // 避免对已解决文件重复 add（也避免对已删除文件报 pathspec 错误）
    let unmergedBeforeAdd = new Set(conflictFiles);
    try {
      const output = await git.raw(['diff', '--name-only', '--diff-filter=U']);
      unmergedBeforeAdd = new Set(String(output).split(/\r?\n/).map((s) => s.trim()).filter(Boolean));
    } catch (error) {
      stageErrors.push(`读取冲突状态失败: ${error.message}`);
    }

    for (const file of conflictFiles) {
      // 先做内容校验：仍含冲突标记的文件绝不进入暂存区
      const inspection = inspectConflictMarkers(cwd, file);
      if (inspection.hasMarkers) {
        unresolvedByContent.push(file);
        stageErrors.push(`${file}: 仍检测到冲突标记，未暂存`);
        continue;
      }
      if (!unmergedBeforeAdd.has(file)) {
        // AI 已自行标记为已解决，内容校验也已通过，无需重复 add
        continue;
      }
      if (inspection.skipped) {
        stageErrors.push(`${file}: ${inspection.reason}`);
        // 读不到内容时无法确认是否还有标记，安全起见不 add
        if (!inspection.addAllowed) continue;
      }
      try {
        await git.raw(['add', '--', file]);
        staged += 1;
      } catch (error) {
        stageErrors.push(`${file}: ${error.message}`);
      }
    }

    // 复核：必须以内容校验结果为准，不能只依赖 git 状态
    // （add 成功后 diff --diff-filter=U 天然为空，remaining 会恒空）
    const remainingSet = new Set(unresolvedByContent);
    try {
      const output = await git.raw(['diff', '--name-only', '--diff-filter=U']);
      for (const file of String(output).split(/\r?\n/).map((s) => s.trim()).filter(Boolean)) {
        remainingSet.add(file);
      }
    } catch (error) {
      stageErrors.push(`复核冲突状态失败: ${error.message}`);
    }
    const remaining = Array.from(remainingSet);

    console.debug(`[${timestamp}] [ai-resolve-conflicts] 完成，已暂存 ${staged}/${conflictFiles.length}，剩余冲突 ${remaining.length}（其中内容残留 ${unresolvedByContent.length}） (${taskId})`);

    // 按文件拆分总结，界面据此逐个文件折叠展示
    const fileNotes = splitSummaryByFile(result.summary, conflictFiles);

    return {
      success: true,
      summary: result.summary,
      fileNotes,
      conflictFiles,
      taskId,
      cost: result.cost,
      durationMs: result.durationMs,
      staged,
      total: conflictFiles.length,
      remaining,
      unresolvedByContent,
      stageErrors,
    };
  });

  // 让 AI 修复前端向下合并兼容检查发现的问题（非 git 冲突，不需要冲突标记）。
  // 完成后不 git add / commit，由外层合并流程把改动并入 HEAD 并重新检查。
  ipcMain.handle('ai-fix-frontend-compat', async (event, payload = {}) => {
    const timestamp = formatTimestamp();
    if (!getGit() || !getProjectPath()) {
      return { success: false, error: '未打开项目' };
    }

    const cwd = cwdOf(payload.cwd);
    const git = gitAt(cwd);
    const findings = Array.isArray(payload.findings)
      ? payload.findings.filter((item) => item && typeof item === 'object' && item.severity === 'error')
      : [];
    if (findings.length === 0) {
      return { success: false, error: '没有需要修复的前端兼容问题' };
    }
    const files = Array.from(new Set(
      findings.map((item) => (typeof item.file === 'string' ? item.file : '')).filter(Boolean)
    ));
    const taskId = payload.taskId || `ai-fe-compat-${payload.branch || 'branch'}-${Date.now()}`;

    let targetManifestText = '';
    if (typeof payload.baseRef === 'string' && payload.baseRef.trim()) {
      try {
        targetManifestText = await git.raw(['show', `${payload.baseRef.trim()}:package.json`]);
      } catch {
        // 读取不到基线 manifest 时仍继续，仅缺少这部分上下文
      }
    }

    const prompt = buildFrontendCompatPrompt({
      findings,
      branch: payload.branch || '',
      profile: payload.profile || null,
      targetManifestText,
      userPrompt: payload.userPrompt,
    });
    const send = createAiProgressSender({
      event,
      getWindow,
      timestamp,
      taskId,
      logLabel: 'ai-fix-frontend-compat',
    });

    console.debug(`[${timestamp}] [ai-fix-frontend-compat] 工具=${payload.tool}, 问题 ${findings.length} 个, 涉及文件 ${files.length} 个, cwd=${cwd}`);
    const result = await runAiResolve({
      tool: payload.tool,
      conflictFiles: files,
      branch: payload.branch || '',
      source: 'frontend-compat',
      cwd,
      taskId,
      onProgress: send,
      userPrompt: payload.userPrompt,
      promptOverride: prompt,
    });

    if (!result.success) {
      console.error(`[${timestamp}] [ai-fix-frontend-compat] 失败: ${result.error}`);
      return {
        success: false,
        error: result.error,
        cancelled: result.cancelled,
        summary: result.summary,
        taskId,
      };
    }

    // 仅返回 AI 改动了哪些文件供界面/日志参考；不在这里提交
    let changedFiles = [];
    try {
      const statusOut = await git.raw(['status', '--porcelain']);
      changedFiles = String(statusOut || '')
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)
        .map((line) => line.replace(/^.{1,2}\s+/, '').replace(/^"|"$/g, ''));
    } catch {
      // 忽略
    }

    return {
      success: true,
      summary: result.summary,
      fileNotes: splitSummaryByFile(result.summary, files),
      changedFiles,
      taskId,
      cost: result.cost,
      durationMs: result.durationMs,
    };
  });

  // 取消正在执行的 AI 任务：传 taskId 取消单个，不传则取消全部（兼容旧界面）
  ipcMain.handle('ai-cancel-resolve', async (event, taskId) => {
    const timestamp = formatTimestamp();
    if (activeTasks.size === 0) return { success: false, error: '当前没有正在执行的任务' };

    let cancelled = 0;
    if (taskId) {
      const task = activeTasks.get(taskId);
      if (task) {
        task.cancel();
        cancelled = 1;
      }
    } else {
      for (const task of activeTasks.values()) {
        task.cancel();
        cancelled += 1;
      }
    }
    console.debug(`[${timestamp}] [ai-cancel-resolve] 取消 ${cancelled} 个任务${taskId ? ` (${taskId})` : ''}`);
    return { success: cancelled > 0, cancelled };
  });

  // 撤销 AI 对冲突文件的改动（恢复到冲突初始状态）
  ipcMain.handle('ai-revert-conflicts', async (event, files = [], cwd) => {
    const timestamp = formatTimestamp();
    if (!getGit() || !getProjectPath()) {
      return { success: false, error: '未打开项目' };
    }
    const list = Array.isArray(files) ? files.filter(Boolean) : [];
    if (list.length === 0) {
      return { success: false, error: '没有需要撤销的文件' };
    }
    try {
      // --merge 让 git 重新生成冲突标记，回到可再次处理的状态
      await gitAt(cwdOf(cwd)).raw(['checkout', '--merge', '--', ...list]);
      console.debug(`[${timestamp}] [ai-revert-conflicts] 已撤销 ${list.length} 个文件`);
      return { success: true };
    } catch (error) {
      console.error(`[${timestamp}] [ai-revert-conflicts] 撤销失败: ${error.message}`);
      return { success: false, error: error.message };
    }
  });
};
