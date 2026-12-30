// carries: packages/workflow/src/engine/*
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import {
  butlerSession, Guard, runs, serve, Slots, type LaneSnapshot, type RunOptions, type RunParts, type SessionOptions, type SessionParts,
} from '@polyforge/workflow/host';

const id = 'run_3', hub = 'here', project = 'notes';
const owner = { kind: 'user' } as const;
const header = { lane: 'note', max_rework: 1,
  done: [{ file: 'artifacts/note.md' }, { handoff: 'verdict' }, { evidence: 'words' }],
  steps: [{ id: 'write', run: 'session', brief: 'write.md', owes: [{ file: 'artifacts/note.md' }, { evidence: 'words' }] },
    { id: 'check', run: 'session', brief: 'check.md', owes: [{ handoff: 'verdict' }] }] };
const lane: LaneSnapshot = { project, repos: [], header };

type Butlers = SessionOptions['sessions']['store']['sessions'];
type Turn = { session: string; text: string; end(): void };
type Listener = { topics: string[]; on(event: object): void };
async function until<T>(read: () => T | undefined | false): Promise<T> {
  for (const end = Date.now() + 20_000; Date.now() < end; await new Promise(resolve => setTimeout(resolve, 2))) {
    const value = read();
    if (value) return value;
  }
  throw new Error('waited too long');
}

/** What outlives one set of the engine: the files, and the sessions that were opened. */
function stage(t: TestContext, kept = 'runs') {
  const root = mkdtempSync(join(tmpdir(), 'engine-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const place = (run: string) => join(root, kept, run), dir = place(id);
  mkdirSync(join(dir, 'lane'), { recursive: true });
  mkdirSync(join(dir, 'artifacts'));
  for (const name of ['LANE', 'write', 'check']) writeFileSync(join(dir, 'lane', `${name}.md`), `The ${name} text.\n`);
  mkdirSync(join(root, 'runs', id), { recursive: true });
  return { root: join(root, 'runs'), place, dir, calls: [] as string[], texts: new Map<string, string>(), butlers: new Map() as Butlers, opened: 0, long: false };
}

/** One set of the engine on fake sessions and letters: no ticket, no repository, no AIHub. */
function engine(on: ReturnType<typeof stage>) {
  let dead = false, seq = 0;
  const note = (call: string) => { if (!dead) on.calls.push(call); };
  const listeners = new Set<Listener>();
  const bus = { epoch: 'e', snapshotOf() {},
    publish(topic: string, kind: string, data: unknown) {
      const event = { epoch: 'e', seq: ++seq, at: '', topic, kind, data };
      note(kind);
      for (const { topics, on } of [...listeners]) if (topics.includes(topic)) queueMicrotask(() => on(event));
      return event;
    },
    subscribe(topics: readonly string[], _: unknown, on: (event: never) => void) {
      const row: Listener = { topics: [...topics], on: event => on(event as never) };
      listeners.add(row);
      return () => { listeners.delete(row); };
    } };
  const guard: Guard = new Guard({ root: on.root, hub, bus, slots: new Slots({ job: 1, task: 1, heavy: 1 }), stepTimeoutMs: 3_600_000,
    stop: (_, session, cause) => life.close(session, cause), pendingwrites: { async enqueue() {} }, sessionMessages: session => [session],
  }, { dir: on.place, copy: () => undefined, apart: () => undefined, unreachable: () => false,
    landing: () => ({ queues: () => false, async leave() {}, async recover() {} }) });
  const options: RunOptions = { hub, guard,
    sessions: {
      async start(_, { profile }) { const session = `s${++on.opened}`; note(`start ${profile.env.PF_STEP} ${session}`); return { id: session }; },
      async resume(_, { id: session, profile }) { note(`resume ${profile.env.PF_STEP} ${session}`); return { id: session }; },
      async deliver(_, { id: session, text }) { on.texts.set(session, text); },
      stop(_, { id: session }) { note(`stop ${session}`); },
      promote(session) { note(`promote ${session}`); },
    },
    dispatch: () => ({ env: {}, revoke() {} }), mailbox: { async resume(session) { note(`letters ${session}`); } },
  };
  const parts: RunParts = { dir: on.place, heads: async () => ({}), plan: async () => undefined,
    ask: async (_, question) => { note(`ask ${question}`); }, candidate: () => ({ harness: 'pi' }), prepare: () => ({}),
    opening: () => 'Be brief.', background: async (_, step) => [`Known to ${step}.`], cleanup() {} };
  const { handlers, life, resume } = runs(options, parts);
  const call = serve(options, handlers);

  const turns: Turn[] = [], ending = new Set<Promise<unknown>>();
  const hosts: SessionOptions['sessions']['hosts'] = new Map();
  let lifecycle: { prepare(): Promise<{ handbooks?: string; handover?: string } | undefined>; consumed(): boolean; ended(round: { id: string }): unknown };
  const host = (session: string) => hosts.set(session, { watchExit: () => () => {}, status: () => ({ running: false }) });
  const sessions: SessionOptions['sessions'] = { hosts,
    store: { sessions: on.butlers, update(session, patch) { Object.assign(session, patch); } },
    async start(_, input) {
      const row = { id: `b${on.butlers.size + 1}`, kind: 'butler', harness: input.harness, cwd: input.cwd, butler: input.butler };
      on.butlers.set(row.id, row);
      host(row.id);
      lifecycle = input.lifecycle;
      note(`butler ${row.id}`);
      return row;
    },
    async resume(_, input) { host(input.id); lifecycle = input.lifecycle; note(`butler again ${input.id}`); return on.butlers.get(input.id)!; },
    async turn(_, { id: session, text }) {
      const before = await lifecycle.prepare();
      lifecycle.consumed();
      await new Promise<void>(end => turns.push({ session, text: [before?.handbooks, before?.handover, text].filter(Boolean).join('\n'), end }));
      await lifecycle.ended({ id: session });
    },
    stop(_, { id: session }) { hosts.delete(session); }, contextUsage: () => undefined, tooLong: () => on.long, async writeNote() { on.long = false; return 'Half done.'; },
  };
  const butlerParts: SessionParts = { dir: parts.dir, answers: { pending: () => [], consume() {} }, select: async () => ({ harness: 'pi', requested: undefined }),
    reread() {}, books: async () => ({ handbooks: 'How to run it.', book: 'v1' }), preface: text => text,
    pass: generation => ({ env: { GENERATION: String(generation) }, bind() {}, revoke() {} }), threshold: () => Infinity };
  const butler = butlerSession({ hub, project, wi: id, cwd: on.root, bus, guard, sessions, ending, async park() {},
    mailbox: { async migrate() {}, async migrateSession(_, from) { note(`letters move from ${from}`); } },
    onError(error) { if (!dead) throw error; } }, butlerParts, () => { note('butler gone'); });
  const worker = (step: string) => {
    const now = guard.get(id);
    return { kind: 'step', wi: id, session: now.step === step && now.session ? now.session : guard.members(id).woken[step]?.session } as const;
  };
  return { guard, butler, resume, life, call,
    /** Does what the butler would in its next turn, which has to be about this. */
    async turn(kind: string, act: () => Promise<unknown>) {
      const turn = await until(() => turns.shift());
      assert.match(turn.text, new RegExp(`"kind":"${kind}"`));
      await act();
      turn.end();
      return turn;
    },
    dispatch: (step: string, more: object = {}) => call({ kind: 'butler' }, '/agent/start', { wi: id, role: 'step', step, ...more }),
    decide: (action: 'rework' | 'done' | 'park', why: string, more: object = {}) =>
      call({ kind: 'butler' }, '/run/decide', { wi: id, action, why, expect: guard.get(id), ...more }),
    handoff: (step: string, status: 'done' | 'ask', body: string) => call(worker(step), '/step/handoff', { status, body }),
    async counts(exit: number) {
      const begun = await call(worker('write'), '/step/run', { phase: 'begin', argv: ['wc'], label: 'words' }) as { id: string };
      await call(worker('write'), '/step/run', { phase: 'end', id: begun.id, exit });
    },
    async die() { dead = true; listeners.clear(); for (const { end } of turns) end(); await butler.stop(); } };
}
const verdict = (word: string) => `---\nverdict: ${word}\n---\nRead it.`;

test('a run goes from its first step to done with neither ticket nor AIHub, over a change of engine half-way', async t => {
  const on = stage(t);
  let e = engine(on);
  await e.guard.open(id, lane, {});
  await e.butler.start();
  const first = await e.turn('run.opened', () => e.dispatch('write'));
  assert.match(first.text, /^How to run it\.[\s\S]*lane\/LANE\.md/);
  assert.match(on.texts.get('s1')!, /^run_3 · write@1[\s\S]*Be brief\.[\s\S]*The LANE text\.[\s\S]*The write text\.[\s\S]*Known to write\./);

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
    await assert.rejects(e.decide('done', 'try'), /缺 3 项/);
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
  const shown = await e.call(butler, '/run/show', { wi: id }) as { step: string; heads: object };
  assert.deepEqual([shown.step, shown.heads], ['write', {}]);
  await assert.rejects(e.call({ kind: 'step', wi: id, session: 's1' }, '/step/run', { phase: 'begin', argv: ['wc'], repo: 'none' }), /Unknown repository: none/);
  await e.counts(1);
  await e.handoff('write', 'done', 'Written.');
  await e.call(butler, '/run/check', { wi: id, step: 'write' });
  await assert.rejects(e.decide('done', 'try'), /wc 没通过（退出码 1/);
  await e.die();
});
