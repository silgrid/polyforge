// carries: packages/execution/src/tools/plan.ts, packages/execution/src/tools/index.ts, workflows/develop/scripts/verify.ts, workflows/develop/LANE.md
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { TICKET_LANE_FIELDS, type LaneHeader } from '@polyforge/contract';
import { checksAction, type ToolForge } from '@polyforge/execution';
import { evidence, handoffs, parseHeader, readLaneDirectory } from '@polyforge/workflow/host';
import { commit, save, world } from './world.ts';

const T = { timeout: 60_000 };
const repoRoot = fileURLToPath(new URL('../../../..', import.meta.url));
const developDir = join(repoRoot, 'workflows/develop');

async function until(fn: () => boolean, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  throw new Error('Timed out waiting for condition');
}

function makeForge() {
  let published = '';
  let merged = '';
  let merges = 0;
  const service: ToolForge = {
    async inspect() { return { published, merged, head: published }; },
    async publish({ head }) { published = head; return 'pr-1'; },
    async merge({ head }) { merges++; merged = head; return { commit: head }; },
    async record() {},
    async clean() {},
  };
  return { service, merges: () => merges };
}

function makePrograms() {
  return {
    base: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '' },
    commandPath: () => '',
    secrets: () => [],
    daemonID: 'm-verify',
  };
}

async function setupDevelop(t: test.TestContext, more: Parameters<typeof world>[2] = {}) {
  const lane = await readLaneDirectory(developDir);
  const f = makeForge();
  const w = world(t, lane.header, {
    forge: f.service,
    workspaceOf: () => w.root,
    programs: makePrograms(),
    workItem: async () => ({ attrs: { wrap_report: { summary: 'ok' } } }),
    ...more,
  });
  for (const [rel, body] of Object.entries(lane.files)) {
    save(w.root, `custom-workflows/develop/${rel}`, body);
  }
  return { w, f, lane };
}

async function runVerify(w: ReturnType<typeof world>) {
  await w.tools.call(w.owner, '/agent/start', { role: 'step', wi: w.wi, step: 'verify' });
  await until(() => !w.guard.get(w.wi).tool);
  return w.guard.ledger(w.wi).at(-1)!.change as {
    kind: string;
    tool?: string;
    cause?: string;
    result?: { status: string; text: string; fields: Record<string, string> };
  };
}

test('checks action returns structured plan fields and verify script runs light, group, heavy, and supplement checks', T, async t => {
  const { w } = await setupDevelop(t);
  const logScript = `
const fs = require('fs');
const [name, delay] = process.argv.slice(2);
const file = ${JSON.stringify(join(w.root, 'events.jsonl'))};
fs.appendFileSync(file, JSON.stringify({ name, kind: 'start', at: Date.now() }) + '\\n');
setTimeout(() => {
  fs.appendFileSync(file, JSON.stringify({ name, kind: 'end', at: Date.now() }) + '\\n');
}, Number(delay));
`;
  save(w.remote, '.gitignore', 'node_modules/\n');
  save(w.remote, 'package.json', '{}');
  save(w.remote, 'run-check.cjs', logScript);
  save(w.remote, '.polyforge/verify-scope.conf', [
    'stack=npm',
    'check=pre|fast|node run-check.cjs pre 120',
    'check=l1|fast|node run-check.cjs l1 180',
    'check=l2|fast|node run-check.cjs l2 180',
    'check=l3|fast|node run-check.cjs l3 180',
    'check=l4|fast|node run-check.cjs l4 180',
    'check=l5|fast|node run-check.cjs l5 180',
    'check=g1|fast|node run-check.cjs g1 140',
    'check=g2|fast|node run-check.cjs g2 140',
    'check=h1|fast|node run-check.cjs h1 120',
    'scoped_command=src/*|node run-check.cjs s1 120',
    'group=db|g1',
    'group=db|g2',
    'heavy=pre',
    'heavy=h1',
    'release_check=rel|src/*|echo rel',
    'check_capability=rel|cap-missing',
  ].join('\n') + '\n');
  save(w.remote, '.polyforge/capabilities.json', JSON.stringify({
    format: 'pf-capabilities/1',
    capabilities: [{ id: 'cap-missing', label: 'missing', check: 'false' }],
  }));
  commit(w.remote);

  await w.start();
  save(w.repo, 'node_modules/marker', 'installed');
  save(w.repo, 'src/a.txt', 'hello\n');
  commit(w.repo);
  save(w.dir, 'artifacts/build/change-analysis.json', JSON.stringify({
    tests: [{ id: 'ac-plain', repo: 'r', why: 'acceptance plain command', argv: ['node', 'run-check.cjs', 'ac-plain', '40'] }],
  }));

  const action = checksAction(w.options);
  assert.equal(action.mode, 'inline');
  const planned = await action.run({
    run: w.guard.get(w.wi),
    step: 'verify',
    input: { tier: 'light' },
    stopped: [],
    prepared: undefined,
  });
  assert.equal(planned.label, 'plan-light');
  assert.deepEqual(planned.deferred, [{ name: 'rel', repo: 'r', missing: ['cap-missing'] }]);
  const g1 = planned.commands.find(c => c.name === 'g1')!;
  const h1 = planned.commands.find(c => c.name === 'h1')!;
  assert.deepEqual([g1.repo, g1.cwd, g1.label, g1.group, g1.heavy], ['r', w.repo, 'plan-light', 'db', false]);
  assert.deepEqual([h1.name, h1.heavy, h1.argv], ['h1', true, ['sh', '-c', 'node run-check.cjs h1 120']]);

  await w.tools.call(w.owner, '/run/sync', { wi: w.wi });
  const done = await runVerify(w);
  assert.equal(done.cause, undefined);
  assert.equal(done.result?.status, 'done');

  const rows = evidence(w.dir, { step: 'verify', label: 'plan-light' });
  assert.ok(rows.some(r => r.unit === 'ac-plain' && r.exit === 0), 'plain acceptance command recorded');
  assert.equal(rows.filter(r => !r.synthetic).length, 11);

  const report = readFileSync(join(w.dir, 'artifacts/verify/report.md'), 'utf8');
  assert.match(report, /\| r \| ac-plain \| 通过 \|/);
  assert.match(report, /rel.*cap-missing.*发布门禁/);

  const events = readFileSync(join(w.root, 'events.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .map(line => JSON.parse(line) as { name: string; kind: 'start' | 'end'; at: number });
  const active = new Set<string>();
  const started = new Map<string, number>();
  const ended = new Map<string, number>();
  let maxLight = 0;
  let dbOverlap = false;
  let heavyOverlap = false;
  for (const [idx, ev] of events.entries()) {
    if (ev.kind === 'start') {
      started.set(ev.name, idx);
      if ((ev.name === 'pre' || ev.name === 'h1') && active.size > 0) heavyOverlap = true;
      if (active.has('pre') || active.has('h1')) heavyOverlap = true;
      if ((ev.name === 'g1' && active.has('g2')) || (ev.name === 'g2' && active.has('g1'))) dbOverlap = true;
      active.add(ev.name);
      const lightNow = [...active].filter(n => n !== 'pre' && n !== 'h1').length;
      if (lightNow > maxLight) maxLight = lightNow;
    } else {
      ended.set(ev.name, idx);
      active.delete(ev.name);
    }
  }
  assert.equal(dbOverlap, false, 'checks in the same group never overlap');
  assert.equal(heavyOverlap, false, 'heavy checks run alone');
  for (const fastName of ['l1', 'l2', 'l3', 'l4', 'l5', 'g1', 'g2']) {
    assert.ok(ended.get('pre')! < started.get(fastName)!, `pre must finish before ${fastName}`);
    assert.ok(ended.get(fastName)! < started.get('h1')!, `${fastName} must finish before h1`);
  }
  assert.ok(ended.get('h1')! < started.get('s1')!, 'h1 must finish before scoped s1');
  assert.ok(ended.get('s1')! < started.get('ac-plain')!, 'scoped s1 must finish before supplement ac-plain');
  assert.ok(maxLight <= 4, `light checks exceeded 4 concurrent: ${maxLight}`);
  assert.ok(maxLight >= 2, `light checks should run concurrently: ${maxLight}`);
});

test('verify reruns a failed first segment before starting the next segment', T, async t => {
  const { w } = await setupDevelop(t);
  const eventsFile = join(w.root, 'seg-events.jsonl');
  const attemptFile = join(w.root, 'pre-attempt.txt');
  const artifactFile = join(w.root, 'built.txt');
  const preScript = `
const fs = require('fs');
const n = (fs.existsSync(${JSON.stringify(attemptFile)}) ? Number(fs.readFileSync(${JSON.stringify(attemptFile)}, 'utf8')) : 0) + 1;
fs.writeFileSync(${JSON.stringify(attemptFile)}, String(n));
fs.appendFileSync(${JSON.stringify(eventsFile)}, JSON.stringify({ name: 'pre', attempt: n, kind: 'start' }) + '\\n');
setTimeout(() => {
  if (n >= 2) fs.writeFileSync(${JSON.stringify(artifactFile)}, 'ready');
  fs.appendFileSync(${JSON.stringify(eventsFile)}, JSON.stringify({ name: 'pre', attempt: n, kind: 'end' }) + '\\n');
  process.exit(n >= 2 ? 0 : 1);
}, 40);
`;
  const consumerScript = `
const fs = require('fs');
fs.appendFileSync(${JSON.stringify(eventsFile)}, JSON.stringify({ name: 'consumer', kind: 'start', ready: fs.existsSync(${JSON.stringify(artifactFile)}) }) + '\\n');
process.exit(fs.existsSync(${JSON.stringify(artifactFile)}) ? 0 : 1);
`;
  save(w.remote, 'pre.cjs', preScript);
  save(w.remote, 'consumer.cjs', consumerScript);
  save(w.remote, '.polyforge/verify-scope.conf', [
    'stack=none',
    'check=pre|fast|node pre.cjs',
    'check=consumer|fast|node consumer.cjs',
    'heavy=pre',
  ].join('\n') + '\n');
  commit(w.remote);

  await w.start();
  save(w.repo, 'src/a.txt', 'v1\n');
  commit(w.repo);
  await w.tools.call(w.owner, '/run/sync', { wi: w.wi });

  const done = await runVerify(w);
  assert.equal(done.cause, undefined);
  assert.equal(done.result?.status, 'done');
  assert.equal(done.result?.fields.flaky, '1');
  const events = readFileSync(eventsFile, 'utf8').trim().split('\n').map(l => JSON.parse(l) as { name: string; attempt?: number; kind: string; ready?: boolean });
  assert.deepEqual(events.map(e => `${e.name}:${e.attempt ?? ''}:${e.kind}`), [
    'pre:1:start',
    'pre:1:end',
    'pre:2:start',
    'pre:2:end',
    'consumer::start',
  ]);
  assert.equal(events.at(-1)?.ready, true);
});

test('verify reruns a flaky check once, treats second flake on same ticket as red, and ignores station_restart rounds', T, async t => {
  const { w } = await setupDevelop(t);
  const counterFile = join(w.root, 'count.txt');
  const flakyScript = `
const fs = require('fs');
const file = ${JSON.stringify(counterFile)};
const n = (fs.existsSync(file) ? Number(fs.readFileSync(file, 'utf8')) : 0) + 1;
fs.writeFileSync(file, String(n));
process.exit(n % 2 === 1 ? 1 : 0);
`;
  save(w.remote, 'flaky.cjs', flakyScript);
  save(w.remote, '.polyforge/verify-scope.conf', 'stack=none\ncheck=flaky|fast|node flaky.cjs\n');
  commit(w.remote);

  await w.start();
  save(w.repo, 'src/a.txt', 'v1\n');
  commit(w.repo);
  await w.tools.call(w.owner, '/run/sync', { wi: w.wi });

  const interruptedRound = 99;
  const ver = `r=${w.base}`;
  save(w.dir, 'evidence.jsonl', [
    JSON.stringify({ id: '900', step: 'verify', round: interruptedRound, label: 'plan-light', unit: 'flaky', version: ver, cwd: w.repo, argv: ['sh', '-c', 'node flaky.cjs'], exit: 1, passed: false, started: '2027-01-01T00:00:00Z', ended: '2027-01-01T00:00:01Z', log: 'a', sha256: 'a' }),
    JSON.stringify({ id: '901', step: 'verify', round: interruptedRound, label: 'plan-light', unit: 'flaky', version: ver, cwd: w.repo, argv: ['sh', '-c', 'node flaky.cjs'], exit: 0, passed: true, started: '2027-01-01T00:00:01Z', ended: '2027-01-01T00:00:02Z', log: 'b', sha256: 'b' }),
    JSON.stringify({ id: '902', step: 'other', round: 1, label: 'plan-light', unit: 'flaky', version: ver, cwd: w.repo, argv: ['sh', '-c', 'node flaky.cjs'], exit: 1, passed: false, started: '2027-01-01T00:00:02Z', ended: '2027-01-01T00:00:03Z', log: 'c', sha256: 'c' }),
    JSON.stringify({ id: '903', step: 'other', round: 1, label: 'plan-light', unit: 'flaky', version: ver, cwd: w.repo, argv: ['sh', '-c', 'node flaky.cjs'], exit: 0, passed: true, started: '2027-01-01T00:00:03Z', ended: '2027-01-01T00:00:04Z', log: 'd', sha256: 'd' }),
    JSON.stringify({ id: '904', step: 'other', round: 1, label: 'other', synthetic: true, version: ver, cwd: w.dir, argv: ['other.ts'], exit: 0, passed: true, started: '2027-01-01T00:00:02Z', ended: '2027-01-01T00:00:04Z', log: 'e', sha256: 'e' }),
  ].join('\n') + '\n');

  const firstDone = await runVerify(w);
  assert.equal(firstDone.result?.status, 'done', 'station_restart and other-step rounds do not count as prior verify flake');
  assert.equal(firstDone.result?.fields.flaky, '1');
  const report1 = readFileSync(join(w.dir, 'artifacts/verify/report.md'), 'utf8');
  assert.match(report1, /\| r \| flaky \| 偶发 \|/);

  const secondDone = await runVerify(w);
  assert.equal(secondDone.cause, undefined);
  assert.equal(secondDone.result?.status, 'fail', 'second flake on same ticket is real red');
  assert.equal(secondDone.result?.fields.failed, 'flaky');
  assert.ok(secondDone.result?.fields.evidence);
  const report2 = readFileSync(join(w.dir, 'artifacts/verify/report.md'), 'utf8');
  assert.match(report2, /本票已偶发过一次/);
});

test('verify treats unrunnable checks as script_error instead of ticket red, and empty configured plan passes', T, async t => {
  const { w } = await setupDevelop(t);
  save(w.remote, '.polyforge/verify-scope.conf', 'stack=none\ncheck=missing|fast|no-such-binary-xyz-986\n');
  commit(w.remote);
  await w.start();
  save(w.repo, 'src/a.txt', 'v1\n');
  commit(w.repo);
  await w.tools.call(w.owner, '/run/sync', { wi: w.wi });

  const broken = await runVerify(w);
  assert.equal(broken.cause, 'script_error');
  assert.equal(broken.result?.status, 'fail');

  const { w: wEmpty } = await setupDevelop(t);
  save(wEmpty.remote, '.gitignore', 'node_modules/\n');
  save(wEmpty.remote, 'package.json', '{}');
  save(wEmpty.remote, '.polyforge/verify-scope.conf', 'stack=npm\nscoped_command=src/*|echo scoped\n');
  commit(wEmpty.remote);
  await wEmpty.start();
  save(wEmpty.repo, 'node_modules/marker', 'installed');
  save(wEmpty.repo, 'docs/readme.md', '# doc only\n');
  commit(wEmpty.repo);
  await wEmpty.tools.call(wEmpty.owner, '/run/sync', { wi: wEmpty.wi });
  const emptyDone = await runVerify(wEmpty);
  assert.equal(emptyDone.cause, undefined);
  assert.equal(emptyDone.result?.status, 'done');
});

test('merge still requires verified commit and owner waiver for red checks, and review fields enforce merge|redo', T, async t => {
  const { w, f } = await setupDevelop(t);
  w.options.mailbox!.ownerMessage = async (_, id) => id === 'owner-ok' ? { ref: { wi: w.wi } } : undefined;
  save(w.remote, '.polyforge/verify-scope.conf', 'stack=none\ncheck=bad|fast|exit 1\n');
  commit(w.remote);
  await w.start();

  await w.tools.call(w.owner, '/agent/start', { role: 'step', wi: w.wi, step: 'review' });
  await assert.rejects(
    w.tools.call(w.worker, '/step/handoff', { status: 'done', body: '---\nverdict: fixup\n---\nno' }),
    /Invalid verdict/,
  );
  await w.tools.call(w.worker, '/step/handoff', { status: 'done', body: '---\nverdict: merge\n---\nok' });

  save(w.repo, 'src/a.txt', 'v1\n');
  const head1 = commit(w.repo);
  await w.tools.call(w.owner, '/run/sync', { wi: w.wi });
  const red = await runVerify(w);
  assert.equal(red.result?.status, 'fail');
  assert.equal(red.cause, undefined);
  assert.equal(red.result?.fields.failed, 'bad');
  assert.ok(red.result?.fields.evidence);

  await w.tools.call(w.owner, '/run/publish', { wi: w.wi });
  await assert.rejects(w.tools.call(w.owner, '/run/merge', { wi: w.wi, heads: { r: head1 } }), /完成检查没过/);
  assert.equal(f.merges(), 0);

  save(w.repo, '.polyforge/verify-scope.conf', 'stack=none\ncheck=good|fast|exit 0\n');
  const head2 = commit(w.repo);
  await w.tools.call(w.owner, '/run/sync', { wi: w.wi });
  const green = await runVerify(w);
  assert.equal(green.result?.status, 'done');

  save(w.repo, 'src/unverified.txt', 'new commit after verify\n');
  const head3 = commit(w.repo);
  await w.tools.call(w.owner, '/run/publish', { wi: w.wi });
  await assert.rejects(w.tools.call(w.owner, '/run/merge', { wi: w.wi, heads: { r: head3 } }), /完成检查没过/);
  assert.equal(f.merges(), 0);

  const waived = await w.tools.call(w.owner, '/run/merge', { wi: w.wi, heads: { r: head3 }, perOwner: 'owner-ok' });
  assert.equal(waived.status, 'merged');
  assert.ok(waived.waived?.includes('evidence:plan-light'));
  assert.equal(f.merges(), 1);
  assert.notEqual(head2, head3);
  assert.equal(handoffs(w.dir).some(h => h.step === 'verify' && h.status === 'fail'), true);
});

test('head change between failed check and rerun fails instead of passing as flaky, and commit change during verify fails settlement', T, async t => {
  const { w } = await setupDevelop(t);
  const mutateOnFail = `
const { execFileSync } = require('child_process');
const { existsSync, writeFileSync } = require('fs');
if (!existsSync('mutated.txt')) {
  writeFileSync('mutated.txt', 'changed\\n');
  execFileSync('git', ['add', 'mutated.txt']);
  execFileSync('git', ['commit', '-qm', 'move head between runs']);
  process.exit(1);
}
process.exit(0);
`;
  save(w.remote, 'mutate.cjs', mutateOnFail);
  save(w.remote, '.polyforge/verify-scope.conf', 'stack=none\ncheck=mut|fast|node mutate.cjs\n');
  commit(w.remote);
  await w.start();
  save(w.repo, 'src/a.txt', 'v1\n');
  commit(w.repo);
  await w.tools.call(w.owner, '/run/sync', { wi: w.wi });

  const moved = await runVerify(w);
  assert.equal(moved.cause, undefined);
  assert.equal(moved.result?.status, 'fail');
  assert.match(moved.result?.text ?? '', /版本已变动/);
  assert.match(readFileSync(join(w.dir, 'artifacts/verify/report.md'), 'utf8'), /版本已变动/);

  const { w: wStale } = await setupDevelop(t);
  const commitAfterPass = `
const { execFileSync } = require('child_process');
const { writeFileSync } = require('fs');
writeFileSync('late.txt', 'late\\n');
execFileSync('git', ['add', 'late.txt']);
execFileSync('git', ['commit', '-qm', 'commit after check starts']);
`;
  save(wStale.remote, 'late.cjs', commitAfterPass);
  save(wStale.remote, '.polyforge/verify-scope.conf', 'stack=none\ncheck=late|fast|node late.cjs\n');
  commit(wStale.remote);
  await wStale.start();
  save(wStale.repo, 'src/a.txt', 'v1\n');
  commit(wStale.repo);
  await wStale.tools.call(wStale.owner, '/run/sync', { wi: wStale.wi });

  const stale = await runVerify(wStale);
  assert.equal(stale.cause, undefined);
  assert.equal(stale.result?.status, 'fail');
  assert.match(stale.result?.text ?? '', /版本已变动/);
});

test('settlement records fail with script_error when checkOwe throws after a supplement removes its working directory', T, async t => {
  const { w } = await setupDevelop(t);
  save(w.remote, '.polyforge/verify-scope.conf', 'stack=none\ncheck=ok|fast|exit 0\n');
  commit(w.remote);
  await w.start();
  save(w.repo, 'temp-dir/keep.txt', 'x\n');
  commit(w.repo);
  save(w.dir, 'artifacts/build/change-analysis.json', JSON.stringify({
    tests: [{
      id: 'rm-cwd',
      repo: 'r',
      cwd: 'temp-dir',
      why: 'clean temp dir',
      argv: ['node', '-e', 'require("fs").rmSync(process.cwd(), { recursive: true, force: true })'],
    }],
  }));
  await w.tools.call(w.owner, '/run/sync', { wi: w.wi });

  const settled = await runVerify(w);
  assert.equal(settled.kind, 'tool.done');
  assert.equal(settled.cause, 'script_error');
  assert.equal(settled.result?.status, 'fail');
  assert.match(settled.result?.text ?? '', /Invalid supplement cwd/);
  assert.equal(w.guard.get(w.wi).tool, undefined);
});

test('develop verify script stays readable and under 100 lines', () => {
  const script = readFileSync(join(developDir, 'scripts/verify.ts'), 'utf8');
  const lines = script.trimEnd().split('\n').length;
  assert.ok(lines <= 100, `verify.ts has ${lines} lines, want <= 100`);
  const header: LaneHeader = parseHeader(readFileSync(join(developDir, 'LANE.md'), 'utf8'), 'develop', TICKET_LANE_FIELDS);
  assert.deepEqual(header.steps.find(s => s.id === 'review')?.fields, { verdict: { in: ['merge', 'redo'], pass: ['merge'] } });
});
