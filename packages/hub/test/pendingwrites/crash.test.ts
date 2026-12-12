// The ledger's crash windows (polyforge#286 dev.29 D3a; G3's precondition):
// a station stand-in (crashchild.ts) is SIGKILLed by pf-core's
// crashpoint.at at each window the ledger's order leaves, and the state it
// leaves is read back — by TS and by the Go oracle (they must agree; the
// oracle's answers are frozen in conformance/tables/d3a-crash-vectors.json):
//
//   - after the call line, before the call runs: the dispatch has no
//     hand-off (handoffOf null, endedWith ""): the station re-dispatches, and
//     the next dispatch's call takes the next seq (A1 K4);
//   - after the accepted result line, before the answer: the hand-off stands
//     (handoffOf answers it): the station does not re-dispatch (A1 K2);
//   - after a hub write, before its exec line: the round's writes are
//     unfinished; the replay files again, the hub's key lookup answers the
//     ticket already filed (one ticket), and each write gets one exec line.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { GoRawJSON } from '../../../kernel/src/index.ts';
import { go, marshal } from '../../../contract/index.ts';
import * as gostd from '@polyforge/pf-core/gostd';
import {
  ExecDone, HubAttrs, HubFile, KindCall, KindExec, KindResult, Line, OutcomeOK, append, endedWith, executions, handoffOf, read, writesUnfinished,
} from '@polyforge/pf-engine/stepcall';
import { execute } from '../../src/pendingwrites/index.ts';
import { goTable, unb64 } from '../../../pf-engine/test/stepcall/xvalkit.ts';

/** Go's answers, frozen (frozengo.ts). */
const runGo = goTable('d3a-crash-vectors.json');

const child = fileURLToPath(new URL('./crashchild.ts', import.meta.url));
/** crashchild's pinned clock: the ledgers the frozen Go answers read are the same bytes every run. */
const opts = { now: () => new Date(Date.UTC(2026, 11, 4, 12)) };
const T = { timeout: 120_000 };

function crash(mode: string, dir: string, hubFile: string, point: string): void {
  const r = spawnSync(process.execPath, ['--conditions=source', child, mode, dir, hubFile], {
    encoding: 'utf8',
    env: { ...process.env, PF_CRASH_AT: point },
    timeout: 60_000,
  });
  assert.equal(r.signal, 'SIGKILL', `the child did not die at ${point}: status ${r.status}, ${r.stdout}${r.stderr}`);
  assert.ok(!r.stdout.includes('survived'));
}

function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'd3a-crash-'));
  process.on('exit', () => rmSync(d, { recursive: true, force: true }));
  return d;
}

/** The Go oracle reads the same post-crash ledger as TS does. */
async function goAgrees(dir: string, step: string, spawn: string, round: string): Promise<void> {
  const lines = await read(dir);
  const [r, q] = runGo([
    { op: 'ledger_read', dir },
    { op: 'ledger_query', dir, step, spawn, round },
  ]);
  assert.ok(gostd.encodeGoString(lines.length ? marshal(go.slice(Line), lines) : 'null').equals(unb64(r!.lines)), 'Go reads another ledger');
  assert.equal(endedWith(lines, step, BigInt(spawn)), q!.ended_with);
  assert.equal(writesUnfinished(lines, step, BigInt(round)), q!.writes_unfinished);
}

test('crash after the call line: no hand-off, the re-dispatch takes the next seq (K4)', T, async () => {
  const dir = tempDir();
  crash('call', dir, join(dir, 'hub.json'), 'd3a.call');
  const lines = await read(dir);
  assert.deepEqual(lines.map((l) => [l.seq, l.kind]), [[1, KindCall]]);
  assert.equal(handoffOf(lines, 'build', 1), null);
  assert.equal(endedWith(lines, 'build', 1), '');
  await goAgrees(dir, 'build', '1', '1');
  const next = await append(dir, { kind: KindCall, step: 'build', round: 1, spawn: 2, verb: 'handoff' });
  assert.equal(next.seq, 2);
});

test('crash after the accepted result line: the hand-off stands (K2)', T, async () => {
  const dir = tempDir();
  crash('result', dir, join(dir, 'hub.json'), 'd3a.result');
  const lines = await read(dir);
  assert.deepEqual(lines.map((l) => [l.seq, l.kind]), [[1, KindCall], [2, KindResult]]);
  assert.equal(handoffOf(lines, 'build', 1)?.call, 1);
  assert.equal(endedWith(lines, 'build', 1), 'done');
  await goAgrees(dir, 'build', '1', '1');
});

test('crash between a hub write and its exec line: the replay makes one ticket and one exec line each', T, async () => {
  const dir = tempDir();
  const hubFile = join(dir, 'hub.json');
  const call = await append(dir, { kind: KindCall, step: 'close', round: 2, spawn: 1, verb: 'hub.batch' }, opts);
  await append(dir, {
    kind: KindResult, step: 'close', round: 2, spawn: 1, verb: 'hub.batch', call: call.seq, outcome: OutcomeOK,
    pending: [
      { id: '1.1', verb: HubFile, key: 'K1', project: 'proj', lane: 'develop', goal: 'g', content: 'c' },
      { id: '1.2', verb: HubFile, key: 'K2', project: 'proj', lane: 'develop', goal: 'g', content: 'c' },
      { id: '1.3', verb: HubAttrs, target: 'key:K2', name: 'note', value: new GoRawJSON('{"of":"key:K1"}') },
    ],
  }, opts);
  crash('write', dir, hubFile, 'd3a.write:K2'); // K1 made and recorded, K2 made, its exec line lost
  let lines = await read(dir);
  assert.deepEqual([...executions(lines).keys()], ['1.1']);
  assert.ok(writesUnfinished(lines, 'close', 2));
  await goAgrees(dir, 'close', '1', '2');
  const hub = () => JSON.parse(readFileSync(hubFile, 'utf8')) as Record<string, string>;
  assert.deepEqual(hub(), { K1: 'proj#10', K2: 'proj#11' });
  const calls: string[] = [];
  const out = await execute(null, dir, 'close', 2, {
    async file(_s, op) {
      calls.push('file:' + op.key);
      return hub()[op.key!]!; // the hub's key lookup: the ticket already filed
    },
    async attrs(_s, op) {
      calls.push(`attrs:${op.target}:${op.value?.text}`);
    },
  }, opts);
  assert.deepEqual(calls, ['file:K2', 'attrs:proj#11:{"of":"proj#10"}']);
  assert.deepEqual(out.map((o) => [o.op, o.ref, o.replayed]), [['1.1', 'proj#10', true], ['1.2', 'proj#11', false], ['1.3', '', false]]);
  lines = await read(dir);
  const execLines = lines.filter((l) => l.kind === KindExec);
  assert.deepEqual(execLines.map((l) => [l.op, l.outcome]), [['1.1', ExecDone], ['1.2', ExecDone], ['1.3', ExecDone]]);
  assert.equal(writesUnfinished(lines, 'close', 2), false);
  assert.equal(Object.keys(hub()).length, 2, 'one ticket per key');
  await goAgrees(dir, 'close', '1', '2');
});
