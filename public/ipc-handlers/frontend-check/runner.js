/**
 * 前端兼容检查执行入口：给定「目标基线树 / 合并结果树」的 package.json 与改动文件内容，
 * 产出统一格式的检查结果。与 git / IPC 解耦，便于单测。
 */
const { analyzeProfile, extractPathAliases, collectDeclaredDependencies } = require('./profile');
const { collectLockfilePackages, parseElementsTypeJson } = require('./lockfile');
const { extractImports, isSourceFile } = require('./imports');
const {
  runPackageRules,
  runFileRules,
  runImportRules,
  runApiRules,
} = require('./rules');

function parseJsonSafe(text) {
  if (typeof text !== 'string') return { ok: false, error: '内容为空' };
  try {
    return { ok: true, value: JSON.parse(text.replace(/^\uFEFF/, '')) };
  } catch (error) {
    return { ok: false, error: error.message };
  }
}

function summarizeFindings(findings) {
  const summary = { error: 0, warn: 0, info: 0 };
  for (const finding of findings || []) {
    if (finding.severity === 'error') summary.error += 1;
    else if (finding.severity === 'warn') summary.warn += 1;
    else summary.info += 1;
  }
  return summary;
}

function profileSummary(profile) {
  const versions = profile?.versions || {};
  const raw = (key) => versions[key]?.raw || null;
  return {
    isFrontend: Boolean(profile?.isFrontend),
    packageManager: profile?.packageManager || 'unknown',
    isLegacyTarget: Boolean(profile?.isLegacyTarget),
    isNewStack: Boolean(profile?.isNewStack),
    react: raw('react'),
    reactDom: raw('reactDom'),
    reactRouterDom: raw('reactRouterDom'),
    reactRedux: raw('reactRedux'),
    redux: raw('redux'),
    rematch: raw('rematch'),
    toolkit: raw('toolkit'),
    antd: raw('antd'),
    typescript: raw('typescript'),
    common: raw('common'),
    luiCore: raw('luiCore'),
    ekpRuntime: raw('ekpRuntime'),
    lpackCommon: raw('lpackCommon'),
  };
}

function statusFromSummary(summary) {
  if (summary.error > 0) return 'block';
  if (summary.warn > 0) return 'warn';
  return 'pass';
}

function errorResult(error, message) {
  const finding = {
    ruleId: 'CHECK_INTERNAL_ERROR',
    category: 'scope',
    severity: 'error',
    title: message || '前端兼容检查失败',
    message: error || '未知错误',
    suggestion: '请确认目标分支与提交可正常读取；若为环境/工具问题请联系工具维护者',
  };
  const summary = { error: 1, warn: 0, info: 0 };
  return { status: 'error', error: error || message, profile: null, findings: [finding], summary, changedFiles: 0 };
}

/**
 * @param {object} params
 * @param {string|null} params.baseManifestText 目标分支合并前根 package.json 文本
 * @param {string|null} params.mergedManifestText 合并后根 package.json 文本
 * @param {string[]} params.baseRootFiles 目标分支根目录文件名
 * @param {string[]} params.changedFiles 本次合并新增/修改的文件路径（posix 风格）
 * @param {object} params.changedContents 改动文件（源码/配置）合并后的文本内容 map
 * @param {(file:string)=>Promise<string|null>|string|null} params.readBaseFile 读取目标基线文件（不存在返回 null）
 */
async function evaluateFrontendTree({
  baseManifestText,
  mergedManifestText,
  baseRootFiles = [],
  changedFiles = [],
  changedContents = {},
  readBaseFile = null,
  lockfileContents = {},
  elementsTypeText = null,
}) {
  if (typeof baseManifestText !== 'string') {
    return {
      status: 'skipped',
      reason: '目标分支根目录没有 package.json，按非前端项目跳过',
      profile: null,
      findings: [],
      summary: { error: 0, warn: 0, info: 0 },
      changedFiles: changedFiles.length,
    };
  }

  const parsedBase = parseJsonSafe(baseManifestText);
  if (!parsedBase.ok || !parsedBase.value || typeof parsedBase.value !== 'object' || Array.isArray(parsedBase.value)) {
    return errorResult(`目标分支 package.json 解析失败：${parsedBase.error || '不是有效的 JSON 对象'}`);
  }
  const baseManifest = parsedBase.value;
  const profile = analyzeProfile(baseManifest, baseRootFiles);
  const profileOut = profileSummary(profile);

  if (!profile.isFrontend) {
    return {
      status: 'skipped',
      reason: '目标分支根 package.json 中未发现前端依赖（React/@lui/@ekp-infra/@lpack 等），跳过前端兼容检查',
      profile: profileOut,
      findings: [],
      summary: { error: 0, warn: 0, info: 0 },
      changedFiles: changedFiles.length,
    };
  }

  const findings = [];
  let mergedManifest = null;

  if (typeof mergedManifestText !== 'string') {
    findings.push({
      ruleId: 'MANIFEST_MISSING',
      category: 'deps',
      severity: 'error',
      title: '合并后根目录缺少 package.json',
      message: '无法读取合并后的 package.json，不能校验依赖与包管理配置',
      file: 'package.json',
      suggestion: '确认 cherry-pick 没有删除或改名根 package.json',
    });
  } else {
    const parsedMerged = parseJsonSafe(mergedManifestText);
    if (!parsedMerged.ok || !parsedMerged.value || typeof parsedMerged.value !== 'object' || Array.isArray(parsedMerged.value)) {
      findings.push({
        ruleId: 'MANIFEST_PARSE_ERROR',
        category: 'deps',
        severity: 'error',
        title: '合并后 package.json 解析失败',
        message: parsedMerged.error || '不是有效的 JSON 对象',
        file: 'package.json',
        suggestion: '修复 package.json 的 JSON 语法后再合并',
      });
    } else {
      mergedManifest = parsedMerged.value;
      findings.push(...runPackageRules({ baseManifest, mergedManifest, profile }));
    }
  }

  // 读取目标分支 tsconfig/jsconfig 的 paths 别名，避免把内部别名当成未声明的 npm 包
  let tsconfigText = null;
  if (typeof readBaseFile === 'function') {
    for (const name of ['tsconfig.json', 'jsconfig.json']) {
      try {
        const text = await readBaseFile(name);
        if (typeof text === 'string' && text) {
          tsconfigText = text;
          break;
        }
      } catch {
        // 忽略：没有该文件
      }
    }
  }
  const aliasPrefixes = Array.from(extractPathAliases(tsconfigText));

  const importsByFile = {};
  for (const [file, content] of Object.entries(changedContents || {})) {
    if (isSourceFile(file) && typeof content === 'string') {
      importsByFile[file] = extractImports(content);
    }
  }

  // 目标仓库「已可用」的包：根 package.json 直接依赖 + 锁文件里可解析到的包（含传递依赖）
  // + elements.type.json 中的旧栈全局组件。对应清单的「package.json / yarn why」核对。
  const availablePackages = collectDeclaredDependencies(baseManifest);
  for (const name of collectLockfilePackages(lockfileContents)) availablePackages.add(name);
  for (const name of parseElementsTypeJson(elementsTypeText)) availablePackages.add(name);

  findings.push(...await runFileRules({ changedFiles, changedContents, readBaseFile, profile }));
  findings.push(...runImportRules({
    importsByFile,
    changedContents,
    baseManifest,
    profile,
    aliasPrefixes,
    availablePackages,
  }));
  findings.push(...runApiRules({ importsByFile, changedContents, profile }));

  const summary = summarizeFindings(findings);
  const status = statusFromSummary(summary);

  return {
    status,
    profile: profileOut,
    findings,
    summary,
    changedFiles: changedFiles.length,
  };
}

module.exports = {
  evaluateFrontendTree,
  summarizeFindings,
  profileSummary,
  statusFromSummary,
  errorResult,
};
