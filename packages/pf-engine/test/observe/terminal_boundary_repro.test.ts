// terminal_boundary_repro.test.ts — Go: internal/polyforge/observe/terminal_boundary_repro_test.go (polyforge#286
// dev.29 D3d): the polyforge#211 reproduction (the #204 incident shape): a gate FAIL straight to terminal — one long
// final dispatch, no mid-step state change, no step_done — must ride an execution-state push (the terminal-carrying
// execution.json version lands on the capsule git chain) and the commit-boundary transcript sync (the dispatch's
// transcript lands in session/).
//
// #211's root-cause REFUTED the terminal-push half: in #204 the terminal version was published and pushed. The empty
// session/ came from the pi session-dir/locator mismatch (pinned by the runtime's spawn tests). This test stubs the
// live locator, so it does not exercise that cause; it is kept (owner ruling, #211) as a regression bar for the
// terminal push and the boundary sync.
//
// The fact sequence below is the driver's real emission order for that flow: the step_start transition's
// exec_committed (v1) precedes step_started; the long dispatch emits nothing else; step_ended precedes the
// gate-verdict transition's exec_committed (v2 — the ONE write that carries workflow_status failed_gate); the handle
// exit follows immediately. The push is the REAL commitPush against a real capsule worktree + external git-dir + bare
// remote, and the transcript sync locates a real live harness session file — so "persisted on the git chain" and
// "session/ empty" are asserted literally, not through a recording double.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import * as capsule from '../../../execution/src/capsule/index.ts';
import { decode, marshal, type protocol } from '../../../contract/index.ts';
import { commitPush, type Opts } from '../../../execution/src/gitops/index.ts';
import { Link, OutcomeResult, Queue } from '../../src/supervise/index.ts';
import { EvPublished, newEventLog } from '../../src/observe/events.ts';
import { Monitor, RTStarted, phaseBetween } from '../../src/observe/monitor.ts';
import { FakeHandle, MIN, SEC, T, bodyOf, eventsOf, soon, testCfg } from './fake.ts';

// TS: Go's TestMain (testenv.Main) isolates the package's git config; this file isolates its own process the same way.
// (a scratch global config holding only a test identity, no system file — the capsule's commit reads it)
{
  const home = mkdtempSync(join(tmpdir(), 'd3d-observe-gitcfg-'));
  writeFileSync(join(home, '.gitconfig'), '[user]\n\tname = pf-test\n\temail = pf-test@invalid\n', { mode: 0o600 });
  process.env.GIT_CONFIG_GLOBAL = join(home, '.gitconfig');
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  process.on('exit', () => rmSync(home, { recursive: true, force: true }));
}

/** exec.Command(args...).CombinedOutput(). */
function run(args: string[], cwd?: string): { out: string; ok: boolean } {
  const r = spawnSync(args[0]!, args.slice(1), { cwd, encoding: 'utf8' });
  return { out: (r.stdout ?? '') + (r.stderr ?? ''), ok: r.status === 0 };
}

/** Go: chainExec — the remote chain's execution.json (null when the chain has none yet). */
function chainExec(bare: string): capsule.Execution | null {
  const r = spawnSync('git', ['--git-dir', bare, 'show', 'refs/heads/main:runtime-state/execution.json'], { encoding: 'utf8' });
  if (r.status !== 0) return null;
  try {
    return decode(capsule.Execution, r.stdout);
  } catch {
    return null;
  }
}

/** Go: publishedVersion — the monitor's events log carries a published event naming version v. */
async function publishedVersion(m: Monitor, v: number): Promise<boolean> {
  return (await eventsOf(m, EvPublished)).some((e) => bodyOf(e)?.version === v);
}

test('TestGateFailStraightToTerminalRidesPushAndTranscriptSync', T, async (t) => {
  // --- the capsule: a real git worktree + external git-dir + a local bare repo as the push remote (commitPush's
  // real shape) ---
  const dir = mkdtempSync(join(tmpdir(), 'd3d-observe-'));
  const capsuleDir = join(dir, 'capsule');
  const gitDir = join(dir, 'git', 'wi_test.git');
  const bare = join(dir, 'hub', 'wi_test.git');
  for (const d of [dirname(bare), dirname(gitDir), join(capsuleDir, 'runtime-state')]) mkdirSync(d, { recursive: true });
  let r = run(['git', 'init', '--bare', bare]);
  assert.ok(r.ok, `git init --bare: ${r.out}`);
  r = run(['git', '--git-dir', bare, 'config', 'receive.advertisePushOptions', 'true']);
  assert.ok(r.ok, `git config advertisePushOptions: ${r.out}`);
  r = run(['git', '--git-dir', bare, 'config', 'receive.shallowUpdate', 'true']);
  assert.ok(r.ok, `git config shallowUpdate: ${r.out}`);
  mkdirSync(capsuleDir, { recursive: true });
  r = run(['git', 'init', '--initial-branch=main', '--separate-git-dir=' + gitDir, capsuleDir]);
  assert.ok(r.ok, `git init: ${r.out}`);
  writeFileSync(join(capsuleDir, 'seed.txt'), 'seed\n');
  r = run(['git', 'commit', '--allow-empty', '-m', 'init'], capsuleDir);
  assert.ok(r.ok, `initial commit: ${r.out}`);
  const git: Opts = { workItemID: 'wi_test', capsuleDir, gitDir, remoteURL: bare, username: 'wi_test', secret: 'test-secret' };

  // --- the live harness transcript (the pi session-store shape): the file appears mid-dispatch, as the harness
  // writes its session file while the 13-minute dispatch runs. ---
  const liveSrc = join(dir, 'pi-sessions', '--capsule--', '2026-10-18T09-07-00-000Z_live.jsonl');
  const liveBody = '{"type":"session","id":"s204"}\n' + '{"type":"tool_call","tool":"bash","n":23}\n' + '{"type":"message_end"}\n';

  // --- the monitor, over the real capsule: the real commit+push, a locator that finds the live transcript when it
  // exists ---
  const log = await newEventLog(dir);
  const ob = new Queue<protocol.OBMsg>();
  const cfg = testCfg();
  cfg.push = commitPush;
  cfg.locateLive = async () => (existsSync(liveSrc) ? liveSrc : ''); // "" = not born yet (the first seconds of the dispatch)
  const h = new FakeHandle('att_1');
  const m = new Monitor({ workItem: 'wi_test', capsuleDir, git }, cfg, log, ob, new Link('wi_test'));
  m.attach({ msg: { kind: RTStarted, work_item: 'wi_test', spawn_n: 1 }, handle: h });
  m.phase = phaseBetween;
  m.phaseSince = m.now();
  await m.announceStart();
  const loop = m.run();
  // TS: one hook in Go's LIFO cleanup order (node:test runs t.after hooks in registration order), awaiting the loop.
  // (stop the monitor, wait for its loop and in-flight push, close the log, then remove the directory)
  t.after(async () => {
    m.requestStop();
    await loop;
    log.close();
    rmSync(dir, { recursive: true, force: true });
  });

  // writeExecVersion lands one execution.json the way the driver's transition does (atomic tmp+rename, Version
  // bumped).
  const writeExecVersion = (version: number, status: string): void => {
    const blob = marshal(capsule.Execution, {
      capsule_id: 'cap_wi_test',
      work_item_id: 'wi_test',
      current_step: 'review',
      workflow_status: status,
      steps: { review: { status: capsule.StepInProgress } },
      updated_at: new Date().toISOString(),
      version,
    });
    const path = join(capsuleDir, 'runtime-state', 'execution.json');
    writeFileSync(path + '.tmp', blob);
    renameSync(path + '.tmp', path);
  };

  // --- the claimed flow, in the driver's emission order ---
  const dst = join(capsuleDir, 'session', 'session-ra_wi_test.jsonl');

  // 1. the step_start transition (v1: running, review in_progress) — the driver commits it BEFORE the dispatch is
  // spawned.
  writeExecVersion(1, capsule.WorkflowStatusRunning);
  m.link.fact({ kind: 'exec_committed', version: 1, step: 'review' });

  // 2. the final gate step's one long dispatch starts (Go: stepStarted of transcript_test.go).
  m.link.fact({
    kind: 'step_started',
    step: 'review',
    spawnN: 1,
    model: 'm',
    harness: 'pi',
    transcriptPath: dst,
    resumed: false,
    startedAt: new Date(Date.now() - MIN),
    thresholds: {},
  });
  await soon(2 * SEC, 'dispatch adopted', async () => (await m.activity()).step === 'review');

  // the step_start version publishes (the #204 audit's "last published = 2s after step start"): the chain carries v1
  // before the dispatch runs on. The live transcript does not exist yet, so this boundary syncs nothing.
  await soon(10 * SEC, 'the step_start version published', () => publishedVersion(m, 1));
  await soon(10 * SEC, 'the step_start version on the chain', () => {
    const e = chainExec(bare);
    return e !== null && Number(e.version) === 1 && e.workflow_status === capsule.WorkflowStatusRunning;
  });

  // 3. the long dispatch (13 minutes, 23 tool calls in the incident): no state change, no further transition — the
  // harness writes its live session file while it runs.
  mkdirSync(dirname(liveSrc), { recursive: true });
  writeFileSync(liveSrc, liveBody);

  // 4. the dispatch ends (the driver announces step_ended before it settles the collected envelope).
  m.link.fact({ kind: 'step_ended', step: 'review', spawnN: 1, outcome: OutcomeResult, exitCode: 0 });

  // 5. the gate FAIL verdict straight to terminal (no on_fail rewind edge): the ONE transition that carries
  // workflow_status failed_gate.
  writeExecVersion(2, capsule.WorkflowStatusFailedGate);
  m.link.fact({ kind: 'exec_committed', version: 2, step: 'review' });

  // 6. the driver's run returns at the terminal status: the handle exits immediately after the verdict transition.
  h.die();

  // --- the claimed end state, asserted literally ---
  // (a) the terminal-carrying version rides an execution-state push: the remote chain's execution.json is v2,
  // failed_gate — not the step_start version the #204 audit found.
  let chain: capsule.Execution | null = null;
  await soon(15 * SEC, 'the terminal version persisted on the git chain', () => {
    const e = chainExec(bare);
    if (e === null) return false;
    chain = e;
    return Number(e.version) === 2 && e.workflow_status === capsule.WorkflowStatusFailedGate;
  });
  const review = (chain as capsule.Execution | null)?.steps?.review;
  assert.ok(review !== undefined && review !== null, `the terminal chain state carries no review step: ${JSON.stringify(chain)}`);
  // (b) the transcript rode the terminal boundary: session/ carries the dispatch's transcript bytes (the #204 audit
  // found it empty).
  let raw: string | null = null;
  try {
    raw = readFileSync(dst, 'utf8');
  } catch {
    // asserted below
  }
  assert.equal(raw, liveBody, 'SYMPTOM (#204): session/ transcript missing at the terminal boundary');
  // (c) the publish is the monitor's own record of the push (the event lands when the task's result is drained —
  // after the chain already shows the commit, so it is awaited, not assumed).
  await soon(10 * SEC, 'a published event for the terminal-carrying version', () => publishedVersion(m, 2));
  // the chain's commit history names the versions the boundary pushes carried (the step_start one and the terminal
  // one).
  r = run(['git', '--git-dir', bare, 'log', '--format=%s', 'main']);
  assert.ok(r.ok, `chain log: ${r.out}`);
  assert.ok(r.out.includes('execution v2'), `SYMPTOM (#204): the chain carries no commit for the terminal version; log: ${r.out}`);
});
