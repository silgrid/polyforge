import assert from 'node:assert/strict';
import { test } from 'node:test';
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  Guard, Slots, type Change, type Crashpoint, type DecisionComment, type GuardOptions,
  type LaneSnapshot, type Run,
} from '../../src/guard/index.ts';

const lane: LaneSnapshot = { project: 'p', header: { lane: 'matrix', max_rework: 1, steps: [
  { id: 'a', run: 'session' }, { id: 'b', run: 'session' },
  { id: 'sync', run: 'tool:sync' }, { id: 'publish', run: 'tool:publish' }, { id: 'merge', run: 'tool:merge' },
] } };
const start = { kind: 'step.started', step: 'a', session: 's' } as const;
const end = { kind: 'step.ended', session: 's' } as const;
const back = { kind: 'decision', action: 'rework', target: 'a', why: 'red', evidence: ['log'] } as const;
const park = { kind: 'decision', action: 'park', why: 'ask' } as const;
const crash = new Error('power off');

type Scenario = {
  name: string;
  before: Change[];
  change: Change | 'open' | 'restart' | 'expire';
};
const cases: Scenario[] = [
  { name: 'open', before: [], change: 'open' },
  { name: 'session dispatch', before: [], change: start },
  { name: 'session exit', before: [start], change: end },
  { name: 'handoff', before: [start], change: { ...end, kind: 'step.handed_off' } },
  { name: 'orphan', before: [start], change: 'restart' },
  { name: 'deadline', before: [start], change: 'expire' },
  { name: 'next', before: [start, end], change: { kind: 'decision', action: 'next', target: 'b', why: 'review' } },
  { name: 'back', before: [start, end], change: { ...back, evidence: ['first'] } },
  { name: 'limit', before: [{ ...back, evidence: ['first'] }, start, end], change: { ...back, evidence: ['second'] } },
  { name: 'park', before: [start, end], change: park },
  { name: 'resume', before: [park], change: { kind: 'run.resumed' } },
  { name: 'done', before: [start, end], change: { kind: 'decision', action: 'done', why: 'landed' } },
  { name: 'fail', before: [start, end], change: { kind: 'decision', action: 'fail', why: 'failed' } },
];
for (const tool of ['sync', 'publish', 'merge'] as const) {
  const started = { kind: 'tool.started', tool } as const;
  cases.push(
    { name: `${tool} start`, before: [], change: started },
    { name: `${tool} complete`, before: [started], change: { kind: 'tool.done', tool, result: { head: 'abc' } } },
    { name: `${tool} interrupted`, before: [started], change: 'restart' },
  );
}

const cuts: Crashpoint[] = ['beforeAppend', 'afterAppend', 'afterSnapshot', 'afterEvent'];
for (const scenario of cases) {
  const points = [...cuts];
  if (scenario.name === 'orphan' || scenario.name === 'deadline') points.push('afterStop');
  for (const cut of points) test(`${scenario.name} / ${cut} / restart twice`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const root = mkdtempSync(join(tmpdir(), 'guard-matrix-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const path = join(root, 'w/run.json');
    const snapshot = (): Run => JSON.parse(readFileSync(path, 'utf8'));
    const comments = new Map<number, DecisionComment>();
    const events: string[] = [];
    const stopped = new Set<string>();
    const hit = Promise.withResolvers<void>();
    let armed = false;
    const options: GuardOptions = {
      root, hub: 'h', stepTimeoutMs: 1000, slots: new Slots({ job: 1, task: 1, heavy: 1 }),
      message: async () => undefined,
      stop: async (wi, session) => { stopped.add(`${wi}/${session}`); },
      pendingwrites: { enqueue: async comment => {
        if (comments.has(comment.ledgerSeq)) assert.deepEqual(comment, comments.get(comment.ledgerSeq));
        comments.set(comment.ledgerSeq, comment);
      } },
      bus: { publish(topic, kind, data) {
        assert.equal(topic, 'run/h/w');
        assert.equal((data as Run).seq, snapshot().seq);
        events.push(kind);
      } },
      crashpoint(point) {
        if (armed && point === cut) {
          armed = false;
          hit.resolve();
          throw crash;
        }
      },
    };
    const g = new Guard(options);
    const { before, change } = scenario;
    const open = () => g.open('w', lane, { skip: ['one'] });
    if (change !== 'open') await open();
    for (const c of before) await g.apply('w', c, g.get('w'));
    const oldSeq = g.ledger('w').length;
    events.length = 0;
    armed = true;
    if (change === 'expire') {
      t.mock.timers.tick(1000);
      await hit.promise;
    } else {
      const operation = change === 'open' ? open() : change === 'restart' ? new Guard(options).recover()
        : g.apply('w', change, g.get('w'));
      await assert.rejects(operation, e => e === crash);
    }
    assert.equal(armed, false);
    const appended = cut !== 'beforeAppend' && cut !== 'afterStop';
    const saved = cut === 'afterSnapshot' || cut === 'afterEvent';
    const seq = oldSeq + Number(appended);
    assert.equal(g.ledger('w').length, seq);
    assert.equal(existsSync(path) ? snapshot().seq : 0, oldSeq + Number(saved));
    assert.equal(events.length, Number(cut === 'afterEvent'));
    if (seq) {
      // A stale or incomplete snapshot cannot override the committed prefix.
      writeFileSync(path, '{');
      appendFileSync(join(root, 'w/ledger.jsonl'), Buffer.from([123, 34, 0xe4, 0xb8]));
    }
    let first: Run | undefined;
    for (let i = 0; i < 2; i++) {
      events.length = 0;
      const restarted = new Guard(options);
      await restarted.recover();
      if (!seq) {
        assert.deepEqual(restarted.list(), []);
        assert.deepEqual(events, []);
        continue;
      }
      const actual = restarted.get('w');
      assert.deepEqual(snapshot(), actual);
      if (first) assert.deepEqual(actual, first);
      first = actual;
      assert.deepEqual(actual.lane, lane);
      assert.deepEqual(actual.settings, { skip: ['one'] });
      const ledger = restarted.ledger('w');
      const interrupted = ledger[seq - 1].change;
      const inFlight = interrupted.kind === 'step.started' || interrupted.kind === 'tool.started';
      assert.equal(actual.seq, seq + Number(inFlight));
      assert.deepEqual(ledger.map(e => e.seq), Array.from({ length: actual.seq }, (_, j) => j + 1));
      if (inFlight || (appended && change === 'restart')) {
        const last = ledger.at(-1)!.change;
        assert.ok(last.kind === 'step.ended' || last.kind === 'tool.done');
        assert.equal(last.cause, 'station_restart');
      } else if (appended && change === 'expire') assert.equal(interrupted.kind, 'step.overtime');
      else if (appended && typeof change !== 'string') assert.deepEqual(interrupted, change);
      assert.equal(stopped.has('w/s'), inFlight && interrupted.kind === 'step.started' ||
        (appended && (scenario.name === 'orphan' || scenario.name === 'deadline')));
      assert.deepEqual([...comments.keys()], ledger.filter(e => e.change.kind === 'decision').map(e => e.seq));
      assert.equal(actual.session, undefined);
      assert.equal(actual.tool, undefined);
      if (actual.status === 'active') {
        assert.equal(actual.awaiting, 'butler');
        assert.equal(events.at(-1), 'run.recovered');
      } else assert.deepEqual(events, []);
    }
  });
}
