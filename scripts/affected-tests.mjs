import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, posix, resolve } from 'node:path';

const require = createRequire(import.meta.url);
const SOURCE_EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'];
const ASSET_EXTENSIONS = ['.json', '.css', '.md'];
const RESOLVE_EXTENSIONS = [...SOURCE_EXTENSIONS, ...ASSET_EXTENSIONS];
const SCAN_EXT_RE = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/i;
const TEST_FILE_RE = /\.test\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/i;
const SKIP_DIRS = new Set(['node_modules', 'dist', 'out', '.git']);

export const DEFAULT_HIGH_FAN_IN_LIMIT = 120;

let cachedTs;
function loadTsAst() {
  if (cachedTs !== undefined) return cachedTs;
  try {
    cachedTs = require('typescript-ast');
  } catch {
    cachedTs = null;
  }
  return cachedTs;
}

function getScriptKind(ts, filePath) {
  const lower = filePath.toLowerCase();
  if (lower.endsWith('.tsx')) return ts.ScriptKind.TSX;
  if (lower.endsWith('.jsx')) return ts.ScriptKind.JSX;
  if (lower.endsWith('.ts') || lower.endsWith('.mts') || lower.endsWith('.cts')) {
    return ts.ScriptKind.TS;
  }
  return ts.ScriptKind.JS;
}

function normalizeScriptForComparison(filePath, source) {
  const ts = loadTsAst();
  if (!ts) return null;
  const sf = ts.createSourceFile(
    filePath,
    source,
    ts.ScriptTarget.Latest,
    false,
    getScriptKind(ts, filePath),
  );
  if (sf.parseDiagnostics?.length > 0) return null;
  const printer = ts.createPrinter({ removeComments: true });
  return printer.printFile(sf);
}

function normalizeCssForComparison(source) {
  const parts = [];
  let raw = '';
  let quote = '';
  const flushRaw = () => {
    if (!raw) return;
    parts.push({ quoted: false, text: raw });
    raw = '';
  };

  for (let i = 0; i < source.length; i++) {
    const ch = source[i];
    const next = source[i + 1];
    if (quote) {
      raw += ch;
      if (ch === '\\' && next !== undefined) {
        raw += next;
        i++;
      } else if (ch === quote) {
        quote = '';
        parts.push({ quoted: true, text: raw });
        raw = '';
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      flushRaw();
      quote = ch;
      raw = ch;
      continue;
    }
    if (ch === '/' && next === '*') {
      const end = source.indexOf('*/', i + 2);
      if (end === -1) break;
      // 注释可能充当 token 分隔符，用单个空格占位避免拼接成新选择器。
      raw += ' ';
      i = end + 1;
      continue;
    }
    raw += ch;
  }
  if (raw) parts.push({ quoted: Boolean(quote), text: raw });

  return parts
    .map((part) => {
      if (part.quoted) return part.text;
      // 仅折叠空白并收紧 `{` `}` `;` `,` 两侧空白，保留 `:`、`+`、`-` 与 `(...)` 内的语义空白。
      return part.text.replace(/\s+/g, ' ').replace(/ *([{};,]) */g, '$1');
    })
    .join('')
    .trim();
}

/**
 * 判断文件相对 `baseRef` 是否仅修改了注释、空白或纯格式化（无语义变更）。
 * 文本完全相同（如调用方未改盘做模拟筛选）、缺失、解析失败或测试文件本身均保守返回 `false`。
 */
export function isTriviaOnlyChange(root, filePath, baseRef) {
  const normalized = normalizePath(filePath);
  if (!baseRef || TEST_FILE_RE.test(normalized)) return false;
  const isCss = normalized.toLowerCase().endsWith('.css');
  const isScript = SCAN_EXT_RE.test(normalized);
  if (!isCss && !isScript) return false;

  const fullPath = join(root, normalized);
  if (!existsSync(fullPath)) return false;
  const oldRaw = tryGit(root, 'show', `${baseRef}:${normalized}`);
  if (oldRaw === null) return false;
  let newRaw;
  try {
    newRaw = readFileSync(fullPath, 'utf8');
  } catch {
    return false;
  }
  if (oldRaw === newRaw) return false;

  if (isCss) {
    return normalizeCssForComparison(oldRaw) === normalizeCssForComparison(newRaw);
  }
  const oldNorm = normalizeScriptForComparison(normalized, oldRaw);
  const newNorm = normalizeScriptForComparison(normalized, newRaw);
  return oldNorm !== null && newNorm !== null && oldNorm === newNorm;
}

const JS_TO_TS_EXTS = {
  '.js': ['.ts', '.tsx', '.js', '.jsx'],
  '.jsx': ['.tsx', '.jsx'],
  '.mjs': ['.mts', '.mjs'],
  '.cjs': ['.cts', '.cjs'],
};

const FULL_RERUN_ROOT_FILES = new Set(['pnpm-lock.yaml', 'tsconfig.base.json']);

const ROOT_MANIFEST_RUNTIME_KEYS = [
  'type',
  'exports',
  'imports',
  'main',
  'module',
  'types',
  'dependencies',
  'devDependencies',
  'peerDependencies',
  'optionalDependencies',
  'overrides',
  'pnpm',
  'workspaces',
  'engines',
  'packageManager',
];

function normalizePath(filePath) {
  return filePath.replaceAll('\\', '/').replace(/^\.\//, '');
}

function tryGit(root, ...args) {
  try {
    return execFileSync('git', ['-C', root, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch {
    return null;
  }
}

function readJsonIfExists(filePath) {
  try {
    return JSON.parse(readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function collectFiles(dir, root, filterRe, out) {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      collectFiles(full, root, filterRe, out);
    } else if (filterRe.test(entry.name)) {
      out.push(normalizePath(full.slice(root.length + 1)));
    }
  }
}

function extractExportTarget(target) {
  if (typeof target === 'string') return target;
  if (!target || typeof target !== 'object') return null;
  for (const key of ['import', 'default', 'types', 'require', 'development', 'production']) {
    const found = extractExportTarget(target[key]);
    if (found) return found;
  }
  return null;
}

function buildExportsMap(manifest) {
  const map = new Map();
  if (!manifest || typeof manifest !== 'object') return map;
  const { exports: pkgExports, main, module: mod, types } = manifest;
  if (typeof pkgExports === 'string') {
    map.set('.', pkgExports);
  } else if (pkgExports && typeof pkgExports === 'object') {
    for (const [subpath, target] of Object.entries(pkgExports)) {
      if (!subpath.startsWith('.')) {
        const rootTarget = extractExportTarget(pkgExports);
        if (rootTarget) map.set('.', rootTarget);
        break;
      }
      const resolved = extractExportTarget(target);
      if (resolved) map.set(subpath, resolved);
    }
  }
  if (!map.has('.')) {
    const fallback = mod || main || types;
    if (typeof fallback === 'string') map.set('.', fallback);
  }
  return map;
}

function loadWorkspacePackages(root) {
  const packages = new Map();
  const byDir = new Map();
  for (const parent of ['packages', 'apps', 'vendor/weqbot/packages']) {
    const parentDir = join(root, parent);
    if (!existsSync(parentDir)) continue;
    for (const entry of readdirSync(parentDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const pkgDir = normalizePath(`${parent}/${entry.name}`);
      const manifest = readJsonIfExists(join(root, pkgDir, 'package.json'));
      if (!manifest?.name) continue;
      const info = {
        name: manifest.name,
        dir: pkgDir,
        manifest,
        exportsMap: buildExportsMap(manifest),
        allDeps: new Set([
          ...Object.keys(manifest.dependencies ?? {}),
          ...Object.keys(manifest.devDependencies ?? {}),
          ...Object.keys(manifest.peerDependencies ?? {}),
          ...Object.keys(manifest.optionalDependencies ?? {}),
        ]),
      };
      packages.set(manifest.name, info);
      byDir.set(pkgDir, info);
    }
  }
  return { packages, byDir };
}

/**
 * 计算受影响且需要运行 `tsc --noEmit` 的 `packages/*` 目录（含传递依赖方）。
 */
export function resolveAffectedPackageDirs(root, touchedPackageDirs) {
  const { packages, byDir } = loadWorkspacePackages(root);
  const reverseDeps = new Map();
  for (const info of packages.values()) {
    if (!info.dir.startsWith('packages/')) continue;
    for (const dep of info.allDeps) {
      if (!packages.has(dep)) continue;
      if (!reverseDeps.has(dep)) reverseDeps.set(dep, new Set());
      reverseDeps.get(dep).add(info.name);
    }
  }

  const queue = [];
  const visited = new Set();
  for (const dirName of touchedPackageDirs) {
    const info = byDir.get(normalizePath(`packages/${dirName}`));
    if (!info || visited.has(info.name)) continue;
    visited.add(info.name);
    queue.push(info.name);
  }

  while (queue.length > 0) {
    const current = queue.shift();
    for (const dependent of reverseDeps.get(current) ?? []) {
      if (visited.has(dependent)) continue;
      visited.add(dependent);
      queue.push(dependent);
    }
  }

  return [...visited]
    .map((name) => packages.get(name))
    .filter((info) => info?.manifest?.scripts?.typecheck)
    .map((info) => info.dir)
    .sort();
}

function isAllTypeOnlyClause(clause) {
  const trimmed = clause.trim();
  if (!trimmed) return false;
  if (/^type\s+/.test(trimmed)) return true;
  const braceStart = trimmed.indexOf('{');
  const braceEnd = trimmed.lastIndexOf('}');
  if (braceStart === -1 || braceEnd <= braceStart) return false;
  // 处理 `import Foo, { type Bar } from './x'` 或 `import type { A, B } from './x'`
  const beforeBrace = trimmed.slice(0, braceStart).trim();
  if (beforeBrace && !/^type$/.test(beforeBrace)) return false;
  const inner = trimmed.slice(braceStart + 1, braceEnd);
  const items = inner
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);
  return items.length > 0 && items.every((item) => /^type\s+/.test(item));
}

const STATEMENT_IMPORT_RE =
  /(?:^|[;\n])[ \t]*(?:import|export)[ \t]+((?:type[ \t]+)?(?:\*[ \t]+as[ \t]+[\w$]+|\*|\{[^}]*\}|[\w$]+(?:[ \t]*,[ \t]*(?:\{[^}]*\}|\*[ \t]+as[ \t]+[\w$]+))?)[ \t]+from[ \t]+)?['"]([^'"\n]+)['"]/g;
const DYNAMIC_CALL_RE =
  /(?:(?:await|return|void)[ \t]+|[=:,(\s;])(import|require)\s*\(\s*['"]([^'"\n]+)['"]\s*[,)]/g;
const VITEST_MOCK_RE = /\bvi\.(?:mock|doMock|importActual|importMock)\s*\(\s*['"]([^'"\n]+)['"]/g;

function stripCommentsLightly(source) {
  // 仅清除独立 `//` 注释行与不含引号的块注释，避免把字符串字面量里的 `/*` 当注释吞掉 import。
  return source
    .replace(/\/\*[^'"`]*?\*\//g, (match) => match.replace(/[^\n]/g, ' '))
    .replace(/^[ \t]*\/\/[^\n]*/gm, '');
}

/**
 * 提取文件中的运行时模块依赖（跳过纯 `import type` / `export type`）。
 */
export function extractRuntimeSpecifiers(source) {
  const text = stripCommentsLightly(source);
  const specs = new Set();

  for (const match of text.matchAll(STATEMENT_IMPORT_RE)) {
    const clause = match[1];
    const spec = match[2];
    if (!spec) continue;
    if (clause) {
      const fromIndex = clause.lastIndexOf('from');
      const head = fromIndex >= 0 ? clause.slice(0, fromIndex) : clause;
      if (isAllTypeOnlyClause(head)) continue;
    }
    specs.add(spec);
  }

  for (const match of text.matchAll(DYNAMIC_CALL_RE)) {
    const start = match.index ?? 0;
    const prefix = text.slice(Math.max(0, start - 16), start + 1);
    if (/(?:type|typeof)[ \t]+$/.test(prefix)) continue;
    specs.add(match[2]);
  }

  for (const match of text.matchAll(VITEST_MOCK_RE)) {
    specs.add(match[1]);
  }

  return [...specs];
}

function resolveCandidateFile(candidate, fileSet, root) {
  const norm = normalizePath(posix.normalize(candidate));
  if (fileSet.has(norm)) return norm;

  const ext = posix.extname(norm).toLowerCase();
  const mappedExts = JS_TO_TS_EXTS[ext];
  if (mappedExts) {
    const stem = norm.slice(0, -ext.length);
    for (const nextExt of mappedExts) {
      const alt = `${stem}${nextExt}`;
      if (fileSet.has(alt)) return alt;
    }
  }

  if (!ext || !RESOLVE_EXTENSIONS.includes(ext)) {
    for (const nextExt of RESOLVE_EXTENSIONS) {
      const alt = `${norm}${nextExt}`;
      if (fileSet.has(alt)) return alt;
    }
    for (const nextExt of SOURCE_EXTENSIONS) {
      const alt = `${norm}/index${nextExt}`;
      if (fileSet.has(alt)) return alt;
    }
  }

  // 对资源文件或已删除文件，若实际存在则返回规范路径，否则保留原候选路径以匹配删改文件。
  if (existsSync(join(root, norm))) return norm;
  if (ext && RESOLVE_EXTENSIONS.includes(ext)) return norm;
  return `${norm}.ts`;
}

function resolveSpecifier(rawSpec, fromFile, packages, fileSet, root) {
  const spec = rawSpec.split(/[?#]/, 1)[0];
  if (!spec) return null;

  if (spec.startsWith('.')) {
    return resolveCandidateFile(posix.join(posix.dirname(fromFile), spec), fileSet, root);
  }
  if (spec.startsWith('@renderer/')) {
    return resolveCandidateFile(
      `apps/desktop/src/renderer/src/${spec.slice('@renderer/'.length)}`,
      fileSet,
      root,
    );
  }
  if (spec.startsWith('@resources/')) {
    return resolveCandidateFile(`resources/${spec.slice('@resources/'.length)}`, fileSet, root);
  }
  if (spec === '@transport') {
    return resolveCandidateFile('apps/desktop/test/support/transport.stub.ts', fileSet, root);
  }
  if (spec.startsWith('@main/')) {
    return resolveCandidateFile(
      `apps/desktop/src/main/${spec.slice('@main/'.length)}`,
      fileSet,
      root,
    );
  }
  if (spec.startsWith('@')) {
    const parts = spec.split('/');
    if (parts.length < 2) return null;
    const pkgName = `${parts[0]}/${parts[1]}`;
    const pkg = packages.get(pkgName);
    if (!pkg) return null;
    const subpath = parts.length === 2 ? '.' : `./${parts.slice(2).join('/')}`;
    const target = pkg.exportsMap.get(subpath);
    if (!target) return null;
    return resolveCandidateFile(posix.join(pkg.dir, target), fileSet, root);
  }
  return null;
}

function diffPackageExportsOnly(root, pkgRelPath, baseRef) {
  if (!baseRef) return null;
  const oldRaw = tryGit(root, 'show', `${baseRef}:${pkgRelPath}`);
  if (!oldRaw) return null;
  let oldJson;
  try {
    oldJson = JSON.parse(oldRaw);
  } catch {
    return null;
  }
  const newJson = readJsonIfExists(join(root, pkgRelPath));
  if (!newJson) return null;

  const stripExports = (obj) => {
    const copy = { ...obj };
    delete copy.exports;
    return JSON.stringify(copy);
  };
  if (stripExports(oldJson) !== stripExports(newJson)) return null;

  const oldMap = buildExportsMap(oldJson);
  const newMap = buildExportsMap(newJson);
  const pkgDir = posix.dirname(pkgRelPath);
  const seeds = new Set();
  for (const key of new Set([...oldMap.keys(), ...newMap.keys()])) {
    const oldTarget = oldMap.get(key);
    const newTarget = newMap.get(key);
    if (oldTarget !== newTarget) {
      if (oldTarget) seeds.add(normalizePath(posix.join(pkgDir, oldTarget)));
      if (newTarget) seeds.add(normalizePath(posix.join(pkgDir, newTarget)));
    }
  }
  return [...seeds];
}

function buildReverseDependencyGraph(root) {
  const { packages, byDir } = loadWorkspacePackages(root);
  const allFiles = [];
  collectFiles(join(root, 'apps/desktop/src'), root, SCAN_EXT_RE, allFiles);
  collectFiles(join(root, 'apps/desktop/test'), root, SCAN_EXT_RE, allFiles);
  const packagesDir = join(root, 'packages');
  if (existsSync(packagesDir)) {
    for (const entry of readdirSync(packagesDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      collectFiles(join(packagesDir, entry.name, 'src'), root, SCAN_EXT_RE, allFiles);
      collectFiles(join(packagesDir, entry.name, 'test'), root, SCAN_EXT_RE, allFiles);
    }
  }
  const fileSet = new Set(allFiles);
  const reverse = new Map();
  const testsByPkgDir = new Map();

  for (const file of allFiles) {
    if (TEST_FILE_RE.test(file)) {
      const pkgDir = file.startsWith('apps/')
        ? file.split('/').slice(0, 2).join('/')
        : file.startsWith('packages/')
          ? file.split('/').slice(0, 2).join('/')
          : '';
      if (pkgDir) {
        if (!testsByPkgDir.has(pkgDir)) testsByPkgDir.set(pkgDir, []);
        testsByPkgDir.get(pkgDir).push(file);
      }
    }

    let source;
    try {
      source = readFileSync(join(root, file), 'utf8');
    } catch {
      continue;
    }
    for (const spec of extractRuntimeSpecifiers(source)) {
      const target = resolveSpecifier(spec, file, packages, fileSet, root);
      if (!target || target === file) continue;
      let importers = reverse.get(target);
      if (!importers) {
        importers = [];
        reverse.set(target, importers);
      }
      importers.push(file);
    }
  }

  return { packages, byDir, fileSet, reverse, testsByPkgDir };
}

function isConfigFileForPkg(file, pkgDir) {
  if (file === `${pkgDir}/vitest.config.ts` || file === `${pkgDir}/vitest.config.mts`) return true;
  if (file === `${pkgDir}/vitest.config.mjs` || file === `${pkgDir}/vitest.config.js`) return true;
  if (file === `${pkgDir}/vite.config.ts` || file === `${pkgDir}/vite.config.mts`) return true;
  if (file.startsWith(`${pkgDir}/tsconfig`) && file.endsWith('.json')) return true;
  return false;
}

function isRootManifestScriptsOnlyChange(root, baseRef) {
  if (!baseRef) return false;
  const oldRaw = tryGit(root, 'show', `${baseRef}:package.json`);
  if (!oldRaw) return false;
  let oldJson;
  try {
    oldJson = JSON.parse(oldRaw);
  } catch {
    return false;
  }
  const newJson = readJsonIfExists(join(root, 'package.json'));
  if (!newJson) return false;
  return ROOT_MANIFEST_RUNTIME_KEYS.every(
    (key) => JSON.stringify(oldJson[key]) === JSON.stringify(newJson[key]),
  );
}

/**
 * 为多个目标包（如 `apps/desktop`、`packages/service`）一次性计算受影响的 Vitest 测试文件。
 */
export function selectAffectedTests(
  root,
  changedFiles,
  targetPkgDirs,
  { baseRef = 'HEAD', deep = false, maxTests = DEFAULT_HIGH_FAN_IN_LIMIT } = {},
) {
  const normalizedChanged = [...new Set(changedFiles.map(normalizePath).filter(Boolean))];
  const results = new Map();

  // 根配置、锁文件或根依赖变更时无法靠静态依赖图缩窄，回退全量单测；仅改 scripts/元信息则放行。
  const rootConfigChanged = normalizedChanged.some(
    (file) =>
      FULL_RERUN_ROOT_FILES.has(file) ||
      (file === 'package.json' && !isRootManifestScriptsOnlyChange(root, baseRef)),
  );
  if (rootConfigChanged) {
    for (const pkgDir of targetPkgDirs) {
      results.set(pkgDir, { mode: 'all', files: [], reason: 'root-config-changed' });
    }
    return results;
  }

  const graph = buildReverseDependencyGraph(root);
  const seedFiles = new Set();
  const unsafePkgDirs = new Set();
  let skippedTriviaCount = 0;

  for (const file of normalizedChanged) {
    if (file.endsWith('/package.json')) {
      const pkgDir = posix.dirname(file);
      const exportSeeds = diffPackageExportsOnly(root, file, baseRef);
      if (exportSeeds !== null) {
        for (const seed of exportSeeds) seedFiles.add(seed);
      } else {
        unsafePkgDirs.add(pkgDir);
      }
      continue;
    }
    if (file.startsWith('apps/desktop/') || file.startsWith('packages/')) {
      const pkgDir = file.split('/').slice(0, 2).join('/');
      if (isConfigFileForPkg(file, pkgDir)) {
        unsafePkgDirs.add(pkgDir);
        continue;
      }
    }
    if (isTriviaOnlyChange(root, file, baseRef)) {
      skippedTriviaCount++;
      continue;
    }
    seedFiles.add(file);
  }

  // 反向 BFS 记录最小跳数，供高扇入场景按距离裁剪。
  const distance = new Map();
  const queue = [];
  for (const seed of seedFiles) {
    if (distance.has(seed)) continue;
    distance.set(seed, 0);
    queue.push(seed);
  }
  let head = 0;
  while (head < queue.length) {
    const current = queue[head++];
    const nextDist = distance.get(current) + 1;
    for (const importer of graph.reverse.get(current) ?? []) {
      if (distance.has(importer)) continue;
      distance.set(importer, nextDist);
      queue.push(importer);
    }
  }

  for (const rawPkgDir of targetPkgDirs) {
    const pkgDir = normalizePath(rawPkgDir);
    const allPkgTests = graph.testsByPkgDir.get(pkgDir) ?? [];
    const info = graph.byDir.get(pkgDir);
    const touchesUnsafeSelf = unsafePkgDirs.has(pkgDir);
    const touchesUnsafeDep =
      info &&
      [...unsafePkgDirs].some((unsafeDir) => {
        const unsafePkg = graph.byDir.get(unsafeDir);
        return unsafePkg && info.allDeps.has(unsafePkg.name);
      });

    if (touchesUnsafeSelf || touchesUnsafeDep) {
      results.set(pkgDir, { mode: 'all', files: [], reason: 'package-config-changed' });
      continue;
    }

    const matchedEntries = allPkgTests
      .filter((testFile) => distance.has(testFile))
      .map((testFile) => ({ file: testFile.slice(pkgDir.length + 1), hop: distance.get(testFile) }))
      .sort((a, b) => a.file.localeCompare(b.file));

    if (!deep && maxTests > 0 && matchedEntries.length > maxTests) {
      const direct = matchedEntries.filter((entry) => entry.hop <= 1);
      const hop2 = matchedEntries.filter((entry) => entry.hop === 2);
      let selected;
      if (direct.length > 0) {
        selected = direct.length + hop2.length <= maxTests ? [...direct, ...hop2] : direct;
      } else if (hop2.length > 0) {
        selected = hop2.slice(0, maxTests);
      } else {
        const shallowestHop = Math.min(...matchedEntries.map((entry) => entry.hop));
        selected = matchedEntries.filter((entry) => entry.hop === shallowestHop).slice(0, maxTests);
      }
      const files = selected.map((entry) => entry.file).sort();
      results.set(pkgDir, {
        mode: 'files',
        files,
        totalCount: allPkgTests.length,
        cappedFrom: matchedEntries.length,
        reason: 'high-fan-in-capped',
        ...(skippedTriviaCount > 0 ? { skippedTriviaCount } : {}),
      });
      continue;
    }

    const matched = matchedEntries.map((entry) => entry.file);

    // 当受影响测试超过 60% 或在 Windows 上可能逼近命令行长度限制时，直接运行全包（仍跳过 --changed 扫描）。
    const totalArgChars = matched.reduce((sum, file) => sum + file.length + 1, 0);
    if (
      allPkgTests.length > 0 &&
      (matched.length > allPkgTests.length * 0.6 ||
        (process.platform === 'win32' && totalArgChars > 6000))
    ) {
      results.set(pkgDir, {
        mode: 'all',
        files: [],
        reason: 'majority-affected',
        matchedCount: matched.length,
        totalCount: allPkgTests.length,
      });
      continue;
    }

    results.set(pkgDir, {
      mode: 'files',
      files: matched,
      totalCount: allPkgTests.length,
      ...(skippedTriviaCount > 0 ? { skippedTriviaCount } : {}),
    });
  }

  return results;
}

export function resolvePackageVitestEntry(root, pkgDir) {
  const entry = resolve(root, pkgDir, 'node_modules', 'vitest', 'vitest.mjs');
  return existsSync(entry) ? entry : null;
}

export function hasVitestScript(root, pkgDir) {
  const manifest = readJsonIfExists(join(root, pkgDir, 'package.json'));
  return Boolean(manifest?.scripts?.test?.includes('vitest'));
}

export function formatAffectedSummary(pkgDir, selection) {
  if (selection.mode === 'all') return `${pkgDir}: 全包运行 (${selection.reason})`;
  const notes = [];
  if (selection.cappedFrom != null) {
    notes.push(`高扇入已按跳数裁剪，原 ${selection.cappedFrom}，完整传播加 --deep`);
  }
  if (selection.skippedTriviaCount > 0) {
    notes.push(`跳过 ${selection.skippedTriviaCount} 个纯注释/格式文件`);
  }
  const suffix = notes.length > 0 ? `（${notes.join('；')}）` : '';
  return `${pkgDir}: ${selection.files.length}/${selection.totalCount} 个文件${suffix}`;
}
