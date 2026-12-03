// The image upgrade jobs of the Mac main process (main/image-upgrade-jobs.ts): one per host, kept past the page that
// started it, attached to by a second start while running, its outcome kept until dismissed.
import assert from 'node:assert/strict';
import test from 'node:test';
import { ImageUpgradeJobs, imageUpgradeQuitGate } from '../src/main/image-upgrade-jobs.ts';
import type { ImageJobSink } from '../src/main/image-upgrade-jobs.ts';
import type { ImageUpgradeJob, SshResult, WorkstationId } from '../src/shared/client-app-bridge.ts';

type Outcome = SshResult<{ version: string }>;

/** A launch the test drives: its sink, and resolving it ends the job. */
function controlled() {
  let sink!: ImageJobSink;
  let resolve!: (result: Outcome) => void;
  let reject!: (error: Error) => void;
  let calls = 0;
  const launch = (given: ImageJobSink) => {
    calls++;
    sink = given;
    return new Promise<Outcome>((ok, fail) => { resolve = ok; reject = fail; });
  };
  return { launch, sink: () => sink, resolve: (result: Outcome) => resolve(result), reject: (error: Error) => reject(error), calls: () => calls };
}

function jobs() {
  const notes: [WorkstationId, ImageUpgradeJob | null][] = [];
  let clock = 1000;
  const registry = new ImageUpgradeJobs((host, job) => notes.push([host, job]), () => clock++);
  return { registry, notes };
}

const settle = () => new Promise(resolve => setImmediate(resolve));

test('a job starts in its connect phase, follows the run\'s phase and stdout lines, and keeps its outcome until dismissed', async () => {
  const { registry, notes } = jobs();
  const run = controlled();
  const started = registry.start('r-1', run.launch);
  assert.equal(started.attached, false);
  assert.deepEqual(started.job, { host: 'r-1', phase: 'connect', lines: [], started: 1000 });
  assert.equal(registry.running, true);
  assert.deepEqual(notes.at(-1), ['r-1', started.job]);
  run.sink().version('0.3.0-dev.27');
  run.sink().phase('download');
  run.sink().phase('install');
  run.sink().lines(['Downloading the host image …']);
  assert.deepEqual(registry.get('r-1'), { host: 'r-1', phase: 'install', version: '0.3.0-dev.27', lines: ['Downloading the host image …'], started: 1000 });
  run.resolve({ ok: true, version: '0.3.0-dev.27' });
  await settle();
  const done = registry.get('r-1')!;
  assert.deepEqual(done.result, { ok: true, version: '0.3.0-dev.27' });
  assert.equal(typeof done.finished, 'number');
  assert.equal(registry.running, false);
  assert.deepEqual(notes.at(-1), ['r-1', done]);
  // The outcome stays (a reload asks again) until dismissed.
  assert.deepEqual(registry.get('r-1'), done);
  assert.equal(registry.dismiss('r-1'), true);
  assert.equal(registry.get('r-1'), null);
  assert.deepEqual(notes.at(-1), ['r-1', null]);
  assert.equal(registry.dismiss('r-1'), false);
});

test('a second start while the job runs attaches to it: the launch runs once', async () => {
  const { registry } = jobs();
  const run = controlled();
  const first = registry.start('r-1', run.launch);
  run.sink().phase('install');
  const again = registry.start('r-1', () => { throw new Error('must not launch'); });
  assert.equal(again.attached, true);
  assert.deepEqual(again.job, registry.get('r-1'));
  assert.equal(again.job.started, first.job.started);
  assert.equal(run.calls(), 1);
  // A running job cannot be dismissed.
  assert.equal(registry.dismiss('r-1'), false);
  run.resolve({ ok: false, code: 'rolled-back', message: '回到上一镜像', detail: 'exit 10' });
  await settle();
  assert.deepEqual(registry.get('r-1')!.result, { ok: false, code: 'rolled-back', message: '回到上一镜像', detail: 'exit 10' });
});

test('hosts have their own jobs; a start after the outcome replaces it, and the old launch can no longer write', async () => {
  const { registry } = jobs();
  const a = controlled();
  const b = controlled();
  registry.start('r-1', a.launch);
  registry.start('r-2', b.launch);
  assert.equal(b.calls(), 1);
  a.resolve({ ok: false, code: 'install-failed', message: '镜像升级失败。', detail: 'line' });
  await settle();
  assert.equal(registry.running, true);
  const retry = controlled();
  const second = registry.start('r-1', retry.launch);
  assert.equal(second.attached, false);
  assert.deepEqual(second.job, { host: 'r-1', phase: 'connect', lines: [], started: second.job.started });
  // The first launch's sink belongs to a finished job.
  a.sink().phase('install');
  a.sink().lines(['late']);
  assert.deepEqual(registry.get('r-1')!.lines, []);
  assert.equal(registry.get('r-1')!.phase, 'connect');
});

test('the lines are the last 200; a launch that throws ends the job as a failure, never a stuck run', async () => {
  const { registry } = jobs();
  const run = controlled();
  registry.start('r-1', run.launch);
  run.sink().lines(Array.from({ length: 150 }, (_, index) => `a${index}`));
  run.sink().lines(Array.from({ length: 100 }, (_, index) => `b${index}`));
  const lines = registry.get('r-1')!.lines;
  assert.equal(lines.length, 200);
  assert.deepEqual([lines[0], lines.at(-1)], ['a50', 'b99']);
  run.reject(new Error('boom'));
  await settle();
  const result = registry.get('r-1')!.result!;
  assert.equal(result.ok, false);
  assert.equal(!result.ok && result.code, 'remote-failed');
  assert.equal(registry.running, false);
  // A snapshot is a copy: the page cannot change the job.
  const view = registry.get('r-1')!;
  view.lines.push('x');
  assert.equal(registry.get('r-1')!.lines.length, 200);
});

/** A quit gate over a flag for 「an image upgrade runs」 and a confirmation the test answers. */
function gate(running: boolean) {
  const state = { running, quits: 0, asks: 0 };
  let answer!: (yes: boolean) => void;
  let fail!: (error: Error) => void;
  const quit = imageUpgradeQuitGate({
    running: () => state.running,
    confirm: () => { state.asks++; return new Promise<boolean>((ok, no) => { answer = ok; fail = no; }); },
    quit: () => { state.quits++; },
  });
  const event = () => { const e = { prevented: 0, preventDefault() { e.prevented++; } }; return e; };
  return { state, quit, event, answer: (yes: boolean) => answer(yes), fail: (error: Error) => fail(error) };
}

test('quitting with no image upgrade running: no question, the quit goes on', () => {
  const { state, quit, event } = gate(false);
  const first = event();
  assert.equal(quit.beforeQuit(first), false);
  assert.equal(first.prevented, 0);
  assert.equal(quit.holding(), false);
  assert.equal(state.asks, 0);
});

test('quitting while an image upgrade runs asks first: cancel keeps the app (and asks again next time), confirm quits once', async () => {
  const { state, quit, event, answer } = gate(true);
  const first = event();
  assert.equal(quit.beforeQuit(first), true);
  assert.equal(first.prevented, 1);
  assert.equal(quit.holding(), true);
  // Cmd+Q again while the question is up: held, one question.
  const again = event();
  assert.equal(quit.beforeQuit(again), true);
  assert.equal(again.prevented, 1);
  assert.equal(state.asks, 1);
  answer(false);
  await settle();
  assert.equal(quit.holding(), false);
  assert.equal(state.quits, 0);
  // The next quit asks again; confirmed, the app quits, and that quit is not held a second time.
  assert.equal(quit.beforeQuit(event()), true);
  assert.equal(state.asks, 2);
  answer(true);
  await settle();
  assert.equal(state.quits, 1);
  assert.equal(quit.holding(), false);
  const confirmed = event();
  assert.equal(quit.beforeQuit(confirmed), false);
  assert.equal(confirmed.prevented, 0);
  assert.equal(state.asks, 2);
});

test('a question that fails counts as cancel; a job that ended while asking still quits on confirm', async () => {
  const { state, quit, event, answer, fail } = gate(true);
  quit.beforeQuit(event());
  fail(new Error('no window'));
  await settle();
  assert.deepEqual([quit.holding(), state.quits], [false, 0]);
  quit.beforeQuit(event());
  state.running = false;
  answer(true);
  await settle();
  assert.equal(state.quits, 1);
});

test('the quit question names the interrupted upgrade', async () => {
  const { WORKSTATION_COPY } = await import('../src/shared/workstation-copy.ts');
  assert.equal(WORKSTATION_COPY.image.quitRunning.message, '镜像升级进行中，退出会中断升级');
});
