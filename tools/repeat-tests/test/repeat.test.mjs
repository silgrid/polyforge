import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { repeat } from '../repeat.mjs';
import { select } from '../select.mjs';

const root = fileURLToPath(new URL('../../..', import.meta.url));

function checkout(t, before) {
  const dir = mkdtempSync(join(tmpdir(), 'pf-repeat-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: dir, encoding: 'utf8' }).trim();
  const change = files => {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      if (text === null) rmSync(join(dir, path)); else writeFileSync(join(dir, path), text);
    }
    git('add', '-A');
    git('commit', '-qm', 'change');
    return git('rev-parse', 'HEAD');
  };
  git('init', '-q');
  symlinkSync(join(root, 'node_modules'), join(dir, 'node_modules'));
  const base = change({ '.gitignore': 'node_modules\nruns/\ntest-results/\n', ...before });
  return { dir, base, change, runs: name => readFileSync(join(dir, 'runs', name), 'utf8').length };
}

const ran = (name, up) => `mkdirSync('${up}runs', { recursive: true }); appendFileSync('${up}runs/${name}', 'x');`;
const fs = `import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';\n`;
const quiet = { spin: 0, log: () => {} };

test('a changed page test and a changed Node test run 10 to 50 times, within the time, and nothing else runs', async t => {
  const spec = (value) => `import { test, expect } from '@playwright/test';\n${fs}
test('kept', () => { ${ran('spec-kept', '../../')} });
test('changed', () => { expect(${value}).toBeGreaterThan(0); ${ran('spec-changed', '../../')} });\n`;
  const unit = (value) => `import { test } from 'node:test';\n${fs}
test('kept', () => { ${ran('unit-kept', '../../')} });
test('changed', () => { if (!${value}) throw Error(); ${ran('unit-changed', '../../')} });\n`;
  const { dir, base, change, runs } = checkout(t, {
    'apps/desktop/playwright.config.ts': `export default { testDir: './test' };\n`,
    'apps/desktop/package.json': '{}',
    'apps/desktop/test/page.spec.ts': spec(1),
    'packages/a/package.json': JSON.stringify({ scripts: { 'test:unit': 'node --conditions=source --test "test/**/*.test.ts"' } }),
    'packages/a/test/package.json': '{"type":"module"}',
    'packages/a/test/a.test.ts': unit(1),
  });
  change({ 'apps/desktop/test/page.spec.ts': spec(2), 'packages/a/test/a.test.ts': unit(2) });
  const seconds = 60;
  const { code, counts, used } = await repeat({ root: dir, base, seconds, once: seconds, spin: 1, log: () => {} });
  assert.equal(code, 0);
  assert.deepEqual([...counts.keys()].sort(), ['apps/desktop/test/page.spec.ts:5 changed []', 'packages/a/test/a.test.ts:5 changed']);
  for (const [name, n] of counts) assert.ok(n >= 10 && n <= 50, `${name}: ${n}`);
  assert.ok(runs('spec-changed') >= 10 && runs('unit-changed') >= 10);
  assert.throws(() => runs('spec-kept'), { code: 'ENOENT' });
  assert.throws(() => runs('unit-kept'), { code: 'ENOENT' });
  assert.ok(used <= seconds * 1.25, `${used} s`);
});

test('a test that is red once in five runs is red, with that run\'s output', async t => {
  const flaky = `import { test } from 'node:test';\n${fs}
test('flaky', () => {
  ${ran('flaky', '')}
  const run = readFileSync('runs/flaky', 'utf8').length;
  console.log('this is run ' + run);
  if (run % 5 === 0) throw Error('red on run ' + run);
});\n`;
  const { dir, base, change, runs } = checkout(t, { 'package.json': '{}' });
  change({ 'tools/x/flaky.test.mjs': flaky });
  const lines = [];
  const { code } = await repeat({ root: dir, base, seconds: 30, once: 30, spin: 0, log: line => lines.push(line) });
  assert.equal(code, 1);
  assert.equal(runs('flaky'), 5);
  const out = lines.join('\n');
  assert.match(out, /this is run 5/);
  assert.match(out, /red on run 5/);
  assert.doesNotMatch(out, /this is run 4/);
  assert.match(out, / 5 {2}tools\/x\/flaky\.test\.mjs:4 flaky/);
});

test('a page test that is red once in five runs is red, with that run\'s output', async t => {
  const { dir, base, change, runs } = checkout(t, { 'package.json': '{}', 'playwright.config.ts': `export default { testDir: './test', workers: 1 };\n` });
  change({ 'test/flaky.spec.ts': `import { test, expect } from '@playwright/test';\n${fs}
test('flaky', () => {
  ${ran('flaky', '')}
  expect(readFileSync('runs/flaky', 'utf8').length % 5, 'the fifth run').not.toBe(0);
});\n` });
  const lines = [];
  const { code, counts } = await repeat({ root: dir, base, seconds: 60, once: 60, spin: 0, log: line => lines.push(line) });
  assert.equal(code, 1);
  assert.equal(runs('flaky'), 5);
  assert.deepEqual([...counts], [['test/flaky.spec.ts:4 flaky []', 5]]);
  assert.match(lines.join('\n'), /Error: the fifth run/);
});

test('the page tests keep off the port and the results of a run in the same checkout', async t => {
  const config = `import { writeFileSync } from 'node:fs';
writeFileSync('port', process.env.CLIENT_FIXTURE_PORT);
export default { testDir: './test', workers: 1 };\n`;
  const { dir, base, change } = checkout(t, { 'package.json': '{}', 'playwright.config.ts': config });
  change({ 'test/a.spec.ts': `import { test } from '@playwright/test';
import { writeFileSync } from 'node:fs';
test('a', ({}, info) => writeFileSync('results', info.project.outputDir));\n` });
  const own = process.env.CLIENT_FIXTURE_PORT;
  delete process.env.CLIENT_FIXTURE_PORT;
  t.after(() => { if (own !== undefined) process.env.CLIENT_FIXTURE_PORT = own; });
  const { code } = await repeat({ root: dir, base, seconds: 20, once: 20, least: 1, most: 1, ...quiet });
  assert.equal(code, 0);
  assert.equal(readFileSync(join(dir, 'port'), 'utf8'), '31666');
  assert.equal(readFileSync(join(dir, 'results'), 'utf8'), join(dir, '.cache/repeat-results'));
});

test('acceptance tests run by the harness, by name, and its red run is the output', async t => {
  const harness = red => `echo "$E2E_RUN" >> runs; case $E2E_RUN in '^$') exit 1;; esac
[ "$(grep -c Two runs)" -lt ${red} ] || { echo "=== output of TestTwo"; exit 1; }\n`;
  const go = value => `package test\n\nfunc TestOne(t *testing.T) {\n\tt.Log(1)\n}\n\nfunc TestTwo(t *testing.T) {\n\tt.Log(${value})\n}\n`;
  for (const [red, code, times] of [[99, 0, 50], [3, 1, 3]]) {
    const { dir, base, change } = checkout(t, { 'go.mod': 'module x\n', 'test/e2e-parallel.sh': harness(red), 'test/a_test.go': go(1) });
    change({ 'test/a_test.go': go(2) });
    const lines = [];
    const result = await repeat({ root: dir, base, seconds: 30, once: 30, spin: 0, log: line => lines.push(line) });
    assert.equal(result.code, code);
    assert.deepEqual([...result.counts], [['test/a_test.go:7 TestTwo', times]]);
    assert.deepEqual([...new Set(readFileSync(join(dir, 'runs'), 'utf8').trim().split('\n'))], ['^$', '^(TestTwo)$']);
    assert.equal(lines.join('\n').includes('=== output of TestTwo'), code === 1);
  }
});

test('a red test beside one the deadline stops is red, with its output', async t => {
  const { dir, base, change } = checkout(t, { 'package.json': '{}' });
  change({ 'tools/x/mixed.test.mjs': `import { test } from 'node:test';
test('red', () => { throw Error('the red one'); });
test('slow', () => new Promise(r => setTimeout(r, 60_000)));\n` });
  const lines = [];
  const { code } = await repeat({ root: dir, base, seconds: 3, once: 3, spin: 0, log: line => lines.push(line) });
  assert.equal(code, 1);
  assert.match(lines.join('\n'), /Error: the red one/);
});

test('a red acceptance test beside one the deadline stops is red, with its log', async t => {
  const harness = `case $E2E_RUN in '^$') exit 1;; esac
echo 'the log of TestRed' > "$E2E_LOGS/TestRed.log"
echo 'FAIL TestRed'
sleep 60\n`;
  const { dir, base, change } = checkout(t, { 'go.mod': 'module x\n', 'test/e2e-parallel.sh': harness });
  change({ 'test/a_test.go': 'package test\n\nfunc TestRed(t *testing.T) {\n}\n\nfunc TestSlow(t *testing.T) {\n}\n' });
  const lines = [];
  const { code } = await repeat({ root: dir, base, seconds: 2, once: 2, spin: 0, log: line => lines.push(line) });
  assert.equal(code, 1);
  assert.match(lines.join('\n'), /FAIL TestRed/);
  assert.match(lines.join('\n'), /the log of TestRed/);
});

test('a Go test behind a build tag is listed as not run; one that never runs is red and named', async t => {
  const go = (name, head = '') => `${head}package a\n\nimport "testing"\n\nfunc ${name}(t *testing.T) {}\n`;
  const { dir, base, change } = checkout(t, { 'go.mod': 'module x\n\ngo 1.21\n', 'a/a.go': 'package a\n', 'b/b.go': 'package b\n' });
  const lines = [];
  const options = { root: dir, base, seconds: 30, once: 30, spin: 0, log: line => lines.push(line) };
  change({ 'a/tag_test.go': go('TestTagged', '//go:build sometag\n\n') });
  assert.equal((await repeat(options)).code, 0);
  assert.match(lines.join('\n'), /a\/tag_test\.go:7 TestTagged: needs a build tag, not run/);
  change({ 'a/a_test.go': go('TestPlain'), 'b/b_test.go': go('TestNever').replace('package a', 'package b') + '\nfunc TestMain(m *testing.M) {}\n' });
  assert.equal((await repeat(options)).code, 1);
  assert.match(lines.join('\n'), /b\/b_test\.go:5 TestNever was selected but did not run/);
});

test('the root module\'s other Go tests run by name', async t => {
  const go = value => `package a\n\nimport "testing"\n\nfunc TestOne(t *testing.T) { t.Log(1) }\n\nfunc TestTwo(t *testing.T) {\n\tt.Log(${value})\n}\n`;
  const { dir, base, change } = checkout(t, { 'go.mod': 'module x\n\ngo 1.21\n', 'a/a_test.go': go(1) });
  change({ 'a/a_test.go': go(2) });
  const { code, counts } = await repeat({ root: dir, base, seconds: 30, once: 30, ...quiet });
  assert.equal(code, 0);
  assert.deepEqual([...counts], [['a/a_test.go:7 TestTwo', 50]]);
});

test('a test that never ends is stopped, red and named', async t => {
  const { dir, base, change } = checkout(t, { 'package.json': '{}' });
  change({ 'tools/x/slow.test.mjs': `import { test } from 'node:test';\ntest('slow', () => new Promise(r => setTimeout(r, 60_000)));\n` });
  const lines = [];
  const { code, counts, used } = await repeat({ root: dir, base, seconds: 2, once: 2, spin: 0, log: line => lines.push(line) });
  assert.equal(code, 1);
  assert.deepEqual([...counts], [['tools/x/slow.test.mjs:2 slow', 0]]);
  assert.match(lines.join('\n'), /repeat-tests: red, 1 of the tests never ran in 2 s:\n      tools\/x\/slow\.test\.mjs:2 slow/);
  assert.ok(used < 12, `${used} s`);
});

test('a page test one project never finishes is red, named with that project', async t => {
  const { dir, base, change } = checkout(t, {
    'playwright.config.ts': `export default { testDir: './test', workers: 1, projects: [{ name: 'quick' }, { name: 'slow' }] };\n`,
  });
  change({ 'test/both.spec.ts': `import { test } from '@playwright/test';
test('both', async ({}, info) => { if (info.project.name === 'slow') await new Promise(r => setTimeout(r, 20_000)); });\n` });
  const lines = [];
  const { code, counts } = await repeat({ root: dir, base, seconds: 5, once: 5, spin: 0, log: line => lines.push(line) });
  assert.equal(code, 1, lines.join('\n'));
  assert.deepEqual([...counts].sort(), [['test/both.spec.ts:2 both [quick]', 1], ['test/both.spec.ts:2 both [slow]', 0]]);
  assert.match(lines.join('\n'), /red, 1 of the tests never ran in 5 s:\n      test\/both\.spec\.ts:2 both \[slow\]$/);
});

test('a test longer than the whole time runs once in a first round that allows it, and passes', async t => {
  const { dir, base, change, runs } = checkout(t, { 'package.json': '{}' });
  change({ 'tools/x/long.test.mjs': `import { test } from 'node:test';\n${fs}
test('long', async () => { await new Promise(r => setTimeout(r, 4000)); ${ran('long', '')} });\n` });
  const { code, counts } = await repeat({ root: dir, base, seconds: 2, once: 30, ...quiet });
  assert.equal(code, 0);
  assert.deepEqual([...counts], [['tools/x/long.test.mjs:4 long', 1]]);
  assert.equal(runs('long'), 1);
});

test('when time is short every test still runs once', async t => {
  const spec = (name, delay) => `import { test } from '@playwright/test';\n${fs}
test('${name}', async () => { ${ran(name, '')}${delay ? ` await new Promise(r => setTimeout(r, ${delay}));` : ''} });\n`;
  const { dir, base, change, runs } = checkout(t, {
    'playwright.config.ts': `export default { testDir: './test', workers: 1, projects: [{ name: 'one', testMatch: /one\\.spec\\.ts/ }, { name: 'two', testMatch: /two\\.spec\\.ts/ }] };\n`,
  });
  change({ 'test/one.spec.ts': spec('one', 2000), 'test/two.spec.ts': spec('two', 0) });
  const lines = [];
  const { code, counts } = await repeat({ root: dir, base, seconds: 8, once: 8, spin: 0, log: line => lines.push(line) });
  assert.equal(code, 0);
  assert.ok(runs('two') >= 1);
  assert.ok([...counts].some(([name, n]) => name.startsWith('test/two.spec.ts:') && n > 0));
});

test('a slow test beside another kind still finishes in the first round cap', async t => {
  const { dir, base, change } = checkout(t, { 'package.json': '{}', 'go.mod': 'module x\n\ngo 1.21\n', 'b/b.go': 'package b\n' });
  change({
    'a/slow.test.mjs': `import { test } from 'node:test';\ntest('slow', () => new Promise(r => setTimeout(r, 5000)));\n`,
    'b/b_test.go': 'package b\n\nimport "testing"\n\nfunc TestQuick(t *testing.T) {}\n',
  });
  const lines = [];
  const { code, counts } = await repeat({ root: dir, base, seconds: 8, once: 8, spin: 0, log: line => lines.push(line) });
  assert.equal(code, 0, lines.join('\n'));
  assert.ok((counts.get('a/slow.test.mjs:2 slow') ?? 0) >= 1, lines.join('\n'));
  assert.ok((counts.get('b/b_test.go:5 TestQuick') ?? 0) >= 1, lines.join('\n'));
});

test('a change selects the cases its lines lie in; one that meets none selects the whole file', async t => {
  const file = ({ helper = 1, two = 2, inner = 3, three = `test(\`three \${name}\`, () => {\n  use('three');\n});\n` } = {}) => `import { test } from 'node:test';
const use = value => value + ${helper};

test('one (1/2)', () => {
  use('one');
});

test('two', () => {
  use(${two});
});

test.describe('group', () => {
  test('inner', () => {
    use(${inner});
  });
});

${three}`;
  const names = async after => {
    const { dir, base, change } = checkout(t, { 'a.test.mjs': file(), 'b.txt': '1\n' });
    change({ 'b.txt': '2\n', ...after });
    return (await select(dir, base)).flatMap(({ path, tests }) => tests.map(x => `${path} ${x.pattern}`));
  };
  const all = ['^one \\(1\\/2\\)$', '^two$', '^group inner$', '^three .*$'];
  assert.deepEqual(await names({}), []);
  assert.deepEqual(await names({ 'a.test.mjs': file({ two: 9 }) }), ['a.test.mjs ^two$']);
  assert.deepEqual(await names({ 'a.test.mjs': file({ inner: 9, helper: 9 }) }), ['a.test.mjs ^group inner$']);
  assert.deepEqual(await names({ 'a.test.mjs': file({ helper: 9 }) }), all.map(p => `a.test.mjs ${p}`));
  assert.deepEqual(await names({ 'a.test.mjs': file({ three: '' }) }), [], 'a test taken out');
  assert.deepEqual(await names({ 'a.test.mjs': null, 'c.test.mjs': file() }), [], 'a file moved');
  assert.deepEqual(await names({ 'c.test.mjs': file() }), all.map(p => `c.test.mjs ${p}`), 'a new file');
});
