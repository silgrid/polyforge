import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { world, save, commit } from './world.ts';
import { failure } from '@polyforge/kernel';
import { formatLane } from '@polyforge/workflow/host';
import { LANE_FORMAT, type LaneHeader, type LanePin } from '@polyforge/contract';

const header: LaneHeader = { format: LANE_FORMAT, summary: 'Test', lane: 'demo', params: { x: 'lane' }, steps: [{ id: 'work', run: 'session', brief: 'step.md', owes: ['file:artifacts/a', 'evidence:red', 'handoff:result'] }] };

test('the pinned workspace snapshot supplies the frozen header, brief and obligations after a local edit', async t => {
  const w = world(t, header);
  const { lanes } = w;
  const original: LaneHeader = { ...header, steps: [{ id: 'work', run: 'session', brief: 'steps/a.md',
    owes: [{ file: 'artifacts/one' }, 'handoff:answer'], access: { files: 'read-only', network: 'off', deny: ['push'] } }] };
  const edit = await lanes.openCopy({ kind: 'edit', name: 'demo' });
  await lanes.writeCopy(edit.id, { path: 'LANE.md', content: formatLane(original, 'first body') });
  await lanes.writeCopy(edit.id, { path: 'steps/a.md', content: 'first brief' });
  await lanes.saveCopy(edit.id);
  const { pin } = await lanes.read('demo');
  const claim = w.options.claim!;
  w.options.claim = async wi => ({ ...await claim(wi), pin });
  const run = await w.start();
  const frozen: LaneHeader = run.lane.header;
  const recorded: LanePin = run.lane.lane_pin;
  assert.deepEqual(frozen, original);
  assert.deepEqual(recorded, pin);
  assert.equal(w.calls.at(-1), `pin ${w.wi} ${pin.hash}`);
  const next = await lanes.openCopy({ kind: 'edit', name: 'demo' });
  await lanes.writeCopy(next.id, { path: 'LANE.md', content: formatLane(header, 'second body') });
  await lanes.writeCopy(next.id, { path: 'step.md', content: 'second brief' });
  await lanes.saveCopy(next.id);
  const another = await w.tools.call(w.owner, '/run/start', { wi: 'another' });
  assert.deepEqual(another.lane.header, original);
  assert.deepEqual((await w.start()).lane.header, frozen);
  const start = w.options.sessions!.start;
  w.options.sessions!.start = (p, input, signal) => {
    assert.deepEqual(input.profile.access, original.steps[0].access);
    return start(p, input, signal);
  };
  await w.tools.call(w.owner, '/agent/start', { role: 'step', wi: w.wi, step: 'work' });
  assert.match(w.calls.at(-1)!, /first body[\s\S]*first brief/);
  save(w.dir, 'artifacts/one', 'done');
  const check = await w.tools.call(w.owner, '/run/check', { wi: w.wi, step: 'work' });
  assert.deepEqual(check, [{ owe: 'file:artifacts/one', status: 'ok' }, { owe: 'handoff:answer', status: 'missing' }]);
});

test('only a spawned retry that exits during startup consumes another dispatch', async t => {
  const w = world(t, header);
  const { wi, tools, owner, guard, calls } = w;
  await w.start();
  const model = 'pi:fixture/model';
  await tools.call(owner, '/agent/start', { role: 'step', wi, step: 'work', harness: 'pi', model: 'fixture/model' });
  await tools.ended('s', 'exit_other');
  const retry = () => tools.call(owner, '/agent/start', { role: 'step', wi, step: 'work', resume: true });
  const failure = new Error('Could not start the session runtime.');
  const before = guard.get(wi);
  w.options.sessions!.resume = async () => { throw failure; };
  await assert.rejects(retry(), failure);
  assert.deepEqual(guard.get(wi), before);
  assert.equal(calls.at(-1), 'revoke');
  calls.length = 0;
  w.options.sessions!.resume = async (_, { profile }) => {
    profile.onStartupExit?.('exit_other');
    throw failure;
  };
  await assert.rejects(retry(), failure);
  assert.deepEqual(guard.ledger(wi).slice(-2).map(e => e.change), [
    { kind: 'step.started', step: 'work', session: 's', model },
    { kind: 'step.ended', session: 's', cause: 'exit_other' },
  ]);
  assert.equal(guard.get(wi).round, before.round + 1);
  assert.equal(guard.get(wi).awaiting, 'butler');
  assert.deepEqual(calls, ['revoke', 'stop']);
});

test('concurrent step starts converge on the first session with one step.started', async t => {
  const w = world(t, header);
  await w.start();
  const sessions = w.options.sessions!;
  let calls = 0;
  sessions.start = async () => ({ id: `s${++calls}` });
  const start = () => w.tools.call(w.owner, '/agent/start', { role: 'step', wi: w.wi, step: 'work' });
  const results = await Promise.all([start(), start()]);
  const ids = results.map(result => (result as { session: string }).session);
  assert.equal(calls, 1);
  assert.equal(ids[0], ids[1]);
  const starts = w.guard.ledger(w.wi).filter(entry => entry.change.kind === 'step.started');
  assert.equal(starts.length, 1);
  assert.equal((starts[0].change as { session: string }).session, ids[0]);
  assert.equal(w.guard.get(w.wi).session, ids[0]);
});

test('an invalid access value is refused before issuing a dispatch', async t => {
  const w = world(t, { ...header, steps: [{ ...header.steps[0], access: { files: 'invalid' } }] });
  await w.start();
  await assert.rejects(w.tools.call(w.owner, '/agent/start', { role: 'step', wi: w.wi, step: 'work' }), /access/);
  assert.equal(w.guard.get(w.wi).awaiting, 'butler');
});

test('only a new conversation takes the current dispatch language', async t => {
  let language = 'zh';
  const w = world(t, header, { dispatch: () => ({ env: {}, language, revoke() {} }) });
  await w.start();
  const step = (resume: boolean) => w.tools.call(w.owner, '/agent/start', { role: 'step', wi: w.wi, step: 'work', resume });
  await step(false);
  assert.match(w.calls.at(-1)!, /Language: Simplified Chinese \(zh-CN\)\./);
  await w.tools.ended('s');
  language = 'en';
  await step(true);
  assert.doesNotMatch(w.calls.at(-1)!, /Language: English/);
  await w.tools.ended('s');
  await step(false);
  assert.match(w.calls.at(-1)!, /Language: English\./);
  await w.tools.ended('s');
});

test('claim freezes the pin, repos and settings; resume delivers mail before new instructions', async t => {
  const w = world(t, header);
  const { calls, tools, wi, owner, dir, guard } = w;
  await w.start();
  w.settings.step.work.params.x = 'edited';
  assert.equal((await w.start()).lane.lane_pin.hash, w.pin.hash);
  assert.equal(calls.length, 2);
  assert.equal(readFileSync(join(dir, 'lane/step.md'), 'utf8'), 'do work');
  assert.equal((await tools.call(owner, '/agent/start', { role: 'step', wi, step: 'work', resume: true }) as { session: string }).session, 's');
  assert.equal((await tools.call(owner, '/agent/start', { role: 'step', wi, step: 'work' }) as { session: string }).session, 's');
  assert.equal(calls.at(-2), 'start project');
  assert.match(calls.at(-1)!, /lane text[\s\S]*do work/);
  await tools.call(owner, '/run/stop', { wi });
  assert.equal(guard.get(wi).awaiting, 'butler');
  await tools.call(owner, '/agent/start', { role: 'step', wi, step: 'work', resume: true, context: 'again' });
  assert.deepEqual(calls.slice(-3, -1), ['resume', 'mail s:formal']);
  assert.match(calls.at(-1)!, /again/);
  assert.equal(w.ordinary.at(-1), 's');
  await tools.ended('s', 'crash');
  assert.equal(guard.get(wi).awaiting, 'butler');
});

test('a deferred brief waits for availability before ordinary mail and keeps the resumed formal order', async t => {
  const w = world(t, header);
  await w.start();
  await w.tools.call(w.owner, '/agent/start', { role: 'step', wi: w.wi, step: 'work' });
  await w.tools.call(w.owner, '/run/stop', { wi: w.wi });
  w.calls.length = 0;
  w.ordinary.length = 0;
  const sessions = w.options.sessions!;
  let wake: (() => void) | undefined;
  let attempts = 0;
  const deliver = sessions.deliver;
  sessions.onAvailable = (_id, _source, listener) => { wake = listener; return () => { wake = undefined; }; };
  sessions.deliver = async (p, input, signal) => {
    attempts++;
    if (attempts === 1) return { accepted: false, deferred: true, reason: 'steer-not-ready' };
    return deliver(p, input, signal);
  };
  await w.tools.call(w.owner, '/agent/start', { role: 'step', wi: w.wi, step: 'work', resume: true });
  assert.equal(attempts, 1);
  assert.equal(w.calls.includes(`mail s:formal`), true);
  assert.deepEqual(w.ordinary, []);
  wake?.();
  for (let i = 0; i < 10 && w.ordinary.length === 0; i++) await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(attempts, 2);
  assert.equal(w.ordinary.at(-1), 's');
  await w.tools.ended('s', 'crash');
});

for (const [reason, sent] of [
  ['claude-steer-not-ready', true], ['claude-self-started', true], ['pi-compacting', true], ['turn-busy', true], ['turn-starting', true],
  ['lifecycle', true], ['turn-stopping', true], ['turn-ended', true], ['session-busy', true], ['steer-unsupported', true],
  ['session-stopped', false], ['not-running', false], [undefined, false],
] as const) {
  test(`a brief refused with ${reason ?? 'no reason'} ${sent ? 'is sent once the session can take it' : 'ends the dispatch'}, whatever the words say`, async t => {
    const w = world(t, header);
    await w.start();
    const sessions = w.options.sessions!, { deliver } = sessions;
    let wake: (() => void) | undefined, attempts = 0;
    sessions.onAvailable = (_id, _source, listener) => { wake = listener; return () => { wake = undefined; }; };
    sessions.deliver = async (p, input, signal) => {
      if (!attempts++) throw failure(409, 'session-busy: not ready', { accepted: false, ...(reason && { reason }) });
      return deliver(p, input, signal);
    };
    const started = w.tools.call(w.owner, '/agent/start', { role: 'step', wi: w.wi, step: 'work' });
    if (!sent) {
      await assert.rejects(started, { httpStatus: 409 });
      assert.deepEqual([attempts, wake, w.guard.get(w.wi).awaiting], [1, undefined, 'butler']);
      return;
    }
    await started;
    wake!();
    for (let i = 0; i < 10 && attempts < 2; i++) await new Promise(resolve => setTimeout(resolve, 0));
    assert.deepEqual([attempts, w.guard.get(w.wi).awaiting], [2, 'session']);
    await w.tools.ended('s', 'crash');
  });
}

test('a delayed brief failure stops the listener and ends the same Step without an unhandled rejection', async t => {
  const w = world(t, header);
  await w.start();
  await w.tools.call(w.owner, '/agent/start', { role: 'step', wi: w.wi, step: 'work' });
  await w.tools.call(w.owner, '/run/stop', { wi: w.wi });
  w.calls.length = 0;
  w.ordinary.length = 0;
  const sessions = w.options.sessions!;
  let wake: (() => void) | undefined, stopped = 0, attempts = 0;
  sessions.onAvailable = (_id, _source, listener) => { wake = listener; return () => { stopped++; wake = undefined; }; };
  sessions.deliver = async () => {
    attempts++;
    if (attempts === 1) return { accepted: false, deferred: true, reason: 'steer-not-ready' };
    throw new Error('502 bad gateway');
  };
  await w.tools.call(w.owner, '/agent/start', { role: 'step', wi: w.wi, step: 'work', resume: true });
  assert.equal(attempts, 1);
  wake?.();
  for (let i = 0; i < 10 && attempts < 2; i++) await new Promise(resolve => setTimeout(resolve, 0));
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(attempts, 2);
  assert.equal(stopped >= 1, true);
  assert.equal(wake, undefined);
  assert.equal(w.guard.get(w.wi).awaiting, 'butler');
  assert.equal(w.calls.includes('stop'), true);
});

test('one session records a failed command and a handoff; a changed head invalidates both', async t => {
  const w = world(t, header);
  const { tools, wi, owner, worker, dir, repo } = w;
  await w.start();
  await tools.call(owner, '/agent/start', { role: 'step', wi, step: 'work' });
  const check = async () => (await tools.call(owner, '/run/check', { wi, step: 'work' })).map(c => c.status);
  assert.deepEqual(await check(), ['missing', 'missing', 'missing']);
  const lease = await tools.call(worker, '/step/run', { phase: 'begin', label: 'red', heavy: true, repo: 'r', argv: ['false'] });
  assert.equal(lease.cwd, repo);
  save(dir, lease.log, 'expected failure');
  const row = await tools.call(worker, '/step/run', { phase: 'end', id: lease.id, exit: 1 });
  assert.ok('exit' in row && row.exit === 1);
  assert.equal((await tools.call(owner, '/run/evidence', { wi, head: w.base, label: 'red' }))[0].sha256.length, 64);
  save(dir, 'artifacts/a', 'ok');
  await tools.call(worker, '/step/handoff', { status: 'fail', body: '---\nresult: failed\n---\ndetails' });
  assert.deepEqual(await check(), ['ok', 'ok', 'ok']);
  assert.equal(w.calls.some(c => c.startsWith('ask ')), false);
  await assert.rejects(tools.call(worker, '/step/handoff', { status: 'fail', body: 'again' }), /Forbidden/);
  save(repo, 'more', 'x'); commit(repo);
  assert.deepEqual(await check(), ['stale', 'stale', 'stale']);
});

test('agent start serves the step role only', async t => {
  const w = world(t, header);
  await w.start();
  await assert.rejects(w.tools.call(w.owner, '/agent/start', { role: 'butler', wi: w.wi } as never), /Expected --role step/);
});
