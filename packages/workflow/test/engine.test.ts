// carries: packages/workflow/src/engine/*
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { Guard, progressMark, runButler, runs, runWords, serve, Slots, type ButlerTurn, type LaneSnapshot, type LedgerEntry, type RunOptions, type RunParts } from '@polyforge/workflow/host';
import { engine, id, owner, project, stage } from './engine-world.ts';
import { fakeHost, until } from './stand-ins.ts';

const header = { lane: 'note', max_rework: 1,
  done: [{ file: 'artifacts/note.md' }, { handoff: 'verdict' }, { evidence: 'words' }],
  steps: [{ id: 'write', run: 'session', brief: 'write.md', owes: [{ file: 'artifacts/note.md' }, { evidence: 'words' }] },
    { id: 'check', run: 'session', brief: 'check.md', owes: [{ handoff: 'verdict' }] }] };
const lane: LaneSnapshot = { project, repos: [], header };

const verdict = (word: string) => `---\nverdict: ${word}\n---\nRead it.`;

test('a run goes from its first step to done with neither ticket nor AIHub, over a change of engine half-way', async t => {
  const on = stage(t);
  let e = engine(on);
  await e.guard.open(id, lane, {});
  await e.butler.start();
  const first = await e.turn('run.opened', () => e.dispatch('write'));
  assert.match(first.text, /^How to run it\.\n\nThe LANE text\.[\s\S]*lane\/LANE\.md/);
  assert.match(on.texts.get('s1')!, /^run_3 · write@1[\s\S]*Be brief\.[\s\S]*不改别人的产物[\s\S]*The LANE text\.[\s\S]*The write text\.[\s\S]*Known to write\./);
  assert.doesNotMatch(on.texts.get('s1')!, /不改被审的代码|检出目录/);

  assert.deepEqual(await e.life.wake({ wi: id, step: 'check', from: 'write' }), { state: 'started', session: 's2', step: 'check' });
  assert.match(on.texts.get('s2')!, /^还没正式轮到你，是 write 的消息叫醒了你。/);
  assert.equal(e.guard.get(id).step, 'write');
  await assert.rejects(e.handoff('check', 'done', verdict('merge')), /还没轮到 check/);

  await e.counts(1);
  await e.handoff('write', 'done', 'Written.');
  await e.turn('step.handed_off', () => e.dispatch('check'));
  assert.ok(on.calls.includes('promote s2'));
  assert.equal(on.calls.filter(call => call.startsWith('start ')).length, 2);
  await e.handoff('check', 'done', verdict('redo'));
  await e.turn('step.handed_off', async () => {
    await assert.rejects(e.decide('done', 'try'), /缺 2 项/);
    await e.decide('rework', 'again', { target: 'write' });
    await e.dispatch('write', { resume: true });
  });
  assert.equal(e.guard.get(id).rework, 1);

  await e.die();
  on.calls.length = 0;
  e = engine(on);
  await e.guard.recover();
  assert.equal(e.guard.get(id).awaiting, 'butler');
  await e.butler.start();
  await e.turn('run.recovered', () => e.dispatch('write', { resume: true }));
  assert.deepEqual(on.calls.filter(call => /^(start|resume|butler) /.test(call)), ['butler again b1', 'resume write s1']);
  await e.counts(0);
  writeFileSync(join(on.dir, 'artifacts', 'note.md'), 'A page.\n');
  await e.handoff('write', 'done', 'Better.');
  await e.turn('step.handed_off', () => e.dispatch('check', { resume: true }));
  await e.handoff('check', 'done', verdict('merge'));
  await e.turn('step.handed_off', async () => {
    const { checks } = await e.decide('done', 'all there') as { checks: string[] };
    assert.deepEqual(checks, ['- 有 file:artifacts/note.md', '- 有 handoff:verdict', '- 有 evidence:words']);
  });
  assert.equal(e.guard.get(id).status, 'done');
  await until(() => on.calls.includes('butler gone'));
  assert.equal(on.butlers.get('b1')!.archived, true);
  const kinds = readFileSync(join(on.dir, 'ledger.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line).change.kind);
  assert.deepEqual(kinds, ['run.opened', 'step.started', 'step.handed_off', 'step.started', 'step.handed_off', 'decision', 'step.started',
    'step.ended', 'step.started', 'step.handed_off', 'step.started', 'step.handed_off', 'decision']);
  await e.die();
});

test('a run asks the way it was given, and a butler too long hands over to a new one', async t => {
  const on = stage(t), e = engine(on);
  await e.guard.open(id, lane, {});
  await e.butler.start();
  await e.turn('run.opened', () => e.dispatch('write'));
  await e.handoff('write', 'ask', 'Long or short?');
  await e.turn('step.handed_off', async () => {
    await assert.rejects(e.decide('park', 'only the owner knows'), /question/);
    await e.decide('park', 'only the owner knows', { question: 'Long or short?' });
    on.long = true;
  });
  assert.ok(on.calls.includes('ask Long or short?'));
  assert.deepEqual(await e.life.wake({ wi: id, step: 'check', from: 'write' }), { state: 'queued', step: 'check' });
  await until(() => on.butlers.size === 2);
  await e.resume(id);
  const next = await e.turn('run.resumed', () => e.dispatch('write', { resume: true }));
  assert.equal(next.session, 'b2');
  assert.match(next.text, /Half done\./);
  assert.equal(on.butlers.get('b2')!.butler!.generation, 2);
  await assert.rejects(e.call({ kind: 'step', wi: id, session: 's1' }, '/run/stop', { wi: id }), /Forbidden/);
  await e.call(owner, '/run/stop', { wi: id });
  assert.equal(e.guard.get(id).awaiting, 'butler');
  await e.die();
});

test('a run is read where its owner keeps it, not under the root', async t => {
  const on = stage(t, 'kept'), e = engine(on);
  await e.guard.open(id, lane, {});
  await e.butler.start();
  const first = await e.turn('run.opened', () => e.dispatch('write'));
  assert.ok(first.text.includes(`# ${id} — ${join(on.dir, 'lane', 'LANE.md')}`));
  await e.counts(0);
  writeFileSync(join(on.dir, 'artifacts', 'note.md'), 'A page.\n');
  await e.handoff('write', 'done', 'Written.');
  await e.turn('step.handed_off', () => e.dispatch('check'));
  await e.handoff('check', 'done', verdict('merge'));
  await e.turn('step.handed_off', () => e.decide('done', 'all there'));
  assert.equal(e.guard.get(id).status, 'done');
  await e.die();
});

test('a run without repositories need not say so', async t => {
  const on = stage(t), e = engine(on), butler = { kind: 'butler' } as const;
  await e.guard.open(id, { project, header }, {});
  await e.dispatch('write');
  const shown = await e.call(butler, '/run/show', { wi: id }) as { step: string; heads?: object };
  assert.deepEqual([shown.step, shown.heads], ['write', undefined]);
  await assert.rejects(e.call({ kind: 'step', wi: id, session: 's1' }, '/step/run', { phase: 'begin', argv: ['wc'], repo: 'none' }), /Unknown repository: none/);
  await e.counts(1);
  await e.handoff('write', 'done', 'Written.');
  await e.call(butler, '/run/check', { wi: id, step: 'write' });
  await assert.rejects(e.decide('done', 'try'), /wc 没通过（退出码 1/);
  await e.die();
});


test('a run resolves command cwd and display label through caller hooks', async t => {
  const on = stage(t);
  const e = engine(on, {
    place: (_run, input) => {
      if (!input.repo) return undefined;
      if (input.repo !== 'docs') throw new Error(`Unknown target: ${input.repo}`);
      return join(on.dir, 'docs');
    },
    label: run => `${run.wi}-custom`,
  });
  const butler = { kind: 'butler' } as const;
  await e.guard.open(id, { project, header }, {});
  await e.dispatch('write');

  await assert.rejects(
    e.call({ kind: 'step', wi: id, session: 's1' }, '/step/run', { phase: 'begin', argv: ['wc'], repo: 'none' }),
    /Unknown target: none/,
  );
  const placed = await e.call({ kind: 'step', wi: id, session: 's1' }, '/step/run', { phase: 'begin', argv: ['wc'], repo: 'docs' }) as { id: string; cwd: string };
  assert.equal(placed.cwd, join(on.dir, 'docs'));
  assert.equal(e.guard.slots.gate.snapshot().held[0]?.who, `${id}-custom write`);
  await e.call({ kind: 'step', wi: id, session: 's1' }, '/step/run', { phase: 'end', id: placed.id, exit: 0 });
  await e.counts(1);
  await e.handoff('write', 'done', 'Written.');
  await e.call(butler, '/run/check', { wi: id, step: 'write' });
  await assert.rejects(e.decide('done', 'try'), /wc 没通过（退出码 1/);
  await e.die();
});

test('engine pause text, wake events, wait check and stalled tool check come from caller hooks', async t => {
  const on = stage(t);
  const e = engine(on);
  await e.guard.open(id, { project, header }, {});
  await e.pause(id);
  const paused = e.guard.ledger(id).at(-1)!.change;
  assert.equal(paused.kind, 'decision');
  assert.equal(paused.why, '用户暂停');
  await e.resume(id);

  let listener: ((event: { kind: string; data: unknown }) => void) | undefined;
  const turns: ButlerTurn[] = [];
  let parked = 0;
  let waiting = true;
  const bus = {
    subscribe(_topics: readonly string[], _since: unknown, onEvent: (event: { kind: string; data: unknown }) => void) {
      if (_topics[0]?.startsWith('run/')) listener = onEvent;
      return () => {};
    },
  } as never;
  const butler = runButler({
    hub: 'here', project, wi: id, bus, guard: e.guard,
    park: async () => { parked++; },
    turn: async input => { turns.push(input); },
    onError(error) { throw error; },
  }, {
    dir: on.place, words: runWords,
    answers: { pending: () => [], consume() {} },
    wakeOn: ['custom.ready'],
    waits: () => waiting,
    stalled: result => (result as { status?: string }).status === 'retry',
  });
  t.after(() => butler.stop());
  await butler.start();
  await until(() => turns.length === 1);
  turns.length = 0;

  listener?.({ kind: 'landing.granted', data: { wi: id } });
  listener?.({ kind: 'custom.ready', data: { wi: id } });
  await until(() => turns.length === 1);
  assert.deepEqual(turns[0]!.events.map(ev => ev.kind), ['custom.ready']);

  await butler.checkStuck();
  await butler.checkStuck();
  assert.equal(parked, 0);
  waiting = false;
  await butler.checkStuck();
  await until(() => turns.length === 2);
  await butler.checkStuck();
  assert.equal(parked, 1);

  const run = e.guard.get(id);
  const done = (status: string): LedgerEntry => ({ seq: 2, at: '', change: { kind: 'tool.done', tool: 'script', result: { status } } });
  assert.notEqual(progressMark(run, [done('conflict')]), progressMark(run, []));
  assert.equal(progressMark(run, [done('retry')], r => (r as { status?: string }).status === 'retry'), progressMark(run, []));
  await e.die();
});

test('step fields check allowed values on handoff and passing values on done, while version marks stale evidence', async t => {
  const on = stage(t);
  let version = '2027-W01';
  const e = engine(on, { stamp: async () => ({ version }) });
  const typedHeader = {
    lane: 'note', max_rework: 1,
    done: [{ handoff: 'ok' }, { evidence: 'words' }],
    steps: [
      { id: 'write', run: 'session', brief: 'write.md', owes: [{ evidence: 'words' }] },
      { id: 'check', run: 'session', brief: 'check.md', owes: [{ handoff: 'ok' }], fields: { ok: { in: ['yes', 'no'], pass: ['yes'] } } },
    ],
  };
  await e.guard.open(id, { project, header: typedHeader } as unknown as LaneSnapshot, {});
  const butler = { kind: 'butler' } as const;

  await e.dispatch('write');
  await e.counts(0);
  await e.handoff('write', 'done', 'Written.');
  const evidenceRow = JSON.parse(readFileSync(join(on.dir, 'evidence.jsonl'), 'utf8').trim());
  assert.deepEqual([evidenceRow.version, evidenceRow.passed, evidenceRow.heads], ['2027-W01', true, {}]);

  await e.dispatch('check');
  await assert.rejects(e.handoff('check', 'done', '---\nok: maybe\n---\nUnsure.'), /Invalid ok/);
  await e.handoff('check', 'done', '---\nok: no\n---\nNeeds edits.');
  assert.deepEqual(await e.call(butler, '/run/check', { wi: id, step: 'check' }), [{ owe: 'handoff:ok', status: 'ok' }]);
  await assert.rejects(e.decide('done', 'try'), /缺 1 项[\s\S]*ok 是 no/);

  version = '2027-W02';
  assert.deepEqual(await e.call(butler, '/run/check', { wi: id, step: 'write' }), [{ owe: 'evidence:words', status: 'stale' }]);
  await assert.rejects(e.decide('done', 'try'), /这是旧版本的结果/);

  await e.dispatch('write', { resume: true });
  await e.counts(0);
  await e.handoff('write', 'done', 'Updated.');
  await e.dispatch('check', { resume: true });
  await e.handoff('check', 'done', '---\nok: yes\n---\nGood.');
  await e.decide('done', 'finished');
  assert.equal(e.guard.get(id).status, 'done');
  await e.die();
});

test('step command tracking reports active and queued commands and notifies only on zero boundaries', async t => {
  const on = stage(t);
  const events: [string, boolean][] = [];
  const host = fakeHost(on);
  const slots = new Slots({ job: 1, task: 1, heavy: 1 });
  const guard: Guard = new Guard({
    root: on.root, hub: 'here', bus: host.bus, slots, stepTimeoutMs: 3_600_000,
    stop: (_, session, cause) => life.close(session, cause), sessionMessages: session => [session],
  }, { dir: on.place, apart: () => undefined });
  const options: RunOptions = {
    hub: 'here', guard, sessions: host.steps,
    dispatch: () => ({ env: {}, revoke() {} }),
    mailbox: { async resume() {}, async expireDispatch() {} },
    onStepCommand(session, running) { events.push([session, running]); },
  };
  const parts: RunParts = {
    dir: on.place, words: runWords, ask: async () => {},
    candidate: () => ({ harness: 'pi' }), prepare: () => ({}),
    opening: () => 'Be brief.', background: async () => [], cleanup() {},
    program: async () => ({ workspace: on.root, env: {} }),
  };
  const { handlers, life, runningCommand } = runs(options, parts);
  const call = serve(options, handlers);
  t.after(() => { host.die(); return guard.close(); });

  await guard.open(id, { project, header }, {});
  await call({ kind: 'butler' }, '/agent/start', { wi: id, role: 'step', step: 'write' });
  const s1 = guard.get(id).session!;
  const step1 = { kind: 'step', wi: id, session: s1 } as const;

  assert.equal(typeof runningCommand, 'function');
  assert.equal(runningCommand(s1), false);
  assert.deepEqual(events, []);

  const first = await call(step1, '/step/run', { phase: 'begin', argv: ['first'], heavy: true }) as { id: string };
  assert.equal(runningCommand(s1), true);
  assert.deepEqual(events, [[s1, true]]);

  const secondPending = call(step1, '/step/run', { phase: 'begin', argv: ['second'], heavy: true }) as Promise<{ id: string }>;
  await Promise.resolve();
  assert.equal(runningCommand(s1), true);
  assert.deepEqual(events, [[s1, true]]);

  await call(step1, '/step/run', { phase: 'end', id: first.id, exit: 0 });
  const second = await secondPending;
  assert.equal(runningCommand(s1), true);
  assert.deepEqual(events, [[s1, true]]);

  await call(step1, '/step/run', { phase: 'end', id: second.id, exit: 0 });
  assert.equal(runningCommand(s1), false);
  assert.deepEqual(events, [[s1, true], [s1, false]]);

  await slots.acquire('heavy', 'other-holder');
  const queued = call(step1, '/step/run', { phase: 'begin', argv: ['queued'], heavy: true });
  await Promise.resolve();
  assert.equal(runningCommand(s1), true);
  assert.deepEqual(events, [[s1, true], [s1, false], [s1, true]]);

  await life.close(s1, 'stopped');
  await assert.rejects(queued);
  slots.release('heavy', 'other-holder');
  assert.equal(runningCommand(s1), false);
  assert.deepEqual(events, [[s1, true], [s1, false], [s1, true], [s1, false]]);

  await call({ kind: 'butler' }, '/agent/start', { wi: id, role: 'step', step: 'write' });
  const s2 = guard.get(id).session!;
  const step2 = { kind: 'step', wi: id, session: s2 } as const;
  await call(step2, '/step/run', { phase: 'begin', argv: ['one'] });
  await call(step2, '/step/run', { phase: 'begin', argv: ['two'] });
  assert.equal(runningCommand(s2), true);
  await life.close(s2, 'stopped');
  assert.equal(runningCommand(s2), false);
  assert.deepEqual(events, [[s1, true], [s1, false], [s1, true], [s1, false], [s2, true], [s2, false]]);
});
