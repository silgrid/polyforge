// select.mjs: which test cases a change adds or edits — the cases a changed line lies in. A file whose changed lines
// lie in none of its cases (a shared helper, an import) counts with every case it has.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path/posix';

export const git = (root, ...args) =>
  execFileSync('git', ['-c', 'core.quotePath=false', ...args], { cwd: root, encoding: 'utf8', maxBuffer: 256 << 20 });

const kinds = [
  ['browser', /\.spec\.[cm]?[jt]s$/],
  ['node', /\.test\.[cm]?[jt]s$/],
  ['acceptance', /^test\/[^/]+_test\.go$/],
  ['go', /_test\.go$/],
];
const kindOf = path => kinds.find(([, re]) => re.test(path))?.[0];

// changedLines: per file of base..HEAD (a deleted one aside), the path it had and its hunks: the old side's first line
// and line count, the new side's.
export function changedLines(root, base) {
  const files = new Map();
  const lines = git(root, 'diff', '-U0', '--no-color', '--no-ext-diff', '-M', '--diff-filter=AMR', base, 'HEAD').split('\n');
  let old, file;
  for (let i = 0; i < lines.length; i++) {
    const at = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(lines[i]);
    const name = /^(---|\+\+\+) [ab]\/(.*?)\t?$/.exec(lines[i]);
    if (at) {
      const hunk = [+at[1], +(at[2] ?? 1), +at[3], +(at[4] ?? 1)];
      file.hunks.push(hunk);
      i += hunk[1] + hunk[3];
    } else if (name?.[1] === '---') old = name[2];
    else if (name) files.set(name[2], file = { old: old ?? name[2], hunks: [] });
    else if (lines[i].startsWith('diff --git ')) old = undefined;
  }
  return files;
}

const literal = text => text.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&');

// scriptTests: the test(...) calls of a Node or Playwright file outside every other one, by line; pattern matches the
// name node --test gives it (its describes' titles before its own), what a title computes matching anything.
export function scriptTests(ts, path, text) {
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest);
  const line = pos => source.getLineAndCharacterOfPosition(pos).line + 1;
  const found = [];
  const title = node => !node ? ['', '.*']
    : ts.isStringLiteralLike(node) ? [node.text, literal(node.text)]
      : [node.getText(source), ts.isTemplateExpression(node)
        ? literal(node.head.text) + node.templateSpans.map(s => `.*${literal(s.literal.text)}`).join('') : '.*'];
  const visit = (node, names, patterns) => {
    if (ts.isCallExpression(node) && node.arguments.length > 1) {
      const call = node.expression.getText(source);
      const group = /^(?:test\.)?(?:describe|suite)(?:\.\w+)*$/.test(call);
      if (group || /^(?:test|it)(?:\.(?:only|skip|fixme|fail|todo|slow))?$/.test(call)) {
        const [name, pattern] = title(node.arguments[0]);
        names = [...names, name];
        patterns = [...patterns, pattern];
        if (!group) {
          const start = node.getStart(source);
          found.push({ line: line(start), end: line(node.end), name: names.join(' '), pattern: `^${patterns.join(' ')}$` });
          return;
        }
      }
    }
    ts.forEachChild(node, child => visit(child, names, patterns));
  };
  visit(source, [], []);
  return found;
}

export function goTests(text) {
  const found = [];
  text.split('\n').forEach((line, i) => {
    const name = /^func (Test\w*)\(\w+ \*testing\.T\)/.exec(line)?.[1];
    if (name) found.push({ line: i + 1, end: i + 1, name, open: !line.endsWith('}') });
    else if (line === '}' && found.at(-1)?.open) Object.assign(found.at(-1), { end: i + 1, open: false });
  });
  return found;
}

const overlaps = (tests, first, last) => tests.filter(t => t.line <= last && t.end >= first);

// select: [{ kind, path, tests }] of the change base..HEAD in the checkout root; ts is TypeScript's module, asked for
// only when a Node or Playwright file changed.
export async function select(root, base, ts = () => import('typescript').then(m => m.default)) {
  const chosen = [];
  for (const [path, { old, hunks }] of changedLines(root, base)) {
    const kind = kindOf(path);
    if (!kind || !hunks.length || !existsSync(join(root, path))) continue;
    if (kind === 'go' && moduleDir(root, path) !== '.') continue;
    const parser = kind === 'browser' || kind === 'node' ? await ts() : undefined;
    const testsOf = text => parser ? scriptTests(parser, path, text) : goTests(text);
    const all = testsOf(readFileSync(join(root, path), 'utf8'));
    const hit = new Set();
    let shared = false, was;
    for (const [from, removed, to, added] of hunks) {
      // a pure deletion lies between the new side's lines `to` and `to + 1`
      const tests = added ? overlaps(all, to, to + added - 1) : all.filter(t => t.line <= to && t.end > to);
      for (const t of tests) hit.add(t);
      if (tests.length) continue;
      if (!added) {
        // the lines of a test taken out whole change no other
        was ??= git(root, 'show', `${base}:${old}`);
        const before = testsOf(was), gone = was.split('\n').slice(from - 1, from - 1 + removed);
        if (gone.every((line, i) => !line.trim() || overlaps(before, from + i, from + i).length)) continue;
      }
      shared = true;
    }
    const tests = hit.size ? all.filter(t => hit.has(t)) : shared ? all : [];
    if (tests.length) chosen.push({ kind, path, tests });
  }
  return chosen;
}

// moduleDir: the directory of the go.mod a Go file belongs to; the root's is '.'
function moduleDir(root, path) {
  let dir = dirname(path);
  while (dir !== '.' && !existsSync(join(root, dir, 'go.mod'))) dir = dirname(dir);
  return dir;
}
