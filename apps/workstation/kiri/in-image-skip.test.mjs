// carries: apps/workstation/kiri/base/test-in-image.sh
// test-in-image.sh runs its test files in the image as node, where needRoot (test-host.mjs) throws: a namespace case
// fails as any other user than root, never skips (polyforge#299). So every case of those files that calls needRoot,
// itself or through a helper (of its file or of a module it imports by a relative path, at any depth), must be left
// out by the script's netns_files / netns_cases; and every netns_cases entry must still name such a case. Static: the
// files are parsed with TypeScript's parser, not run; a helper passed as a value rather than called is not seen.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const workstation = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const script = readFileSync(join(workstation, 'kiri/base/test-in-image.sh'), 'utf8');
const testHost = join(workstation, 'test-host.mjs');

/** The skip list as the script builds it: its lines from netns_files= to NETNS_CASES=, evaluated by bash. */
function skipList() {
  const lines = script.split('\n');
  const from = lines.findIndex(line => line.startsWith('netns_files='));
  const to = lines.findIndex(line => line.startsWith('NETNS_CASES='));
  assert.ok(from >= 0 && to > from, 'test-in-image.sh: no netns_files= … NETNS_CASES= lines');
  const run = spawnSync('bash', ['-c', `${lines.slice(from, to + 1).join('\n')}\nprintf '%s\\n' "$netns_files" "\${netns_cases[@]}"`],
    { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  const [files, ...cases] = run.stdout.trimEnd().split('\n');
  return { files: new RegExp(`^(${files})$`), cases };
}

/** The script's file lists (single-quoted assignments and the kiri group's), each glob expanded under DIR. */
function expand(dir, words) {
  return words.flatMap(word => {
    if (!word.includes('*')) return [join(dir, word)];
    const pattern = new RegExp(`^${basename(word).replace(/\./g, '\\.').replace(/\*/g, '.*')}$`);
    const parent = join(dir, dirname(word));
    return readdirSync(parent).filter(name => pattern.test(name)).sort().map(name => join(parent, name));
  });
}
const assigned = name => [...script.matchAll(new RegExp(`\\b${name}='([^']*)'`, 'g'))].flatMap(m => m[1].split(' '));

/** Every identifier called (callee `name(…)`) anywhere under node. */
function calls(node, into = new Set()) {
  if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) into.add(node.expression.text);
  ts.forEachChild(node, child => { calls(child, into); });
  return into;
}

/** The functions a top-level statement declares: function NAME, const NAME = (…) => / function. */
function declared(statement) {
  if (ts.isFunctionDeclaration(statement) && statement.name) return [[statement.name.text, statement]];
  if (!ts.isVariableStatement(statement)) return [];
  return statement.declarationList.declarations
    .filter(d => ts.isIdentifier(d.name) && d.initializer && (ts.isArrowFunction(d.initializer) || ts.isFunctionExpression(d.initializer)))
    .map(d => [d.name.text, d]);
}

const parsed = new Map();
function parse(file) {
  if (!parsed.has(file)) {
    parsed.set(file, ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true,
      file.endsWith('.ts') ? ts.ScriptKind.TS : ts.ScriptKind.JS));
  }
  return parsed.get(file);
}

/** The names in FILE's top-level scope that reach needRoot: imported ones that do in their module, then its own helpers. */
const rootMemo = new Map();
function rootNames(file) {
  if (rootMemo.has(file)) return rootMemo.get(file);
  const roots = new Set(file === testHost ? ['needRoot'] : []);
  rootMemo.set(file, roots);
  const helpers = [];
  for (const statement of parse(file).statements) {
    if (ts.isImportDeclaration(statement) && statement.moduleSpecifier.text.startsWith('.')) {
      const theirs = rootNames(resolve(dirname(file), statement.moduleSpecifier.text));
      const bindings = statement.importClause?.namedBindings;
      for (const element of bindings && ts.isNamedImports(bindings) ? bindings.elements : []) {
        if (theirs.has((element.propertyName ?? element.name).text)) roots.add(element.name.text);
      }
    }
    helpers.push(...declared(statement).map(([name, node]) => [name, calls(node)]));
  }
  for (let grew = true; grew;) {
    grew = false;
    for (const [name, called] of helpers) {
      if (!roots.has(name) && [...called].some(c => roots.has(c))) { roots.add(name); grew = true; }
    }
  }
  return roots;
}

/** FILE's top-level statements that reach needRoot, other than declarations: { name (a literal test name, or null), line }. */
function rootCases(file) {
  const source = parse(file);
  const roots = rootNames(file);
  return source.statements
    .filter(s => !ts.isImportDeclaration(s) && declared(s).length === 0 && [...calls(s)].some(c => roots.has(c)))
    .map(s => {
      const call = ts.isExpressionStatement(s) && ts.isCallExpression(s.expression) ? s.expression : null;
      const callee = call && (ts.isPropertyAccessExpression(call.expression) ? call.expression.expression : call.expression);
      const first = call?.arguments[0];
      const named = callee && ts.isIdentifier(callee) && ['test', 'it', 'describe', 'suite'].includes(callee.text) && first &&
        (ts.isStringLiteral(first) || ts.isNoSubstitutionTemplateLiteral(first));
      return { name: named ? first.text : null, line: source.getLineAndCharacterOfPosition(s.getStart()).line + 1 };
    });
}

test("test-in-image.sh leaves out every case of its files that needs root, and only those", () => {
  const { files, cases } = skipList();
  const skip = new RegExp(cases.join('|'));
  // The groups with --test-skip-pattern (kiri, launcher) and those without (service, both sets; boot).
  const kiri = expand(join(workstation, 'kiri'), script.match(/\bgroup kiri "([^"]*)"/)[1].split(' '));
  const launcher = readdirSync(join(workstation, 'launcher/test')).filter(n => n.endsWith('.test.mjs') && !files.test(basename(n, '.test.mjs')))
    .map(n => join(workstation, 'launcher/test', n));
  const unskipped = [...expand(join(workstation, 'service'), assigned('service_tests')), ...expand(join(workstation, 'boot'), assigned('boot_tests'))];
  assert.ok(kiri.length === 2 && launcher.length > 0 && unskipped.length > 3, 'the file lists came out empty');
  const problems = [];
  const matched = new Set();
  for (const file of [...kiri, ...launcher]) {
    for (const { name, line } of rootCases(file)) {
      const where = `${file.slice(workstation.length + 1)}:${line}`;
      if (name === null) problems.push(`${where}: reaches needRoot outside a test with a literal name`);
      else if (!skip.test(name)) problems.push(`${where}: ${JSON.stringify(name)} needs root but no netns_cases entry matches it`);
      else for (const entry of cases) if (new RegExp(entry).test(name)) matched.add(entry);
    }
  }
  for (const file of unskipped) {
    for (const { line } of rootCases(file)) problems.push(`${file.slice(workstation.length + 1)}:${line}: reaches needRoot, and its group has no skip pattern`);
  }
  for (const entry of cases) if (!matched.has(entry)) problems.push(`netns_cases ${JSON.stringify(entry)} matches no case that needs root`);
  assert.deepEqual(problems, []);
});
