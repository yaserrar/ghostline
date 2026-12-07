// What Ghostline knows about the project: its dependencies, the names each file defines, and
// where to find the code behind a name. Pure helpers with no VS Code imports, so they can be
// unit-tested with plain Node. src/workspace.ts feeds them the workspace's files.

import { posix } from 'node:path';

// ---------------------------------------------------------------------------------------------
// Globs

/**
 * A small glob matcher for paths relative to the workspace, with `/` separators.
 * Supports `**`, `*`, `?` and `{a,b}`; a pattern without a `/` matches the file name anywhere.
 */
export function globToRegExp(glob: string): RegExp {
  let g = glob.trim();
  if (!g.includes('/')) g = `**/${g}`;
  let re = '';
  let depth = 0;
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === '*' && g[i + 1] === '*') {
      if (g[i + 2] === '/') {
        re += '(?:.*/)?';
        i += 2;
      } else {
        re += '.*';
        i += 1;
      }
    } else if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else if (c === '{') {
      re += '(?:';
      depth++;
    } else if (c === '}' && depth > 0) {
      re += ')';
      depth--;
    } else if (c === ',' && depth > 0) re += '|';
    else re += c.replace(/[.+^$()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`, 'i');
}

export function makeMatcher(globs: string[]): (relativePath: string) => boolean {
  const res = globs.filter((g) => g.trim()).map(globToRegExp);
  return (p) => {
    const path = p.replace(/\\/g, '/');
    return res.some((re) => re.test(path));
  };
}

/** Folders that hold generated or third-party code: never scanned. */
export const SKIP_DIRS = [
  'node_modules', '.git', 'dist', 'build', 'out', '.venv', 'venv', 'env', '__pycache__', '.next', '.nuxt',
  'target', 'vendor', '.dart_tool', 'coverage', '.vscode-test', '.idea', '.gradle', 'Pods', '.mypy_cache',
  '.pytest_cache', '.tox', 'site-packages', '.turbo', '.cache', 'bin', 'obj',
];

// ---------------------------------------------------------------------------------------------
// Dependencies

export const MANIFESTS = [
  'package.json', 'pyproject.toml', 'requirements.txt', 'requirements-dev.txt', 'Pipfile', 'go.mod',
  'Cargo.toml', 'pubspec.yaml', 'Gemfile', 'composer.json',
];

export function isManifest(path: string): boolean {
  const name = posix.basename(path);
  return MANIFESTS.includes(name) || /^requirements[\w.-]*\.txt$/.test(name);
}

/** Section of a TOML file: the lines after `[name]` up to the next `[...]` header. */
function tomlSection(text: string, name: string): string {
  const lines = text.split('\n');
  const start = lines.findIndex((l) => l.trim() === `[${name}]`);
  if (start < 0) return '';
  const out: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (/^\s*\[/.test(line) && !/^\s*\[\s*"/.test(line)) break;
    out.push(line);
  }
  return out.join('\n');
}

const tomlKeys = (section: string) =>
  [...section.matchAll(/^\s*([A-Za-z0-9_.-]+)\s*=/gm)].map((m) => m[1]).filter((k) => k !== 'python');

const pyName = (spec: string) => spec.trim().replace(/^["']|["']$/g, '').split(/[\s<>=~!;[\]@(]/)[0];

/** Package names a manifest lists. Unknown files give an empty list. */
export function parseManifest(path: string, text: string): string[] {
  const name = posix.basename(path);
  try {
    if (name === 'package.json' || name === 'composer.json') {
      const j = JSON.parse(text) as Record<string, Record<string, string> | undefined>;
      const keys = name === 'package.json' ? ['dependencies', 'devDependencies', 'peerDependencies'] : ['require', 'require-dev'];
      return keys.flatMap((k) => Object.keys(j[k] ?? {})).filter((d) => d !== 'php' && !d.startsWith('ext-'));
    }
  } catch {
    return [];
  }
  if (/^requirements[\w.-]*\.txt$/.test(name)) {
    return text
      .split('\n')
      .map((l) => l.replace(/#.*/, '').trim())
      .filter((l) => l && !l.startsWith('-'))
      .map(pyName)
      .filter(Boolean);
  }
  if (name === 'pyproject.toml') {
    const deps: string[] = [];
    const project = tomlSection(text, 'project');
    const arr = /^\s*dependencies\s*=\s*\[([\s\S]*?)\]/m.exec(project);
    if (arr) deps.push(...[...arr[1].matchAll(/["']([^"']+)["']/g)].map((m) => pyName(m[1])));
    deps.push(...tomlKeys(tomlSection(text, 'tool.poetry.dependencies')));
    for (const m of text.matchAll(/^\[tool\.poetry\.group\.[\w-]+\.dependencies\]$/gm)) {
      deps.push(...tomlKeys(tomlSection(text, m[0].slice(1, -1))));
    }
    return deps.filter(Boolean);
  }
  if (name === 'Pipfile') return [...tomlKeys(tomlSection(text, 'packages')), ...tomlKeys(tomlSection(text, 'dev-packages'))];
  if (name === 'Cargo.toml') return [...tomlKeys(tomlSection(text, 'dependencies')), ...tomlKeys(tomlSection(text, 'dev-dependencies'))];
  if (name === 'go.mod') {
    const deps: string[] = [];
    for (const m of text.matchAll(/^require\s*\(([\s\S]*?)^\)/gm)) {
      for (const line of m[1].split('\n')) {
        const dep = line.replace(/\/\/.*/, '').trim().split(/\s+/)[0];
        if (dep) deps.push(dep);
      }
    }
    for (const m of text.matchAll(/^require\s+([^\s(]+)/gm)) deps.push(m[1]);
    return deps;
  }
  if (name === 'pubspec.yaml') {
    const deps: string[] = [];
    let inDeps = false;
    for (const line of text.split('\n')) {
      if (/^(dependencies|dev_dependencies):\s*$/.test(line)) inDeps = true;
      else if (/^\S/.test(line)) inDeps = false;
      else if (inDeps) {
        const m = /^ {2}([A-Za-z0-9_]+):/.exec(line);
        if (m && m[1] !== 'flutter' && m[1] !== 'sdk') deps.push(m[1]);
      }
    }
    return deps;
  }
  if (name === 'Gemfile') return [...text.matchAll(/^\s*gem\s+['"]([^'"]+)['"]/gm)].map((m) => m[1]);
  return [];
}

// ---------------------------------------------------------------------------------------------
// Names a file defines

export interface SymbolDef {
  name: string;
  /** 0-based line of the definition. */
  line: number;
  kind: 'function' | 'class' | 'value';
  /** A short connection-string value, shown in the overview (`sqlite:///./app.db`). */
  value?: string;
}

const EXT_LANG: Record<string, string> = {
  '.py': 'py', '.pyi': 'py',
  '.ts': 'js', '.tsx': 'js', '.js': 'js', '.jsx': 'js', '.mjs': 'js', '.cjs': 'js', '.mts': 'js', '.cts': 'js', '.vue': 'js', '.svelte': 'js',
  '.go': 'go', '.rs': 'rs',
  '.java': 'class', '.kt': 'class', '.kts': 'class', '.cs': 'class', '.swift': 'class', '.dart': 'class', '.scala': 'class',
  '.rb': 'rb', '.php': 'php',
  '.c': 'c', '.h': 'c', '.cpp': 'c', '.hpp': 'c', '.cc': 'c', '.hh': 'c', '.m': 'c', '.mm': 'c',
};

/** The language family of a file, from its extension; undefined when we don't read that kind of file. */
export function langOf(path: string): string | undefined {
  return EXT_LANG[posix.extname(path).toLowerCase()];
}

export const CODE_EXTENSIONS = Object.keys(EXT_LANG).map((e) => e.slice(1));

type Rule = [RegExp, SymbolDef['kind']];

const RULES: Record<string, Rule[]> = {
  py: [
    [/^(?:async\s+)?def\s+([A-Za-z_]\w*)/, 'function'],
    [/^class\s+([A-Za-z_]\w*)/, 'class'],
    [/^([A-Za-z_]\w*)\s*(?::[^=]+)?=(?!=)/, 'value'],
  ],
  js: [
    [/^export\s+(?:default\s+)?(?:declare\s+)?(?:async\s+)?function\*?\s+([A-Za-z_$][\w$]*)/, 'function'],
    [/^export\s+(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?(?:class|interface|type|enum)\s+([A-Za-z_$][\w$]*)/, 'class'],
    [/^export\s+(?:declare\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)/, 'value'],
    [/^(?:async\s+)?function\*?\s+([A-Za-z_$][\w$]*)/, 'function'],
    [/^(?:abstract\s+)?(?:class|interface|type|enum)\s+([A-Za-z_$][\w$]*)/, 'class'],
    [/^(?:const|let|var)\s+([A-Za-z_$][\w$]*)/, 'value'],
  ],
  go: [
    [/^func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)/, 'function'],
    [/^type\s+([A-Za-z_]\w*)/, 'class'],
    [/^(?:var|const)\s+([A-Za-z_]\w*)/, 'value'],
  ],
  rs: [
    [/^(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?fn\s+([A-Za-z_]\w*)/, 'function'],
    [/^(?:pub(?:\([^)]*\))?\s+)?(?:struct|enum|trait|type|union)\s+([A-Za-z_]\w*)/, 'class'],
    [/^(?:pub(?:\([^)]*\))?\s+)?(?:const|static)\s+([A-Za-z_]\w*)/, 'value'],
  ],
  class: [[/^\s*(?:[\w@]+\s+)*(?:class|interface|enum|record|struct|protocol|object|mixin|trait)\s+([A-Za-z_]\w*)/, 'class']],
  rb: [
    [/^\s*(?:class|module)\s+([A-Z][\w:]*)/, 'class'],
    [/^\s{0,2}def\s+(?:self\.)?([a-z_]\w*[?!]?)/, 'function'],
  ],
  php: [
    [/^\s*(?:abstract\s+|final\s+)?(?:class|interface|trait|enum)\s+([A-Za-z_]\w*)/, 'class'],
    [/^function\s+([A-Za-z_]\w*)/, 'function'],
  ],
  c: [
    [/^(?:typedef\s+)?(?:struct|class|enum|union)\s+([A-Za-z_]\w*)\s*[{:]/, 'class'],
    [/^#define\s+([A-Za-z_]\w*)/, 'value'],
  ],
};

/** Names that say nothing about a project. */
const BORING = new Set(['main', 'app', 'default', 'module', 'exports', '__all__', 'logger', 'log', 'router', 'config']);

/** A value worth showing: a connection string such as `sqlite:///./app.db`, with any password hidden. */
function connectionValue(rest: string): string | undefined {
  const m = /^\s*(?::[^=]+)?=\s*(?:\w+\()?\s*f?["'`]([a-z][a-z0-9+.-]*:\/\/[^"'`\s]{0,80})["'`]/i.exec(rest);
  if (!m) return undefined;
  return m[1].replace(/\/\/[^/@\s]+@/, '//***@');
}

const SECRET_NAME = /key|secret|token|passw|pwd|credential|auth/i;

/** Top-level names a file defines, found with per-language patterns (fast, no language server). */
export function topLevelSymbols(path: string, text: string): SymbolDef[] {
  const lang = langOf(path);
  const rules = lang ? RULES[lang] : undefined;
  if (!rules) return [];
  const out: SymbolDef[] = [];
  const seen = new Set<string>();
  const lines = text.split('\n');
  for (let i = 0; i < lines.length && out.length < 200; i++) {
    const line = lines[i];
    if (!line || line.length > 400) continue;
    for (const [re, kind] of rules) {
      const m = re.exec(line);
      if (!m) continue;
      const name = m[1];
      if (seen.has(name) || name.length < 2) break;
      seen.add(name);
      const def: SymbolDef = { name, line: i, kind };
      if (kind === 'value' && !SECRET_NAME.test(name)) {
        const value = connectionValue(line.slice(m.index + m[0].length - (lang === 'py' ? 1 : 0)));
        if (value) def.value = value;
      }
      out.push(def);
      break;
    }
  }
  return out;
}

/** Names worth listing in the overview: public ones, plus every name in Python (no `export` there). */
function shownSymbols(path: string, text: string | undefined, defs: SymbolDef[]): SymbolDef[] {
  const lang = langOf(path);
  return defs.filter((d) => {
    if (d.name.startsWith('_') || BORING.has(d.name)) return false;
    if (lang === 'js' && text !== undefined) {
      const line = text.split('\n', d.line + 1)[d.line] ?? '';
      return line.startsWith('export');
    }
    if (lang === 'py' && d.kind === 'value') return /^[A-Z][A-Z0-9_]*$/.test(d.name) || d.value !== undefined || /^[A-Z]/.test(d.name);
    return true;
  });
}

// ---------------------------------------------------------------------------------------------
// The overview in the system prompt

export interface IndexedFile {
  path: string;
  symbols: SymbolDef[];
  /** Set for JS/TS files, to tell exported names from local ones. */
  text?: string;
}

export interface SummaryInput {
  /** Package names per manifest path. */
  manifests: { path: string; deps: string[] }[];
  files: IndexedFile[];
  /** Other files at the top of each folder (alembic.ini, Dockerfile, ...). */
  rootFiles: string[];
  /** Rough size limit, in characters. */
  budget?: number;
}

function formatSymbol(d: SymbolDef): string {
  if (d.value) return `${d.name} = "${d.value}"`;
  return d.kind === 'function' ? `${d.name}()` : d.name;
}

/**
 * A compact overview of the project for the system prompt: dependencies, then each code file
 * with the names it defines, e.g. `app/database.py: DATABASE_URL = "sqlite:///./app.db", engine, Base`.
 * Shallow paths come first; what doesn't fit the budget is counted, not listed.
 */
export function buildSummary({ manifests, files, rootFiles, budget = 6000 }: SummaryInput): string {
  const parts: string[] = [];
  const deps = manifests
    .filter((m) => m.deps.length)
    .map((m) => {
      const list = [...new Set(m.deps)];
      const shown = list.slice(0, 40).join(', ');
      return `${m.path}: ${shown}${list.length > 40 ? `, … (${list.length - 40} more)` : ''}`;
    });
  if (deps.length) parts.push(`Dependencies:\n${deps.join('\n')}`);
  if (rootFiles.length) parts.push(`Other files: ${rootFiles.slice(0, 30).join(', ')}`);

  const sorted = [...files].sort((a, b) => {
    const da = a.path.split('/').length;
    const db = b.path.split('/').length;
    return da - db || a.path.localeCompare(b.path);
  });
  let used = parts.join('\n\n').length;
  const lines: string[] = [];
  let skipped = 0;
  for (const f of sorted) {
    const shown = shownSymbols(f.path, f.text, f.symbols);
    const names = shown.slice(0, 12).map(formatSymbol).join(', ');
    const line = `${f.path}${names ? `: ${names}${shown.length > 12 ? ', …' : ''}` : ''}`;
    if (used + line.length + 1 > budget) {
      skipped++;
      continue;
    }
    lines.push(line);
    used += line.length + 1;
  }
  if (lines.length) parts.push(`Files and the names they define:\n${lines.join('\n')}${skipped ? `\n… and ${skipped} more files` : ''}`);
  return parts.join('\n\n');
}

// ---------------------------------------------------------------------------------------------
// Code behind a name

/**
 * The lines of a definition: comments and decorators just above it, then the definition up to
 * the next top-level line or `maxLines`.
 */
export function definitionWindow(text: string, line: number, maxLines = 15): string {
  const lines = text.split('\n');
  let start = line;
  while (start > 0 && line - start < 4 && /^\s*(@|#(?!include)|\/\/|\/\*|\*|\/\/\/|""")/.test(lines[start - 1])) start--;
  let end = line + 1;
  while (end < lines.length && end - line < maxLines) {
    const l = lines[end];
    // A new top-level statement after the definition's body has started ends it, but a closing
    // bracket at column 0 belongs to it.
    if (l && /^\S/.test(l) && !/^[)}\]]/.test(l) && end > line + 1) break;
    if (/^[)}\]]/.test(l)) {
      end++;
      break;
    }
    end++;
  }
  return lines.slice(start, end).join('\n').trimEnd();
}

/** Identifiers in `text`, nearest the end first, without repeats. */
export function identifiersNearEnd(text: string): string[] {
  const all = text.match(/[A-Za-z_$][\w$]{2,}/g) ?? [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (let i = all.length - 1; i >= 0; i--) {
    if (!seen.has(all[i])) {
      seen.add(all[i]);
      out.push(all[i]);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Imports

/** Module specifiers a file imports, as written. */
export function importSpecifiers(path: string, text: string): string[] {
  const lang = langOf(path);
  const out: string[] = [];
  if (lang === 'py') {
    for (const m of text.matchAll(/^\s*from\s+(\.*[\w.]*)\s+import\s+\(?([^)\n#]*)/gm)) {
      out.push(m[1]);
      // `from app import models` imports the module app/models.py.
      for (const name of m[2].split(',')) {
        const n = name.trim().split(/\s+/)[0];
        if (/^\w+$/.test(n)) out.push(`${m[1]}${m[1].endsWith('.') ? '' : '.'}${n}`);
      }
    }
    for (const m of text.matchAll(/^\s*import\s+([\w.]+(?:\s*,\s*[\w.]+)*)/gm)) out.push(...m[1].split(/\s*,\s*/));
  } else if (lang === 'js') {
    for (const m of text.matchAll(/(?:from\s+|import\s*\(\s*|require\s*\(\s*|^import\s+)["'`]([^"'`]+)["'`]/gm)) out.push(m[1]);
  }
  return [...new Set(out)];
}

const JS_EXT = ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.vue', '.svelte'];

/**
 * The workspace file an import refers to, or undefined for packages and anything not found.
 * @param from the importing file's workspace path
 * @param known every indexed workspace path
 */
export function resolveImport(from: string, spec: string, known: Set<string>): string | undefined {
  const lang = langOf(from);
  const dir = posix.dirname(from);
  if (lang === 'py') {
    const dots = /^\.*/.exec(spec)![0].length;
    const rest = spec.slice(dots).replace(/\./g, '/');
    const bases: string[] = [];
    if (dots > 0) {
      let base = dir;
      for (let i = 1; i < dots; i++) base = posix.dirname(base);
      bases.push(base === '.' ? '' : base);
    } else {
      // Absolute imports: from the workspace root, a src/ folder, or any folder above the file.
      bases.push('', 'src');
      for (let d = dir; d && d !== '.'; d = posix.dirname(d)) bases.push(d);
    }
    for (const base of bases) {
      const p = posix.join(base, rest);
      for (const c of [`${p}.py`, `${p}/__init__.py`]) {
        const norm = c.replace(/^\.?\//, '');
        if (known.has(norm)) return norm;
      }
    }
    return undefined;
  }
  if (lang === 'js') {
    let p: string;
    if (spec.startsWith('.')) p = posix.join(dir, spec);
    else if (spec.startsWith('@/') || spec.startsWith('~/')) p = posix.join('src', spec.slice(2));
    else return undefined;
    p = p.replace(/^\.\//, '');
    const stem = p.replace(/\.(js|mjs|cjs|jsx)$/, '');
    const tries = [p, ...JS_EXT.map((e) => stem + e), ...JS_EXT.map((e) => `${p}/index${e}`)];
    return tries.find((t) => known.has(t));
  }
  return undefined;
}
