/**
 * 前端代码 V5.5 → V5 合并检查规则。
 *
 * 规则来源：前端合并检查清单（V5.5 → V5 / sp5 旧栈）。
 * 判定依据不是分支名或产品版本号，而是目标分支 package.json 声明的实际版本：
 * 例如目标 React 17 才拦截 React 18/19 Hook，目标 react-router-dom 5 才拦截 v6/v7 API。
 */

const { isSourceFile, maskNonCode, lineNumberAt, lineTextAt, getPackageName, isBuiltinModule } = require('./imports');
const { collectDeclaredDependencies, flattenDependencies } = require('./profile');

const DEPENDENCY_SECTIONS = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'];

// 清单第二节：不得带入的框架/工具链升级（精确名）
const PROTECTED_PACKAGES = new Set([
  'react',
  'react-dom',
  'react-router',
  'react-router-dom',
  'react-redux',
  'redux',
  '@rematch/core',
  'antd',
  'typescript',
  '@reduxjs/toolkit',
]);
const PROTECTED_PREFIXES = ['@lui/', '@ekp-infra/', '@ekp-runtime/', '@lpack/', '@dnd-kit/'];

const LOCK_FILE_RULES = {
  'pnpm-lock.yaml': '不得把 V5.5 的 pnpm 锁文件带入目标 yarn 仓库',
  'pnpm-workspace.yaml': '目标为 yarn + @lpack 5.0，不支持 pnpm workspace 配置',
  '.npmrc': '不得带入 V5.5 的 .npmrc 变更（可能包含 pnpm 专属配置）',
  'yarn.lock': '不得照搬 V5.5 的 yarn.lock 变更，应保留目标锁文件并在目标依赖下处理',
};

const REACT_18_ONLY_SYMBOLS = ['useId', 'useSyncExternalStore', 'useTransition', 'useDeferredValue', 'startTransition', 'useInsertionEffect'];
const REACT_19_ONLY_SYMBOLS = ['use', 'useActionState', 'useOptimistic', 'useFormStatus', 'useEffectEvent'];
const REACT_19_TYPE_NAMESPACE_RE = /\bReact\.JSX\./g;

const ROUTER_V6_SYMBOLS = [
  'Routes', 'Navigate', 'Outlet', 'useNavigate', 'useSearchParams', 'useRoutes',
  'createBrowserRouter', 'createHashRouter', 'RouterProvider', 'useMatches',
  'useNavigation', 'useRouteError', 'useSubmit', 'useFetcher', 'useLoaderData', 'useActionData',
];
const ROUTER_V5_HINTS = {
  Routes: 'Switch',
  Navigate: 'Redirect',
  useNavigate: 'useHistory',
  useSearchParams: 'useLocation + query-string',
  useRoutes: 'react-router-config / 目标已有写法',
  createBrowserRouter: 'BrowserRouter/HashRouter + Route 配置',
  createHashRouter: 'HashRouter + Route 配置',
  RouterProvider: '目标 router 渲染方式',
  Outlet: '目标嵌套路由写法',
};

function createFinding(ruleId, category, severity, title, message, extra = {}) {
  return { ruleId, category, severity, title, message, ...extra };
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isProtectedPackage(name) {
  return PROTECTED_PACKAGES.has(name) || PROTECTED_PREFIXES.some((prefix) => name.startsWith(prefix));
}

/** 执行正则并收集匹配所在行号（会重置 lastIndex） */
function collectPatternLines(content, regex) {
  const lines = [];
  regex.lastIndex = 0;
  let match;
  while ((match = regex.exec(content)) !== null) {
    if (match[0].length === 0) {
      regex.lastIndex += 1;
      continue;
    }
    lines.push(lineNumberAt(content, match.index));
  }
  return lines;
}

function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function importSymbolsFor(imports, moduleName) {
  return (imports || []).filter((item) => item && item.specifier === moduleName);
}

// ---------------------------------------------------------------------------
// 1. package.json 依赖与包管理配置（清单「必查」+ 第 2 节）
// ---------------------------------------------------------------------------

function runPackageRules({ baseManifest, mergedManifest, profile }) {
  const findings = [];
  if (!isPlainObject(baseManifest) || !isPlainObject(mergedManifest)) return findings;

  const packageManager = profile?.packageManager || 'unknown';
  const baseScripts = isPlainObject(baseManifest.scripts) ? baseManifest.scripts : {};
  const mergedScripts = isPlainObject(mergedManifest.scripts) ? mergedManifest.scripts : {};

  // preinstall / 脚本中引入 pnpm 专属写法
  if (packageManager !== 'pnpm') {
    for (const [name, value] of Object.entries(mergedScripts)) {
      if (typeof value !== 'string' || value === baseScripts[name]) continue;
      if (/only-allow\s+pnpm|\bpnpm\s+(?:run|install|add|exec|dlx)\b/.test(value)) {
        findings.push(createFinding(
          'PACKAGE_PNPM_SCRIPT',
          'deps',
          'error',
          `脚本使用了 pnpm 专属写法：scripts.${name}`,
          `目标包管理器为 ${packageManager}，合并后脚本值为：${value.slice(0, 160)}`,
          {
            file: 'package.json',
            line: 1,
            snippet: `"${name}": "${value.slice(0, 200)}"`,
            suggestion: '保留目标 yarn 的脚本写法，移除 only-allow pnpm / pnpm run 等仅 pnpm 可用的配置',
          }
        ));
      }
    }
  }

  // packageManager 字段：不得带入 packageManager: pnpm
  const basePm = typeof baseManifest.packageManager === 'string' ? baseManifest.packageManager.trim() : '';
  const mergedPm = typeof mergedManifest.packageManager === 'string' ? mergedManifest.packageManager.trim() : '';
  if (mergedPm !== basePm && mergedPm) {
    if (packageManager !== 'pnpm' && /pnpm/i.test(mergedPm)) {
      findings.push(createFinding(
        'PACKAGE_PACKAGE_MANAGER_FIELD',
        'deps',
        'error',
        '合并后 package.json 写入了 packageManager: pnpm',
        `目标包管理器为 ${packageManager}，合并后 packageManager=${mergedPm}`,
        {
          file: 'package.json',
          line: 1,
          snippet: `"packageManager": "${mergedPm}"`,
          suggestion: '不要带入 V5.5 的 packageManager 字段',
        }
      ));
    } else {
      findings.push(createFinding(
        'PACKAGE_PACKAGE_MANAGER_CHANGED',
        'deps',
        'warn',
        'packageManager 字段发生变化',
        `目标基线为 ${basePm || '未设置'}，合并后为 ${mergedPm}`,
        { file: 'package.json', suggestion: '请确认该变更是否属于本次业务提交' }
      ));
    }
  }

  // workspace: 协议：目标 yarn + @lpack 5.0 不支持
  if (packageManager !== 'pnpm') {
    for (const section of DEPENDENCY_SECTIONS) {
      const baseObj = isPlainObject(baseManifest[section]) ? baseManifest[section] : {};
      const mergedObj = isPlainObject(mergedManifest[section]) ? mergedManifest[section] : {};
      for (const [name, value] of Object.entries(mergedObj)) {
        if (typeof value !== 'string' || value === baseObj[name]) continue;
        if (/workspace:/.test(value)) {
          findings.push(createFinding(
            'PACKAGE_WORKSPACE_PROTOCOL',
            'deps',
            'error',
            `依赖使用了 workspace: 协议：${name}`,
            `${section}.${name} = ${value}；目标为 ${packageManager} + @lpack 5.0，不支持 pnpm 的 workspace 协议`,
            {
              file: 'package.json',
              snippet: `"${name}": "${value}"`,
              suggestion: '去掉 workspace: 协议，使用目标仓库可解析的版本（保留目标版本）',
            }
          ));
        }
      }
    }
  }

  // pnpm 专属配置段落
  if (packageManager !== 'pnpm' && mergedManifest.pnpm !== undefined) {
    const basePnpm = JSON.stringify(baseManifest.pnpm);
    if (JSON.stringify(mergedManifest.pnpm) !== basePnpm) {
      findings.push(createFinding(
        'PACKAGE_PNPM_SECTION',
        'deps',
        'warn',
        'package.json 出现 pnpm 专属配置',
        '目标不使用 pnpm，合并后新增/改动了 package.json 的 pnpm 字段',
        { file: 'package.json', suggestion: '不要带入 pnpm 专属配置' }
      ));
    }
  }

  // 依赖版本：受保护包任何增删改 → error；其它依赖变更 → warn
  const baseDeps = flattenDependencies(baseManifest);
  const mergedDeps = flattenDependencies(mergedManifest);

  const reportChange = (name, baseInfo, mergedInfo) => {
    const protectedPkg = isProtectedPackage(name);
    const severity = protectedPkg ? 'error' : 'warn';
    if (baseInfo && mergedInfo) {
      if (baseInfo.raw === mergedInfo.raw) return;
      findings.push(createFinding(
        protectedPkg ? 'DEPENDENCY_PROTECTED_CHANGED' : 'DEPENDENCY_CHANGED',
        'deps',
        severity,
        `${protectedPkg ? '禁止带入依赖升级' : '依赖版本发生变化'}：${name}`,
        `目标基线为 ${baseInfo.raw}（${baseInfo.section}），合并后为 ${mergedInfo.raw}（${mergedInfo.section}）`,
        {
          file: 'package.json',
          line: 1,
          snippet: `"${name}": "${mergedInfo.raw}"`,
          suggestion: protectedPkg
            ? '保留目标 package.json 的版本，不要带入 V5.5 的框架/工具链升级'
            : '请确认目标仓库是否允许该依赖变更；新增裸依赖前先用目标 package.json / yarn why 核对',
        }
      ));
      return;
    }
    if (!baseInfo && mergedInfo) {
      findings.push(createFinding(
        protectedPkg ? 'DEPENDENCY_PROTECTED_ADDED' : 'DEPENDENCY_ADDED',
        'deps',
        severity,
        `${protectedPkg ? '禁止新增/升级依赖' : '新增了依赖'}：${name}`,
        `目标 package.json 基线未声明 ${name}，合并后新增为 ${mergedInfo.raw}（${mergedInfo.section}）`,
        {
          file: 'package.json',
          line: 1,
          snippet: `"${name}": "${mergedInfo.raw}"`,
          suggestion: protectedPkg
            ? '目标旧栈没有该框架/工具包（或版本不同），不要带入'
            : '先确认目标是否已有该依赖（package.json / yarn why），不擅自加依赖',
        }
      ));
      return;
    }
    if (baseInfo && !mergedInfo) {
      findings.push(createFinding(
        protectedPkg ? 'DEPENDENCY_PROTECTED_REMOVED' : 'DEPENDENCY_REMOVED',
        'deps',
        severity,
        `${protectedPkg ? '禁止移除依赖' : '依赖被移除'}：${name}`,
        `目标基线声明为 ${baseInfo.raw}（${baseInfo.section}），合并后 package.json 中已不存在`,
        {
          file: 'package.json',
          line: 1,
          suggestion: protectedPkg ? '保留目标版本的依赖声明，不要被 V5.5 的 package.json 变更移除' : '请确认是否误删了目标依赖',
        }
      ));
    }
  };

  for (const [name, baseInfo] of baseDeps.entries()) {
    reportChange(name, baseInfo, mergedDeps.get(name) || null);
  }
  for (const [name, mergedInfo] of mergedDeps.entries()) {
    if (!baseDeps.has(name)) reportChange(name, null, mergedInfo);
  }

  return findings;
}

// ---------------------------------------------------------------------------
// 2. 文件范围 / 包管理相关文件 / 调试代码（清单第 1 节 + 必查第 3 条）
// ---------------------------------------------------------------------------

function isLpackConfigFile(filePath) {
  return /(?:^|\/)lpack\.config[^/]*\.[cm]?[jt]s$/i.test(filePath);
}

function runLockFileRules(file) {
  const findings = [];
  const baseName = file.split('/').pop();
  if (LOCK_FILE_RULES[baseName]) {
    findings.push(createFinding(
      'FILE_LOCK_OR_PM_CONFIG',
      'scope',
      'error',
      `不得照搬的包管理文件：${baseName}`,
      LOCK_FILE_RULES[baseName],
      {
        file,
        line: 1,
        suggestion: baseName === '.npmrc'
          ? '从本次合并中剔除该文件；如确实需要目标已有配置，手工核对内容'
          : '从本次提交中剔除该文件，保留目标分支原有文件',
      }
    ));
  }
  return findings;
}

async function runFileRules({ changedFiles, changedContents, readBaseFile, profile }) {
  const findings = [];
  const files = Array.isArray(changedFiles) ? changedFiles : [];
  const contents = changedContents || {};
  const packageManager = profile?.packageManager || 'unknown';

  for (const rawPath of files) {
    const file = String(rawPath || '').replace(/\\/g, '/');
    if (!file) continue;
    const baseName = file.split('/').pop();
    const content = typeof contents[file] === 'string' ? contents[file] : null;

    findings.push(...runLockFileRules(file));

    // 升级文档/扫描日志
    if (/(?:^|\/)migration\//i.test(file)) {
      findings.push(createFinding(
        'FILE_MIGRATION_DOC',
        'scope',
        'warn',
        `疑似带入升级文档/扫描日志：${file}`,
        'migration/** 通常是 V5.5 迁移文档或扫描日志，不应进入业务提交',
        { file, suggestion: '确认并剔除 migration 目录下的变更' }
      ));
    }

    // tsconfig / jsconfig 升级
    if (/(?:^|\/)(?:tsconfig|jsconfig)[^/]*\.json$/i.test(file)) {
      findings.push(createFinding(
        'FILE_TSCONFIG_CHANGED',
        'scope',
        'warn',
        `配置文件发生变更：${file}`,
        '清单要求识别并剔除 tsconfig/json 升级配置；请确认没有把 V5.5 的类型/路径/目标配置带过来',
        { file, suggestion: '保留目标分支的 tsconfig 配置，仅保留本次业务必需的改动' }
      ));
    }

    // lpack.config*：5.5 的 pm: 'pnpm' / ignoreDependenciesCheck 等新配置
    if (isLpackConfigFile(file)) {
      const baseText = typeof readBaseFile === 'function' ? await readBaseFile(file) : null;
      let flagged = false;
      if (content) {
        const checks = [
          [/\bpm\s*:\s*['"]pnpm['"]/, 'pm: pnpm', 'lpack 配置使用 pnpm 作为包管理器，目标为 yarn + @lpack 5.0 不支持'],
          [/ignoreDependenciesCheck/, 'ignoreDependenciesCheck', 'lpack 5.5 的 ignoreDependenciesCheck 配置在目标 @lpack 5.0 不可用'],
        ];
        for (const [re, label, message] of checks) {
          if (re.test(content) && !(typeof baseText === 'string' && re.test(baseText))) {
            flagged = true;
            findings.push(createFinding(
              'LPACK_CONFIG_PNPM_FIELD',
              'scope',
              'error',
              `lpack 配置带入了 V5.5 专属配置：${label}`,
              `${file}：${message}`,
              {
                file,
                line: 1,
                snippet: label,
                suggestion: '保留目标分支的 lpack.config，不要带入 5.5 的构建配置升级',
              }
            ));
          }
        }
      }
      if (!flagged) {
        findings.push(createFinding(
          'FILE_LPACK_CONFIG_CHANGED',
          'scope',
          'warn',
          `构建配置发生变更：${file}`,
          '清单要求识别并剔除 lpack.config 升级配置，请确认没有带入 V5.5 的新配置',
          { file, suggestion: '优先保留目标 yaml/webpack + @lpack 5.0 的构建配置' }
        ));
      }
    }

    // 子包 package.json（根 package.json 由 runPackageRules 专门比较）
    if (baseName === 'package.json' && file !== 'package.json') {
      const baseText = typeof readBaseFile === 'function' ? await readBaseFile(file) : null;
      const pnpmMarkRe = /only-allow\s+pnpm|\bpnpm\s+(?:run|install|add|exec|dlx)\b|"packageManager"\s*:\s*"pnpm@|workspace:/;
      if (packageManager !== 'pnpm' && content && pnpmMarkRe.test(content) && !(typeof baseText === 'string' && pnpmMarkRe.test(baseText))) {
        findings.push(createFinding(
          'SUBPACKAGE_PNPM_CONFIG',
          'scope',
          'error',
          `子包 package.json 带入了 pnpm/workspace 配置：${file}`,
          '目标仓库使用 yarn + @lpack 5.0，子包中的 pnpm 专属脚本或 workspace: 协议不可用',
          { file, suggestion: '按目标包管理方式改写该子包的 scripts / dependencies' }
        ));
      } else {
        findings.push(createFinding(
          'SUBPACKAGE_JSON_CHANGED',
          'scope',
          'warn',
          `子包 package.json 发生变更：${file}`,
          '请核对子包依赖/脚本没有带入 V5.5 的依赖升级或 pnpm 配置',
          { file, suggestion: '确认只保留业务相关改动' }
        ));
      }
    }

    // 调试代码
    if (content && isSourceFile(file)) {
      const masked = maskNonCode(content);
      const debuggerLines = collectPatternLines(masked, /\bdebugger\b/g);
      if (debuggerLines.length > 0) {
        findings.push(createFinding(
          'DEBUG_DEBUGGER',
          'debug',
          'warn',
          `检测到调试语句 debugger（${debuggerLines.length} 处）`,
          `首个位置在第 ${debuggerLines[0]} 行，提交前请清理`,
          {
            file,
            line: debuggerLines[0],
            snippet: lineTextAt(content, debuggerLines[0]),
            suggestion: '删除 debugger 调试语句后再合并',
          }
        ));
      }
      const logLines = collectPatternLines(masked, /\bconsole\.log\s*\(/g);
      if (logLines.length > 0) {
        findings.push(createFinding(
          'DEBUG_CONSOLE_LOG',
          'debug',
          'warn',
          `检测到 console.log（${logLines.length} 处）`,
          `首个位置在第 ${logLines[0]} 行，请确认是否属于业务提交，提交前建议清理调试日志`,
          {
            file,
            line: logLines[0],
            snippet: lineTextAt(content, logLines[0]),
            suggestion: '删除或替换为正式日志后合并',
          }
        ));
      }
    }
  }

  return findings;
}

// ---------------------------------------------------------------------------
// 3. 裸导入扫查（清单必查第 1 条：导入了目标未声明的包）
// ---------------------------------------------------------------------------

function missingDependencySuggestion(pkg, specifier) {
  if (pkg.startsWith('@dnd-kit/')) {
    return '目标未安装 @dnd-kit（且它面向 React 18/19），回移到目标已有的 react-sortable-hoc 写法';
  }
  if (pkg === '@reduxjs/toolkit') {
    return '目标状态管理为 @rematch/core 时改写为 dispatch.model.action，或先评估是否引入 RTK';
  }
  if (['@ekp-infra/requirejs', '@ekp-infra/async-component', '@ekp-infra/types'].includes(pkg)) {
    return '该平台包在目标 5.0 不存在，不得直接 import，改用目标已有实现';
  }
  if (pkg.startsWith('@lui/')) {
    return `核对目标 package.json 是否声明了该 @lui 子包（例如目标只声明了 @lui/core，没有 @lui/pro）；导入 ${specifier} 前需目标已安装`;
  }
  if (pkg === 'react-dom' && specifier.startsWith('react-dom/client')) {
    return '目标 React 17 没有 react-dom/client，改用 ReactDOM.render / unmountComponentAtNode';
  }
  return `目标分支 package.json 未声明 ${pkg}；先核对目标是否已有该依赖（package.json / yarn why），不要擅自新增依赖`;
}

function runImportRules({ importsByFile, changedContents, baseManifest, profile, aliasPrefixes = [], availablePackages = null }) {
  const findings = [];
  // availablePackages 由 runner 提供：目标 package.json 直接依赖 + 目标锁文件已安装的包
  // + elements.type.json 中声明的旧栈全局组件；未提供时退回只看 baseManifest。
  const declared = availablePackages instanceof Set
    ? availablePackages
    : collectDeclaredDependencies(baseManifest);

  for (const [file, imports] of Object.entries(importsByFile || {})) {
    const seen = new Set();
    for (const item of imports || []) {
      if (!item || !item.specifier) continue;
      const spec = item.specifier;
      const pkg = getPackageName(spec, aliasPrefixes);
      if (!pkg || isBuiltinModule(spec)) continue;
      if (declared.has(pkg)) continue;
      if (seen.has(pkg)) continue;
      seen.add(pkg);
      findings.push(createFinding(
        'IMPORT_MISSING_DEPENDENCY',
        'imports',
        'error',
        `导入了目标未声明的包：${pkg}`,
        `文件导入了 ${spec}，但目标分支 package.json 未声明 ${pkg}（目标包管理器：${profile?.packageManager || 'unknown'}）`,
        {
          file,
          line: item.line || 1,
          snippet: lineTextAt(changedContents?.[file] || '', item.line || 1),
          suggestion: missingDependencySuggestion(pkg, spec),
        }
      ));
    }
  }
  return findings;
}

// ---------------------------------------------------------------------------
// 4. 框架 API 兼容矩阵（清单必查第 2 条 + 第 3 节，按目标 package.json 版本触发）
// ---------------------------------------------------------------------------

function addNamedImportFindings({
  findings, file, imports, content, moduleName, symbolSet, severity, ruleId, title, buildMessage, suggestion,
}) {
  for (const item of imports || []) {
    if (!item || item.specifier !== moduleName) continue;
    const bad = (item.symbols || []).filter((symbol) => symbolSet.has(symbol));
    if (bad.length === 0) continue;
    findings.push(createFinding(
      ruleId,
      'api',
      severity,
      `${title}：${bad.join('、')}`,
      buildMessage(bad),
      {
        file,
        line: item.line || 1,
        snippet: lineTextAt(content, item.line || 1),
        suggestion,
      }
    ));
  }
}

function runApiRules({ importsByFile, changedContents, profile }) {
  const findings = [];
  const versions = profile?.versions || {};
  const react = versions.react;
  const reactDom = versions.reactDom;
  const router = versions.reactRouterDom;
  const common = versions.common;
  const antd = versions.antd;

  for (const [file, imports] of Object.entries(importsByFile || {})) {
    const content = changedContents?.[file];
    if (typeof content !== 'string') continue;
    const masked = maskNonCode(content);

    // ---------- React 17 / 16.8（其余目标若版本低于 18 同理） ----------
    if (react && react.major < 18) {
      const set18 = new Set(REACT_18_ONLY_SYMBOLS);
      addNamedImportFindings({
        findings, file, imports, content,
        moduleName: 'react',
        symbolSet: set18,
        severity: 'error',
        ruleId: 'REACT_18_API',
        title: `目标 React ${react.raw} 不存在的导出`,
        buildMessage: (bad) => `从 react 导入了 ${bad.join('、')}，这些在目标 React ${react.raw} 中不可用`,
        suggestion: '按目标 React 17 的可用 Hook/实现改写（useId/useSyncExternalStore/useTransition/useDeferredValue/startTransition 等不可直接使用）',
      });
      const memberRe = new RegExp(`\\bReact\\.(${REACT_18_ONLY_SYMBOLS.join('|')})\\b`, 'g');
      const memberHits = [];
      let memberMatch;
      while ((memberMatch = memberRe.exec(masked)) !== null) {
        memberHits.push({ line: lineNumberAt(masked, memberMatch.index), name: memberMatch[1] });
      }
      if (memberHits.length > 0) {
        const names = Array.from(new Set(memberHits.map((hit) => hit.name)));
        const firstLine = memberHits[0].line;
        findings.push(createFinding(
          'REACT_18_MEMBER_API',
          'api',
          'error',
          `目标 React ${react.raw} 不存在该 React.* API：${names.join('、')}`,
          `检测到 React.${names.join(' / React.')}（首个位置第 ${firstLine} 行），目标 React ${react.raw} 不可用`,
          { file, line: firstLine, snippet: lineTextAt(content, firstLine), suggestion: '按目标 React 17 改写为可用 Hook/实现' }
        ));
      }
    }

    // react-dom/client 与 createRoot/hydrateRoot（React 18+）
    if ((reactDom || react) && (reactDom || react).major < 18) {
      const domInfo = reactDom || react;
      addNamedImportFindings({
        findings, file, imports, content,
        moduleName: 'react-dom',
        symbolSet: new Set(['createRoot', 'hydrateRoot']),
        severity: 'error',
        ruleId: 'REACT_DOM_18_API',
        title: `目标 react-dom ${domInfo.raw} 不存在的导出`,
        buildMessage: (bad) => `从 react-dom 导入了 ${bad.join('、')}，目标 react-dom ${domInfo.raw} 不可用`,
        suggestion: '改回 ReactDOM.render / ReactDOM.unmountComponentAtNode（React 17 及以下）',
      });
      for (const item of imports || []) {
        if (!item || !item.specifier) continue;
        if (item.specifier === 'react-dom/client' || item.specifier.startsWith('react-dom/client/')) {
          findings.push(createFinding(
            'REACT_DOM_CLIENT_SUBPATH',
            'api',
            'error',
            `目标 React ${domInfo.raw} 不存在 react-dom/client`,
            `导入了 ${item.specifier}，目标旧版本没有该入口，也就没有 createRoot/hydrateRoot`,
            {
              file,
              line: item.line || 1,
              snippet: lineTextAt(content, item.line || 1),
              suggestion: '改回 ReactDOM.render / ReactDOM.unmountComponentAtNode（React 17 及以下）',
            }
          ));
        }
      }
      const domLines = collectPatternLines(masked, /\b(?:ReactDOM|ReactDOMClient)\.(?:createRoot|hydrateRoot)\b/g);
      if (domLines.length > 0) {
        findings.push(createFinding(
          'REACT_DOM_CREATE_ROOT',
          'api',
          'error',
          `目标 React ${domInfo.raw} 不存在 createRoot/hydrateRoot`,
          `检测到 ReactDOM.createRoot / hydrateRoot 调用（首个位置第 ${domLines[0]} 行）`,
          {
            file,
            line: domLines[0],
            snippet: lineTextAt(content, domLines[0]),
            suggestion: '改回 ReactDOM.render / unmountComponentAtNode（React 17 及以下）',
          }
        ));
      }
    }

    // ---------- React 19 专属 Hook / 类型命名空间 ----------
    if (react && react.major < 19) {
      const set19 = new Set(REACT_19_ONLY_SYMBOLS);
      addNamedImportFindings({
        findings, file, imports, content,
        moduleName: 'react',
        symbolSet: set19,
        severity: 'error',
        ruleId: 'REACT_19_API',
        title: `目标 React ${react.raw} 不存在的导出`,
        buildMessage: (bad) => `从 react 导入了 ${bad.join('、')}，这些在目标 React ${react.raw} 中不可用`,
        suggestion: '按目标 React 版本改写，不要直接使用 React 19 新 Hook',
      });
      const memberRe = new RegExp(`\\bReact\\.(?:${REACT_19_ONLY_SYMBOLS.map(escapeRegExp).join('|')})\\b`, 'g');
      const lines = collectPatternLines(masked, memberRe);
      if (lines.length > 0) {
        findings.push(createFinding(
          'REACT_19_MEMBER_API',
          'api',
          'error',
          `目标 React ${react.raw} 不存在该 React.* API`,
          `检测到 React 19 专属 API（首个位置第 ${lines[0]} 行），目标 React ${react.raw} 不可用`,
          { file, line: lines[0], snippet: lineTextAt(content, lines[0]), suggestion: '按目标 React 版本改写' }
        ));
      }
      const jsxTypeLines = collectPatternLines(masked, REACT_19_TYPE_NAMESPACE_RE);
      if (jsxTypeLines.length > 0) {
        findings.push(createFinding(
          'REACT_19_JSX_TYPE',
          'api',
          'warn',
          `检测到 React.JSX.* 类型引用（目标 React ${react.raw}）`,
          `React.JSX 命名空间在旧版 React 类型中不存在（首个位置第 ${jsxTypeLines[0]} 行）；若目标构建不做类型检查可能不立即报错，但类型检查会失败`,
          {
            file,
            line: jsxTypeLines[0],
            snippet: lineTextAt(content, jsxTypeLines[0]),
            suggestion: '改用 JSX.Element / React.ReactElement 等目标可用的类型',
          }
        ));
      }
    }

    // ---------- react-router-dom v5 / v4 ----------
    if (router && router.major < 6) {
      const v6Set = new Set(ROUTER_V6_SYMBOLS);
      addNamedImportFindings({
        findings, file, imports, content,
        moduleName: 'react-router-dom',
        symbolSet: v6Set,
        severity: 'error',
        ruleId: 'ROUTER_V6_API',
        title: `目标 react-router-dom ${router.raw} 不存在的导出`,
        buildMessage: (bad) => `从 react-router-dom 导入了 ${bad.join('、')}，目标 ${router.raw} 为 v5/v4 API，不存在这些 v6/v7 导出`,
        suggestion: (() => {
          const hints = ROUTER_V6_SYMBOLS.filter((s) => ROUTER_V5_HINTS[s]).slice(0, 5).map((s) => `${s}→${ROUTER_V5_HINTS[s]}`).join('，');
          return `按目标旧版 API 改写：${hints}；@ekp-infra/common 的 5.5 兼容层也不可用`;
        })(),
      });

      // matchPath：v5 第一参数是 location.pathname 字符串，v6+ 是 { path, ... } 对象
      const matchLines = collectPatternLines(masked, /\bmatchPath\s*\(\s*\{/g);
      if (matchLines.length > 0) {
        findings.push(createFinding(
          'ROUTER_MATCHPATH_SIGNATURE',
          'api',
          'error',
          'matchPath 使用了 v6/v7 的对象参数形态',
          `目标 react-router-dom ${router.raw} 的 matchPath 第一参数是 location.pathname 字符串，与 v6/v7 的 ({ path, ... }, location) 不同，容易静默错判（第 ${matchLines[0]} 行）`,
          {
            file,
            line: matchLines[0],
            snippet: lineTextAt(content, matchLines[0]),
            suggestion: '改为目标版本的 matchPath(location.pathname, { path, ... }) 并核对参数顺序',
          }
        ));
      }
    }

    // @ekp-infra/common 5.5 才有的路由兼容层
    if (common && (common.major < 5 || (common.major === 5 && common.minor < 5))) {
      const compatSet = new Set(['useHistory', 'useRouterProps']);
      addNamedImportFindings({
        findings, file, imports, content,
        moduleName: '@ekp-infra/common',
        symbolSet: compatSet,
        severity: 'error',
        ruleId: 'EKP_ROUTER_COMPAT_EXPORT',
        title: `目标 @ekp-infra/common ${common.raw} 不存在该导出`,
        buildMessage: (bad) => `目标 @ekp-infra/common ${common.raw} 没有 5.5 兼容层的 ${bad.join('、')}`,
        suggestion: '改用 react-router-dom v5 的 useHistory/useLocation 或目标已有的 Router.routerHoc',
      });
      const compatLines = collectPatternLines(masked, /\bRouter\.useRouterProps\b/g);
      if (compatLines.length > 0) {
        findings.push(createFinding(
          'EKP_ROUTER_PROPS_MEMBER',
          'api',
          'error',
          `目标 @ekp-infra/common ${common.raw} 不存在 Router.useRouterProps`,
          `检测到 Router.useRouterProps（第 ${compatLines[0]} 行），目标 5.0 没有该兼容层`,
          {
            file,
            line: compatLines[0],
            snippet: lineTextAt(content, compatLines[0]),
            suggestion: '改用 react-router-dom v5 或目标 Router.routerHoc',
          }
        ));
      }
    }

    // @src/utils/router-v7 类 v7 适配工具（目标 v5 仓库不存在）
    if (!router || router.major < 6) {
      for (const item of imports || []) {
        if (!item || !item.specifier) continue;
        if (/(?:^|\/)router-v7(?:\/|$)/i.test(item.specifier)) {
          findings.push(createFinding(
            'ROUTER_V7_UTIL_IMPORT',
            'api',
            'error',
            `目标不存在 router-v7 适配模块：${item.specifier}`,
            `导入了仅 V5.5 才有的 v7 适配工具 ${item.specifier}，目标 react-router-dom 是旧版本`,
            {
              file,
              line: item.line || 1,
              snippet: lineTextAt(content, item.line || 1),
              suggestion: '改用 react-router-dom v5 或目标已有的 Router.routerHoc',
            }
          ));
        }
      }
    }

    // ---------- 状态管理：目标为 Rematch，无 RTK ----------
    if (versions.rematch && !versions.toolkit) {
      const hitSymbols = new Set();
      const hitRe = /\b(createSlice|configureStore|createAsyncThunk|useAppDispatch)\s*\(/g;
      hitRe.lastIndex = 0;
      let hit;
      while ((hit = hitRe.exec(masked)) !== null) {
        hitSymbols.add(hit[1]);
      }
      if (hitSymbols.size > 0) {
        const list = Array.from(hitSymbols);
        const line = lineNumberAt(masked, masked.search(new RegExp(`\\b(?:${list.map(escapeRegExp).join('|')})\\s*\\(`)));
        findings.push(createFinding(
          'STATE_REMATCH_RTK_USAGE',
          'api',
          'error',
          `状态管理使用了目标不存在的 RTK API：${list.join('、')}`,
          `目标仓库状态管理为 @rematch/core，未声明 @reduxjs/toolkit；检测到 ${list.join('、')}`,
          {
            file,
            line: line > 0 ? line : 1,
            snippet: lineTextAt(content, line > 0 ? line : 1),
            suggestion: '改写为 Rematch 的 dispatch.model.action，或先评估是否允许引入 RTK',
          }
        ));
      }
    }

    // ---------- antd v3/v4 旧目标与 v6 新 API 差异（模式规则，标为警告） ----------
    if (antd && antd.major < 5) {
      if (antd.major < 4) {
        const formLines = collectPatternLines(masked, /\bForm\.useForm\s*\(/g);
        if (formLines.length > 0) {
          findings.push(createFinding(
            'ANTD_FORM_USE_FORM',
            'api',
            'warn',
            `目标 antd ${antd.raw} 不支持 Form.useForm`,
            `检测到 Form.useForm（第 ${formLines[0]} 行），antd 3 没有该 API`,
            {
              file,
              line: formLines[0],
              snippet: lineTextAt(content, formLines[0]),
              suggestion: '目标 antd 3 使用 Form.create / getFieldDecorator，或改用目标已有的 @lui 写法',
            }
          ));
        }
      }
      const propHits = [];
      let firstPropLine = null;
      const tagRe = /<(Modal|Drawer|Tooltip|Popover|Popconfirm|Dropdown|Menu|Tabs)\b[^>]*?\b(open|items)\s*=/g;
      let tagMatch;
      while ((tagMatch = tagRe.exec(masked)) !== null) {
        if (firstPropLine == null) firstPropLine = lineNumberAt(masked, tagMatch.index);
        propHits.push(`${tagMatch[1]}.${tagMatch[2]}`);
      }
      const menuItemsLines = collectPatternLines(masked, /\bmenu\s*=\s*\{\{\s*items\s*[:},]/g);
      if (propHits.length > 0 || menuItemsLines.length > 0) {
        const line = firstPropLine || menuItemsLines[0] || 1;
        findings.push(createFinding(
          'ANTD_NEW_PROP_API',
          'api',
          'warn',
          `检测到 antd 新版本 API（目标 antd ${antd.raw}）`,
          `找到 ${Array.from(new Set(propHits)).join('、')}${propHits.length ? '；' : ''}${menuItemsLines.length ? 'menu={{ items }}' : ''}。目标 antd 3/4 预期为 visible / overlay / Tabs.TabPane 等旧写法，open/items 可能被静默忽略`,
          {
            file,
            line: line || 1,
            snippet: lineTextAt(content, line || 1),
            suggestion: '按目标 antd 版本改写（v6 的 open/items/Form.useForm 等不要直接带入旧版本）',
          }
        ));
      }
    }
  }

  return findings;
}

module.exports = {
  PROTECTED_PACKAGES,
  PROTECTED_PREFIXES,
  createFinding,
  isProtectedPackage,
  runPackageRules,
  runFileRules,
  runImportRules,
  runApiRules,
  isLpackConfigFile,
};
