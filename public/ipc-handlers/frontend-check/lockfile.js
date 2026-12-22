/**
 * 解析目标分支锁文件 / elements.type.json，得到「目标仓库已经可用」的包集合。
 *
 * 背景（来自真实 V5 仓库的误报案例）：
 * - `@lui/icons`、`classnames`、`lodash`、`react-router` 等包不在 package.json 的直接依赖里，
 *   但存在于 yarn.lock，目标源码大量使用，属于已安装的传递依赖（对应清单的 `yarn why`）；
 * - `@elem/*` 是旧栈平台的全局组件，列在目标仓库根目录的 elements.type.json 中。
 * 这些包都不能被当成「目标没装的新依赖」而阻断合并。
 *
 * 只提取包名，不解析完整依赖图；解析失败返回空集合，由规则层降级处理，不影响检查流程。
 */

function normalizeName(value) {
  if (typeof value !== 'string') return '';
  let name = value.trim();
  if (!name) return '';
  if ((name.startsWith('"') && name.endsWith('"')) || (name.startsWith("'") && name.endsWith("'"))) {
    name = name.slice(1, -1).trim();
  }
  if (name.startsWith('/')) name = name.slice(1);
  return name;
}

/** yarn.lock v1（以及大部分 Berry）条目头：name@range 或 "@scope/name@range" */
function parseYarnLock(text) {
  const packages = new Set();
  if (typeof text !== 'string' || !text) return packages;
  for (const rawLine of text.split(/\r?\n/)) {
    // 只处理顶格的条目头行；缩进内容是 version/resolved 等字段
    if (!rawLine || /^\s/.test(rawLine)) continue;
    const line = rawLine.trim();
    if (!line.endsWith(':')) continue;
    const header = line.slice(0, -1).trim();
    if (!header || header === '__metadata') continue;
    for (const piece of header.split(',')) {
      const descriptor = normalizeName(piece);
      if (!descriptor) continue;
      // 跳过 scoped 包开头的 @，取第一个后续 @ 作为名称/范围分隔符
      // （使用第一个而不是最后一个，也能正确取别名描述符 foo@npm:bar@^1 的 foo）
      const at = descriptor.indexOf('@', 1);
      if (at <= 0) continue;
      const name = descriptor.slice(0, at).trim();
      if (name) packages.add(normalizeName(name));
    }
  }
  return packages;
}

/** pnpm-lock.yaml（v5/v6/v9）：packages/snapshots 条目 + importers 中带 specifier 的依赖名 */
function parsePnpmLock(text) {
  const packages = new Set();
  if (typeof text !== 'string' || !text) return packages;
  const lines = text.split(/\r?\n/);
  let section = '';

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line) continue;

    if (/^[^\s]/.test(line)) {
      const sectionMatch = line.match(/^([A-Za-z0-9_]+):/);
      section = sectionMatch ? sectionMatch[1] : '';
      continue;
    }

    if (section === 'packages' || section === 'snapshots') {
      // 形如：  '@babel/core@7.24.0': / react-dom@18.2.0(react@18.2.0): / /@babel/core@7.0.0:
      const m = line.match(/^\s{2,}['"]?\/?((?:@[^/\s'"]+\/)?[^@\s'":]+)@[^'"]+['"]?:\s*$/);
      if (m) {
        const name = normalizeName(m[1]);
        if (name) packages.add(name);
      }
      continue;
    }

    if (section === 'importers') {
      // 依赖名后紧跟 specifier 行：只收集真正的依赖，不收集 dependencies 之类的分组键
      const m = line.match(/^\s{6,}['"]?((?:@[^/\s'"]+\/)?[^@\s'":]+)['"]?:\s*$/);
      if (!m) continue;
      if (['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'].includes(m[1])) continue;
      for (let j = i + 1; j < Math.min(lines.length, i + 4); j += 1) {
        if (/^\s+specifier:/.test(lines[j])) {
          const name = normalizeName(m[1]);
          if (name) packages.add(name);
          break;
        }
        if (/^\s{0,5}\S/.test(lines[j])) break;
      }
    }
  }
  return packages;
}

/** package-lock.json：兼容 v1（dependencies 树）与 v2/v3（packages 路径键） */
function parsePackageLock(text) {
  const packages = new Set();
  if (typeof text !== 'string' || !text) return packages;
  let json;
  try {
    json = JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch {
    return packages;
  }
  if (!json || typeof json !== 'object') return packages;

  if (json.packages && typeof json.packages === 'object') {
    const marker = 'node_modules/';
    for (const key of Object.keys(json.packages)) {
      const idx = key.lastIndexOf(marker);
      if (idx < 0) continue;
      const name = normalizeName(key.slice(idx + marker.length));
      if (name) packages.add(name);
    }
  }

  const walkDependencies = (deps) => {
    if (!deps || typeof deps !== 'object') return;
    for (const [name, info] of Object.entries(deps)) {
      if (name) packages.add(normalizeName(name));
      if (info && typeof info === 'object' && info.dependencies) walkDependencies(info.dependencies);
    }
  };
  walkDependencies(json.dependencies);
  return packages;
}

/** 旧栈全局组件声明文件：elements.type.json 的顶层 key 即全局可用的 @elem/* 组件 */
function parseElementsTypeJson(text) {
  const packages = new Set();
  if (typeof text !== 'string' || !text) return packages;
  let json;
  try {
    json = JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch {
    return packages;
  }
  if (!json || typeof json !== 'object' || Array.isArray(json)) return packages;
  for (const key of Object.keys(json)) {
    const name = normalizeName(key);
    if (name) packages.add(name);
  }
  return packages;
}

/**
 * @param {Record<string,string>} lockfileContents 文件名 → 文本（yarn.lock / pnpm-lock.yaml / package-lock.json）
 */
function collectLockfilePackages(lockfileContents) {
  const packages = new Set();
  if (!lockfileContents || typeof lockfileContents !== 'object') return packages;
  for (const [file, text] of Object.entries(lockfileContents)) {
    let parsed = null;
    if (/(?:^|\/)yarn\.lock$/i.test(file)) parsed = parseYarnLock(text);
    else if (/(?:^|\/)pnpm-lock\.ya?ml$/i.test(file)) parsed = parsePnpmLock(text);
    else if (/(?:^|\/)package-lock\.json$/i.test(file)) parsed = parsePackageLock(text);
    if (parsed) parsed.forEach((name) => packages.add(name));
  }
  return packages;
}

module.exports = {
  parseYarnLock,
  parsePnpmLock,
  parsePackageLock,
  parseElementsTypeJson,
  collectLockfilePackages,
};
