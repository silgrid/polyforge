import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Guard, Slots, runTools } from '@polyforge/execution';
import { commit, git, save, world } from './world.ts';

test('a stamped handoff wakes the butler; a decision consumes its round once', async t => {
  const root = mkdtempSync(join(tmpdir(), 'run-'));
  t.after(() => rmSync(root, { recursive: true }));
  const events: string[] = [];
  const bus = { publish(_topic: string, kind: string) { events.push(kind); } };
  const guard = new Guard({ root, hub: 'local', bus, slots: new Slots({ job: 1, task: 1, heavy: 1 }, bus),
    stepTimeoutMs: 5000, async stop() {}, pendingwrites: { async enqueue() {} } });
  const wi = 'W1';
  const tools = runTools({ root, hub: 'local', guard, workItem: async () => ({ attrs: { wrap_report: {} } }) });
  const reviewSteps = [{ id: 'inspect', run: 'session', metric: 'review' }];
  await guard.open(wi, { project: 'p', header: { lane: 'demo', steps: reviewSteps }, repos: [] }, {});
  const run = await guard.apply(wi, { kind: 'step.started', step: 'inspect', session: 's' });
  const p = { kind: 'step' as const, wi, session: 's' };
  await assert.rejects(tools.call(p, '/run/show', { wi }), /Forbidden/);
  await assert.rejects(tools.call(p, '/step/handoff', { status: 'done', body: '---\nverdict: bogus\n---\ntext' }), /verdict/);
  for (const input of [
    { status: 'refuse-me', body: 'text' },
    { status: 'done', body: ' ' },
    { status: 'done', body: 42 },
    { status: 'ask', body: '---\nquestion: what?' },
    { status: 'fail', body: '---\ninvalid\n---' },
    { status: 'done', body: '---\nverdict: bogus\n---\ntext' },
  ]) {
    // A socket request can contain values outside the typed client contract.
    // @ts-expect-error exercise invalid wire data
    await assert.rejects(tools.call(p, '/step/handoff', input), { code: 'DAEMON-400', httpStatus: 400 });
  }
  assert.equal(guard.get(wi).seq, run.seq);
  const receipt = await tools.call(p, '/step/handoff', { status: 'done', body: '---\nverdict: merge\n---\nOK' });
  assert.equal(receipt.session, 's');
  assert.equal(events.at(-1), 'step.handed_off');
  const decide = () => tools.call({ kind: 'butler', wi }, '/run/decide', { wi, action: 'done', why: 'ok', expect: { step: run.step, round: run.round } });
  assert.equal((await decide()).ledgerSeq, 4);
  await assert.rejects(decide(), /Stale/);
  await guard.open('W2', { project: 'p', header: { lane: 'demo', steps: [{ id: 'note', run: 'session' }] }, repos: [] }, {});
  await guard.apply('W2', { kind: 'step.started', step: 'note', session: 's2' });
  const accepted = await tools.call({ kind: 'step', wi: 'W2', session: 's2' }, '/step/handoff', { status: 'done', body: '---\nverdict: accept\n---\nok' });
  assert.equal(accepted.header.verdict, 'accept');
});

test('run show answers without the repositories', async t => {
  const w = world(t, { format: 1, summary: 'Work', lane: 'demo', steps: [{ id: 'work', run: 'session', brief: 'step.md' }] });
  const claim = w.options.claim!;
  w.options.claim = async wi => ({ ...await claim(wi), repos: ['r', 's'].map(name => ({ name, source: w.remote, target: 'main', branch: 'task' })) });
  await w.start();
  const heads = async () => (await w.tools.call(w.owner, '/run/show', { wi: w.wi })).heads;
  const head = git(w.repo, 'rev-parse', 'HEAD');
  assert.deepEqual(Object.keys(await heads()), ['r', 's']);
  renameSync(join(w.dir, 'repos/s'), join(w.dir, 'repos/.s.removed'));
  assert.deepEqual(await heads(), { r: { head, clean: true } });
  renameSync(w.repo, join(w.dir, 'repos/.r.removed'));
  assert.deepEqual(await heads(), {});
  rmSync(join(w.dir, 'repos'), { recursive: true });
  assert.deepEqual(await heads(), {});
});

test('run check tells a closed ticket\'s evidence by its presence', async t => {
  const w = world(t, { format: 1, summary: 'Work', lane: 'demo', steps: [{ id: 'work', run: 'session', brief: 'step.md', owes: ['evidence:plan-light', 'evidence:never'] }] });
  await w.start();
  save(w.repo, '.polyforge/verify-scope.conf', 'stack=none\nfast_gate=true\nfull_command=false\n'); commit(w.repo);
  await w.tools.call(w.owner, '/agent/start', { role: 'step', wi: w.wi, step: 'work' });
  const { commands } = await w.tools.call(w.worker, '/step/plan', { tier: 'light' });
  assert.ok(commands.length);
  for (const { argv } of commands) {
    const { id } = await w.tools.call(w.worker, '/step/run', { phase: 'begin', label: 'plan-light', repo: 'r', argv });
    await w.tools.call(w.worker, '/step/run', { phase: 'end', id, exit: 0 });
  }
  const status = async () => (await w.tools.call(w.owner, '/run/check', { wi: w.wi, step: 'work' })).map(row => row.status);
  save(w.repo, 'later', 'x'); commit(w.repo);
  assert.deepEqual(await status(), ['stale', 'missing']);
  rmSync(join(w.dir, 'repos'), { recursive: true });
  assert.deepEqual(await status(), ['ok', 'missing']);
});
