import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { acceptanceReds, browserReds, goReds, nodeReds } from '../lib/rerun.mjs';
import { gateDir, gateRepo, groupsTsv, tempDir } from './helpers.mjs';

const read = (file) => readFileSync(file, 'utf8');
const text = (...lines) => `${lines.join('\n')}\n`;
const repo = join(gateDir, '..', '..');

const browserLog = text(
  '[1489/1489] [desktop-ui-workitem] › test/work-items.spec.ts:3286:1 › 已结束的票只读显示最新一代归档票管家会话',
  '  2 failed',
  '    [phone-412-ui-execution] › test/mobile-run-pane.spec.ts:202:1 › 队列：开聊把话填进会话，确认只提交一次；按钮高 44，不出界 ─',
  '    [desktop-ui-settings] › test/harness-installation.spec.ts:344:3 › on a 普通屏 › shows the npm registry left of 「初始化」 when the harness is not installed, held while it installs ',
  '  1487 passed (8.7m)',
  'npm error Lifecycle script `test:browser` failed with error:',
);
const serviceLog = text(
  '✔ readyItems: a refusal is the typed error queue() raises (2.654943ms)',
  '✖ submit, start, park and answer keep the same ticket, dispatch and watch cursor (16777.330441ms)',
  'ℹ tests 824', 'ℹ suites 0', 'ℹ pass 800', 'ℹ fail 2', 'ℹ cancelled 0', 'ℹ skipped 22', 'ℹ todo 0', 'ℹ duration_ms 39109.948087',
  '', '✖ failing tests:', '',
  'test at test/engine/owner.test.ts:19:1',
  '✖ submit, start, park and answer keep the same ticket, dispatch and watch cursor (16777.330441ms)',
  '  Error: waitFor() timed out',
  '      at Timeout.<anonymous> (node:internal/test_runner/test:473:19)',
  '', 'test at test/engine/wake-mail.test.ts:1:1',
  '✖ test/engine/wake-mail.test.ts (16978.408666ms)', "  'test failed'",
  'npm error Lifecycle script `test:unit` failed with error:',
);
const acceptanceLog = text(
  'FAIL TestPauseResume', 'slowest:', '    133.0s  TestWorkItemsRunOnTheirExecutorsPrimaryHost',
  '=== output of TestPauseResume', '=== RUN   TestPauseResume',
  '    v1_s03_pause_resume_test.go:32: pf [pause wi_8nGPPkggDLng]: exit 2 (stdout "" stderr "pf: DAEMON-500: Run is busy\\n")',
  '--- FAIL: TestPauseResume (13.92s)', 'FAIL',
  'FAIL\te2e\t567/628 tests ran, 61 excluded by E2E_SKIP, failed: TestPauseResume \t134s (E2E_JOBS=24)',
);
const goLog = text(
  'ok  \tgithub.com/silgrid/polyforge/cmd/aihub\t0.512s',
  '--- FAIL: TestButlerHandbookFormat (0.00s)', '    --- FAIL: TestButlerHandbookFormat/one (0.00s)', 'FAIL',
  'FAIL\tgithub.com/silgrid/polyforge/conformance/go/handbook\t0.002s', 'FAIL',
);

test('the red tests of a browser, a Node and a Go log', () => {
  assert.deepEqual(browserReds(browserLog), [
    { name: '[phone-412-ui-execution] › test/mobile-run-pane.spec.ts › 队列：开聊把话填进会话，确认只提交一次；按钮高 44，不出界',
      project: 'phone-412-ui-execution', at: 'test/mobile-run-pane.spec.ts:202:1' },
    { name: '[desktop-ui-settings] › test/harness-installation.spec.ts › on a 普通屏 › shows the npm registry left of 「初始化」 when the harness is not installed, held while it installs',
      project: 'desktop-ui-settings', at: 'test/harness-installation.spec.ts:344:3' },
  ]);
  const title = 'submit, start, park and answer keep the same ticket, dispatch and watch cursor';
  assert.deepEqual(nodeReds(serviceLog), [
    { name: `test/engine/owner.test.ts › ${title}`, file: 'test/engine/owner.test.ts', title, top: title },
    { name: 'test/engine/wake-mail.test.ts', file: 'test/engine/wake-mail.test.ts', title: 'test/engine/wake-mail.test.ts',
      top: 'test/engine/wake-mail.test.ts' },
  ]);
  const lane = 'ok\te2e\t8 tests (0 skipped)\t343s (E2E_JOBS=1)\n';
  assert.deepEqual(acceptanceReds([acceptanceLog, lane]), [{ name: 'TestPauseResume' }]);
  assert.deepEqual(goReds(goLog), [{ name: 'github.com/silgrid/polyforge/conformance/go/handbook TestButlerHandbookFormat',
    pkg: 'github.com/silgrid/polyforge/conformance/go/handbook', test: 'TestButlerHandbookFormat' }]);
});

test('a log that leaves some test unaccounted for names none', () => {
  assert.equal(browserReds(browserLog.replace('  1487 passed', '  1 did not run\n  1486 passed')), null, 'a serial test after the red one never ran');
  assert.equal(browserReds(browserLog.replace('  2 failed', '  3 failed')), null);
  assert.equal(browserReds('Error: http://127.0.0.1:4490 is already used\n'), null);
  assert.equal(nodeReds(serviceLog, 2), null, 'the second run of a && b never started');
  assert.equal(nodeReds('SyntaxError: Unexpected token\n'), null);
  assert.equal(acceptanceReds([acceptanceLog, 'e2e-parallel: building\n']), null, 'a lane without a verdict');
  assert.equal(acceptanceReds([acceptanceLog.replace('567/628', '560/628')]), null, 'seven tests never ran');
  assert.equal(goReds(goLog.replace('\t0.002s', ' [build failed]')), null);
  assert.equal(goReds(`panic: runtime error\n${goLog}`), null, 'the tests after a panic never ran');
  for (const end of ['fatal error: all goroutines are asleep - deadlock!', 'exit status 2']) {
    assert.equal(goReds(goLog.replace('\nFAIL\nFAIL\t', `\n${end}\nFAIL\t`)), null, `the package ended with ${end}, not with its own FAIL`);
  }
});

test('each item that is rerun is one of the gate and keeps its isolation', () => {
  const rerun = read(join(gateDir, 'lib/rerun.sh'));
  const verify = read(join(repo, 'tools/release/lib/verify-items.sh'));
  const rows = groupsTsv.split('\n').map((l) => l.split('\t')).filter((f) => f[0] === 'item');
  const arms = [...rerun.matchAll(/^\s+(\S+)\) iso=(host|netns) ;;$/gm)].flatMap(([, items, iso]) => items.split('|').map((item) => [item, iso]));
  assert.equal(arms.length, 9);
  for (const [item, iso] of arms) {
    const own = rows.find((f) => `${f[1]}.${f[2]}` === item);
    if (own) assert.equal(iso, own[4], item);
    else if (item === 'G8.unit-*') assert.equal(iso, rows.find((f) => f[2] === 'unit-packages')[4]);
    else {
      const command = verify.match(new RegExp(`\\n\\s+sub ${item.slice(3)} \\S+ (.*)`));
      assert.ok(command, item);
      assert.equal(iso, command[1].startsWith('"${VERIFY_NETNS[@]}"') ? 'netns' : 'host', item);
    }
  }
});

function gate(t, { item = ['G2', 'e2e', 'netns'], first = acceptanceLog, limit } = {}) {
  const { root, state, records, put, commit: commitAll, run: runGate, verify: verifyResult } = gateRepo(t);
  if (limit) {
    const file = join(root, 'tools/gate/lib/rerun.sh');
    writeFileSync(file, read(file).replace(/^GATE_RERUN_LIMIT=900\b/m, `GATE_RERUN_LIMIT=${limit}`));
  }
  put('package-lock.json', '{}\n');
  put('tools/gate/groups.tsv', text(
    ['group', 'prep', 'never', 'always'].join('\t'), ['item', 'prep', 'npm', 'cmd', 'host', 'true'].join('\t'),
    ['group', item[0], 'tree', 'always'].join('\t'), ['item', item[0], item[1], 'cmd', item[2], 'sh test/e2e-parallel.sh'].join('\t'),
    'queue\tbefore\tprep', `lane\tone\t${item[0]}`));
  put('test/e2e-parallel.sh', `n=$(($(cat "$STATE/n" 2>/dev/null || echo 0) + 1)); echo "$n" > "$STATE/n"
[ ! -e "$STATE/leave" ] || sh "$STATE/leave"
if [ -n "\${E2E_RUN:-}" ] && [ -e "$STATE/hang" ]; then sleep 600 & echo $! > "$STATE/hang"; wait; fi
if grep -qx "$n" "$STATE/red"; then
  [ -n "\${E2E_RUN:-}" ] || cat "$STATE/first"
  exit 1
fi
printf 'ok\\te2e\\t1 tests (0 skipped)\\t1s (E2E_JOBS=1)\\n'
`);
  const commit = commitAll();
  writeFileSync(join(state, 'first'), first);
  let runs = 0;
  const run = (red, ...args) => {
    writeFileSync(join(state, 'red'), text(...red));
    writeFileSync(join(state, 'n'), '0\n');
    const out = join(state, `out${++runs}`);
    const { code, log } = runGate(out, ...args);
    const flaky = join(out, 'flaky.tsv');
    return { code, log, harness: Number(read(join(state, 'n'))), out,
      flaky: existsSync(flaky) ? read(flaky) : null,
      record: read(join(records, `${commit}.txt`)).split('\n').filter((l) => l.startsWith(`item\t${item[0]}.`)).map((l) => l.split('\t')) };
  };
  return { run, verify: (...args) => verifyResult(commit, ...args), commit, state };
}

test('red once and then green 20 times: flaky passes unless --strict is given, and the signed result still marks it flaky', (t) => {
  const g = gate(t);
  const ordinary = g.run([1]);
  assert.equal(ordinary.code, 0, ordinary.log);
  assert.equal(ordinary.harness, 21, 'the run and 20 reruns');
  assert.deepEqual(ordinary.record.map((f) => [f[1], f[2], f[4]]), [['G2.e2e', '0', 'flaky']]);
  assert.equal(ordinary.flaky, `G2.e2e\tTestPauseResume\t${g.commit}\t${ordinary.out}/G2.e2e.log\n`);
  assert.match(ordinary.log, new RegExp(`^偶发 1 条：${ordinary.out}/flaky\\.tsv$`, 'm'));
  assert.match(ordinary.log, /通过，其中偶发 G2\.e2e（2 项）\n$/);
  assert.equal(g.verify().status, 0, 'the check CI makes');

  const release = g.run([1], '--release', '--no-reuse');
  assert.equal(release.code, 0, release.log);
  assert.equal(release.harness, 21);
  assert.deepEqual(release.record.map((f) => [f[2], f[4]]), [['0', 'flaky']]);
  assert.equal(release.flaky, `G2.e2e\tTestPauseResume\t${g.commit}\t${release.out}/G2.e2e.log\n`);
  assert.match(release.log, new RegExp(`^偶发 1 条：${release.out}/flaky\\.tsv$`, 'm'));
  assert.match(release.log, /通过，其中偶发 G2\.e2e（2 项）\n$/);
  const releaseVerify = g.verify('--release');
  assert.equal(releaseVerify.status, 1);
  assert.match(releaseVerify.stderr, /flaky: G2\.e2e/);
  assert.equal(g.verify('--release', '--allow-flaky').status, 0);

  const strict = g.run([1], '--release', '--strict', '--no-reuse');
  assert.equal(strict.code, 1, strict.log);
  assert.equal(strict.harness, 21);
  assert.deepEqual(strict.record.map((f) => [f[2], f[4]]), [['0', 'flaky']]);
  assert.match(strict.log, new RegExp(`^偶发 1 条：${strict.out}/flaky\\.tsv$`, 'm'));
  assert.match(strict.log, /--strict 不收偶发 G2\.e2e/);
  const strictVerify = g.verify('--release');
  assert.equal(strictVerify.status, 1);
  assert.match(strictVerify.stderr, /flaky: G2\.e2e/);
  assert.equal(g.verify('--release', '--allow-flaky').status, 0);
});

test('red again in a rerun is red', (t) => {
  const g = gate(t);
  for (const args of [[], ['--release']]) {
    const r = g.run([1, 21], ...args);
    assert.equal(r.code, 1, r.log);
    assert.equal(r.harness, 21);
    assert.equal(r.flaky, null);
    assert.deepEqual(r.record.map((f) => [f[2], f[4]]), [['1', 'run']]);
    assert.equal(g.verify().status, 1);
  }
});

test('a second run into the same directory does not take the first one\'s flaky list', (t) => {
  const g = gate(t);
  const first = g.run([1], '--no-reuse');
  assert.equal(first.code, 0, first.log);
  const again = g.run([1, 2], '--no-reuse', '--out', first.out);
  assert.equal(again.code, 1, again.log);
  assert.deepEqual(again.record.map((f) => [f[2], f[4]]), [['1', 'run']]);
  assert.equal(existsSync(join(first.out, 'flaky.tsv')), false);
});

test('a passing gate drops heavy copies and Vite caches, keeping flaky evidence, while a failing gate keeps everything', (t) => {
  const g = gate(t);
  const alwaysDropped = [
    'g8/source',
    'g8/desktop',
    'g8/precheck',
    'e2e-kill9.shards',
    'e2e-entry.shards',
    'cache',
    'bin',
    'rerun-results',
  ];
  const viteCaches = [
    'g8/verify/test-results/boot-fatal-vite-cache',
    'g8/verify/test-results/ui-vite-cache-12',
    'g8/verify/test-results/settings-place-vite',
    'g8/verify/test-results/mobile-settings-vite-0',
  ];
  const flakyEvidence = [
    'g8/verify/test-results/case-desktop-ui-session/test-failed-1.png',
    'g8/verify/test-results/case-desktop-ui-session/video.webm',
    'g8/verify/test-results/case-desktop-ui-session/trace.zip',
    'g8/verify/test-results/case-desktop-ui-session/console.log',
    'g8/verify/test-results/failure-index.json',
  ];
  const logs = ['g8/snapshot.log', 'g8/precheck.log', 'g8/verify/test-browser.log'];
  const allDirs = [...alwaysDropped, ...viteCaches];
  writeFileSync(join(g.state, 'leave'), text(
    'cd "$GATE_OUT"',
    ...allDirs.map((dir) => `mkdir -p ${dir}; echo x > ${dir}/file`),
    ...flakyEvidence.map((file) => `mkdir -p "$(dirname ${file})"; echo x > ${file}`),
    ...logs.map((log) => `echo x > ${log}`),
  ));
  const left = ({ out }, paths) => paths.filter((path) => existsSync(join(out, path)));
  const kept = ({ out }, files) => {
    for (const file of [...logs, 'G2.e2e.log', 'codes.tsv', 'groups.tsv', ...files]) {
      assert.ok(existsSync(join(out, file)), file);
    }
  };

  const red = g.run([1, 2]);
  assert.equal(red.code, 1, red.log);
  assert.deepEqual(left(red, allDirs), allDirs, 'a red one is looked into');
  assert.deepEqual(left(red, flakyEvidence), flakyEvidence);

  const strictFlaky = g.run([1], '--release', '--strict', '--no-reuse');
  assert.equal(strictFlaky.code, 1, strictFlaky.log);
  assert.deepEqual(left(strictFlaky, allDirs), allDirs, 'a failing strict gate keeps everything');
  assert.deepEqual(left(strictFlaky, flakyEvidence), flakyEvidence);

  const flaky = g.run([1], '--release', '--no-reuse');
  assert.equal(flaky.code, 0, flaky.log);
  assert.deepEqual(left(flaky, alwaysDropped), []);
  assert.deepEqual(left(flaky, viteCaches), []);
  kept(flaky, [...flakyEvidence, 'G2.e2e.rerun.log', 'flaky.tsv']);

  const green = g.run([], '--no-reuse');
  assert.equal(green.code, 0, green.log);
  assert.deepEqual(left(green, [...allDirs, 'g8/verify/test-results']), []);
  kept(green, []);
  assert.deepEqual(green.record.map((f) => f.slice(1, 5)), [['G2.e2e', '0', join(green.out, 'G2.e2e.log'), 'run']]);
  assert.equal(g.verify().status, 0);

  const partial = g.run([], '--no-reuse', '--groups', 'G2');
  assert.equal(partial.code, 0, partial.log);
  assert.deepEqual(left(partial, [...allDirs, 'g8/verify/test-results']), []);
  kept(partial, []);
});

test('reruns that do not end within the limit are red, and nothing of them stays behind', (t) => {
  const g = gate(t, { limit: 1 });
  writeFileSync(join(g.state, 'hang'), '');
  const r = g.run([1]);
  assert.equal(r.code, 1, r.log);
  assert.match(r.log, /G2\.e2e 真红：复跑没在 \d+ 分钟内跑完/);
  assert.deepEqual(r.record.map((f) => [f[2], f[4]]), [['1', 'run']]);
  assert.equal(r.flaky, null);
  assert.match(read(join(gateDir, 'lib/rerun.sh')), /^GATE_RERUN_LIMIT=900$/m, 'a quarter of an hour in the real gate');
  assert.throws(() => process.kill(Number(read(join(g.state, 'hang'))), 0), { code: 'ESRCH' });
});

test('more than five red tests, or a log without their names, are not rerun', (t) => {
  const six = Array.from({ length: 6 }, (_, i) => `Test${i}`).join(' ');
  for (const first of [acceptanceLog.replace('failed: TestPauseResume ', `failed: ${six} `), 'e2e-parallel: go build failed\n']) {
    const g = gate(t, { first });
    for (const args of [[], ['--release']]) {
      const r = g.run([1], ...args);
      assert.equal(r.code, 1, r.log);
      assert.equal(r.harness, 1);
      assert.deepEqual(r.record.map((f) => [f[2], f[4]]), [['1', 'run']]);
    }
  }
});

test('an item whose tests are not rerun stays red', (t) => {
  const r = gate(t, { item: ['AU', 'audit', 'host'] }).run([1]);
  assert.equal(r.code, 1, r.log);
  assert.equal(r.harness, 1);
});

test('a flaky group is reused as flaky unless --strict is given, without a flaky.tsv path', (t) => {
  const g = gate(t);
  const short = g.commit.slice(0, 12);
  assert.equal(g.run([1]).code, 0);

  const again = g.run([]);
  assert.equal(again.code, 0, again.log);
  assert.equal(again.harness, 0, 'taken from the first run');
  assert.deepEqual(again.record.map((f) => [f[2], f[4]]), [['0', 'flaky']], 'what it reuses stays flaky');
  assert.equal(again.flaky, null, 'and is no new finding');
  assert.match(again.log, new RegExp(`^偶发，复用自 ${short}：G2\\.e2e$`, 'm'));
  assert.doesNotMatch(again.log, /flaky\.tsv/);
  assert.doesNotMatch(again.log, /^偶发 \d+ 条：/m);
  assert.match(again.log, /通过，其中偶发 G2\.e2e（2 项）\n$/);

  const release = g.run([], '--release');
  assert.equal(release.code, 0, release.log);
  assert.equal(release.harness, 0, '--release without --strict reuses the flaky group');
  assert.deepEqual(release.record.map((f) => [f[2], f[4]]), [['0', 'flaky']]);
  assert.equal(release.flaky, null);
  assert.match(release.log, new RegExp(`^偶发，复用自 ${short}：G2\\.e2e$`, 'm'));
  assert.doesNotMatch(release.log, /flaky\.tsv/);
  assert.equal(g.verify('--release').status, 1);
  assert.equal(g.verify('--release', '--allow-flaky').status, 0);

  const strict = g.run([], '--release', '--strict');
  assert.equal(strict.code, 0, strict.log);
  assert.equal(strict.harness, 1, 'the group ran under --strict');
  assert.deepEqual(strict.record.map((f) => [f[2], f[4]]), [['0', 'run']]);
  assert.equal(g.verify('--release').status, 0);
});

function rerun(t, root, item, output, env = {}) {
  const out = tempDir(t);
  writeFileSync(join(out, 'log'), output);
  const r = spawnSync(process.execPath, [join(gateDir, 'lib/rerun.mjs'), item, join(out, 'log'), join(out, 'tests')],
    { cwd: root, encoding: 'utf8', env: { ...process.env, NODE_TEST_CONTEXT: undefined, GATE_OUT: root, ...env } });
  return { code: r.status, stdout: r.stdout, log: r.stdout + r.stderr,
    tests: existsSync(join(out, 'tests')) ? read(join(out, 'tests')) : null };
}

function workspace(t, tests) {
  const root = tempDir(t), ws = join(root, 'packages/demo');
  mkdirSync(join(ws, 'test'), { recursive: true });
  writeFileSync(join(ws, 'package.json'), JSON.stringify({ scripts: { 'test:unit': 'node --test --test-timeout=60000 "test/*.test.mjs"' } }));
  writeFileSync(join(ws, 'test/a.test.mjs'), `import { appendFileSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
const ran = (name) => { appendFileSync('ran', name + '\\n'); return readFileSync('ran', 'utf8').split('\\n').filter((l) => l === name).length; };
${tests}`);
  const first = spawnSync(process.execPath, ['--test', 'test/a.test.mjs'], { cwd: ws, encoding: 'utf8', env: { ...process.env, NODE_TEST_CONTEXT: undefined } });
  assert.equal(first.status, 1);
  return { root, first: first.stdout, ran: (name) => read(join(ws, 'ran')).split('\n').filter((l) => l === name).length };
}

test('a red Node test is rerun by its name, alone, and then once with its whole file', (t) => {
  const { root, first, ran } = workspace(t, `test('parent', async (t) => { await t.test('first', () => {}); await t.test('red (once) [a+b]', () => { if (ran('red') === 1) throw new Error('red'); }); });
test('green', () => { ran('green'); });
`);
  const r = rerun(t, root, 'G8.unit-demo', first);
  assert.equal(r.code, 0, r.log);
  assert.equal(r.tests, 'test/a.test.mjs › red (once) [a+b]\n');
  assert.equal(ran('red'), 22);
  assert.equal(ran('green'), 2, 'the first run and the whole file');
});

test('a test that a crash of its file kept from running is not passed by the red one', (t) => {
  const { root, first } = workspace(t, `test('red once', () => { if (ran('red') === 1) throw new Error('red'); });
test('crash', async () => { await new Promise((resolve) => setTimeout(resolve, 300)); process.exit(1); });
test('never ran', () => { throw new Error('broken'); });
`);
  assert.deepEqual(nodeReds(first).map(({ title }) => title), ['red once'], 'the log tells nothing of the crash');
  const r = rerun(t, root, 'G8.unit-demo', first);
  assert.equal(r.code, 1, r.log);
  assert.equal(r.tests, null);
});

test('every red Node test must be seen to pass, and a file without a test is no pass', (t) => {
  const { root, first } = workspace(t, `test('parent', async (t) => {
  const n = ran('parent');
  await t.test('one', () => { if (n === 1) throw new Error('red'); });
  await t.test('two', () => { if (n === 1) throw new Error('red'); });
});
`);
  assert.equal(rerun(t, root, 'G8.unit-demo', first).tests, 'test/a.test.mjs › one\ntest/a.test.mjs › two\n');
  const gone = rerun(t, root, 'G8.unit-demo', first.replaceAll('two (', 'renamed ('));
  assert.equal(gone.code, 1, gone.log);

  writeFileSync(join(root, 'packages/demo/test/empty.test.mjs'), '');
  const file = 'test/empty.test.mjs';
  const empty = rerun(t, root, 'G8.unit-demo', text('ℹ tests 1', '', '✖ failing tests:', '', `test at ${file}:1:1`, `✖ ${file} (9.1ms)`, "  'test failed'"));
  assert.equal(empty.code, 1, empty.log);
});

test('red browser tests are rerun in their own project, 20 times each', (t) => {
  const root = tempDir(t), app = join(root, 'g8/source/apps/desktop'), bin = join(root, 'g8/source/node_modules/.bin');
  mkdirSync(app, { recursive: true });
  mkdirSync(bin, { recursive: true });
  const playwright = (passed) => writeFileSync(join(bin, 'playwright'),
    `#!/bin/sh\nprintf '%s\\n' "$*" >> ${root}/calls\nprintf '\\n  ${passed} passed (1.0m)\\n'\n`, { mode: 0o755 });
  playwright(20);
  const r = rerun(t, root, 'G8.test-browser', browserLog);
  assert.equal(r.code, 0, r.log);
  const calls = read(join(root, 'calls')).trim().split('\n');
  assert.equal(calls.length, 2);
  assert.match(calls[0], /^test --project=phone-412-ui-execution test\/mobile-run-pane\.spec\.ts:202:1 --repeat-each=20 --workers=1 --max-failures=1 /);
  assert.match(calls[1], /^test --project=desktop-ui-settings test\/harness-installation\.spec\.ts:344:3 /);
  assert.equal(r.tests.split('\n').length, 3);
  const [, , red] = browserLog.split('\n');
  const sameLine = browserLog.replace(/\n    \[desktop.*\n/, `\n${red.replace('队列', '另一条')}\n`);
  assert.equal(rerun(t, root, 'G8.test-browser', sameLine).code, 1, 'two tests declared on one line owe 40 passes');
  playwright(40);
  assert.equal(rerun(t, root, 'G8.test-browser', sameLine).code, 0);
  playwright(19);
  assert.equal(rerun(t, root, 'G8.test-browser', browserLog).code, 1);
});

test('a red test is rerun with the programs of the copy it ran in, not another copy\'s', (t) => {
  const { root, first } = workspace(t, `import { execFileSync } from 'node:child_process';
test('red once', () => { if (ran('red') === 1) throw new Error('red'); execFileSync('own'); });
`);
  const program = (dir, name, body) => {
    mkdirSync(join(dir, 'node_modules/.bin'), { recursive: true });
    writeFileSync(join(dir, 'node_modules/.bin', name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  };
  const source = join(root, 'g8/source');
  mkdirSync(join(source, 'apps/desktop'), { recursive: true });
  program(source, 'playwright', "printf '\\n  20 passed (1.0m)\\n'");
  program(root, 'playwright', 'echo "You have two different versions of @playwright/test"; exit 1');
  const browser = rerun(t, root, 'G8.test-browser', browserLog);
  assert.equal(browser.code, 0, browser.log);
  program(root, 'own', 'exit 0');
  program(source, 'own', 'exit 1');
  const unit = rerun(t, root, 'G8.unit-demo', first);
  assert.equal(unit.code, 0, unit.log);
});

test('verify never reuses a flaky check, neither for a gate nor for a release', (t) => {
  const records = tempDir(t);
  const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
  const plan = (from) => {
    for (const file of readdirSync(records)) writeFileSync(join(records, file), '');
    writeFileSync(join(records, 'a.txt'), text(`commit\t${commit}`, 'lock\tx', 'recorded\t2026-01-01T00:00:00Z',
      `item\tG8.service-test\t0\t/log\t${from}`, 'item\tG8.test-unit\t0\t/log\trun'));
    return execFileSync('bash', ['-euc', `. "$LIB/verify-items.sh"
      gate_record_rc() { awk -F '\\t' -v s="G8.$2" '$1 == "item" && $2 == s { print $3 }' "$1"; }
      bash() { printf 'lock\\tx\\n'; }
      verify_plan "$COMMIT" "$REPO" "$GATE_RECORDS/plan" && cut -f1,2 "$GATE_RECORDS/plan"`], { cwd: repo, encoding: 'utf8',
      env: { ...process.env, LIB: join(repo, 'tools/release/lib'), REPO: repo, COMMIT: commit, GATE_RECORDS: records, GATE_VERIFY_GROUP: 'G8', VERIFY_REUSE: '1' } });
  };
  assert.match(plan('run'), /^service-test\treuse$/m);
  const flaky = plan('flaky');
  assert.match(flaky, /^service-test\trun$/m);
  assert.match(flaky, /^test-unit\treuse$/m);
});

test('two real failures in one group are both rerun and reported on the final line', (t) => {
  const { root, first, ran } = workspace(t, `test('first real', () => { ran('first'); throw new Error('boom 1'); });
test('second real', () => { ran('second'); throw new Error('boom 2'); });`);
  const r = rerun(t, root, 'G8.unit-demo', first);
  assert.equal(r.code, 1, r.log);
  assert.equal(r.tests, null);
  assert.equal(ran('first'), 2);
  assert.equal(ran('second'), 2);
  assert.match(r.log, /test\/a\.test\.mjs › first real：复跑没过/);
  assert.match(r.log, /test\/a\.test\.mjs › second real：复跑没过/);
  const last = r.stdout.trim().split('\n').at(-1);
  assert.match(last, /test\/a\.test\.mjs › first real/);
  assert.match(last, /test\/a\.test\.mjs › second real/);
  const gr = gate(t, { first: acceptanceLog.replace('failed: TestPauseResume ', 'failed: TestOne TestTwo ') }).run([1, 2, 3]);
  assert.equal(gr.code, 1, gr.log);
  assert.equal(gr.harness, 3);
  assert.equal(gr.flaky, null);
  assert.match(gr.log, /G2\.e2e 真红：.*TestOne.*TestTwo/);
});

test('a real failure alongside a flaky pass stays red and reports only the real failure', (t) => {
  const { root, first, ran } = workspace(t, `test('real fail', () => { ran('real'); throw new Error('always fails'); });
test('flaky pass', () => { if (ran('flaky') === 1) throw new Error('once'); });`);
  const r = rerun(t, root, 'G8.unit-demo', first);
  assert.equal(r.code, 1, r.log);
  assert.equal(r.tests, null);
  assert.equal(ran('real'), 2);
  assert.equal(ran('flaky'), 21);
  assert.match(r.log, /test\/a\.test\.mjs › real fail：复跑没过/);
  assert.match(r.log, /test\/a\.test\.mjs › flaky pass：复跑全过/);
  const last = r.stdout.trim().split('\n').at(-1);
  assert.match(last, /test\/a\.test\.mjs › real fail/);
  assert.doesNotMatch(last, /flaky pass/);
});

test('a single-command dual-path test script reruns a first-directory flake while && rejects it', (t) => {
  const root = tempDir(t);
  const ws = join(root, 'packages/session');
  mkdirSync(join(ws, 'test'), { recursive: true });
  mkdirSync(join(ws, 'src/adapters'), { recursive: true });
  writeFileSync(join(ws, 'test/a.test.mjs'), `import { appendFileSync, readFileSync } from 'node:fs';\nimport { test } from 'node:test';
const ran = (n) => { appendFileSync('ran', n + '\\n'); return readFileSync('ran', 'utf8').split('\\n').filter((l) => l === n).length; };
test('flaky in first dir', () => { if (ran('flaky') === 1) throw new Error('once'); });\n`);
  writeFileSync(join(ws, 'src/adapters/b.test.mjs'), "import { test } from 'node:test';\ntest('green in second dir', () => {});\n");
  const runScript = (script) => {
    writeFileSync(join(ws, 'ran'), '');
    writeFileSync(join(ws, 'package.json'), JSON.stringify({ scripts: { 'test:unit': script } }));
    const first = spawnSync('sh', ['-c', script], { cwd: ws, encoding: 'utf8', env: { ...process.env, NODE_TEST_CONTEXT: undefined } });
    assert.equal(first.status, 1);
    return rerun(t, root, 'G8.unit-session', first.stdout);
  };
  const ok = runScript('node --test --test-timeout=60000 "test/*.test.mjs" "src/adapters/*.test.mjs"');
  assert.equal(ok.code, 0, ok.log);
  assert.equal(ok.tests, 'test/a.test.mjs › flaky in first dir\n');
  assert.equal(read(join(ws, 'ran')).split('\n').filter((l) => l === 'flaky').length, 22);
  const bad = runScript('node --test --test-timeout=60000 "test/*.test.mjs" && node --test --test-timeout=60000 "src/adapters/*.test.mjs"');
  assert.equal(bad.code, 1, bad.log);
  assert.equal(bad.tests, null);
});
