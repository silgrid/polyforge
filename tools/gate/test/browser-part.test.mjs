import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { gateDir, gateRepo, keys, tempDir } from './helpers.mjs';
import { payloadOf, signPayload, verifyResult } from '../result.mjs';

const read = (file) => readFileSync(file, 'utf8');
const spec = (name) => `apps/desktop/test/${name}.spec.ts`;
const redLog = (...names) => `  ${names.length} failed
${names.map((name) => `    [desktop-ui-kit] › test/${name}.spec.ts:3:1 › stays open ───`).join('\n')}
  12 passed (1.0m)
`;

test('a red gate, one spec changed: only those two run and the signed record is whole', (t) => {
  const { root, state, records, put, commit, run, verify } = gateRepo(t);
  put('package.json', '{}\n');
  put('package-lock.json', '{ "lockfileVersion": 3, "packages": { "": {} } }\n');
  const scripts = { ...Object.fromEntries(['build', 'typecheck', 'test', 'test:unit', 'test:e2e:workstation'].map((name) => [name, 'true'])),
    'test:browser': 'playwright test' };
  for (const dir of ['apps/desktop', 'apps/station']) put(`${dir}/package.json`, JSON.stringify({ scripts }));
  put('apps/desktop/node_modules/electron/dist/electron', '', 0o755);
  put('apps/desktop/node_modules/.bin/playwright', '#!/bin/sh\n[ ! -e "$STATE/red" ] || { cat "$STATE/red"; exit 1; }\necho "  12 passed (1.0m)"\n', 0o755);
  for (const file of ['tools/release/precheck.sh', 'tools/release/lib/run-desktop-smoke.sh', 'apps/site/test/segfetch.test.sh', 'apps/site/test/install-mac.test.sh']) put(file, '#!/bin/sh\n', 0o755);
  for (const file of ['apps/station/bundle/a.test.mjs', 'apps/site/test/build.test.mjs', 'apps/site/test/smoke.mjs']) put(file, '');
  for (const name of ['red', 'changed', 'other']) put(spec(name), '1');
  put('tools/gate/groups.tsv', ['group\tprep\tnever\talways', 'item\tprep\tnpm\tcmd\thost\ttrue', 'group\tG8\ttree\talways',
    'item\tG8\tverify\titems\thost\tbash tools/gate/lib/g8.sh', 'queue\tbefore\tprep', 'lane\tone\tG8', ''].join('\n'));
  const rows = (sha) => read(join(records, `${sha}.txt`)).split('\n').filter((l) => /^(group|item)\t/.test(l)).map((l) => l.split('\t'));

  const first = commit();
  writeFileSync(join(state, 'red'), redLog('red'));
  const red = run(join(state, 'one'));
  assert.equal(red.code, 1, red.log);
  assert.deepEqual(rows(first).filter((f) => f[0] === 'item' && f[2] !== '0').map((f) => f[1]), ['G8.test-browser'], red.log);

  rmSync(join(state, 'red'));
  put(spec('changed'), '2');
  const second = commit();
  const green = run(join(state, 'two'));
  assert.equal(green.code, 0, green.log);
  const log = join(state, 'two/g8/verify/test-browser.log');
  assert.match(read(log), /^> playwright test --forbid-only --reporter=line --output=\S+ test\/changed\.spec\.ts test\/red\.spec\.ts$/m);
  assert.match(read(join(state, 'two/G8.verify.log')), new RegExp(`^test-browser 只跑 2 个文件：.*其余取自 ${first.slice(0, 12)}`, 'm'));
  assert.deepEqual(rows(second).map((f) => f.slice(0, 2)), rows(first).map((f) => f.slice(0, 2)));
  assert.deepEqual(rows(second).find((f) => f[1] === 'G8.test-browser').slice(2), ['0', log, join(records, `${first}.txt`)]);
  const result = verify(second, '--groups', join(root, 'tools/gate/groups.tsv'));
  assert.equal(result.status, 0, result.stderr);

  rmSync(join(records, `${first}.txt`));
  const record = join(records, `${second}.txt`);
  writeFileSync(record, read(record).replace(/^(item\tG8\.test-browser\t.*\t).*$/m, '$1flaky'));
  writeFileSync(log, redLog('red'));
  put(spec('changed'), '3');
  const third = commit();
  const release = run(join(state, 'three'), '--release');
  assert.equal(release.code, 0, release.log);
  assert.equal(rows(third).find((f) => f[1] === 'G8.test-browser')[4], 'flaky', '--release without --strict reuses unchanged specs');
  assert.match(release.log, new RegExp(`^偶发，复用自 ${second.slice(0, 12)}：G8\\.test-browser$`, 'm'));
  assert.doesNotMatch(release.log, /flaky\.tsv/);

  put(spec('changed'), '4');
  const fourth = commit();
  const strict = run(join(state, 'four'), '--release', '--strict');
  assert.equal(strict.code, 0, strict.log);
  assert.equal(rows(fourth).find((f) => f[1] === 'G8.test-browser')[4], 'run', '--strict runs a flaky check whole');
});

function scaffold(t) {
  const cwd = tempDir(t), records = tempDir(t);
  const put = (file, body) => { mkdirSync(dirname(join(cwd, file)), { recursive: true }); writeFileSync(join(cwd, file), body); };
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', ...args], { cwd, encoding: 'utf8' }).trim();
  const commit = () => { git('add', '-A'); git('commit', '-qm', 'fixture'); return git('rev-parse', 'HEAD'); };
  git('init', '-q');
  symlinkSync(join(gateDir, '..'), join(cwd, 'tools'));
  for (const name of ['red', 'changed', 'other']) put(spec(name), '1');
  for (const file of ['apps/desktop/test/page-fixture.ts', 'apps/desktop/playwright.config.ts', 'packages/ui/src/page.ts']) put(file, '1');
  let last = commit();
  return ({ rc = 0, from = 'run', log, change = () => put(spec('changed'), last), strict = 0, reuse = 1, older } = {}) => {
    const lines = join(records, 'browser.log');
    rmSync(lines, { force: true });
    if (log !== undefined) writeFileSync(lines, log);
    const record = join(records, 'last.txt');
    const write = (file, year, code, source) => writeFileSync(file, ['lock\tx', `commit\t${last}`, `recorded\t${year}-01-01T00:00:00Z`, 'release\tyes',
      'group\tG8\tfp\trun', `item\tG8.test-browser\t${code}\t${lines}\t${source}`, ''].join('\n'));
    write(record, 2026, rc, from);
    if (older) write(join(records, 'older.txt'), 2025, 0, 'run');
    change(put, cwd);
    last = commit();
    const [specs, source] = execFileSync('bash', ['-uo', 'pipefail', '-c', `. "$LIB/verify-items.sh"; . "$LIB/../../gate/lib/browser-part.sh"
      gate_record_rc() { awk -F '\\t' -v s="G8.$2" '$1 == "item" && $2 == s { print $3 }' "$1"; }
      bash() { printf 'lock\\tx\\n'; }
      verify_plan "$COMMIT" "$REPO" "$GATE_RECORDS/plan"
      if specs=$(browser_specs "$COMMIT" 2> /dev/null | sort -u); then echo $specs; browser_from; else echo all; fi`], { cwd, encoding: 'utf8',
      env: { ...process.env, LIB: join(gateDir, '../release/lib'), REPO: cwd, COMMIT: last, GATE_RECORDS: records, GATE_VERIFY_GROUP: 'G8',
        GATE_STRICT: String(strict), VERIFY_REUSE: String(reuse) } }).trim().split('\n');
    return { specs, source, record };
  };
}

test('runs only the changed specs and the ones red before', (t) => {
  const next = scaffold(t);
  for (const [name, was, specs] of [
    ['green, its log gone', {}, 'test/changed.spec.ts'],
    ['one red', { rc: 1, log: redLog('red') }, 'test/changed.spec.ts test/red.spec.ts'],
    ['the changed one red', { rc: 1, log: redLog('changed') }, 'test/changed.spec.ts'],
    ['one red, with --strict', { rc: 1, log: redLog('red'), strict: 1 }, 'test/changed.spec.ts test/red.spec.ts'],
    ['one red, an older record green', { rc: 1, log: redLog('red'), older: true }, 'test/changed.spec.ts test/red.spec.ts'],
  ]) {
    const { source, record, ...got } = next(was);
    assert.deepEqual([got.specs, source], [specs, record], name);
  }
  const flaky = next({ from: 'flaky', log: redLog('red') });
  assert.deepEqual([flaky.specs, flaky.source], ['test/changed.spec.ts test/red.spec.ts', 'flaky']);
});

for (const [name, was] of Object.entries({
  'a shared fixture changed': { change: (put) => put('apps/desktop/test/page-fixture.ts', '2') },
  'product code changed': { change: (put) => put('packages/ui/src/page.ts', '2') },
  'the Playwright configuration changed': { change: (put) => put('apps/desktop/playwright.config.ts', '2') },
  'a spec was deleted': { change: (put, cwd) => rmSync(join(cwd, spec('other'))) },
  'a spec was renamed': { change: (put, cwd) => renameSync(join(cwd, spec('other')), join(cwd, spec('renamed'))) },
  'a changed spec has a name Playwright reads as a pattern': { change: (put) => put(spec('a+b'), '1') },
  'a red test is declared in a shared file': { rc: 1, log: redLog('red', 'shared').replace('shared.spec.ts', 'shared.ts') },
  'the red run left no log': { rc: 1 },
  'the flaky run left no log': { from: 'flaky' },
  'some test did not run': { rc: 1, log: redLog('red').replace('  12 passed', '  1 did not run\n  11 passed') },
  'a flaky run has a green log': { from: 'flaky', log: '  12 passed (1.0m)\n' },
  'a flaky run is followed by --strict': { from: 'flaky', log: redLog('red'), strict: 1 },
  'the gate has --no-reuse': { reuse: 0 },
})) {
  test(`runs every spec when ${name}`, (t) => assert.equal(scaffold(t)(was).specs, 'all'));
}

test('a flaky check run in part stays flaky', (t) => {
  const next = scaffold(t);
  const { privatePem, publicPem } = keys();
  const red = next({ from: 'flaky', log: redLog('red') });
  const green = next({ rc: 1, from: red.source, log: redLog('red') });
  assert.equal(green.specs, 'test/changed.spec.ts test/red.spec.ts');
  const record = read(next({ from: green.source, log: '  12 passed (1.0m)\n' }).record);
  const commit = /^commit\t(.*)$/m.exec(record)[1];
  const { pass, reason } = verifyResult(signPayload(payloadOf(record), privatePem), { publicKey: publicPem, commit, release: true });
  assert.deepEqual([pass, reason], [false, 'flaky: G8.test-browser']);
});
