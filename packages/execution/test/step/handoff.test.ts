// handoff (polyforge#286 dev.29 E1; Go: internal/polyforge/daemon/stephandoff_c2_test.go,
// stephandoff_uncounted_test.go, c3_fast_check_proof_test.go, w241_facts_proof_test.go,
// w501_handoff_language_test.go, usage_handoff_test.go): the rules `pf step handoff` takes from the lane and the
// record — a done refused until its round registered every declared wrap attr and, on a step declaring fast_check_proof or
// facts_proof, until each changed repo carries a passing pf-step-result/1 at HEAD; the hub whitelist being the
// lane's; the stamp's start commits, language and usage being the station's own records.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as capsule from '../../src/capsule/index.ts';
import { GoRawJSON } from '../../../kernel/src/index.ts';
import * as pendingwrites from '@polyforge/pf-engine/pendingwrites';
import * as stepcall from '@polyforge/pf-engine/stepcall';
import { DEFAULT_PROFILE } from '../../../pf-station/src/routes/index.ts';
import { defaultDriverReadings, handoffUsage, laneHubAllow, laneHubAttrs } from '../../src/step/index.ts';
import { Fixture, T, c4Body, c4Lane, git, writeLane } from './fixtures.ts';

const reentry = () => c4Body(stepcall.reentrySectionOf(stepcall.LangZhCN));
const sections = (doc: string) => doc.split('由 daemon 盖章').length - 1;
const rewinds = (cls: string, n: number): capsule.RewindRecord[] => Array.from({ length: n }, (_, i) => ({ gate: i % 2 ? 'verification' : 'review', to_step: 'build', class: cls }));
const withRewinds = (f: Fixture, steps: Record<string, capsule.Step>, rs: capsule.RewindRecord[]) => f.writeExec(steps, { rewind_stats: { count: rs.length, rewinds: rs } });

// ---------------------------------------------------------------------------
// stephandoff_c2_test.go

test('a gate fail on a spent max_rewinds is accepted: the driver parks the work item, the hand-off never asks first', T, async (t) => {
  const f = new Fixture('wi_c2b');
  t.after(() => f.cleanup());
  const steps = { review: { status: capsule.StepInProgress, round: 4 } };
  withRewinds(f, steps, rewinds(capsule.RewindCharged, 3));
  f.as('review', 2);
  const a = await f.call('handoff', { status: 'fail', body: reentry() });
  assert.equal(a.code, 200, a.body);
  const rec = stepcall.handoffOf(await f.ledger(), 'review', 2);
  assert.equal(rec?.handoff?.status, 'fail');
  assert.equal(rec?.handoff?.per_owner ?? '', '');
});

test('--park names why a blocked hand-off parks: blocked only, one of the step kinds, kept on the ledger', T, async (t) => {
  const f = new Fixture('wi_park');
  t.after(() => f.cleanup());
  f.writeExec({ review: { status: capsule.StepInProgress, round: 1 } });
  f.as('review', 1);
  let a = await f.call('handoff', { status: 'done', body: c4Body(), park: 'question' });
  assert.equal(a.code, 400, a.body);
  assert.match(a.body, /--park belongs to blocked only/);
  a = await f.call('handoff', { status: 'blocked', body: c4Body(), reason: 'x', park: 'later' });
  assert.equal(a.code, 400, a.body);
  assert.match(a.body, /--park \\"later\\" is none of question, human-gate, approval, env/);
  a = await f.call('handoff', { status: 'blocked', body: c4Body(), reason: 'who decides the layout', park: 'question' });
  assert.equal(a.code, 200, a.body);
  assert.equal(stepcall.handoffOf(await f.ledger(), 'review', 1)?.handoff?.park, 'question');
});

test("the round a second rework opens hands off done only over its checked premises", T, async (t) => {
  const f = new Fixture('wi_prem');
  t.after(() => f.cleanup());
  const steps = { build: { status: capsule.StepInProgress, round: 3 } };
  const premises = (verdict: string, round: string) => {
    mkdirSync(join(f.capDir, 'artifacts', 'rework'), { recursive: true });
    writeFileSync(join(f.capDir, 'artifacts', 'rework', 'premises.json'), JSON.stringify({ schema: 'pf-step-result/1', round, verdict }));
  };
  // one charged rewind: nothing asked of the round
  withRewinds(f, steps, rewinds(capsule.RewindCharged, 1));
  f.as('build', 1);
  let a = await f.call('handoff', { status: 'done', body: c4Body() });
  assert.equal(a.code, 200, a.body);
  // the second charged rewind sent the work back to build: its done needs the premises of this round
  withRewinds(f, steps, rewinds(capsule.RewindCharged, 2));
  f.as('build', 2);
  a = await f.call('handoff', { status: 'done', body: reentry() });
  assert.equal(a.code, 400, a.body);
  assert.match(a.body, /premises\.py/);
  premises('fail', '3');
  a = await f.call('handoff', { status: 'done', body: reentry() });
  assert.equal(a.code, 400, a.body);
  premises('pass', '2');
  a = await f.call('handoff', { status: 'done', body: reentry() });
  assert.equal(a.code, 400, `an earlier round's premises do not count: ${a.body}`);
  premises('pass', '3');
  a = await f.call('handoff', { status: 'done', body: reentry() });
  assert.equal(a.code, 200, a.body);
});

test('TestStepHandoffDoneNeedsTheDeclaredWrapAttrs: done waits for every declared wrap attr of its own round', T, async (t) => {
  const f = new Fixture('wi_c2w');
  t.after(() => f.cleanup());
  f.writeExec({ merge: { status: capsule.StepInProgress, round: 2 } });
  f.as('merge', 1);
  const refused = async (why: string) => {
    const before = f.handoffDoc();
    const a = await f.call('handoff', { status: 'done', body: c4Body() });
    assert.equal(a.code, 400, `${why}: ${a.body}`);
    assert.ok(a.body.includes('wrap attr(s) integration') && a.body.includes('pf step hub wrap-attrs'), `${why}: ${a.body}`);
    assert.equal(f.handoffDoc(), before, why);
  };
  await refused('nothing registered');
  // the declaration allows wrap-attrs, never another write
  assert.equal((await f.call('hub.file', { key: 'k', lane: 'develop', goal: 'g', content: 'c' })).code, 403);
  // a registration of an earlier round does not count
  await stepcall.append(f.capDir, {
    kind: stepcall.KindResult, step: 'merge', round: 1, spawn: 1, verb: 'hub.wrap-attrs', outcome: stepcall.OutcomeOK,
    pending: [{ id: '1.1', verb: stepcall.HubWrapAttrs, name: 'integration', value: new GoRawJSON('{}') }],
  });
  await refused("an earlier round's registration");
  // this round's registration, then dropped by a hand-off: does not count
  let a = await f.call('hub.wrap-attrs', { name: 'integration', value: { state: 'landed' } });
  assert.equal(a.code, 200, a.body);
  await pendingwrites.drop(f.capDir, 'merge', 2, 'the round handed off blocked');
  await refused('a dropped registration');
  a = await f.call('hub.wrap-attrs', { name: 'integration', value: { state: 'landed' } });
  assert.equal(a.code, 200, a.body);
  a = await f.call('handoff', { status: 'done', body: c4Body() });
  assert.equal(a.code, 200, a.body);
});

test("TestStepHubWhitelistIsTheLanesHub: the production whitelist is the step's hub list in the lane snapshot", T, async (t) => {
  const f = new Fixture('wi_c2h');
  t.after(() => f.cleanup());
  const lane = join(f.capDir, capsule.DirWorkflows, 'develop', 'workflow.yaml');
  writeFileSync(lane, readFileSync(lane, 'utf8').replace('  - id: sync\n', '  - id: sync\n    hub: { verbs: [get, batch], attrs: [integration] }\n'));
  const driver = defaultDriverReadings();
  const job = (step: string, capsuleDir = f.capDir) => ({ wi: f.wi, slug: '', project: 'proj', step, attempt: 1, capsuleDir });
  for (const [step, want] of [['sync', ['get', 'batch', 'attrs']], ['merge', ['wrap-attrs']], ['build', null], ['nowhere', null]] as const) {
    assert.deepEqual(await laneHubAllow(driver, job(step)), want, step);
  }
  assert.deepEqual(await laneHubAttrs(driver, job('sync')), ['integration']);
  assert.equal(await laneHubAttrs(driver, job('merge')), null);
  const empty = mkdtempSync(join(tmpdir(), 'pf-e1-'));
  t.after(() => rmSync(empty, { recursive: true, force: true }));
  assert.equal(await laneHubAllow(driver, job('sync', empty)), null);
  f.as('build', 1);
  const a = await f.call('hub.get', { wi: 'wi_x' });
  assert.equal(a.code, 403, a.body);
  assert.match(a.body, /may not call it/);
});

test("TestStepHandoffStampsTheRoundsStartCommits: each repo's start is its step round's own, never another round's", T, async (t) => {
  const f = new Fixture('wi_c2s');
  t.after(() => f.cleanup());
  f.writeExec({
    build: { status: capsule.StepInProgress, round: 2, start_heads: { round: 2, heads: { app: f.c1 } } },
    review: { status: capsule.StepInProgress, round: 2, start_heads: { round: 1, heads: { app: f.c1 } } },
  });
  f.as('build', 1);
  let a = await f.call('handoff', { status: 'done', body: c4Body() });
  assert.equal(a.code, 200, a.body);
  assert.ok(f.handoffDoc().includes('`app`: `' + f.c1 + '` → `' + f.c2 + '`（1 file changed, 2 insertions(+)）'), f.handoffDoc());
  f.as('review', 2);
  const before = f.handoffDoc();
  a = await f.call('handoff', { status: 'done', body: c4Body() });
  assert.equal(a.code, 200, a.body);
  const section = f.handoffDoc().slice(before.length);
  assert.ok(section.includes('`app`: `（起点未知）` → `' + f.c2 + '`（起点未知）'), section);
});

test('TestStepHandoffReadsOnlyTheStepGraph: a broken later definition refuses nothing; an unjudgeable workflow.yaml refuses as unreadable', T, async (t) => {
  const f = new Fixture('wi_c2g');
  t.after(() => f.cleanup());
  f.writeExec({ build: { status: capsule.StepInProgress, round: 1 }, merge: { status: capsule.StepInProgress, round: 1 } });
  const laneDir = join(f.capDir, capsule.DirWorkflows, 'develop');
  const review = join(laneDir, 'steps', 'review.md');
  unlinkSync(review);
  mkdirSync(join(review, 'not-a-file'), { recursive: true });
  f.as('merge', 1);
  let a = await f.call('handoff', { status: 'done', body: c4Body() });
  assert.equal(a.code, 400, a.body);
  assert.match(a.body, /wrap attr\(s\) integration/);
  f.as('build', 2);
  a = await f.call('handoff', { status: 'done', body: c4Body() });
  assert.equal(a.code, 200, a.body);
  writeFileSync(join(laneDir, 'workflow.yaml'), 'contract: [\n');
  f.as('merge', 3);
  a = await f.call('handoff', { status: 'done', body: c4Body() });
  assert.equal(a.code, 500, a.body);
  assert.match(a.body, /unreadable/);
});

// ---------------------------------------------------------------------------
// stephandoff_uncounted_test.go

const pf67MovedReason = 'the default branch moved since verification (verified aaa1111, now bbb2222); sync, verify and publish again';

test("a FAIL in the lane's uncounted class past that class's cap is accepted the same way", T, async (t) => {
  const f = new Fixture('wi_pf67u');
  t.after(() => f.cleanup());
  const steps = { verification: { status: capsule.StepInProgress, round: 4 } };
  withRewinds(f, steps, [{ gate: 'verification', to_step: 'build', class: capsule.RewindUncounted }]);
  f.as('verification', 1);
  const a = await f.call('handoff', { status: 'fail', reason: pf67MovedReason, body: c4Body() });
  assert.equal(a.code, 200, a.body);
  assert.equal(stepcall.handoffOf(await f.ledger(), 'verification', 1)?.handoff?.status, 'fail');
});

// ---------------------------------------------------------------------------
// c3_fast_check_proof_test.go

const c3Lane = `max_rewinds: 3
uncounted_rewinds:
  reason_contains: the default branch moved since verification
  max: 1
steps:
  - id: build
    fast_check_proof:
      result: artifacts/build/fast-checks/{repo}.json
      command: run-fast-check --repo {repo} --out artifacts/build/fast-checks/{repo}.json
  - id: review
    gate: true
    on_fail: { target: build }
  - id: sync
    fast_check_proof:
      result: artifacts/sync/fast-checks/{repo}.json
      command: run-fast-check --repo {repo} --out artifacts/sync/fast-checks/{repo}.json
  - id: verification
    gate: true
    waivable: true
    on_fail: { target: build }
  - id: publish
  - id: merge
    resources: { locks: [merge] }
    wrap_attrs: [integration]
`;

function laneFixture(wi: string, front: string): Fixture {
  const f = new Fixture(wi);
  writeLane(join(f.capDir, capsule.DirWorkflows), 'develop', front);
  return f;
}

function writeRaw(capDir: string, rel: string, body: string): void {
  const p = join(capDir, rel);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, body);
}

/** A minimal pf-step-result/1 (Go writeC3Result / writeW241Result: json.Marshal of the map, keys sorted). */
function writeResult(capDir: string, rel: string, verdict: string, heads: Record<string, string>, extra: { summary?: string; details?: unknown; command?: string } = {}): void {
  const exit = verdict === 'fail' ? 1 : verdict === 'error' ? 2 : 0;
  const v = {
    argv: [], command: extra.command ?? 'test', details: extra.details ?? {}, ended_at: '2026-11-21T00:00:01Z', exit_code: exit, heads, logs: [],
    round: '1', schema: 'pf-step-result/1', started_at: '2026-11-21T00:00:00Z', summary: extra.summary ?? '', verdict, version: 'test',
  };
  writeRaw(capDir, rel, JSON.stringify(v));
}

test('TestFastCheckProofRefusesDoneWithoutAResult', T, async (t) => {
  const f = laneFixture('wi_c3a', c3Lane);
  t.after(() => f.cleanup());
  f.as('build', 1);
  const before = f.handoffDoc();
  const a = await f.call('handoff', { status: 'done', body: c4Body() });
  assert.equal(a.code, 400, a.body);
  for (const w of ['repos/app', 'no fast-check result at artifacts/build/fast-checks/app.json', 'run-fast-check --repo app --out artifacts/build/fast-checks/app.json']) {
    assert.ok(a.body.includes(w), `${w}: ${a.body}`);
  }
  assert.equal(f.handoffDoc(), before);
});

test('TestFastCheckProofRefusesAnUnreadableResult', T, async (t) => {
  for (const [name, body] of [['a torn JSON file', '{'], ['another schema tag', '{"schema":"x"}']]) {
    const f = laneFixture('wi_c3b' + name.replaceAll(' ', '_'), c3Lane);
    t.after(() => f.cleanup());
    f.as('build', 1);
    writeRaw(f.capDir, 'artifacts/build/fast-checks/app.json', body!);
    const a = await f.call('handoff', { status: 'done', body: c4Body() });
    assert.equal(a.code, 400, `${name}: ${a.body}`);
    assert.ok(a.body.includes('repos/app') && a.body.includes('is not a pf-step-result/1 result'), `${name}: ${a.body}`);
  }
});

test('TestFastCheckProofNamesEveryFailingRepo', T, async (t) => {
  const f = laneFixture('wi_c3c', c3Lane);
  t.after(() => f.cleanup());
  const lib = join(f.capDir, capsule.DirRepos, 'lib');
  mkdirSync(lib, { recursive: true });
  git(lib, 'init', '-q');
  writeFileSync(join(lib, 'l.txt'), 'one\n');
  git(lib, 'add', '.');
  git(lib, 'commit', '-q', '-m', 'one');
  const l1 = git(lib, 'rev-parse', 'HEAD');
  writeFileSync(join(lib, 'l.txt'), 'two\n');
  git(lib, 'add', '.');
  git(lib, 'commit', '-q', '-m', 'two');
  const l2 = git(lib, 'rev-parse', 'HEAD');
  f.writeExec({ build: { status: capsule.StepInProgress, round: 1, start_heads: { round: 1, heads: { app: f.c1, lib: l1 } } } });
  writeResult(f.capDir, 'artifacts/build/fast-checks/lib.json', 'pass', { lib: l2 });
  f.as('build', 1);
  const a = await f.call('handoff', { status: 'done', body: c4Body() });
  assert.equal(a.code, 400, a.body);
  assert.ok(a.body.includes('repos/app'), a.body);
  assert.ok(!a.body.includes('repos/lib'), `a repo whose result passes at HEAD is named: ${a.body}`);
});

test('TestFastCheckProofLeavesUndeclaredStepsAlone', T, async (t) => {
  const f = laneFixture('wi_c3d', c3Lane);
  t.after(() => f.cleanup());
  const steps: Record<string, capsule.Step> = {};
  for (const id of ['build', 'review', 'sync', 'verification', 'publish', 'merge']) {
    steps[id] = { status: capsule.StepInProgress, round: 1, start_heads: { round: 1, heads: { app: f.c1 } } };
  }
  f.writeExec(steps);
  for (const id of ['review', 'verification', 'publish']) {
    f.as(id, 1);
    const a = await f.call('handoff', { status: 'done', body: c4Body() });
    assert.equal(a.code, 200, `${id}: ${a.body}`);
  }
  f.as('merge', 1);
  let a = await f.call('hub.wrap-attrs', { name: 'integration', value: { state: 'landed' } });
  assert.equal(a.code, 200, a.body);
  a = await f.call('handoff', { status: 'done', body: c4Body() });
  assert.equal(a.code, 200, a.body);
  f.as('build', 1);
  a = await f.call('handoff', { status: 'done', body: c4Body() });
  assert.equal(a.code, 400, a.body);
  assert.match(a.body, /repos\/app/);
});

test('TestFastCheckProofRefusesARedResult', T, async (t) => {
  for (const verdict of ['fail', 'error']) {
    const f = laneFixture('wi_c3v' + verdict, c3Lane);
    t.after(() => f.cleanup());
    f.as('build', 1);
    writeResult(f.capDir, 'artifacts/build/fast-checks/app.json', verdict, { app: f.c2 });
    const a = await f.call('handoff', { status: 'done', body: c4Body() });
    assert.equal(a.code, 400, a.body);
    for (const w of ['repos/app', 'has verdict ' + verdict + ', not pass', 'run-fast-check --repo app --out artifacts/build/fast-checks/app.json']) {
      assert.ok(a.body.includes(w), `${w}: ${a.body}`);
    }
  }
});

test('TestFastCheckProofRefusesAStaleHead', T, async (t) => {
  const cases: Array<[string, (f: Fixture) => Record<string, string>, (f: Fixture) => string]> = [
    ['a result from the start commit', (f) => ({ app: f.c1 }), (f) => 'ran at ' + f.c1],
    ['a result with no head for the repo', (f) => ({ other: f.c2 }), () => 'ran at no head of repos/app'],
  ];
  for (const [name, heads, want] of cases) {
    const f = laneFixture('wi_c3h' + name.replaceAll(' ', '_'), c3Lane);
    t.after(() => f.cleanup());
    f.as('build', 1);
    writeResult(f.capDir, 'artifacts/build/fast-checks/app.json', 'pass', heads(f));
    const a = await f.call('handoff', { status: 'done', body: c4Body() });
    assert.equal(a.code, 400, `${name}: ${a.body}`);
    for (const w of ['repos/app', want(f), 'but HEAD is ' + f.c2, 'run-fast-check --repo app --out artifacts/build/fast-checks/app.json']) {
      assert.ok(a.body.includes(w), `${name}: ${w}: ${a.body}`);
    }
  }
});

test('TestFastCheckProofSkipsAnUnchangedRepo', T, async (t) => {
  const f = laneFixture('wi_c3u', c3Lane);
  t.after(() => f.cleanup());
  f.as('sync', 1);
  const a = await f.call('handoff', { status: 'done', body: c4Body() });
  assert.equal(a.code, 200, a.body);
});

test('TestFastCheckProofSkipsAFastForward', T, async (t) => {
  for (const [name, origin, want] of [['a fast-forward', 'head', 200], ['a local commit no remote carries', 'start', 400]] as const) {
    const f = laneFixture('wi_c3f' + name.replaceAll(' ', '_'), c3Lane);
    t.after(() => f.cleanup());
    f.writeExec({ sync: { status: capsule.StepInProgress, round: 1, start_heads: { round: 1, heads: { app: f.c1 } } } });
    git(join(f.capDir, capsule.DirRepos, 'app'), 'update-ref', 'refs/remotes/origin/main', origin === 'start' ? f.c1 : f.c2);
    f.as('sync', 1);
    const a = await f.call('handoff', { status: 'done', body: c4Body() });
    assert.equal(a.code, want, `${name}: ${a.body}`);
    if (want === 400) assert.match(a.body, /repos\/app/);
  }
});

test('TestFastCheckProofUnknownStartNeedsAResult', T, async (t) => {
  const f = laneFixture('wi_c3n', c3Lane);
  t.after(() => f.cleanup());
  f.writeExec({ build: { status: capsule.StepInProgress, round: 1, start_heads: { round: 0, heads: { app: f.c1 } } } });
  f.as('build', 1);
  const a = await f.call('handoff', { status: 'done', body: c4Body() });
  assert.equal(a.code, 400, a.body);
  assert.ok(a.body.includes('repos/app') && a.body.includes('no fast-check result'), a.body);
});

test('TestFastCheckProofSyncStrayBrace: #147 end to end — red refused, the stale result refused, the re-run accepted', T, async (t) => {
  const python = spawnSync('python3', ['--version']).status === 0 ? 'python3' : null;
  if (python === null) return t.skip('python3 is not on the PATH');
  const repoRoot = resolve(fileURLToPath(new URL('../../../..', import.meta.url)));
  const fastChecks = join(repoRoot, 'workflows', '_shared', 'scripts', 'fast_checks.py');
  readFileSync(fastChecks);
  const f = laneFixture('wi_c3e', c3Lane);
  t.after(() => f.cleanup());
  const app = join(f.capDir, capsule.DirRepos, 'app');
  rmSync(app, { recursive: true, force: true });
  mkdirSync(app, { recursive: true });
  git(app, 'init', '-q', '-b', 'main');
  writeRaw(app, 'main.go', 'package main\n\nfunc main(){ println("base") }\n');
  git(app, 'add', '.');
  git(app, 'commit', '-q', '-m', 'base');
  git(app, 'checkout', '-q', '-b', 'feature');
  writeRaw(app, 'main.go', 'package main\n\nfunc main(){ println("feature") }\n');
  git(app, 'add', '.');
  git(app, 'commit', '-q', '-m', 'feature');
  const fHead = git(app, 'rev-parse', 'HEAD');
  git(app, 'checkout', '-q', 'main');
  writeRaw(app, 'main.go', 'package main\n\nfunc main(){ println("upstream") }\n');
  git(app, 'add', '.');
  git(app, 'commit', '-q', '-m', 'upstream');
  git(app, 'checkout', '-q', 'feature');
  assert.throws(() => git(app, 'merge', 'main'), 'the merge must conflict');
  writeRaw(app, 'main.go', 'package main\n\nfunc main(){\n\tprintln("feature")\n\tprintln("upstream")\n}\n}\n');
  git(app, 'add', 'main.go');
  git(app, 'commit', '-q', '--no-edit');
  const merged = git(app, 'rev-parse', 'HEAD');
  const engineDir = mkdtempSync(join(tmpdir(), 'pf-e1-engine-'));
  t.after(() => rmSync(engineDir, { recursive: true, force: true }));
  writeRaw(engineDir, 'report.json', JSON.stringify({
    schema: 1, root: '/x', stack: 'none', analyzer: null, conf: 'present', conf_changed_in_diff: false, base: 'b', head: 'h', default_branch: 'main',
    mode: 'scoped', light: true, paths: ['main.go'],
    commands: [{ name: 'brace', phase: 'fast', cmd: `python3 -I -c "import sys;s=open('main.go').read();sys.exit(0 if s.count('{')==s.count('}') else 1)"`,
      requires_env: [], requires_cmd: [], timeout: '1m', report: null, source: 'conf' }],
    test_glob: [], base_setup: [], runner: null, diagnostics: [],
  }));
  const engine = join(engineDir, 'verify-scope');
  writeFileSync(engine, '#!/bin/bash\ncat "$(dirname "$0")/report.json"\n', { mode: 0o755 });
  const run = (): [number, { verdict?: string; heads?: Record<string, string> }] => {
    const r = spawnSync(python, ['-I', fastChecks, '--repo', 'app', '--phase', 'fast', '--capsule', f.capDir, '--engine', engine, '--json', '--out', 'artifacts/sync/fast-checks/app.json'], {
      cwd: f.capDir, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
    });
    return [r.status ?? -1, JSON.parse(readFileSync(join(f.capDir, 'artifacts', 'sync', 'fast-checks', 'app.json'), 'utf8'))];
  };
  let [exit, r] = run();
  assert.deepEqual([exit, r.verdict, r.heads?.app], [1, 'fail', merged]);
  f.writeExec({ sync: { status: capsule.StepInProgress, round: 1, start_heads: { round: 1, heads: { app: fHead } } } });
  f.as('sync', 1);
  let a = await f.call('handoff', { status: 'done', body: c4Body() });
  assert.equal(a.code, 400, a.body);
  assert.ok(a.body.includes('repos/app') && a.body.includes('has verdict fail, not pass'), a.body);
  writeRaw(app, 'main.go', 'package main\n\nfunc main(){\n\tprintln("feature")\n\tprintln("upstream")\n}\n');
  git(app, 'add', 'main.go');
  git(app, 'commit', '-q', '-m', 'drop the stray brace');
  const fixed = git(app, 'rev-parse', 'HEAD');
  a = await f.call('handoff', { status: 'done', body: c4Body() });
  assert.equal(a.code, 400, a.body);
  assert.ok(a.body.includes('ran at ' + merged) && a.body.includes('but HEAD is ' + fixed), a.body);
  [exit, r] = run();
  assert.deepEqual([exit, r.verdict, r.heads?.app], [0, 'pass', fixed]);
  a = await f.call('handoff', { status: 'done', body: c4Body() });
  assert.equal(a.code, 200, a.body);
});

test("TestFastCheckProofOwnerRelease: the owner's word releases the proof gate; a missing message or none is refused", T, async (t) => {
  const at = '2026-11-21T07:00:00.000000001Z';
  const words = 'the default branch is already red: release build';
  const cases: Array<[string, string, string, number]> = [
    ['a failing result the owner releases', 'fail', at, 200],
    ['a missing result the owner releases', '', at, 200],
    ['an at naming no message', 'fail', '2026-11-21T09:99:99Z', 400],
    ["a done without the owner's word", 'fail', '', 400],
  ];
  for (const [name, result, perOwner, want] of cases) {
    const f = laneFixture('wi_c3o' + name.replaceAll(' ', '_').replaceAll("'", ''), c3Lane);
    t.after(() => f.cleanup());
    f.as('build', 1);
    if (result !== '') writeResult(f.capDir, 'artifacts/build/fast-checks/app.json', result, { app: f.c2 });
    if (perOwner === at) await f.ownerSays('build', at, words);
    const a = await f.call('handoff', { status: 'done', body: c4Body(), ...(perOwner ? { per_owner: perOwner } : {}) });
    assert.equal(a.code, want, `${name}: ${a.body}`);
    if (want !== 200) continue;
    assert.equal(stepcall.handoffOf(await f.ledger(), 'build', 1)?.handoff?.per_owner, at);
    assert.ok(f.handoffDoc().includes(words) && f.handoffDoc().includes(at), f.handoffDoc());
  }
});

// ---------------------------------------------------------------------------
// w241_facts_proof_test.go

const w241Lane = c4Lane.replace(
  '  - id: build\n',
  '  - id: build\n    facts_proof:\n      result: artifacts/build/handoff-facts/{repo}.json\n      command: run-facts-handoff --repo {repo} --out artifacts/build/handoff-facts/{repo}.json\n',
);
const w241Summary = '2 hand-off gate hit(s): D6 repos/app pkg/foo_test.go: existing test; D1 repos/app unit u1: no red evidence';
const writeW241 = (f: Fixture, verdict: string, heads: Record<string, string>, hits: unknown[] | null) =>
  writeResult(f.capDir, 'artifacts/build/handoff-facts/app.json', verdict, heads, { command: 'facts.py', summary: w241Summary, details: { hits, not_judged: [] } });
const rewindCount = (f: Fixture) => Number(JSON.parse(readFileSync(join(f.capDir, capsule.ExecutionJSON), 'utf8')).rewind_stats?.count ?? 0);

test('TestW241RefusesDoneWithoutAResult', T, async (t) => {
  const f = laneFixture('wi_241a', w241Lane);
  t.after(() => f.cleanup());
  f.as('build', 1);
  const before = f.handoffDoc();
  const a = await f.call('handoff', { status: 'done', body: c4Body() });
  assert.equal(a.code, 400, a.body);
  for (const w of ['repos/app', 'no mechanical facts result at artifacts/build/handoff-facts/app.json', 'run-facts-handoff --repo app --out artifacts/build/handoff-facts/app.json']) {
    assert.ok(a.body.includes(w), `${w}: ${a.body}`);
  }
  assert.equal(f.handoffDoc(), before);
});

test('TestW241RefusesAFailingSummaryAndReturnsEveryHit', T, async (t) => {
  const f = laneFixture('wi_241b', w241Lane);
  t.after(() => f.cleanup());
  f.as('build', 1);
  writeW241(f, 'fail', { app: f.c2 }, [
    { item: 'D6', repo: 'app', path: 'pkg/foo_test.go', reason: "existing test modified but the plan's write set does not declare it" },
    { item: 'D1', repo: 'app', unit: 'u1', reason: 'its run exited 0 on the tree of test_commit abcdef0' },
  ]);
  const before = f.handoffDoc();
  const n = rewindCount(f);
  const a = await f.call('handoff', { status: 'done', body: c4Body() });
  assert.equal(a.code, 400, a.body);
  for (const w of ['repos/app', 'artifacts/build/handoff-facts/app.json', 'D6', 'pkg/foo_test.go', 'existing test modified', 'D1', 'unit u1', 'exited 0 on the tree of test_commit']) {
    assert.ok(a.body.includes(w), `${w}: ${a.body}`);
  }
  assert.equal(f.handoffDoc(), before);
  assert.equal(rewindCount(f), n);
});

test('TestW241AcceptsAPassAtHead', T, async (t) => {
  const f = laneFixture('wi_241c', w241Lane);
  t.after(() => f.cleanup());
  f.as('build', 1);
  writeW241(f, 'pass', { app: f.c2 }, null);
  const a = await f.call('handoff', { status: 'done', body: c4Body() });
  assert.equal(a.code, 200, a.body);
  assert.match(f.handoffDoc(), /done/);
});

test('TestW241RefusesAStaleHead', T, async (t) => {
  const f = laneFixture('wi_241d', w241Lane);
  t.after(() => f.cleanup());
  f.as('build', 1);
  writeW241(f, 'pass', { app: f.c1 }, null);
  const a = await f.call('handoff', { status: 'done', body: c4Body() });
  assert.equal(a.code, 400, a.body);
  assert.ok(a.body.includes(f.c2), a.body);
});

test('TestW241SkipsAnUnchangedRepo', T, async (t) => {
  const f = laneFixture('wi_241e', w241Lane);
  t.after(() => f.cleanup());
  f.writeExec({ build: { status: capsule.StepInProgress, round: 1, start_heads: { round: 1, heads: { app: f.c2 } } } });
  f.as('build', 1);
  const a = await f.call('handoff', { status: 'done', body: c4Body() });
  assert.equal(a.code, 200, a.body);
});

test('TestW241OwnerRelease', T, async (t) => {
  const at = '2026-11-23T07:00:00.000000001Z';
  const f = laneFixture('wi_241f', w241Lane);
  t.after(() => f.cleanup());
  f.as('build', 1);
  writeW241(f, 'fail', { app: f.c2 }, null);
  await f.ownerSays('build', at, "the mechanical facts are the base's: release build");
  const a = await f.call('handoff', { status: 'done', body: c4Body(), per_owner: at });
  assert.equal(a.code, 200, a.body);
  assert.equal(stepcall.handoffOf(await f.ledger(), 'build', 1)?.handoff?.per_owner, at);
});

// ---------------------------------------------------------------------------
// w501_handoff_language_test.go

const w501HeadingsEN = ['Conclusion', 'The question this step answers', 'What was done', 'Decisions and why', 'Verification', 'Problems and risks found', 'For downstream, and what is open'];

/** Points the calls at (step, spawn 1) with its journal line recording lang (no live language exists in the station's step face). */
function asWithLanguage(f: Fixture, step: string, lang: string): void {
  f.claims = { cell: DEFAULT_PROFILE, wi: f.wi, step, round: 1, spawnN: 1, kind: 'step' };
  f.journal({ work_item: f.wi, step_id: step, spawn_n: 1, language: lang });
}

test("TestW501HandoffStampUsesTheDispatchLanguage: the header is stamped in the dispatch's recorded language", T, async (t) => {
  const f = new Fixture('wi_w501');
  t.after(() => f.cleanup());
  const body = c4Body(...w501HeadingsEN);
  for (const [step, recorded, want] of [
    ['build', stepcall.LangEN, '## build · round 1 · dispatch 1 · done'],
    ['sync', stepcall.LangZhCN, '## sync · 第 1 轮 · 派发 1 · done'],
  ]) {
    asWithLanguage(f, step!, recorded!);
    const before = f.handoffDoc();
    const a = await f.call('handoff', { status: 'done', body });
    assert.equal(a.code, 200, `${step}: ${a.body}`);
    const section = f.handoffDoc().slice(before.length);
    const at = section.indexOf(body.replace(/\n+$/, ''));
    assert.ok(at >= 0, `${step}: the body is not verbatim:\n${section}`);
    const header = section.slice(0, at);
    assert.ok(header.includes(want!), `${step}: ${header}`);
    if (recorded === stepcall.LangEN) assert.ok(!/\p{Script=Han}/u.test(header), `an en dispatch's header carries Chinese:\n${header}`);
    else assert.ok(!header.includes('Task repo commits') && !header.includes('| Step |'), `a zh-CN header carries English labels:\n${header}`);
  }
});

test("TestW501HandoffCheckUsesTheDispatchLanguage: the body check takes the dispatch's recorded headings", T, async (t) => {
  const f = new Fixture('wi_w501_check');
  t.after(() => f.cleanup());
  const bodyOf = (lang: string) => stepcall.bodySectionsOf(lang).map((s) => '### ' + s + '\n\ntext\n\n').join('');
  for (const [step, recorded, live, missing] of [
    ['build', stepcall.LangEN, stepcall.LangZhCN, w501HeadingsEN],
    ['sync', stepcall.LangZhCN, stepcall.LangEN, ['结论', '这一步要回答什么', '做了什么', '关键决定和理由', '验证', '发现的问题和风险', '给下游与未决']],
  ] as const) {
    asWithLanguage(f, step, recorded);
    const before = f.handoffDoc();
    let a = await f.call('handoff', { status: 'done', body: bodyOf(live) });
    assert.equal(a.code, 400, `${step}: ${a.body}`);
    for (const h of missing) assert.ok(a.body.includes(h), `${step}: the refusal does not name ${h}: ${a.body}`);
    assert.equal(f.handoffDoc(), before);
    a = await f.call('handoff', { status: 'done', body: missing.map((h) => '### ' + h + '\n\ntext\n\n').join('') });
    assert.equal(a.code, 200, `${step}: ${a.body}`);
  }
});

// ---------------------------------------------------------------------------
// usage_handoff_test.go

test('TestHandoffUsageReadsLiveTranscriptAndFiltersResumeHistory', T, async (t) => {
  const capDir = mkdtempSync(join(tmpdir(), 'pf-e1-'));
  const liveDir = mkdtempSync(join(tmpdir(), 'pf-e1-'));
  t.after(() => {
    rmSync(capDir, { recursive: true, force: true });
    rmSync(liveDir, { recursive: true, force: true });
  });
  const live = join(liveDir, 'live.jsonl');
  mkdirSync(join(capDir, capsule.DirRuntimeState), { recursive: true });
  writeFileSync(
    join(capDir, capsule.DirRuntimeState, capsule.SpawnJournalFile),
    JSON.stringify({ step_id: 'build', spawn_n: 2, started_at: '2026-01-01T00:01:00Z', transcript: join(capDir, capsule.DirSession, 'old.jsonl') }) + '\n',
  );
  writeFileSync(
    live,
    '{"type":"assistant","timestamp":"2026-01-01T00:00:00Z","message":{"id":"old","usage":{"input_tokens":10,"output_tokens":1}}}\n' +
      '{"type":"assistant","timestamp":"2026-01-01T00:01:00Z","message":{"id":"new","usage":{"input_tokens":20,"output_tokens":2}}}\n',
  );
  const got = await handoffUsage(async () => live, capDir, 'build', 2);
  assert.ok(got.known);
  assert.equal(BigInt(got.input), 20n);
  assert.equal(BigInt(got.output), 2n);
  assert.equal(got.includesSubagents, false, 'an external live transcript must not claim capsule subagents were included');
  assert.equal(BigInt((await stepcall.readUsage([live], false, '2026-01-01T00:01:00Z')).input), 20n);
});

// ---------------------------------------------------------------------------
// polyforge#286 dev.31 AUTH-STEP-RUN: the access the dispatch ran under (its spawn-journal line) is a header fact

test('the header stamps the access the dispatch ran under, from its spawn-journal line; none without one', T, async (t) => {
  const f = new Fixture('wi_access_stamp');
  t.after(() => f.cleanup());
  f.claims = { cell: DEFAULT_PROFILE, wi: f.wi, step: 'review', round: 1, spawnN: 1, kind: 'step' };
  f.journal({ work_item: f.wi, step_id: 'review', spawn_n: 1, language: stepcall.LangZhCN,
    access: { files: 'read-only', network: 'off', deny: ['push'] } });
  let before = f.handoffDoc();
  let a = await f.call('handoff', { status: 'done', body: c4Body() });
  assert.equal(a.code, 200, a.body);
  assert.ok(f.handoffDoc().slice(before.length).includes('| 授权 | files read-only，network off，deny push |'), f.handoffDoc().slice(before.length));
  f.as('build', 1);
  before = f.handoffDoc();
  a = await f.call('handoff', { status: 'done', body: c4Body() });
  assert.equal(a.code, 200, a.body);
  assert.ok(!f.handoffDoc().slice(before.length).includes('授权'), 'an undeclared dispatch stamps no access row');
});

// ---------------------------------------------------------------------------
// A gate's fixup pass and the record_proof check

const fixupLane = `max_rewinds: 3
steps:
  - id: build
  - id: review
    gate: true
    on_fail: { target: build }
    record_proof:
      result: artifacts/review/record.json
      command: write-review-record --out artifacts/review/record.json
  - id: fixup
    gate: true
    on_fail: { target: build }
    fixup_only: true
  - id: sync
`;
const writeRecord = (f: Fixture, verdict: string, heads: Record<string, string>, status: string) =>
  writeResult(f.capDir, 'artifacts/review/record.json', verdict, heads, { command: 'review.py', summary: 'record', details: { status } });

test('fixup is refused on a gate without a fixup_only step right after it', T, async (t) => {
  const f = laneFixture('wi_fx1', c3Lane);
  t.after(() => f.cleanup());
  f.as('review', 1);
  const before = f.handoffDoc();
  const a = await f.call('handoff', { status: 'fixup', body: c4Body() });
  assert.equal(a.code, 400, a.body);
  assert.ok(a.body.includes('fixup is the pass of a gate with a fixup_only step right after it'), a.body);
  assert.equal(f.handoffDoc(), before);
});

test('record_proof: done, fixup and fail each need a passing record at HEAD naming that status', T, async (t) => {
  const f = laneFixture('wi_fx2', fixupLane);
  t.after(() => f.cleanup());
  f.as('review', 1);
  const refused = async (status: string, words: string[]) => {
    const before = f.handoffDoc();
    const a = await f.call('handoff', { status, body: c4Body() });
    assert.equal(a.code, 400, a.body);
    for (const w of words) assert.ok(a.body.includes(w), `${w}: ${a.body}`);
    assert.equal(f.handoffDoc(), before);
  };
  await refused('done', ['no record result at artifacts/review/record.json', 'write-review-record --out artifacts/review/record.json']);
  writeRecord(f, 'pass', { app: f.c1 }, 'done');
  await refused('done', ['but HEAD is ' + f.c2]);
  writeRecord(f, 'fail', { app: f.c2 }, 'done');
  await refused('done', ['verdict fail, not pass']);
  writeRecord(f, 'pass', { app: f.c2 }, 'fixup');
  await refused('done', ['records the status \\"fixup\\", not done']);
  await refused('fail', ['records the status \\"fixup\\", not fail']);
  const a = await f.call('handoff', { status: 'fixup', body: c4Body() });
  assert.equal(a.code, 200, a.body);
  assert.equal(stepcall.handoffOf(await f.ledger(), 'review', 1)?.handoff?.status, 'fixup');
});

test('record_proof: a fail citing the owner needs no record', T, async (t) => {
  const f = laneFixture('wi_fx3', fixupLane);
  t.after(() => f.cleanup());
  f.as('review', 1);
  await f.ownerSays('review', '2026-11-11T12:00:00.000000001Z', '退回重做。');
  const a = await f.call('handoff', { status: 'fail', body: c4Body(), per_owner: '2026-11-11T12:00:00.000000001Z' });
  assert.equal(a.code, 200, a.body);
});

test("the wrap step hands off done or blocked only: the work item is wrapping up and nothing sends work back from it", T, async (t) => {
  const f = laneFixture('wi_wrapstep', 'steps:\n  - id: build\n  - id: wrap\n    wrap: true\n');
  t.after(() => f.cleanup());
  f.writeExec({ build: { status: capsule.StepDone, round: 1 }, wrap: { status: capsule.StepInProgress, round: 1 } });
  f.as('wrap', 1);
  await f.ownerSays('wrap', '2026-11-11T12:00:00.000000001Z', '回到 build。');
  for (const [status, extra] of [['rewind', { to: 'build', per_owner: '2026-11-11T12:00:00.000000001Z' }], ['cancel', { per_owner: '2026-11-11T12:00:00.000000001Z' }]] as const) {
    const before = f.handoffDoc();
    const a = await f.call('handoff', { status, body: c4Body(), ...extra });
    assert.equal(a.code, 400, `${status}: ${a.body}`);
    assert.ok(a.body.includes("is not the wrap step's"), a.body);
    assert.equal(f.handoffDoc(), before);
  }
  const a = await f.call('handoff', { status: 'done', body: c4Body() });
  assert.equal(a.code, 200, a.body);
});
