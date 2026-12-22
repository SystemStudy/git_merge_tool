/**
 * 前端目标基线档案。
 *
 * 清单里的规则不是按「V5.5 / V5」写死的：V5 各仓库的 React、Router、antd、
 * TypeScript、包管理器版本并不一致（V5.5 也有仍是 React 17 的仓库）。
 * 这里从目标分支的 package.json（合并前）和锁文件推导出实际能力，
 * 后续规则只按这些版本条件触发。
 */

const DEPENDENCY_SECTIONS = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'];

// 判断根目录 package.json 是否属于前端项目（识别不了就跳过，避免误拦纯 Java 仓库）
const FRONTEND_PACKAGE_HINTS = [
  'react',
  'react-dom',
  'react-router',
  'react-router-dom',
  'antd',
  '@lui/core',
  'vue',
];
const FRONTEND_PACKAGE_PREFIXES = ['@lui/', '@ekp-infra/', '@ekp-runtime/', '@lpack/'];

/** 从版本字符串（^17.0.2 / ~4.19.0 / >=8.12.0 / 3.16.x / 5.2.0-rc.11）取主版本信息 */
function parseVersion(raw) {
  if (typeof raw !== 'string') return null;
  const matched = raw.match(/(\d+)(?:\.(\d+|x|X|\*))?(?:\.(\d+|x|X|\*))?/);
  if (!matched) return null;
  return {
    raw,
    major: Number(matched[1]),
    minor: matched[2] && /\d/.test(matched[2]) ? Number(matched[2]) : 0,
    patch: matched[3] && /\d/.test(matched[3]) ? Number(matched[3]) : 0,
  };
}

/** 取包在 package.json 中声明的版本串：dependencies → devDependencies → peer → optional */
function getDeclaredVersion(manifest, packageName) {
  if (!manifest || typeof manifest !== 'object') return null;
  for (const section of DEPENDENCY_SECTIONS) {
    const value = manifest[section];
    if (value && typeof value === 'object' && typeof value[packageName] === 'string') {
      return value[packageName];
    }
  }
  return null;
}

/** 目标 package.json 已声明的全部包名（含 dev/peer/optional） */
function collectDeclaredDependencies(manifest) {
  const names = new Set();
  if (!manifest || typeof manifest !== 'object') return names;
  for (const section of DEPENDENCY_SECTIONS) {
    const value = manifest[section];
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
    Object.keys(value).forEach((name) => names.add(name));
  }
  return names;
}

/** 按四个依赖字段合并成 name -> { section, raw }（用于比较目标与合并后的 package.json） */
function flattenDependencies(manifest) {
  const map = new Map();
  if (!manifest || typeof manifest !== 'object') return map;
  for (const section of DEPENDENCY_SECTIONS) {
    const value = manifest[section];
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
    for (const [name, raw] of Object.entries(value)) {
      if (typeof raw !== 'string') continue;
      if (!map.has(name)) map.set(name, { section, raw });
    }
  }
  return map;
}

/** 目标包管理器：优先 packageManager 字段，其次目标分支根目录现有锁文件 */
function detectPackageManager(manifest, rootFiles = []) {
  const declared = typeof manifest?.packageManager === 'string'
    ? manifest.packageManager.trim().toLowerCase()
    : '';
  if (declared.startsWith('pnpm')) return 'pnpm';
  if (declared.startsWith('yarn')) return 'yarn';
  if (declared.startsWith('npm')) return 'npm';

  const files = new Set(rootFiles || []);
  if (files.has('pnpm-lock.yaml')) return 'pnpm';
  if (files.has('yarn.lock')) return 'yarn';
  if (files.has('package-lock.json')) return 'npm';
  return 'unknown';
}

function isFrontendPackageName(name) {
  if (FRONTEND_PACKAGE_HINTS.includes(name)) return true;
  return FRONTEND_PACKAGE_PREFIXES.some((prefix) => name.startsWith(prefix));
}

/** 从目标 tsconfig/jsconfig 的 compilerOptions.paths 解析内部路径别名前缀（@src/* → @src/） */
function extractPathAliases(text) {
  const aliases = new Set();
  if (typeof text !== 'string') return aliases;
  const pathsBlock = text.match(/"paths"\s*:\s*\{([\s\S]*?)\}/);
  if (!pathsBlock) return aliases;
  const keyRe = /"([^"]+)"\s*:\s*\[/g;
  let keyMatch;
  while ((keyMatch = keyRe.exec(pathsBlock[1])) !== null) {
    const key = keyMatch[1];
    const star = key.indexOf('*');
    const prefix = star >= 0 ? key.slice(0, star) : key;
    if (prefix) aliases.add(prefix);
  }
  return aliases;
}

/**
 * @param {object} manifest 目标分支合并前的根 package.json
 * @param {string[]} rootFiles 目标分支根目录文件名列表
 */
function analyzeProfile(manifest, rootFiles = []) {
  const declared = collectDeclaredDependencies(manifest);
  const isFrontend = Array.from(declared).some(isFrontendPackageName);
  const names = {
    react: 'react',
    reactDom: 'react-dom',
    reactRouterDom: 'react-router-dom',
    reactRedux: 'react-redux',
    redux: 'redux',
    rematch: '@rematch/core',
    toolkit: '@reduxjs/toolkit',
    antd: 'antd',
    typescript: 'typescript',
    common: '@ekp-infra/common',
    luiCore: '@lui/core',
    ekpRuntime: '@ekp-runtime/core',
    lpackCommon: '@lpack/common',
  };
  const versions = {};
  for (const [key, packageName] of Object.entries(names)) {
    versions[key] = parseVersion(getDeclaredVersion(manifest, packageName));
  }
  const packageManager = detectPackageManager(manifest, rootFiles);
  const v = versions;
  // 旧栈（V5 及以下）特征：不是 pnpm 工程，且框架/TS 中有至少一项旧版本。
  // 仅用于「真实合并」的自动门禁判定：目标已是新栈（React19 / Router7 / antd6 / TS5 / pnpm）时
  // 不拿旧栈清单去拦正常的 V5.5 合并；手动点「前端兼容检查」仍会完整执行。
  const hasOldFramework = Boolean(
    (v.react && v.react.major < 18)
    || (v.reactRouterDom && v.reactRouterDom.major < 6)
    || (v.antd && v.antd.major < 5)
    || (v.typescript && v.typescript.major < 5)
  );
  const isLegacyTarget = packageManager !== 'pnpm' && hasOldFramework;
  // 来源分支用来判断是否是新栈（V5.5）：pnpm 工程，或框架/TS 组合不满足旧栈特征。
  // 非前端/无法解析时不算新栈，自动门禁会跳过（手动预检仍可执行）。
  const isNewStack = isFrontend && !isLegacyTarget;

  return {
    isFrontend,
    packageManager,
    isLegacyTarget,
    isNewStack,
    rootFiles: Array.isArray(rootFiles) ? rootFiles : [],
    versions,
  };
}

module.exports = {
  DEPENDENCY_SECTIONS,
  parseVersion,
  getDeclaredVersion,
  collectDeclaredDependencies,
  flattenDependencies,
  detectPackageManager,
  extractPathAliases,
  analyzeProfile,
};
