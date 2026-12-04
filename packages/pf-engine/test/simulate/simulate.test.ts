// Ports of internal/polyforge/simulate's Go tests (polyforge#286 dev.29 D2e): simulate_test.go (10),
// shipped_lanes_test.go (1), docs_scenario_test.go (1). A scenario runs through the real driver over the stub step
// agent, and the timeline is the driver's own record — the step order, a gate FAIL's rewind and its budget, an ask
// and its answer, a spent budget asking the owner and the owner's word carried out, a skipped step, a step a person
// does, the landing-lock interval, a blocked step — and an expect that does not hold fails the scenario. Nothing
// outside the temporary capsule is written: the lane directory is left byte for byte.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  acceptanceCriteria, laneDirs, load as loadLane, PrinciplesFile, SharedDir, splitFrontmatter, WorkflowFile, type Lane,
} from '@polyforge/pf-core/workflow';
import { writeLane } from '../driver-state/helpers.ts';
import * as simulate from '../../src/simulate/index.ts';

const repo = fileURLToPath(new URL('../../../../', import.meta.url));
const bg = (): AbortSignal => new AbortController().signal;
/** a Result as Go's %+v would show it (JSON; the expect's ints are bigint) */
const show = (v: unknown): string => JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? Number(x) : x));

const tmps: string[] = [];
function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'd2e-sim-'));
  tmps.push(d);
  return d;
}
test.after(() => {
  for (const d of tmps) rmSync(d, { recursive: true, force: true });
});

/**
 * notesLane is the custom lane the tests run: draft → check (a gate rewinding to draft under max_rewinds 2) →
 * publish (skippable, human-mergeable, a protected stop holding the merge lock), the landing lock over check..publish.
 */
const notesLane = `max_rewinds: 2
landing_lock: { enter: check, exit: publish }
steps:
  - id: draft
    budget: { wall_minutes: 20 }
  - id: check
    gate: true
    on_fail: { target: draft }
    budget: { wall_minutes: 10 }
  - id: publish
    budget: { wall_minutes: 10 }
    protected_stop: true
    human_mergeable: true
    skippable: true
    resources: { locks: [merge] }
`;

function loadNotes(): Lane {
  const root = join(tempDir(), 'workflows');
  mkdirSync(join(root, SharedDir), { recursive: true });
  const dir = writeLane(root, 'notes', notesLane);
  const { lane, errors } = loadLane(dir);
  assert.deepEqual(errors, [], 'load');
  return lane!;
}

function scenario(yaml: string): simulate.Scenario {
  const path = join(tempDir(), 's.yaml');
  writeFileSync(path, yaml);
  return simulate.load(path);
}

function runScenario(lane: Lane, yaml: string): Promise<simulate.Result> {
  return simulate.run(bg(), lane, scenario(yaml));
}

/** kinds renders the timeline as `kind:step[:detail]` lines. */
function kinds(res: simulate.Result): string[] {
  return res.timeline.map((e) => {
    let s = e.kind + ':' + e.step;
    switch (e.kind) {
      case simulate.KindHandoff:
      case simulate.KindWrap:
      case simulate.KindStop:
        s += ':' + (e.status ?? '');
        break;
      case simulate.KindRewind:
        s += ':' + (e.target ?? '');
        break;
      case simulate.KindLandingLock:
        s += ':' + (e.action ?? '');
        break;
    }
    return s;
  });
}

function wantRun(res: simulate.Result, final: string, steps: string[]): void {
  assert.ok(
    res.error === '' && res.final === final && JSON.stringify(res.steps) === JSON.stringify(steps),
    `run: error ${JSON.stringify(res.error)} final ${JSON.stringify(res.final)} steps ${res.steps}, want final ${final} steps ${steps}\n${kinds(res).join('\n')}`,
  );
}

test('TestSimulateAllGreen', { timeout: 30_000 }, async () => {
  const lane = loadNotes();
  const res = await runScenario(lane, 'name: green\n');
  wantRun(res, simulate.FinalCompleted, ['draft', 'check', 'publish']);
  assert.deepEqual(kinds(res), [
    'step_start:draft', 'handoff:draft:done',
    'landing_lock:check:enter', 'step_start:check', 'handoff:check:done',
    'step_start:publish', 'handoff:publish:done',
    'landing_lock:publish:exit', 'wrap::completed',
  ]);
  const first = res.timeline[0]!;
  assert.ok(res.ok && res.asks === 0 && res.rewinds === 0 && first.seq === 1 && first.round === 1 && first.resume === false, `result facts: ${show(res)}`);
});

test('TestSimulateGateFailRewindsWithinTheBudget', { timeout: 30_000 }, async () => {
  const lane = loadNotes();
  const res = await runScenario(lane, 'script:\n  check:\n    - fail: tests red\nexpect:\n  final: completed\n  rewinds: 1\n');
  wantRun(res, simulate.FinalCompleted, ['draft', 'check', 'draft', 'check', 'publish']);
  const rw = res.timeline.filter((e) => e.kind === simulate.KindRewind).at(-1);
  assert.ok(rw && rw.step === 'check' && rw.target === 'draft' && rw.count === 1 && rw.max === 2 && rw.class === 'charged', `the rewind event: ${JSON.stringify(rw)}`);
  assert.ok(res.ok && res.mismatches.length === 0, `the expect holds: ${res.mismatches}`);
  // the rewound target re-enters in its next round
  assert.ok(res.timeline.some((e) => e.kind === simulate.KindStepStart && e.step === 'draft' && e.round === 2), `draft's second round is missing:\n${kinds(res).join('\n')}`);
});

test('TestSimulateSpentBudgetAsksTheOwner', { timeout: 60_000 }, async () => {
  const lane = loadNotes();
  // three FAILs on a budget of two: the third asks, nobody answers
  let res = await runScenario(lane, 'script:\n  check: [{fail: red}, {fail: red}, {fail: red}]\n');
  wantRun(res, simulate.FinalAwaitingOwner, ['draft', 'check', 'draft', 'check', 'draft', 'check']);
  const last = res.timeline.at(-1)!;
  assert.ok(res.rewinds === 2 && res.asks === 1 && last.kind === simulate.KindStop && last.status === simulate.FinalAwaitingOwner && last.step === 'check', kinds(res).join('\n'));
  const ask = res.timeline.filter((e) => e.kind === simulate.KindAsk).at(-1);
  assert.ok(ask && ask.who === 'owner' && (ask.why ?? '').includes('rewind budget is spent') && (ask.answer ?? '') === '', `the owner's question: ${JSON.stringify(ask)}`);
  // the owner's word: one more round (charged to nothing), then green
  res = await runScenario(lane, 'script:\n  check: [{fail: red}, {fail: red}, {fail: red, owner: rewind}]\n');
  wantRun(res, simulate.FinalCompleted, ['draft', 'check', 'draft', 'check', 'draft', 'check', 'check', 'draft', 'check', 'publish']);
  const classes: string[] = [];
  for (const e of res.timeline) {
    if (e.kind === simulate.KindRewind) classes.push(e.class ?? '');
    assert.ok(!(e.kind === simulate.KindHandoff && e.per_owner && e.status !== 'fail'), `the owner's rewind hands off fail --per-owner: ${JSON.stringify(e)}`);
  }
  assert.deepEqual(classes, ['charged', 'charged', 'owner'], kinds(res).join('\n'));
  // the owner cancels
  res = await runScenario(lane, 'script:\n  check: [{fail: red}, {fail: red}, {fail: red, owner: cancel}]\n');
  assert.ok(res.final === simulate.FinalCancelled && res.error === '' && res.timeline.at(-1)!.kind === simulate.KindWrap, `the owner's cancel: ${res.final} ${res.error}\n${kinds(res).join('\n')}`);
});

test('TestSimulateAskAndAnswer', { timeout: 60_000 }, async () => {
  const lane = loadNotes();
  let res = await runScenario(lane, "script:\n  draft:\n    - {ask: 'Which layout?', answer: the compact one}\n");
  wantRun(res, simulate.FinalCompleted, ['draft', 'draft', 'check', 'publish']);
  const a = res.timeline[1]!;
  assert.ok(a.kind === simulate.KindAsk && a.why === 'Which layout?' && a.answer === 'the compact one' && a.who === 'owner', `the ask: ${JSON.stringify(a)}`);
  const r = res.timeline[2]!;
  assert.ok(r.kind === simulate.KindStepStart && r.step === 'draft' && r.resume === true && r.round === 1, `the answer resumes the step's conversation in its round: ${show(r)}`);
  // unanswered: the run stops awaiting the owner
  res = await runScenario(lane, 'script:\n  draft:\n    - ask: Which layout?\n');
  wantRun(res, simulate.FinalAwaitingOwner, ['draft']);
  // a protected stop's question is the owner's alone
  res = await runScenario(lane, "script:\n  publish:\n    - {ask: 'Ship it?', answer: 'yes'}\n");
  assert.ok(res.final === simulate.FinalCompleted && res.asks === 1, `a protected stop: ${res.final} ${res.asks}\n${kinds(res).join('\n')}`);
  assert.ok(res.timeline.some((e) => e.kind === simulate.KindProtectedStop && e.step === 'publish' && e.answer === 'yes'), `the protected stop event is missing:\n${kinds(res).join('\n')}`);
  // a person answers after the step went idle: the ask released the landing lock, and a non-gate step re-enters the
  // interval at its enter step (charged to no budget) while a gate resumes in place
  wantRun(res, simulate.FinalCompleted, ['draft', 'check', 'publish', 'check', 'publish']);
  assert.ok(
    res.timeline.some((e) => e.kind === simulate.KindRewind && e.target === 'check' && e.class === 'landing' && e.count === 0),
    `the landing-lock re-entry is missing:\n${kinds(res).join('\n')}`,
  );
  res = await runScenario(lane, "script:\n  check:\n    - {ask: 'Waive?', answer: 'no'}\n");
  wantRun(res, simulate.FinalCompleted, ['draft', 'check', 'check', 'publish']);
  assert.equal(
    kinds(res).slice(0, 8).join(','),
    'step_start:draft,handoff:draft:done,landing_lock:check:enter,step_start:check,ask:check,landing_lock:check:exit,landing_lock:check:enter,step_start:check',
    "a gate's ask resumes in place",
  );
});

test('TestSimulateSkipHumanAndBlocked', { timeout: 60_000 }, async () => {
  const lane = loadNotes();
  let res = await runScenario(lane, 'project:\n  steps:\n    publish: { skip: true }\n');
  wantRun(res, simulate.FinalCompleted, ['draft', 'check']);
  assert.ok(res.timeline.some((e) => e.kind === simulate.KindSkipped && e.step === 'publish' && e.reason === 'skip'), `the skipped step is missing:\n${kinds(res).join('\n')}`);
  res = await runScenario(lane, 'project:\n  steps:\n    publish: { by: human }\n');
  assert.ok(res.final === simulate.FinalCompleted && res.asks === 1, `a step a person does: ${res.final} ${res.asks}\n${kinds(res).join('\n')}`);
  assert.ok(
    res.timeline.some((e) => (e.kind === simulate.KindAsk || e.kind === simulate.KindProtectedStop) && e.who === 'person' && e.step === 'publish'),
    `the person's ask is missing:\n${kinds(res).join('\n')}`,
  );
  res = await runScenario(lane, 'script:\n  draft:\n    - blocked: dependency unavailable\n');
  wantRun(res, simulate.FinalBlocked, ['draft']);
  const last = res.timeline.at(-1)!;
  assert.ok(last.kind === simulate.KindStop && last.status === simulate.FinalBlocked && (last.reason ?? '').includes('dependency unavailable'), `the blocked stop: ${JSON.stringify(last)}`);
});

test('TestSimulateExpectAndInvalidScenarios', { timeout: 60_000 }, async () => {
  const lane = loadNotes();
  const res = await runScenario(lane, 'expect:\n  steps: [draft, publish]\n  final: blocked\n  asks: 2\n  rewinds: 1\n');
  assert.ok(!res.ok && res.mismatches.length === 4 && res.mismatches.join('\n').includes('final: want blocked, got completed'), `an expect that does not hold fails the scenario: ${res.mismatches}`);
  for (const bad of [
    { yaml: 'script:\n  draft: [{fail: x}]\n', want: 'draft is no gate' },
    { yaml: 'script:\n  nowhere: [done]\n', want: 'nowhere is no step of lane notes' },
    { yaml: 'script:\n  check: [{fail: x, owner: waive}]\n', want: 'needs a waivable gate' },
    { yaml: 'project:\n  steps:\n    draft: { skip: true }\n', want: 'draft is not skippable' },
    { yaml: 'project:\n  steps:\n    check: { by: human }\n', want: 'check is not human_mergeable' },
    { yaml: 'expect:\n  final: done\n', want: 'expect.final' },
  ]) {
    const r = await runScenario(lane, bad.yaml);
    assert.ok(!r.ok && r.final === '' && r.error.includes(bad.want) && r.timeline.length === 0, `${JSON.stringify(bad.yaml)}: want an invalid scenario naming ${bad.want}, got ${show(r)}`);
  }
  // a malformed file is refused at its load
  const path = join(tempDir(), 'bad.yaml');
  const loadErr = (body: string): string => {
    writeFileSync(path, body);
    try {
      simulate.load(path);
    } catch (e) {
      return (e as Error).message;
    }
    return '';
  };
  assert.match(loadErr('scirpt: {}\n'), /scirpt/);
  assert.ok(loadErr('script:\n  check: [{fail: x, answer: y}]\n').includes('answer is no key of a fail outcome'));
  for (const [body, want] of [
    ['project:\n  stpes: {}\n', 'project takes steps, not stpes'],
    ['project:\n  steps:\n    draft: { skpi: true }\n', 'project.steps.draft takes skip, by, params, not skpi'],
  ] as const) {
    assert.ok(loadErr(body).includes(want), `${JSON.stringify(body)}: want ${want}`);
  }
});

test('TestSimulateAutoScenarios', { timeout: 60_000 }, async () => {
  const lane = loadNotes();
  const names: string[] = [];
  const finals = new Map<string, string>();
  for (const sc of simulate.auto(lane)) {
    names.push(sc.name);
    const res = await simulate.run(bg(), lane, sc);
    assert.ok(res.ok && res.error === '', `${sc.name}: ${show(res)}\n${kinds(res).join('\n')}`);
    finals.set(sc.name, res.final);
  }
  assert.deepEqual(names, ['auto:all-green', 'auto:gate-fail:check', 'auto:rewinds-exhausted:check', 'auto:skip:publish', 'auto:human:publish']);
  assert.equal(finals.get('auto:rewinds-exhausted:check'), simulate.FinalAwaitingOwner);
  assert.equal(finals.get('auto:all-green'), simulate.FinalCompleted);
  assert.equal(finals.get('auto:gate-fail:check'), simulate.FinalCompleted);
});

function treeSums(root: string): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (p: string): void => {
    if (statSync(p).isDirectory()) {
      for (const n of readdirSync(p).sort()) walk(join(p, n));
      return;
    }
    out.set(p, createHash('sha256').update(readFileSync(p)).digest('hex'));
  };
  walk(root);
  return out;
}

// The timeline is the driver's deterministic record (no stamps, no paths), and the run writes nothing into the
// lane directory.
test('TestSimulateIsDeterministicAndLeavesTheLane', { timeout: 60_000 }, async () => {
  const lane = loadNotes();
  const root = join(lane.dir, '..');
  const before = treeSums(root);
  const yaml = "script:\n  check: [{fail: red}]\n  draft: [done, {ask: 'why?', answer: because}]\n";
  const a = await runScenario(lane, yaml);
  const b = await runScenario(lane, yaml);
  const ja = JSON.stringify(a.timeline);
  assert.equal(ja, JSON.stringify(b.timeline), 'two runs differ');
  assert.ok(!ja.includes(tmpdir()), `the timeline carries a path: ${ja}`);
  assert.deepEqual(treeSums(root), before, 'the lanes root changed');
});

// The dispatch bound stops the run before the dispatch it refuses: that dispatch never ran, so its step start is
// not on the timeline.
test('TestSimulateDispatchBoundDropsTheUnrunStart', { timeout: 30_000 }, async () => {
  const lane = loadNotes();
  const res = await simulate.run(bg(), lane, scenario('name: bounded\n'), { maxDispatches: 2 });
  assert.ok(!res.ok && res.final === simulate.FinalLimit && res.steps.join(',') === 'draft,check', `the bound: ok ${res.ok} final ${res.final} steps ${res.steps}\n${kinds(res).join('\n')}`);
  const last = res.timeline.at(-1)!;
  assert.ok(last.kind === simulate.KindStop && last.status === simulate.FinalLimit, `the stop is the last event: ${JSON.stringify(last)}`);
  assert.ok(!res.timeline.some((e) => e.kind === simulate.KindStepStart && e.step === 'publish'), `the refused dispatch's start is on the timeline:\n${kinds(res).join('\n')}`);
});

// The wrap (or the stop) is always the timeline's last event: a gate without on_fail failing inside the
// landing-lock interval ends the workflow, and the lock's release lands before the wrap.
test('TestSimulateWrapIsLast', { timeout: 30_000 }, async () => {
  const root = join(tempDir(), 'workflows');
  mkdirSync(join(root, SharedDir), { recursive: true });
  const dir = writeLane(root, 'gated', 'landing_lock: { enter: a, exit: b }\nsteps:\n  - id: a\n  - id: b\n    gate: true\n');
  const { lane, errors } = loadLane(dir);
  assert.deepEqual(errors, []);
  const res = await runScenario(lane!, 'script:\n  b: [{fail: red}]\n');
  const got = kinds(res);
  assert.ok(
    res.final === simulate.FinalFailedGate && got.length >= 2 && got.at(-1) === 'wrap::failed_gate' && got.at(-2) === 'landing_lock:b:exit',
    `the wrap comes last, after the lock's release:\n${got.join('\n')}`,
  );
});

// shipped_lanes_test.go: the generated scenarios run green on every lane this repository ships — the simulator
// meets the real lanes' landing-lock intervals, rewind_only steps, protected stops and human-mergeable steps
// without an engine error or a bound, and every run ends at a stop the driver reached.
test('TestSimulateShippedLanesAuto', { timeout: 300_000 }, async (t) => {
  const dirs = laneDirs(join(repo, 'workflows'));
  assert.ok(dirs.length > 0, 'the shipped lanes');
  await Promise.all(
    dirs.map((dir) =>
      t.test(dir.slice(dir.lastIndexOf('/') + 1), { timeout: 300_000 }, async () => {
        const { lane, errors } = loadLane(dir);
        assert.deepEqual(errors, [], 'load');
        for (const sc of simulate.auto(lane!)) {
          const res = await simulate.run(bg(), lane!, sc);
          assert.ok(
            res.ok && res.final !== '' && res.steps.length > 0,
            `${sc.name}: ok ${res.ok} final ${res.final} error ${res.error}\n${res.timeline.map((e) => `${e.kind}:${e.step}:${e.status ?? ''}`).join('\n')}`,
          );
        }
      }),
    ),
  );
});

// docs_scenario_test.go: the test scenario docs/bundles.md documents ("Checking and simulating a custom lane") is a
// real scenario of the chapter's worked apidocs lane: planted the way a reader copies the chapter's fenced files
// out, it loads, validates and runs green, so the documented scenario format cannot drift from the simulator's.
test('TestDocsScenarioExampleRuns', { timeout: 60_000 }, async () => {
  const raw = readFileSync(join(repo, 'docs', 'bundles.md'), 'utf8');
  const fences: string[] = [];
  let cur: string[] = [];
  let inFence = false;
  for (const l of raw.split('\n')) {
    if (l.trim().startsWith('```')) {
      if (inFence) {
        fences.push(cur.join('\n') + '\n');
        cur = [];
      }
      inFence = !inFence;
      continue;
    }
    if (inFence) cur.push(l);
  }
  const root = join(tempDir(), 'workflows');
  const laneDir = join(root, 'apidocs');
  for (const d of [join(laneDir, 'steps'), join(root, SharedDir)]) mkdirSync(d, { recursive: true });
  writeFileSync(join(root, SharedDir, PrinciplesFile), 'principles\n');
  const steps = /^steps:/m;
  const contract = /^contract:/m;
  const scriptRe = /^script:/m;
  const defName = /^name:\s*([a-z][a-z0-9-]*)\s*$/m;
  let documented = '';
  for (const f of fences) {
    const { front, ok: hasFront } = splitFrontmatter(Buffer.from(f));
    if (!hasFront && steps.test(f) && contract.test(f) && f.includes('name: apidocs')) {
      writeFileSync(join(laneDir, WorkflowFile), f);
    } else if (hasFront) {
      const m = defName.exec(Buffer.from(front ?? new Uint8Array()).toString('utf8'));
      if (m) writeFileSync(join(laneDir, 'steps', m[1] + '.md'), f);
    } else if (scriptRe.test(f) && f.includes('expect:')) {
      documented = f;
    }
  }
  assert.notEqual(documented, '', 'docs/bundles.md documents no test scenario (a fenced block with script: and expect:)');
  const { lane, errors } = loadLane(laneDir);
  assert.deepEqual(errors, [], "the chapter's apidocs lane");
  const path = join(tempDir(), 'verify-fails-once.yaml');
  writeFileSync(path, documented);
  const sc = simulate.load(path);
  for (const it of acceptanceCriteria(sc.workItem.body).items ?? []) {
    assert.ok(lane!.step(it.carrier) !== null, `the documented criterion ${it.id} names the carrier ${JSON.stringify(it.carrier)}, no step of apidocs`);
  }
  const res = await simulate.run(bg(), lane!, sc);
  assert.ok(res.ok, `the documented scenario must run green: ${show(res)}`);
});
