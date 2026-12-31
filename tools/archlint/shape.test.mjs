import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { readFileSync } from 'node:fs';
import { analyze } from './shape.mjs';

const shapeBin = resolve('tools/archlint/shape.mjs');
const marker = 'tools/archlint/shape.mjs';

function makeRepo(t, initialFiles = {}) {
  const cwd = mkdtempSync(join(tmpdir(), 'shape-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8' });
  const write = (file, text) => {
    mkdirSync(dirname(join(cwd, file)), { recursive: true });
    writeFileSync(join(cwd, file), text);
  };
  const remove = file => rmSync(join(cwd, file), { force: true });
  const commit = message => {
    git('add', '-A');
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', message);
    return git('rev-parse', 'HEAD').trim();
  };
  const exec = (...args) => spawnSync(process.execPath, [shapeBin, ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GATE_BASE: '' },
  });
  const pass = (...args) => {
    const res = exec(...args);
    assert.equal(res.status, 0, res.stderr || res.stdout);
    return res.stdout;
  };
  const fail = (...args) => {
    const res = exec(...args);
    assert.equal(res.status, 1, `expected failure, got status ${res.status}\nstdout: ${res.stdout}`);
    return res.stderr;
  };

  git('init', '-q');
  for (const [file, text] of Object.entries(initialFiles)) write(file, text);
  const base = commit('base');
  return { cwd, git, write, remove, commit, pass, fail, base };
}

function fillerLines(count, prefix = '  const v') {
  return Array.from({ length: count }, (_, i) => `${prefix}${i} = ${i};`).join('\n');
}

function makeFn(name, totalLines, bodyExtra = '') {
  const innerCount = totalLines - 2 - (bodyExtra ? bodyExtra.split('\n').length : 0);
  const parts = [`export function ${name}() {`];
  if (bodyExtra) parts.push(bodyExtra);
  if (innerCount > 0) parts.push(fillerLines(innerCount));
  parts.push('}');
  return parts.join('\n') + '\n';
}

function lineOfLength(len) {
  const head = 'export const s = ';
  const tail = ';';
  const fill = 'a'.repeat(len - head.length - tail.length);
  return `${head}${fill}${tail}`;
}

test('line length allows 140 chars, imports, comments and short code with long URL, rejects 141 and long code with long URL', t => {
  const r = makeRepo(t, { [marker]: 'export {};\n' });
  const shortWithUrl = `export const u = '${'https://example.invalid/' + 'x'.repeat(160)}';`;
  const longImport = `import { ${'longName, '.repeat(16)}last } from './mod';`;
  const longComment = `// ${'c'.repeat(180)}`;
  r.write('packages/a/src/ok.ts', [lineOfLength(140), shortWithUrl, longImport, longComment].join('\n') + '\n');
  r.commit('within limit');
  r.pass(r.base);

  r.write('packages/a/src/over.ts', lineOfLength(141) + '\n');
  r.commit('141 chars');
  assert.match(r.fail(r.base), /packages\/a\/src\/over\.ts:1.*141.*140/);

  r.remove('packages/a/src/over.ts');
  const codePrefix = `export const value = callWithVeryLongArgument(${'a'.repeat(45)}, ${'b'.repeat(45)}, `;
  const longUrl = `'https://example.invalid/${'p'.repeat(70)}'`;
  r.write('packages/a/src/url.ts', `${codePrefix}${longUrl});\n`);
  r.commit('long code plus long url');
  assert.match(r.fail(r.base), /packages\/a\/src\/url\.ts:1.*140/);
});

test('one action per line allows single-line guard and uninitialized declarations, rejects stacked statements, multi-init and comma expressions', t => {
  const r = makeRepo(t, { [marker]: 'export {};\n' });
  r.write('packages/a/src/ok.ts', [
    'export function ok(x: boolean) {',
    '  let a, b;',
    '  let c = 1, d;',
    '  if (!x) return;',
    '  return [a, b, c, d];',
    '}',
  ].join('\n') + '\n');
  r.commit('clean');
  r.pass(r.base);

  for (const [label, body] of [
    ['two statements', '  const x = 1; const y = 2;'],
    ['two initializers', '  const x = 1, y = 2;'],
    ['comma expression', '  let x = 0; x = (x + 1, x + 2);'],
  ]) {
    r.write('packages/a/src/bad.ts', `export function bad() {\n${body}\n}\n`);
    r.commit(label);
    assert.match(r.fail(r.base), /packages\/a\/src\/bad\.ts#bad/, label);
  }
});

test('function length checks 100 for ts, 150 for tsx, excludes nested named functions, and catches long nested anonymous functions', t => {
  const r = makeRepo(t, { [marker]: 'export {};\n' });
  const nestedNamed = [
    'export function outer() {',
    '  function innerA() {',
    fillerLines(60, '    const a'),
    '  }',
    '  function innerB() {',
    fillerLines(60, '    const b'),
    '  }',
    '  return [innerA, innerB];',
    '}',
  ].join('\n') + '\n';
  r.write('packages/a/src/exact.ts', makeFn('exactTs', 100));
  r.write('packages/a/src/exact.tsx', makeFn('exactTsx', 150));
  r.write('packages/a/src/nested.ts', nestedNamed);
  r.commit('at limits');
  r.pass(r.base);

  r.write('packages/a/src/over.ts', makeFn('overTs', 101));
  r.commit('101 ts');
  assert.match(r.fail(r.base), /packages\/a\/src\/over\.ts#overTs.*101.*100/);

  r.remove('packages/a/src/over.ts');
  r.write('packages/a/src/over.tsx', makeFn('overTsx', 151));
  r.commit('151 tsx');
  assert.match(r.fail(r.base), /packages\/a\/src\/over\.tsx#overTsx.*151.*150/);

  r.remove('packages/a/src/over.tsx');
  const anon = [
    'export function holder(items: number[]) {',
    '  return items.map(() => {',
    fillerLines(100, '    const n'),
    '  });',
    '}',
  ].join('\n') + '\n';
  r.write('packages/a/src/anon.ts', anon);
  r.commit('long anonymous');
  assert.match(r.fail(r.base), /packages\/a\/src\/anon\.ts#holder\.\(匿名\)/);
});

test('positional parameters allow 5, reject 6, and reject growing from 6 to 7', t => {
  const r = makeRepo(t, {
    [marker]: 'export {};\n',
    'packages/a/src/old.ts': 'export function legacy(a: number, b: number, c: number, d: number, e: number, f: number) { return a + b + c + d + e + f; }\n',
  });
  r.write('packages/a/src/ok.ts', 'export function five(a: number, b: number, c: number, d: number, e: number) { return a + b + c + d + e; }\n');
  r.commit('five params');
  r.pass(r.base);

  r.write('packages/a/src/six.ts', 'export function six(a: number, b: number, c: number, d: number, e: number, f: number) { return a; }\n');
  r.commit('new six params');
  assert.match(r.fail(r.base), /packages\/a\/src\/six\.ts#six.*6.*5/);

  r.remove('packages/a/src/six.ts');
  r.write('packages/a/src/old.ts', 'export function legacy(a: number, b: number, c: number, d: number, e: number, f: number, g: number) { return a; }\n');
  r.commit('six to seven');
  assert.match(r.fail(r.base), /packages\/a\/src\/old\.ts#legacy.*6.*7/);
});

test('file length allows 500, rejects 501, ignores unchanged over-limit files, and rejects growth', t => {
  const r = makeRepo(t, {
    [marker]: 'export {};\n',
    'packages/a/src/big.ts': fillerLines(510, 'export const b') + '\n',
  });
  r.write('packages/a/src/exact.ts', fillerLines(500, 'export const e') + '\n');
  r.commit('exact 500');
  r.pass(r.base);

  r.write('packages/a/src/over.ts', fillerLines(501, 'export const o') + '\n');
  r.commit('501 lines');
  assert.match(r.fail(r.base), /packages\/a\/src\/over\.ts.*501.*500/);

  r.remove('packages/a/src/over.ts');
  r.write('packages/a/src/big.ts', fillerLines(511, 'export const b') + '\n');
  r.commit('big grows by 1');
  assert.match(r.fail(r.base), /packages\/a\/src\/big\.ts.*510.*511/);
});

test('reducing a line issue in one method or file never offsets a new issue in another, while untouched and reduced issues pass', t => {
  const longA = `    const a = ${'x'.repeat(140)};`;
  const r = makeRepo(t, {
    [marker]: 'export {};\n',
    'packages/a/src/cls.ts': [
      'export class Box {',
      '  first() {',
      longA,
      '    return a;',
      '  }',
      '  second() {',
      '    return 1;',
      '  }',
      '}',
    ].join('\n') + '\n',
    'packages/a/src/other.ts': 'export function other() {\n  return 1;\n}\n',
    'packages/a/src/untouched.ts': `export const old = ${'z'.repeat(145)};\n`,
  });

  r.write('packages/a/src/cls.ts', [
    'export class Box {',
    '  first() {',
    longA,
    '    return a;',
    '  }',
    '  second() {',
    '    return 2;',
    '  }',
    '}',
  ].join('\n') + '\n');
  r.commit('touch without adding');
  r.pass(r.base);

  r.write('packages/a/src/cls.ts', [
    'export class Box {',
    '  first() {',
    '    return 0;',
    '  }',
    '  second() {',
    `    const b = ${'y'.repeat(140)};`,
    '    return b;',
    '  }',
    '}',
  ].join('\n') + '\n');
  r.commit('one method down, sibling up');
  assert.match(r.fail(r.base), /packages\/a\/src\/cls\.ts:6/);

  r.write('packages/a/src/cls.ts', [
    'export class Box {',
    '  first() {',
    '    return 0;',
    '  }',
    '  second() {',
    '    return 1;',
    '  }',
    '}',
  ].join('\n') + '\n');
  r.commit('reduced only');
  r.pass(r.base);

  r.write('packages/a/src/other.ts', `export function other() {\n  const c = ${'w'.repeat(140)};\n  return c;\n}\n`);
  r.commit('one file down, another file up');
  assert.match(r.fail(r.base), /packages\/a\/src\/other\.ts:2/);
});

test('non-production files are ignored', t => {
  const r = makeRepo(t, { [marker]: 'export {};\n' });
  const bad = lineOfLength(180) + '\n';
  r.write('packages/a/test/x.ts', bad);
  r.write('packages/a/src/x.test.ts', bad);
  r.write('packages/a/src/gen/x.ts', bad);
  r.write('internal/a/x.go', `package a\nvar s = "${'x'.repeat(180)}"\n`);
  r.write('packages/ui/src/a.css', `.x { content: "${'x'.repeat(180)}"; }\n`);
  r.commit('non-production changes');
  r.pass(r.base);
});

test('moving an over-limit function unchanged passes, moving and growing fails, copying fails', t => {
  const fn110 = makeFn('heavyWork', 110);
  const r = makeRepo(t, {
    [marker]: 'export {};\n',
    'packages/a/src/from.ts': fn110,
    'packages/a/src/to.ts': 'export const init = 1;\n',
  });

  r.write('packages/a/src/from.ts', 'export const moved = true;\n');
  r.write('packages/a/src/to.ts', fn110);
  r.commit('move unchanged');
  r.pass(r.base);

  r.write('packages/a/src/to.ts', makeFn('heavyWork', 111));
  r.commit('move and grow');
  assert.match(r.fail(r.base), /packages\/a\/src\/to\.ts#heavyWork/);

  r.write('packages/a/src/from.ts', fn110);
  r.write('packages/a/src/to.ts', fn110);
  r.commit('copy while keeping original');
  assert.match(r.fail(r.base), /packages\/a\/src\/to\.ts#heavyWork/);
});

test('copying a long line to another file fails regardless of filename order, moving verbatim passes', t => {
  const longLine = lineOfLength(160) + '\n';
  const r = makeRepo(t, {
    [marker]: 'export {};\n',
    'packages/a/src/z-origin.ts': longLine,
    'packages/a/src/a-copy.ts': 'export const k = 1;\n',
  });

  r.write('packages/a/src/z-origin.ts', 'export const gone = 1;\n');
  r.write('packages/a/src/a-copy.ts', longLine);
  r.commit('move line verbatim');
  r.pass(r.base);

  r.write('packages/a/src/z-origin.ts', longLine);
  r.write('packages/a/src/a-copy.ts', longLine);
  r.commit('copy line to earlier filename');
  assert.match(r.fail(r.base), /packages\/a\/src\/a-copy\.ts:1/);
});

test('each reduced line issue offsets at most 5 lines of growth in already over-limit functions and files', t => {
  const r = makeRepo(t, {
    [marker]: 'export {};\n',
    'packages/a/src/fn.ts': makeFn('bigFn', 110, '  const p = 1; const q = 2;'),
    'packages/a/src/file.ts': ['export const p = 1; const q = 2;', fillerLines(509, 'export const f')].join('\n') + '\n',
    'packages/a/src/near.ts': ['export const p = 1; const q = 2;', fillerLines(497, 'export const n')].join('\n') + '\n',
  });

  r.write('packages/a/src/fn.ts', makeFn('bigFn', 115, '  const p = 1;\n  const q = 2;'));
  r.write('packages/a/src/file.ts', ['export const p = 1;', 'export const q = 2;', fillerLines(513, 'export const f')].join('\n') + '\n');
  r.commit('1 fewer line issue, +5 lines in both fn and file');
  r.pass(r.base);

  r.write('packages/a/src/fn.ts', makeFn('bigFn', 116, '  const p = 1;\n  const q = 2;'));
  r.commit('1 fewer line issue, +6 lines in fn');
  assert.match(r.fail(r.base), /packages\/a\/src\/fn\.ts#bigFn.*110.*116/);

  r.write('packages/a/src/fn.ts', makeFn('bigFn', 115, '  const p = 1;\n  const q = 2;'));
  r.write('packages/a/src/file.ts', ['export const p = 1;', 'export const q = 2;', fillerLines(514, 'export const f')].join('\n') + '\n');
  r.commit('1 fewer line issue, +6 lines in file');
  assert.match(r.fail(r.base), /packages\/a\/src\/file\.ts.*510.*516/);

  r.write('packages/a/src/file.ts', ['export const p = 1;', 'export const q = 2;', fillerLines(513, 'export const f')].join('\n') + '\n');
  r.write('packages/a/src/near.ts', ['export const p = 1;', 'export const q = 2;', fillerLines(500, 'export const n')].join('\n') + '\n');
  r.commit('newly crossing 500 is not exempted');
  assert.match(r.fail(r.base), /packages\/a\/src\/near\.ts.*502.*500/);

  r.remove('packages/a/src/near.ts');
  r.write('packages/a/src/params.ts', [
    'export function many(a: number, b: number, c: number, d: number, e: number, f: number) {',
    '  const x = 1; const y = 2;',
    '  return a + b + c + d + e + f + x + y;',
    '}',
  ].join('\n') + '\n');
  const pBase = r.commit('base with 6 params and stacked line');
  r.write('packages/a/src/params.ts', [
    'export function many(a: number, b: number, c: number, d: number, e: number, f: number, g: number) {',
    '  const x = 1;',
    '  const y = 2;',
    '  return a + b + c + d + e + f + g + x + y;',
    '}',
  ].join('\n') + '\n');
  r.commit('growing params is never exempted');
  assert.match(r.fail(pBase), /packages\/a\/src\/params\.ts#many.*6.*7/);
});

test('when the base lacks shape.mjs and it lands via a merge commit, pre-merge violations are ignored', t => {
  const r = makeRepo(t, { 'packages/a/src/clean.ts': 'export const ok = 1;\n' });
  r.git('checkout', '-qb', 'feature');
  r.write(marker, 'export {};\n');
  r.commit('add shape on feature branch');
  r.git('checkout', '-q', '-');
  r.write('packages/a/src/pre.ts', lineOfLength(160) + '\n');
  r.commit('batch commit before merge');
  r.git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'merge', '--no-ff', '-qm', 'merge shape', 'feature');
  r.pass(r.base);

  r.write('packages/a/src/post.ts', lineOfLength(160) + '\n');
  r.commit('violation after merge');
  const err = r.fail(r.base);
  assert.match(err, /packages\/a\/src\/post\.ts:1/);
  assert.doesNotMatch(err, /packages\/a\/src\/pre\.ts/);
});

test('shape.mjs obeys its own code shape limits', () => {
  const result = analyze('tools/archlint/shape.mjs', readFileSync(shapeBin, 'utf8'));
  assert.deepEqual(result.lines, []);
  assert.deepEqual(result.functions, []);
  assert.deepEqual(result.params, []);
  assert.ok(result.size <= 330, `shape.mjs has ${result.size} lines`);
});

test('missing base or base equal to HEAD passes with a notice', t => {
  const r = makeRepo(t, { [marker]: 'export {};\n', 'packages/a/src/bad.ts': lineOfLength(160) + '\n' });
  assert.match(r.pass(), /没有可比的基准，没查/);
  assert.match(r.pass('HEAD'), /没有可比的基准，没查/);
});

test('when the base lacks shape.mjs, comparison starts at the parent of the commit that added it', t => {
  const r = makeRepo(t, { 'packages/a/src/clean.ts': 'export const ok = 1;\n' });
  r.write('packages/a/src/pre.ts', lineOfLength(160) + '\n');
  r.commit('pre-existing batch violation before shape.mjs');

  r.write(marker, 'export {};\n');
  r.commit('introduce shape.mjs');
  r.pass(r.base);

  r.write('packages/a/src/post.ts', lineOfLength(160) + '\n');
  r.commit('violation after shape.mjs');
  const err = r.fail(r.base);
  assert.match(err, /packages\/a\/src\/post\.ts:1/);
  assert.doesNotMatch(err, /packages\/a\/src\/pre\.ts/);
});

test('when the base already has shape.mjs, comparison uses the base directly', t => {
  const r = makeRepo(t, { [marker]: 'export {};\n', 'packages/a/src/clean.ts': 'export const ok = 1;\n' });
  r.write('packages/a/src/first.ts', lineOfLength(160) + '\n');
  r.commit('first commit after base');
  r.write('packages/a/src/second.ts', 'export const ok = 2;\n');
  r.commit('second commit');
  assert.match(r.fail(r.base), /packages\/a\/src\/first\.ts:1/);
});
