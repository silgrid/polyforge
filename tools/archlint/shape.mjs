import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { code, loadTs, parseSource } from './map.mjs';

const LINE_MAX = 140;
const LITERAL_KEEP = 60;
const FN_MAX = 100;
const FN_MAX_JSX = 150;
const PARAM_MAX = 5;
const FILE_MAX = 500;
const LINES_PER_SAVED = 5;
const SELF = 'tools/archlint/shape.mjs';
const EXCLUDED = /(?:^|\/)(?:test|tests|__tests__|e2e|fixtures|gen|dist|scripts)\/|\.(?:test|spec|d)\.|fixture/;
const GIT_OPTS = { encoding: 'utf8', maxBuffer: 1 << 27, stdio: ['ignore', 'pipe', 'ignore'] };

const wanted = file => /^(?:packages|apps)\//.test(file) && code.test(file) && !EXCLUDED.test(file);
const fnLimit = file => (file.endsWith('x') ? FN_MAX_JSX : FN_MAX);

function runGit(...args) {
  try {
    return execFileSync('git', args, GIT_OPTS);
  } catch {
    return undefined;
  }
}

const tryGit = (...args) => runGit(...args)?.trim();
const showFile = (rev, file) => runGit('show', `${rev}:${file}`) ?? '';

function resolveBase(arg) {
  const head = tryGit('rev-parse', '--verify', 'HEAD');
  if (!head) return undefined;
  let base = tryGit('merge-base', 'HEAD', arg || 'origin/main');
  if (!base) return undefined;
  const log = tryGit('log', '--first-parent', '-m', '--diff-filter=A', '--format=%H', '--reverse', `${base}..HEAD`, '--', SELF);
  const added = log ? log.split('\n')[0] : '';
  const parent = added ? tryGit('rev-parse', '--verify', `${added}^1`) : undefined;
  if (parent) base = parent;
  return base === head ? undefined : base;
}

function isLongText(ts, node) {
  return ts.isStringLiteralLike(node) || ts.isRegularExpressionLiteral(node)
    || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node) || ts.isJsxText(node);
}

function discountText(src, node, rawLines, discount) {
  const start = src.getLineAndCharacterOfPosition(node.getStart(src));
  const end = src.getLineAndCharacterOfPosition(node.end);
  for (let i = start.line; i <= end.line; i++) {
    const from = i === start.line ? start.character : 0;
    const to = i === end.line ? end.character : rawLines[i].length;
    discount[i] += Math.max(0, to - from - LITERAL_KEEP);
  }
}

function nameOf(ts, src, node) {
  if (ts.isConstructorDeclaration(node)) return 'constructor';
  if (node.name) return node.name.getText(src);
  const parent = node.parent;
  if (parent && (ts.isVariableDeclaration(parent) || ts.isPropertyAssignment(parent) || ts.isPropertyDeclaration(parent))) {
    return parent.name.getText(src);
  }
  return '';
}

function markStacked(ts, src, node, at, many) {
  if (node.statements) {
    for (let i = 1; i < node.statements.length; i++) {
      const line = at(node.statements[i].getStart(src));
      if (line === at(node.statements[i - 1].end)) many.add(line);
    }
  }
  if (ts.isVariableDeclarationList(node)) {
    const onLine = new Map();
    for (const decl of node.declarations) {
      if (!decl.initializer) continue;
      const line = at(decl.getStart(src));
      onLine.set(line, (onLine.get(line) ?? 0) + 1);
    }
    for (const [line, count] of onLine) if (count > 1) many.add(line);
  }
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.CommaToken) {
    many.add(at(node.getStart(src)));
  }
}

export function analyze(file, text) {
  const ts = loadTs();
  const src = parseSource(file, text, true);
  const rawLines = text.split('\n');
  const size = text === '' ? 0 : text.endsWith('\n') ? rawLines.length - 1 : rawLines.length;
  const at = pos => src.getLineAndCharacterOfPosition(pos).line;
  const outer = new Array(rawLines.length).fill('');
  const discount = new Array(rawLines.length).fill(0);
  const skip = new Set();
  const many = new Set();
  const functions = [];
  const params = [];

  function walk(node, path, holder) {
    const startLine = at(node.getStart(src));
    const endLine = at(node.end);
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      for (let i = startLine; i <= endLine; i++) skip.add(i);
    }
    if (isLongText(ts, node)) discountText(src, node, rawLines, discount);
    let here = path;
    let own = holder;
    if (ts.isFunctionLike(node) && node.body) {
      const name = nameOf(ts, src, node);
      const scope = name ? (path ? `${path}.${name}` : name) : (path ? `${path}.(匿名)` : '(匿名)');
      if (name) here = scope;
      if (node.parameters.length > PARAM_MAX) params.push({ name: scope, n: node.parameters.length });
      own = { name: scope, n: endLine - startLine + 1, named: Boolean(name), up: holder };
      if (name) {
        for (let ancestor = holder; ancestor; ancestor = ancestor.up) {
          ancestor.n -= endLine - startLine;
          if (ancestor.named) break;
        }
        for (let i = startLine; i <= endLine; i++) outer[i] = here;
      }
      functions.push(own);
    }
    if (ts.isClassLike(node) && node.name) {
      here = path ? `${path}.${node.name.text}` : node.name.text;
      for (let i = startLine; i <= endLine; i++) outer[i] = here;
    }
    markStacked(ts, src, node, at, many);
    ts.forEachChild(node, child => walk(child, here, own));
  }

  walk(src, '', undefined);
  const lines = [];
  for (let i = 0; i < rawLines.length; i++) {
    const raw = rawLines[i];
    if (!skip.has(i) && !/^\s*(?:\/\/|\/?\*)/.test(raw) && raw.length - discount[i] > LINE_MAX) {
      lines.push({ rule: '行长', name: outer[i], text: raw.trim(), at: i + 1, len: raw.length });
    }
    if (many.has(i)) {
      lines.push({ rule: '一行一事', name: outer[i], text: raw.trim(), at: i + 1, len: raw.length });
    }
  }
  const max = fnLimit(file);
  return { lines, functions: functions.filter(fn => fn.n > max), params, size };
}

function lastSegment(name) {
  const parts = name.split('.');
  return parts.slice(name.endsWith('(匿名)') ? -2 : -1).join('.');
}

function countBy(items, keyOf) {
  const counts = new Map();
  for (const item of items) {
    const key = keyOf(item);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

function pairOff(wasLeft, nowLeft, keyOf) {
  const buckets = new Map();
  for (const entry of wasLeft) {
    const key = keyOf(entry);
    const list = buckets.get(key) ?? [];
    list.push(entry);
    buckets.set(key, list);
  }
  const nextNow = [];
  const matched = new Set();
  for (const entry of nowLeft) {
    const list = buckets.get(keyOf(entry));
    if (list?.length) matched.add(list.pop());
    else nextNow.push(entry);
  }
  return [wasLeft.filter(entry => !matched.has(entry)), nextNow, [...matched]];
}

function formatLineIssue(file, item, prevCount, curCount) {
  if (item.rule === '行长') {
    return `${file}:${item.at} 一行 ${item.len} 个字符，上限 ${LINE_MAX}。拆成几行，一行只做一件事。`;
  }
  const target = item.name ? `${file}#${item.name}:${item.at}` : `${file}:${item.at}`;
  return `${target} 一行一件事：基准 ${prevCount} 处，现在 ${curCount} 处。拆成几行，一行只做一件事。`;
}

function diffLines(was, now) {
  const allWas = [...was].flatMap(([file, shape]) => shape.lines.map(item => ({ file, item })));
  const allNow = [...now].flatMap(([file, shape]) => shape.lines.map(item => ({ file, item })));
  const scopeKey = e => `${e.file}\t${e.item.rule}\t${e.item.name}`;
  let [wasLeft, nowLeft, stayed] = pairOff(allWas, allNow, e => `${scopeKey(e)}\t${e.item.text}`);
  [wasLeft, nowLeft] = pairOff(wasLeft, nowLeft, e => `${e.file}\t${e.item.rule}\t${e.item.text}`);
  [wasLeft, nowLeft] = pairOff(wasLeft, nowLeft, e => `${e.item.rule}\t${e.item.text}`);

  const stayByScope = countBy(stayed, scopeKey);
  const wasByScope = countBy(wasLeft, scopeKey);
  const issues = [];
  for (const [key, group] of Map.groupBy(nowLeft, scopeKey)) {
    const prevUnmatched = wasByScope.get(key) ?? 0;
    const over = group.length - prevUnmatched;
    if (over <= 0) continue;
    const stay = stayByScope.get(key) ?? 0;
    for (const entry of group.slice(-over)) {
      issues.push(formatLineIssue(entry.file, entry.item, stay + prevUnmatched, stay + group.length));
    }
  }
  const wasByFile = countBy(wasLeft, e => e.file);
  const nowByFile = countBy(nowLeft, e => e.file);
  const allowanceOf = file => Math.max(0, (wasByFile.get(file) ?? 0) - (nowByFile.get(file) ?? 0)) * LINES_PER_SAVED;
  return { issues, allowanceOf };
}

function formatScopedIssue(file, key, item, prev) {
  if (key === 'functions') {
    const span = prev ? `${prev.n} 行 → ${item.n} 行` : `${item.n} 行`;
    const hint = prev ? '把新加的部分拆成小函数。' : '拆成小函数。';
    return `${file}#${item.name} 函数 ${span}，上限 ${fnLimit(file)}。${hint}`;
  }
  const span = prev ? `${prev.n} 个 → ${item.n} 个` : `${item.n} 个`;
  return `${file}#${item.name} 参数 ${span}，上限 ${PARAM_MAX}。把多余参数收成对象。`;
}

function diffScoped(was, now, key, allowanceOf) {
  const pool = [...was].flatMap(([file, shape]) =>
    shape[key].map(item => ({ file, last: lastSegment(item.name), ...item })),
  );
  const fresh = [];
  const issues = [];
  for (const [file, shape] of now) {
    for (const item of shape[key]) {
      let idx = pool.findIndex(p => p.file === file && p.name === item.name && p.n === item.n);
      if (idx < 0) idx = pool.findIndex(p => p.file === file && p.name === item.name);
      if (idx < 0) {
        fresh.push([file, item]);
        continue;
      }
      const [prev] = pool.splice(idx, 1);
      const exempt = key === 'functions' && item.n - prev.n <= allowanceOf(file);
      if (item.n > prev.n && !exempt) issues.push(formatScopedIssue(file, key, item, prev));
    }
  }
  for (const [file, item] of fresh) {
    const last = lastSegment(item.name);
    const idx = pool.findIndex(p => p.last === last && p.n >= item.n);
    if (idx >= 0) pool.splice(idx, 1);
    else issues.push(formatScopedIssue(file, key, item, undefined));
  }
  return issues;
}

function diffFiles(was, now, allowanceOf) {
  const gonePool = [...was]
    .filter(([file, old]) => old.size > FILE_MAX && (now.get(file)?.size ?? 0) === 0)
    .map(([, old]) => old.size)
    .sort((a, b) => a - b);
  const issues = [];
  for (const [file, cur] of now) {
    const oldSize = was.get(file)?.size ?? 0;
    if (cur.size <= FILE_MAX || cur.size <= oldSize) continue;
    if (oldSize > FILE_MAX && cur.size - oldSize <= allowanceOf(file)) continue;
    if (oldSize === 0) {
      const idx = gonePool.findIndex(size => size >= cur.size);
      if (idx >= 0) {
        gonePool.splice(idx, 1);
        continue;
      }
    }
    const span = oldSize > FILE_MAX ? `${oldSize} 行 → ${cur.size} 行` : `${cur.size} 行`;
    issues.push(`${file} 文件 ${span}，上限 ${FILE_MAX}。按职责拆文件。`);
  }
  return issues;
}

function runAll() {
  const files = (runGit('ls-files', '-z') ?? '').split('\0').filter(wanted);
  const totals = { line: 0, many: 0, fn: 0, param: 0, file: 0 };
  for (const file of files) {
    if (!existsSync(file)) continue;
    const result = analyze(file, readFileSync(file, 'utf8'));
    for (const item of result.lines) totals[item.rule === '行长' ? 'line' : 'many']++;
    totals.fn += result.functions.length;
    totals.param += result.params.length;
    if (result.size > FILE_MAX) totals.file++;
  }
  const parts = [`行长 ${totals.line}`, `一行一事 ${totals.many}`, `函数 ${totals.fn}`, `参数 ${totals.param}`, `文件 ${totals.file}`];
  console.log(`code-shape --all: ${files.length} files, ${parts.join(', ')}`);
}

function main() {
  const arg = process.argv[2];
  if (arg === '--all') {
    runAll();
    return;
  }
  if (process.argv.length > 3 || (arg && arg.startsWith('-'))) {
    throw Error('usage: shape.mjs [--all | BASE]');
  }
  const base = resolveBase(arg);
  if (!base) {
    console.log('没有可比的基准，没查');
    return;
  }
  const diff = tryGit('-c', 'core.quotePath=false', 'diff', '--name-only', '--no-renames', base, 'HEAD') ?? '';
  const files = diff.split('\n').filter(wanted);
  const was = new Map(files.map(file => [file, analyze(file, showFile(base, file))]));
  const now = new Map(files.map(file => [file, analyze(file, showFile('HEAD', file))]));
  const { issues: lineIssues, allowanceOf } = diffLines(was, now);
  const issues = [
    ...lineIssues,
    ...diffScoped(was, now, 'functions', allowanceOf),
    ...diffScoped(was, now, 'params', allowanceOf),
    ...diffFiles(was, now, allowanceOf),
  ];
  if (issues.length > 0) {
    process.stderr.write(issues.join('\n') + '\n');
    process.exitCode = 1;
    return;
  }
  console.log(`code-shape: ${files.length} changed files, 0 issues`);
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  main();
}
