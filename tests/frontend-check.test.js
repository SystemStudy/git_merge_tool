const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { simpleGit } = require('simple-git');

const { extractImports, getPackageName, maskNonCode } = require('../public/ipc-handlers/frontend-check/imports');
const { evaluateFrontendTree } = require('../public/ipc-handlers/frontend-check/runner');
const { parseVersion, analyzeProfile, extractPathAliases } = require('../public/ipc-handlers/frontend-check/profile');
const {
  parseYarnLock,
  parsePnpmLock,
  parsePackageLock,
  parseElementsTypeJson,
} = require('../public/ipc-handlers/frontend-check/lockfile');
const registerFrontendCheckHandlers = require('../public/ipc-handlers/ipc-frontend-check');

function baseManifest() {
  return {
    name: 'frontend-demo',
    version: '5.0.0',
    dependencies: {
      react: '^17.0.2',
      'react-dom': '^17.0.2',
      'react-router-dom': '^5.2.0',
      'react-redux': '^7.2.9',
      redux: '^4.2.0',
      '@rematch/core': '^1.4.0',
      antd: '^4.19.0',
      '@lui/core': '5.2.0',
      '@ekp-infra/common': '5.0.0',
    },
    devDependencies: {
      typescript: '^4.8.0',
    },
    scripts: {
      build: 'yarn build',
    },
  };
}

test('import 提取：排除注释和字符串，保留具名导入/require/动态 import', () => {
  const code = [
    "import React, { useId, useTransition as ut } from 'react';",
    "// import x from 'commented-pkg';",
    "const s = \"import y from 'string-pkg'\";",
    "const t = `require('template-pkg')`;",
    "import './styles.css';",
    "const a = require('legacy-lib');",
    "const b = import('dynamic-lib');",
    "export { foo } from 'reexport-lib';",
    "import * as ns from '@scope/pkg/sub';",
  ].join('\n');
  const imports = extractImports(code);
  const specifiers = imports.map((item) => item.specifier);
  assert.ok(specifiers.includes('react'));
  assert.ok(specifiers.includes('./styles.css'));
  assert.ok(specifiers.includes('legacy-lib'));
  assert.ok(specifiers.includes('dynamic-lib'));
  assert.ok(specifiers.includes('reexport-lib'));
  assert.ok(specifiers.includes('@scope/pkg/sub'));
  assert.ok(!specifiers.includes('commented-pkg'));
  assert.ok(!specifiers.includes('string-pkg'));
  assert.ok(!specifiers.includes('template-pkg'));

  const reactImport = imports.find((item) => item.specifier === 'react');
  assert.deepEqual(reactImport.symbols.sort(), ['useId', 'useTransition'].sort());
  assert.equal(getPackageName('react-dom/client'), 'react-dom');
  assert.equal(getPackageName('@scope/pkg/sub'), '@scope/pkg');
  assert.equal(getPackageName('@/components/Button'), null);
  assert.equal(getPackageName('./local'), null);
  assert.ok(!maskNonCode("const s = 'debugger';").includes('debugger'));
});

test('目标档案：版本解析、包管理器与内部路径别名', () => {
  assert.equal(parseVersion('^17.0.2').major, 17);
  assert.equal(parseVersion('~4.19.0').minor, 19);
  assert.equal(parseVersion('5.2.0-rc.11').minor, 2);
  assert.equal(parseVersion('>=8.12.0').minor, 12);
  assert.equal(parseVersion('no-version'), null);

  const manifest = baseManifest();
  const profile = analyzeProfile(manifest, ['package.json', 'yarn.lock']);
  assert.equal(profile.isFrontend, true);
  assert.equal(profile.packageManager, 'yarn');
  assert.equal(profile.isLegacyTarget, true);
  assert.equal(profile.isNewStack, false);
  assert.equal(profile.versions.react.major, 17);
  assert.equal(profile.versions.reactRouterDom.major, 5);
  assert.equal(profile.versions.common.minor, 0);

  const aliases = extractPathAliases('{"compilerOptions":{"paths":{"@/*":["src/*"],"@src/*":["src/*"]}}}');
  assert.ok(aliases.has('@/'));
  assert.ok(aliases.has('@src/'));
});

test('锁文件与 elements.type.json：目标已安装的传递依赖/全局组件算作可用', () => {
  const yarn = parseYarnLock([
    '# yarn lockfile v1',
    '"@lui/icons@^5.1.0", "@lui/icons@^5.2.0":',
    '  version "5.1.0"',
    'classnames@^2.2.6:',
    '  version "2.2.6"',
    '"lodash-alias@npm:lodash@^4.17.21":',
    '  version "4.17.21"',
    '',
  ].join('\n'));
  assert.ok(yarn.has('@lui/icons'));
  assert.ok(yarn.has('classnames'));
  assert.ok(yarn.has('lodash-alias'));
  assert.ok(!yarn.has('lodash'));

  const pnpm = parsePnpmLock([
    "lockfileVersion: '9.0'",
    'importers:',
    '  .:',
    '    dependencies:',
    '      react:',
    '        specifier: 19.2.3',
    '        version: 19.2.3',
    '      "@scope/pkg":',
    '        specifier: ^1.0.0',
    '        version: 1.0.0',
    'packages:',
    "  '@babel/core@7.24.0':",
    '    resolution: {integrity: sha512-x}',
    '  react-dom@18.2.0(react@18.2.0):',
    '    resolution: {integrity: sha512-y}',
    'snapshots:',
    "  '@babel/core@7.24.0': {}",
    '',
  ].join('\n'));
  assert.ok(pnpm.has('react'));
  assert.ok(pnpm.has('@scope/pkg'));
  assert.ok(pnpm.has('@babel/core'));
  assert.ok(pnpm.has('react-dom'));
  assert.ok(!pnpm.has('dependencies'));

  const npm = parsePackageLock(JSON.stringify({
    packages: {
      '': { name: 'root' },
      'node_modules/lodash': { version: '4.17.21' },
      'node_modules/a/node_modules/@scope/pkg': { version: '1.0.0' },
    },
    dependencies: { classnames: { version: '2.2.6', dependencies: { nested: { version: '1.0.0' } } } },
  }));
  assert.ok(npm.has('lodash'));
  assert.ok(npm.has('@scope/pkg'));
  assert.ok(npm.has('classnames'));
  assert.ok(npm.has('nested'));

  const elems = parseElementsTypeJson(JSON.stringify({ '@elem/mk-tree-choose': {}, '@elem/button': {} }));
  assert.ok(elems.has('@elem/mk-tree-choose'));
  assert.ok(elems.has('@elem/button'));
});

test('规则评估：React 19 / Router 7 / RTK / dnd-kit / 包管理配置命中，注释字符串不误报', async () => {
  const base = baseManifest();
  const merged = JSON.parse(JSON.stringify(base));
  merged.dependencies.react = '^19.2.3';
  merged.dependencies['react-dom'] = '^19.2.3';
  merged.dependencies['react-router-dom'] = '^7.12.0';
  merged.dependencies['@reduxjs/toolkit'] = '^2.0.0';
  merged.dependencies['@dnd-kit/core'] = '^6.0.0';
  merged.dependencies['@lui/pro'] = '5.5.0';
  merged.scripts.preinstall = 'npx only-allow pnpm';
  merged.packageManager = 'pnpm@9.0.0';

  const code = [
    "import React, { useId, useState } from 'react';",
    "import { createRoot } from 'react-dom/client';",
    "import { useNavigate, Routes } from 'react-router-dom';",
    "import { createSlice } from '@reduxjs/toolkit';",
    "import { DndContext } from '@dnd-kit/core';",
    "import { Button } from '@lui/pro';",
    "import { Icon } from '@lui/icons';",
    "import classNames from 'classnames';",
    "import { Picker } from '@elem/mk-tree-choose';",
    "import { Button as AntButton, Tabs } from 'antd';",
    "import { useRouterProps } from '@ekp-infra/common';",
    "import { helper } from '@src/utils/helper';",
    "// import { X } from 'commented-pkg';",
    "const s = \"import y from 'string-pkg'\";",
    "export function App() { const id = useId(); useNavigate(); const slice = createSlice({ name: 'a', initialState: {} }); debugger; return <Tabs items={[]} />; }",
  ].join('\n');

  const res = await evaluateFrontendTree({
    baseManifestText: JSON.stringify(base),
    mergedManifestText: JSON.stringify(merged),
    baseRootFiles: ['package.json', 'yarn.lock', 'tsconfig.json'],
    changedFiles: ['package.json', 'src/App.tsx', 'pnpm-lock.yaml', 'tsconfig.build.json'],
    changedContents: { 'src/App.tsx': code },
    readBaseFile: async () => '{"compilerOptions":{"paths":{"@/*":["src/*"]}}}',
    lockfileContents: {
      'yarn.lock': '"@lui/icons@^5.1.0":\n  version "5.1.0"\n\nclassnames@^2.2.6:\n  version "2.2.6"\n',
    },
    elementsTypeText: JSON.stringify({ '@elem/mk-tree-choose': {} }),
  });

  assert.equal(res.status, 'block');
  assert.equal(res.profile.react, '^17.0.2');
  assert.equal(res.profile.packageManager, 'yarn');
  assert.equal(res.profile.isLegacyTarget, true);
  assert.equal(res.profile.isNewStack, false);

  // 新栈目标（pnpm + React19）不会被识别为旧栈自动门禁目标
  const newStack = analyzeProfile({
    dependencies: { react: '^19.2.3', 'react-dom': '^19.2.3', 'react-router-dom': '^7.12.0', antd: '^6.2.1' },
    devDependencies: { typescript: '^5.8.2' },
    packageManager: 'pnpm@9.0.0',
  }, ['package.json', 'pnpm-lock.yaml']);
  assert.equal(newStack.isLegacyTarget, false);
  assert.equal(newStack.isNewStack, true);

  const ids = new Set(res.findings.map((item) => item.ruleId));
  for (const expected of [
    'DEPENDENCY_PROTECTED_CHANGED',
    'DEPENDENCY_PROTECTED_ADDED',
    'PACKAGE_PNPM_SCRIPT',
    'PACKAGE_PACKAGE_MANAGER_FIELD',
    'FILE_LOCK_OR_PM_CONFIG',
    'FILE_TSCONFIG_CHANGED',
    'IMPORT_MISSING_DEPENDENCY',
    'REACT_18_API',
    'REACT_DOM_CLIENT_SUBPATH',
    'ROUTER_V6_API',
    'EKP_ROUTER_COMPAT_EXPORT',
    'STATE_REMATCH_RTK_USAGE',
    'ANTD_NEW_PROP_API',
    'DEBUG_DEBUGGER',
  ]) {
    assert.ok(ids.has(expected), `缺少预期规则命中: ${expected}`);
  }

  const importedMissing = res.findings
    .filter((item) => item.ruleId === 'IMPORT_MISSING_DEPENDENCY')
    .map((item) => item.title);
  assert.ok(importedMissing.some((title) => title.includes('@reduxjs/toolkit')));
  assert.ok(importedMissing.some((title) => title.includes('@dnd-kit/core')));
  assert.ok(importedMissing.some((title) => title.includes('@lui/pro')));
  // 目标锁文件里的传递依赖 / elements.type.json 里的全局组件不算「未声明的新依赖」
  assert.ok(!importedMissing.some((title) => title.includes('@lui/icons')));
  assert.ok(!importedMissing.some((title) => title.includes('classnames')));
  assert.ok(!importedMissing.some((title) => title.includes('@elem/mk-tree-choose')));
  assert.ok(!res.findings.some((item) => String(item.message || '').includes('commented-pkg')));
  assert.ok(!res.findings.some((item) => String(item.message || '').includes('string-pkg')));
  // 内部路径别名 @src/ 不应被判成未声明的 npm 包
  assert.ok(!res.findings.some((item) => String(item.title || '').includes('@src/utils')));
});

test('非前端仓库跳过检查', async () => {
  const res = await evaluateFrontendTree({
    baseManifestText: JSON.stringify({ name: 'java-app', dependencies: { lodash: '^4.17.0' } }),
    mergedManifestText: JSON.stringify({ name: 'java-app' }),
    baseRootFiles: ['package.json'],
    changedFiles: [],
    changedContents: {},
    readBaseFile: async () => null,
  });
  assert.equal(res.status, 'skipped');
  assert.equal(res.findings.length, 0);
});

test('precheck / gate：临时 worktree 模拟合并不改主仓库，结果与 gate 一致，临时工作区被清理', async (t) => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fe-check-test-'));
  t.after(() => {
    try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* ignore */ }
  });
  const repo = path.join(tmpRoot, 'repo');
  const remote = path.join(tmpRoot, 'origin.git');
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(remote, { recursive: true });

  const git = (cwd, args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git(remote, ['init', '--bare']);
  git(repo, ['init']);
  git(repo, ['config', 'user.email', 'test@example.com']);
  git(repo, ['config', 'user.name', 'Tester']);
  git(repo, ['checkout', '-b', 'stable_sp5_develop']);

  const base = baseManifest();
  const write = (rel, content) => {
    const full = path.join(repo, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  };
  write('package.json', JSON.stringify(base, null, 2));
  write('yarn.lock', '# dummy lock\n');
  write('src/App.tsx', 'export function App() { return null; }\n');
  git(repo, ['add', '.']);
  git(repo, ['commit', '-m', 'target base']);
  git(repo, ['remote', 'add', 'origin', remote]);
  git(repo, ['push', '-u', 'origin', 'stable_sp5_develop']);

  // 模拟从 V5.5 分支挑选过来的业务提交（带入新栈 API 与 package.json 升级）
  git(repo, ['checkout', '-b', 'feat']);
  const merged = JSON.parse(JSON.stringify(base));
  merged.dependencies.react = '^19.2.3';
  merged.dependencies['react-dom'] = '^19.2.3';
  merged.dependencies['react-router-dom'] = '^7.12.0';
  // 来源分支需要能按 package.json 判定为新栈（pnpm 工程）
  merged.packageManager = 'pnpm@9.0.0';
  write('package.json', JSON.stringify(merged, null, 2));
  write('src/App.tsx', [
    "import React, { useId } from 'react';",
    "import { createRoot } from 'react-dom/client';",
    "import { useNavigate } from 'react-router-dom';",
    "export function App() { useId(); useNavigate(); return null; }",
    '',
  ].join('\n'));
  git(repo, ['add', '.']);
  git(repo, ['commit', '-m', 'feat: new stack feature']);
  const featureSha = git(repo, ['rev-parse', 'HEAD']);

  git(repo, ['checkout', 'stable_sp5_develop']);
  const headBefore = git(repo, ['rev-parse', 'HEAD']);
  const statusBefore = git(repo, ['status', '--porcelain']);

  const handlers = {};
  registerFrontendCheckHandlers(
    { handle: (name, fn) => { handlers[name] = fn; } },
    { getGit: () => simpleGit(repo), getProjectPath: () => repo }
  );

  const precheckRes = await handlers['frontend-check:run'](null, {
    mode: 'precheck',
    taskId: 'test-precheck',
    targetBranch: 'stable_sp5_develop',
    remote: 'origin',
    remoteBranch: 'stable_sp5_develop',
    commits: [featureSha],
  });
  assert.equal(precheckRes.success, true, precheckRes.error);
  assert.equal(precheckRes.result.targetBranch, 'stable_sp5_develop');
  assert.equal(precheckRes.result.status, 'block');
  const preIds = new Set(precheckRes.result.findings.map((item) => item.ruleId));
  assert.ok(preIds.has('REACT_18_API'));
  assert.ok(preIds.has('REACT_DOM_CLIENT_SUBPATH'));
  assert.ok(preIds.has('ROUTER_V6_API'));
  assert.ok(preIds.has('DEPENDENCY_PROTECTED_CHANGED'));

  // 预检不改主仓库当前分支、HEAD、工作区，也不留下临时 worktree
  assert.equal(git(repo, ['rev-parse', '--abbrev-ref', 'HEAD']), 'stable_sp5_develop');
  assert.equal(git(repo, ['rev-parse', 'HEAD']), headBefore);
  assert.equal(git(repo, ['status', '--porcelain']), statusBefore);
  const worktreeList = git(repo, ['worktree', 'list', '--porcelain']);
  // 主仓库本身是唯一登记的 worktree（模拟检查用的临时 worktree 已清理干净）
  assert.equal((worktreeList.match(/^worktree /gm) || []).length, 1, worktreeList);

  const gateRes = await handlers['frontend-check:run'](null, {
    mode: 'gate',
    taskId: 'test-gate',
    targetBranch: 'stable_sp5_develop',
    baseRef: 'origin/stable_sp5_develop',
    ref: featureSha,
    sourceRef: 'feat',
  });
  assert.equal(gateRes.success, true, gateRes.error);
  assert.equal(gateRes.result.status, 'block');
  const gateIds = new Set(gateRes.result.findings.map((item) => item.ruleId));
  assert.ok(gateIds.has('REACT_18_API'));
  assert.ok(gateIds.has('DEPENDENCY_PROTECTED_CHANGED'));

  // 来源不是新栈（V5 同栈合并）→ 自动门禁跳过，不影响原有推送
  const gateOldSource = await handlers['frontend-check:run'](null, {
    mode: 'gate',
    taskId: 'test-gate-old-source',
    targetBranch: 'stable_sp5_develop',
    baseRef: 'origin/stable_sp5_develop',
    ref: featureSha,
    sourceRef: 'stable_sp5_develop',
  });
  assert.equal(gateOldSource.success, true, gateOldSource.error);
  assert.equal(gateOldSource.result.status, 'skipped');

  // 没传来源分支（无法确定来源是否新栈）→ 跳过，不阻断
  const gateNoSource = await handlers['frontend-check:run'](null, {
    mode: 'gate',
    taskId: 'test-gate-no-source',
    targetBranch: 'stable_sp5_develop',
    baseRef: 'origin/stable_sp5_develop',
    ref: featureSha,
  });
  assert.equal(gateNoSource.success, true, gateNoSource.error);
  assert.equal(gateNoSource.result.status, 'skipped');

  // 非前端 ref（目标基线没有前端依赖）跳过检查
  const skipRemote = path.join(tmpRoot, 'java.git');
  const javaRepo = path.join(tmpRoot, 'java');
  fs.mkdirSync(javaRepo, { recursive: true });
  fs.mkdirSync(skipRemote, { recursive: true });
  git(skipRemote, ['init', '--bare']);
  git(javaRepo, ['init']);
  git(javaRepo, ['config', 'user.email', 'test@example.com']);
  git(javaRepo, ['config', 'user.name', 'Tester']);
  git(javaRepo, ['checkout', '-b', 'develop']);
  fs.writeFileSync(path.join(javaRepo, 'pom.xml'), '<project></project>');
  git(javaRepo, ['add', '.']);
  git(javaRepo, ['commit', '-m', 'base']);
  git(javaRepo, ['remote', 'add', 'origin', skipRemote]);
  git(javaRepo, ['push', '-u', 'origin', 'develop']);
  const gateJava = await new Promise((resolve) => {
    const javaHandlers = {};
    registerFrontendCheckHandlers(
      { handle: (name, fn) => { javaHandlers[name] = fn; } },
      { getGit: () => simpleGit(javaRepo), getProjectPath: () => javaRepo }
    );
    resolve(javaHandlers['frontend-check:run'](null, {
      mode: 'gate',
      taskId: 'test-gate-java',
      targetBranch: 'develop',
      baseRef: 'origin/develop',
      ref: 'origin/develop',
      sourceRef: 'origin/develop',
    }));
  });
  assert.equal(gateJava.success, true, gateJava.error);
  assert.equal(gateJava.result.status, 'skipped');
});

test('commit-fixes：手动修复后的工作区改动并入当前 HEAD，供重新检查与后续推送', async (t) => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fe-commit-test-'));
  t.after(() => {
    try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* ignore */ }
  });
  const repo = path.join(tmpRoot, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  const git = (args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git(['init']);
  git(['config', 'user.email', 'test@example.com']);
  git(['config', 'user.name', 'Tester']);
  git(['checkout', '-b', 'stable_sp5_develop']);
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'src', 'App.tsx'), 'export const a = 1;\n');
  git(['add', '.']);
  git(['commit', '-m', 'base']);
  const baseHead = git(['rev-parse', 'HEAD']);
  fs.writeFileSync(path.join(repo, 'src', 'App.tsx'), 'export const a = 2;\n');
  git(['add', '.']);
  git(['commit', '-m', 'cherry-picked feature']);
  const featureHead = git(['rev-parse', 'HEAD']);

  const handlers = {};
  registerFrontendCheckHandlers(
    { handle: (name, fn) => { handlers[name] = fn; } },
    {
      getGit: () => simpleGit(repo),
      getProjectPath: () => repo,
      resolveWorktreeCwd: (cwd) => (cwd ? cwd : repo),
    }
  );

  // 没有改动：不产生新提交
  const noChange = await handlers['frontend-check:commit-fixes'](null, {});
  assert.equal(noChange.success, true);
  assert.equal(noChange.changed, false);
  assert.equal(git(['rev-parse', 'HEAD']), featureHead);

  // 手动/AI 修复了文件：并入当前（最后一次 cherry-pick 的）提交后 HEAD 变化、工作区干净
  fs.writeFileSync(path.join(repo, 'src', 'App.tsx'), 'export const a = 3;\n');
  const saved = await handlers['frontend-check:commit-fixes'](null, {});
  assert.equal(saved.success, true, saved.error);
  assert.equal(saved.changed, true);
  assert.deepEqual(saved.files, ['src/App.tsx']);
  assert.notEqual(saved.sha, featureHead);
  assert.equal(git(['rev-parse', 'HEAD']), saved.sha);
  assert.equal(git(['status', '--porcelain']), '');
  // 原提交的父提交保持不变（只改写最后一次 cherry-pick 的提交内容）
  assert.equal(git(['rev-parse', 'HEAD^']), baseHead);
  assert.equal(fs.readFileSync(path.join(repo, 'src', 'App.tsx'), 'utf8'), 'export const a = 3;\n');
});
