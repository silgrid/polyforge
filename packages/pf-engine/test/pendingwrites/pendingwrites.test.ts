// The Go pendingwrites tests on the TS port (polyforge#286 dev.29 D3a): one
// node:test case per `func Test…` of
// internal/polyforge/pendingwrites/pendingwrites_test.go, same name, same
// assertions — the executor makes a round's pending writes in declaration
// order resolving key:<K>, a replay makes no write twice, a stopped pass is
// finished by the replay, every execution is on the ledger, only the round's
// own writes are made, and drop discards what is not made.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GoRawJSON } from '../../../kernel/src/index.ts';
import {
  ExecDone, ExecDropped, ExecFailed, HubAttrs, HubFile, HubWrapAttrs, KindCall, KindResult, OutcomeOK, append, executions, pendingOps, read,
  type Op,
} from '@polyforge/pf-engine/stepcall';
import { drop, execute, wrapAttrs } from '@polyforge/pf-engine/pendingwrites';
import { FakeSink } from './fakesink.ts';

const T = { timeout: 60_000 };
const raw = (s: string) => new GoRawJSON(s);

function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'd3a-pw-'));
  process.on('exit', () => rmSync(d, { recursive: true, force: true }));
  return d;
}

/** Puts one call's pending writes on the ledger (a call line, then its ok result line carrying them), by dispatch spawn of the round. */
async function recordBy(dir: string, step: string, round: number, spawn: number, ...ops: Op[]): Promise<void> {
  const call = await append(dir, { kind: KindCall, step, round, spawn, verb: 'hub.batch' });
  const withIDs = ops.map((op, i) => ({ ...op, id: `${call.seq}.${i + 1}` }));
  await append(dir, { kind: KindResult, step, round, spawn, verb: 'hub.batch', call: call.seq, outcome: OutcomeOK, pending: withIDs });
}

async function record(dir: string, step: string, round: number, ...ops: Op[]): Promise<void> {
  await recordBy(dir, step, round, 1, ...ops);
}

async function fixture(): Promise<string> {
  const dir = tempDir();
  await record(dir, 'close', 2,
    { verb: HubFile, key: 'K1', project: 'proj', lane: 'develop', goal: 'g', content: 'c' },
    { verb: HubAttrs, target: 'wi_src', name: 'integration', value: raw('{"state":"landed","fix_tickets":["key:K1"]}'), if: { 'integration.state': 'landed' } },
  );
  await record(dir, 'close', 2,
    { verb: HubAttrs, target: 'key:K1', name: 'note', value: raw('"r"'), per_owner: 't1', owner_message: { words: 'clear it', by: 'u_owner', at: 't1' } },
    { verb: HubWrapAttrs, name: 'landing', value: raw('{"state":"green"}') },
  );
  // another dispatch's write: never this pass's
  await record(dir, 'close', 1, { verb: HubFile, key: 'K0', project: 'proj', lane: 'develop', goal: 'g', content: 'c' });
  return dir;
}

const madeAll = 'file:K1 attrs:wi_src:integration:{"fix_tickets":["proj#10"],"state":"landed"}:if{"integration.state":"landed"} attrs:proj#10:note:"r":ifnull:u_owner@t1:clear it';

test('TestExecuteInOrderResolvingKeyRefs', T, async () => {
  const dir = await fixture();
  const sink = new FakeSink();
  let out = await execute(null, dir, 'close', 2, sink);
  assert.equal(sink.calls.join(' '), madeAll);
  assert.equal(out.length, 4);
  assert.equal(out[0]!.ref, 'proj#10');
  const lines = await read(dir);
  const execs = executions(lines);
  for (const o of out) {
    const e = execs.get(o.op);
    assert.ok(e && e.outcome === ExecDone && e.step === 'close' && e.round === 2, `write ${o.op}: its execution on the ledger = ${JSON.stringify(e)}`);
  }
  assert.equal(execs.get(out[0]!.op)?.ref, 'proj#10', 'the filed reference is not on the ledger');
  assert.equal(wrapAttrs(lines).get('landing')?.text, '{"state":"green"}');
  // a replay makes no write again
  sink.calls = [];
  out = await execute(null, dir, 'close', 2, sink);
  assert.equal(sink.calls.length, 0);
  assert.equal(out.length, 4);
  assert.ok(out[0]!.replayed);
  assert.equal(out[0]!.ref, 'proj#10');
});

test('TestExecuteReplayFinishesAStoppedPass', T, async () => {
  const dir = await fixture();
  const sink = new FakeSink(new Map(), 'attrs:wi_src');
  await assert.rejects(execute(null, dir, 'close', 2, sink), /fence refused/);
  const got = sink.calls.join(' ');
  assert.ok(got.startsWith('file:K1 attrs:wi_src') && !got.includes('proj#10:note'), `the pass went on past its failure: ${got}`);
  const lines = await read(dir);
  const ops = pendingOps(lines, 'close', 2);
  const e = executions(lines).get(ops[1]!.id!);
  assert.ok(e && e.outcome === ExecFailed && e.error?.includes('fence refused'), `the failure on the ledger: ${JSON.stringify(e)}`);
  sink.calls = [];
  sink.failOn = '';
  await execute(null, dir, 'close', 2, sink);
  assert.equal(sink.calls.join(' '), 'attrs:wi_src:integration:{"fix_tickets":["proj#10"],"state":"landed"}:if{"integration.state":"landed"} attrs:proj#10:note:"r":ifnull:u_owner@t1:clear it');
});

// the write was made but its exec line never landed (a crash between them) —
// the replay files again and the sink's key lookup answers the ticket already
// filed: one ticket.
test('TestExecuteAFileWhoseExecutionWasLost', T, async () => {
  const dir = await fixture();
  const sink = new FakeSink(new Map([['K1', 'proj#7']]));
  await execute(null, dir, 'close', 2, sink);
  assert.equal(sink.filed.size, 1);
  assert.ok(sink.calls.join(' ').includes('"fix_tickets":["proj#7"]'), sink.calls.join(' '));
});

function merged(wi: string): Op {
  return { verb: HubAttrs, target: wi, name: 'integration', value: raw('{"state":"merged"}'), if: { 'integration.state': 'landed' } };
}

// owner ruling R8: the writes a dispatch recorded and never handed off for
// are the next dispatch's of the same step round; another round's are not made.
test('TestPendingWritesBelongToTheStepRound', T, async () => {
  const dir = tempDir();
  await recordBy(dir, 'close', 2, 3, merged('wi_a'));
  await recordBy(dir, 'close', 2, 4, merged('wi_b'));
  await recordBy(dir, 'close', 1, 1, merged('wi_old'));
  const sink = new FakeSink();
  await execute(null, dir, 'close', 2, sink);
  const got = sink.calls.join(',');
  assert.ok(got.includes('wi_a') && got.includes('wi_b') && !got.includes('wi_old') && sink.calls.length === 2, got);
});

// drop gives every write of the round not made yet an exec line of outcome
// dropped (one already made stays done); a later execute of the round makes
// none of them.
test('TestDropDiscardsTheRoundsWrites', T, async () => {
  const dir = tempDir();
  await record(dir, 'close', 2, merged('wi_a'));
  const sink = new FakeSink();
  await execute(null, dir, 'close', 2, sink);
  await record(dir, 'close', 2, merged('wi_b'), merged('wi_c'));
  const dropped = await drop(dir, 'close', 2, 'the step round handed off fail');
  assert.equal(dropped.join(','), '4.1,4.2');
  const lines = await read(dir);
  const execs = executions(lines);
  assert.equal(execs.get('1.1')?.outcome, ExecDone);
  assert.equal(execs.get('4.1')?.outcome, ExecDropped);
  assert.equal(execs.get('4.2')?.outcome, ExecDropped);
  assert.notEqual(execs.get('4.1')?.error ?? '', '');
  sink.calls = [];
  await execute(null, dir, 'close', 2, sink);
  assert.equal(sink.calls.length, 0, 'a dropped write is never made');
  const ops = pendingOps(lines, 'close', 2);
  assert.equal(ops.length, 1);
  assert.equal(ops[0]!.id, '1.1');
  // a round with nothing pending needs no sink
  await execute(null, dir, 'close', 2, null);
  await execute(null, tempDir(), 'close', 2, null);
});
