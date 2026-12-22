/**
 * 前端源码静态扫描辅助：
 * - 去掉注释（保留字符串字面量，供提取 import/require 的模块名）；
 * - 打码（注释、字符串、模板字符串内容替换为空格，保留换行与下标），
 *   供关键字/成员调用检测，避免把注释或字符串里的文字当成代码；
 * - 提取静态 import/export、副作用 import、require()、动态 import()，
 *   以及具名导入的符号列表。
 *
 * 只做规则需要的轻量解析，不替代 TypeScript/Babel 编译器。
 */

const { builtinModules } = require('module');

const BUILTINS = new Set(builtinModules);
const DEFAULT_ALIAS_PREFIXES = ['@src/', '@/'];
const SOURCE_EXT_RE = /\.(?:[cm]?[jt]sx?)$/i;

function isSourceFile(filePath) {
  return typeof filePath === 'string' && SOURCE_EXT_RE.test(filePath);
}

function isBuiltinModule(specifier) {
  if (typeof specifier !== 'string' || !specifier) return false;
  if (specifier.startsWith('node:')) return true;
  if (BUILTINS.has(specifier)) return true;
  const first = specifier.split('/')[0];
  return BUILTINS.has(first);
}

/**
 * @param {string} code
 * @param {boolean} maskStrings true：字符串/模板内容也替换为空格；false：只去掉注释
 */
function transform(code, maskStrings) {
  const source = typeof code === 'string' ? code : '';
  const out = [];
  const n = source.length;
  let state = 'normal';
  let i = 0;

  const masked = (ch) => {
    if (!maskStrings) return ch;
    return ch === '\n' || ch === '\r' ? ch : ' ';
  };

  while (i < n) {
    const ch = source[i];
    const next = source[i + 1];

    if (state === 'normal') {
      if (ch === '/' && next === '/') {
        out.push(' ', ' ');
        i += 2;
        state = 'lineComment';
        continue;
      }
      if (ch === '/' && next === '*') {
        out.push(' ', ' ');
        i += 2;
        state = 'blockComment';
        continue;
      }
      if (ch === '"' || ch === "'") {
        out.push(masked(ch));
        i += 1;
        state = ch === '"' ? 'double' : 'single';
        continue;
      }
      if (ch === '`') {
        out.push(masked(ch));
        i += 1;
        state = 'template';
        continue;
      }
      out.push(ch);
      i += 1;
      continue;
    }

    if (state === 'lineComment') {
      if (ch === '\n') {
        out.push('\n');
        state = 'normal';
      } else {
        out.push(' ');
      }
      i += 1;
      continue;
    }

    if (state === 'blockComment') {
      if (ch === '*' && next === '/') {
        out.push(' ', ' ');
        i += 2;
        state = 'normal';
      } else {
        out.push(ch === '\n' || ch === '\r' ? ch : ' ');
        i += 1;
      }
      continue;
    }

    // 字符串 / 模板字符串内部
    if (ch === '\\') {
      out.push(masked(ch));
      if (i + 1 < n) out.push(masked(source[i + 1]));
      i += 2;
      continue;
    }
    const closing = (state === 'double' && ch === '"')
      || (state === 'single' && ch === "'")
      || (state === 'template' && ch === '`');
    if (closing) {
      out.push(masked(ch));
      i += 1;
      state = 'normal';
      continue;
    }
    out.push(masked(ch));
    i += 1;
  }
  return out.join('');
}

/** 去掉注释，保留字符串内容 */
function stripComments(code) {
  return transform(code, false);
}

/** 注释、字符串、模板字符串内容全部替换为空格（保留换行与字符下标） */
function maskNonCode(code) {
  return transform(code, true);
}

function lineNumberAt(content, index) {
  if (typeof content !== 'string' || index < 0) return 1;
  let line = 1;
  for (let i = 0; i < index && i < content.length; i += 1) {
    if (content[i] === '\n') line += 1;
  }
  return line;
}

function lineTextAt(content, line) {
  if (typeof content !== 'string' || !line) return '';
  const text = content.split(/\r?\n/)[line - 1] || '';
  return text.trim().slice(0, 240);
}

function parseNamedSymbols(clause) {
  const brace = clause.match(/\{([\s\S]*?)\}/);
  if (!brace) return [];
  const symbols = [];
  for (const rawItem of brace[1].split(',')) {
    let item = rawItem.trim();
    if (!item) continue;
    item = item.replace(/^type\s+/, '').trim();
    const asMatch = item.match(/^([A-Za-z_$][\w$]*)\s+as\s+[A-Za-z_$][\w$]*$/);
    const name = asMatch ? asMatch[1] : item;
    if (/^[A-Za-z_$][\w$]*$/.test(name)) symbols.push(name);
  }
  return symbols;
}

/**
 * 提取一个源码文件中的模块导入。
 * @returns {Array<{specifier:string, symbols:string[], kind:string, line:number}>}
 */
function extractImports(code) {
  if (typeof code !== 'string' || !code) return [];
  const cleaned = stripComments(code);
  const masked = maskNonCode(code);
  const found = [];

  const keywordAt = (index, word) => masked.slice(index, index + word.length) === word;

  // import ... from 'x' / export ... from 'x'
  const staticRe = /\b(?:import|export)\s+(?:type\s+)?([^'";]*?)\s+from\s*['"]([^'"]+)['"]/g;
  let match;
  while ((match = staticRe.exec(cleaned)) !== null) {
    const keyword = match[0].startsWith('export') ? 'export' : 'import';
    if (!keywordAt(match.index, keyword)) continue;
    const clause = match[1] || '';
    found.push({
      specifier: match[2],
      symbols: parseNamedSymbols(clause),
      kind: 'static',
      line: lineNumberAt(code, match.index),
    });
  }

  // import 'x'（副作用导入）
  const sideEffectRe = /\bimport\s*['"]([^'"]+)['"]/g;
  while ((match = sideEffectRe.exec(cleaned)) !== null) {
    if (!keywordAt(match.index, 'import')) continue;
    found.push({
      specifier: match[1],
      symbols: [],
      kind: 'side-effect',
      line: lineNumberAt(code, match.index),
    });
  }

  // require('x') / import('x')
  const callRe = /\b(require|import)\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
  while ((match = callRe.exec(cleaned)) !== null) {
    if (!keywordAt(match.index, match[1])) continue;
    found.push({
      specifier: match[2],
      symbols: [],
      kind: match[1] === 'require' ? 'require' : 'dynamic',
      line: lineNumberAt(code, match.index),
    });
  }

  found.sort((a, b) => a.line - b.line);
  return found;
}

/** 取裸导入的 npm 包名；相对路径、内部别名、Node 内置模块返回 null */
function getPackageName(specifier, aliasPrefixes = []) {
  if (typeof specifier !== 'string' || !specifier) return null;
  const spec = specifier.trim();
  if (!spec || spec.startsWith('.') || spec.startsWith('/') || spec.startsWith('~')) return null;
  if (spec.startsWith('node:')) return null;
  for (const prefix of [...DEFAULT_ALIAS_PREFIXES, ...(aliasPrefixes || [])]) {
    if (prefix && spec.startsWith(prefix)) return null;
  }
  if (spec.startsWith('@')) {
    const parts = spec.split('/');
    if (parts.length < 2 || !parts[0].slice(1) || !parts[1]) return null;
    return `${parts[0]}/${parts[1]}`;
  }
  const first = spec.split('/')[0];
  return first || null;
}

module.exports = {
  isSourceFile,
  isBuiltinModule,
  stripComments,
  maskNonCode,
  lineNumberAt,
  lineTextAt,
  extractImports,
  getPackageName,
};
