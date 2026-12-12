// The pending-writes executor against Go's (polyforge#286 dev.29 D3a, gate
// G4): seeded ledgers of recorded writes (files, attrs with key:<K> refs and
// fences, wrap attrs, unknown verbs; executions already done, failed or
// dropped; several rounds and dispatches) are written byte-identically to
// G/<case> and T/<case>; Go's pendingwrites runs on G, the TS port on T, with
// the same scripted sink (filed keys, a failing call, or none):
//
//   1. execute: the sink calls, the outcomes, the error and the exec lines
//      appended equal (each new line's `at` aside: Go stamps its own clock);
//   2. drop of another round: the ids dropped and the lines equal;
//   3. cross: Go's read of the TS-written ledger equals TS's, and a replay
//      run by Go on T and by TS on G answers alike.
//
// Go's answers (conformance/go/d3axval) are frozen in
// conformance/tables/d3a-pendingwrites-vectors.json (frozengo.ts).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { go, marshal } from '../../../contract/index.ts';
import * as gostd from '@polyforge/pf-core/gostd';
import { Line, path, read } from '@polyforge/pf-engine/stepcall';
import { ExecuteError, drop, execute, type Outcome } from '../../src/pendingwrites/index.ts';
import { FakeSink } from './fakesink.ts';
import { Gen, goTable, js, unb64 } from '../../../pf-engine/test/stepcall/xvalkit.ts';

/** Go's answers, frozen (frozengo.ts). */
const runGo = goTable('d3a-pendingwrites-vectors.json');

/** The TS side's clock: pinned, so the ledgers Go reads back are the same bytes every run (each side's `at` is masked). */
const now = () => new Date(Date.UTC(2026, 11, 4, 12));

interface SinkSpec {
  nil: boolean;
  filed: Record<string, string>;
  fail_on: string;
}

function genOp(g: Gen, id: string): string {
  const key = g.pick(['K1', 'K2', 'K3', 'K1']);
  const val = g.pick(['{"state":"landed","fix_tickets":["key:K1"]}', '"key:K2"', '{"n":[{"x":"key:K3"},"key:K1"]}', '["key:K9"]', '{"state":"merged"}', '1.5', 'null', '"<&>"']);
  const iff = g.chance(0.6) ? `,"if":{"integration.state":${g.pick(['"landed"', 'null', '1e21', '[1,"key:K1"]'])}}` : '';
  const om = g.chance(0.3) ? ',"per_owner":"t1","owner_message":{"words":"clear <it>","by":"u_owner","at":"t1"}' : '';
  switch (g.chance(0.08) ? 4 : g.int(4)) {
    case 0:
    case 1:
      return `{"id":${js(id)},"verb":"file","key":${js(key)},"project":"proj","lane":"develop","goal":"g","content":"c"}`;
    case 2:
      return `{"id":${js(id)},"verb":"attrs","target":${js(g.pick(['key:K1', 'key:K2', 'key:K3', 'wi_a', 'wi_src', 'key:K9']))},"name":"integration","value":${val}${iff}${om}}`;
    case 3:
      return `{"id":${js(id)},"verb":"wrap-attrs","name":${js(g.pick(['landing', 'note']))},"value":${val}}`;
  }
  return `{"id":${js(id)},"verb":${js(g.pick(['move', 'get', 'batch']))},"target":"x"}`;
}

/** A recorded ledger (one JSON line each) and the (step, round) pairs it carries. */
function genLedger(g: Gen): string[] {
  const out: string[] = [];
  let seq = 0;
  const ids: string[] = [];
  const n = 2 + g.int(5);
  for (let k = 0; k < n; k++) {
    const step = g.pick(['close', 'close', 'build']);
    const round = 1 + g.int(2);
    const spawn = 1 + g.int(3);
    const call = ++seq;
    out.push(`{"seq":${call},"at":"2026-12-04T10:00:0${k % 10}Z","kind":"call","step":"${step}","round":${round},"spawn":${spawn},"verb":"hub.batch"}`);
    const ops = Array.from({ length: 1 + g.int(3) }, (_, j) => {
      ids.push(`${call}.${j + 1}`);
      return genOp(g, `${call}.${j + 1}`);
    });
    const outcome = g.chance(0.9) ? 'ok' : 'refused';
    out.push(`{"seq":${++seq},"at":"2026-12-04T10:01:0${k % 10}Z","kind":"result","step":"${step}","round":${round},"spawn":${spawn},"verb":"hub.batch","call":${call},"outcome":"${outcome}","pending":[${ops.join(',')}]}`);
    if (g.chance(0.4) && ids.length > 0) {
      const id = g.pick(ids);
      const o = g.pick(['done', 'done', 'failed', 'dropped']);
      out.push(`{"seq":${++seq},"at":"2026-12-04T10:02:0${k % 10}Z","kind":"exec","step":"${step}","round":${round},"op":${js(g.chance(0.9) ? id : '')},"outcome":"${o}"${o === 'done' ? ',"ref":"proj#7"' : ',"error":"x"'}}`);
    }
  }
  return out;
}

function genSink(g: Gen): SinkSpec {
  const filed: Record<string, string> = {};
  if (g.chance(0.3)) filed[g.pick(['K1', 'K2'])] = 'proj#7';
  return { nil: g.chance(0.1), filed, fail_on: g.pick(['', '', '', 'file:K2', 'attrs:wi_src', 'attrs:key:K1', 'attrs:proj#10']) };
}

function sinkOf(s: SinkSpec): FakeSink | null {
  return s.nil ? null : new FakeSink(new Map(Object.entries(s.filed)), s.fail_on);
}

async function tsExecute(dir: string, step: string, round: number, spec: SinkSpec): Promise<{ calls: string[]; outcomes: unknown; err: string }> {
  const sink = sinkOf(spec);
  let outs: Outcome[] = [];
  let err = '';
  try {
    outs = await execute(null, dir, step, round, sink, { now });
  } catch (e) {
    err = (e as Error).message;
    outs = e instanceof ExecuteError ? e.outcomes : []; // Go answers the outcomes before the failure with it
  }
  return { calls: (sink?.calls ?? []).map(gostd.goQuote), outcomes: outs.length === 0 ? null : outs, err };
}

/** The ledger's lines with the `at` of every line past the first n masked (each side stamps its own clock). */
async function masked(dir: string, n: number): Promise<Buffer> {
  const lines = await read(dir);
  return gostd.encodeGoString(marshal(go.slice(Line), lines.map((l, i) => (i < n ? l : { ...l, at: '*' }))));
}

test('pendingwrites xval: execute and drop equal Go on the same ledgers, both directions', { timeout: 600_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'd3a-pwx-'));
  try {
    const g = new Gen(2026);
    const cases = Array.from({ length: 200 }, (_, i) => {
      const lines = genLedger(g);
      const gdir = join(root, `G${i}`);
      const tdir = join(root, `T${i}`);
      for (const d of [gdir, tdir]) {
        mkdirSync(join(d, 'runtime-state'), { recursive: true });
        writeFileSync(path(d), lines.join('\n') + '\n');
      }
      return { gdir, tdir, n: lines.length, step: g.pick(['close', 'build']), round: 1 + g.int(2), sink: genSink(g), sink2: genSink(g) };
    });
    let made = 0;
    let failed = 0;
    // 1. execute
    const ex = runGo(cases.map((c) => ({ op: 'pending_execute', dir: c.gdir, step: c.step, round: String(c.round), sink: c.sink })));
    for (const [i, c] of cases.entries()) {
      const t = await tsExecute(c.tdir, c.step, c.round, c.sink);
      const a = ex[i]!;
      assert.deepEqual(t.calls, a.calls ?? [], `case ${i}: the sink calls`);
      assert.deepEqual(t.outcomes, a.outcomes, `case ${i}: the outcomes`);
      assert.equal(t.err, a.err, `case ${i}: the error`);
      assert.ok((await masked(c.tdir, c.n)).equals(await masked(c.gdir, c.n)), `case ${i}: the exec lines appended`);
      made += t.calls.length;
      if (t.err) failed++;
    }
    assert.ok(made > 40 && failed > 5, `the cases exercise writes (${made}) and failures (${failed})`);
    // 2. drop of the other round
    const dr = runGo(cases.map((c) => ({ op: 'pending_drop', dir: c.gdir, step: c.step, round: String(3 - c.round), why: 'the step round handed off fail' })));
    let droppedAny = 0;
    for (const [i, c] of cases.entries()) {
      let dropped: string[] = [];
      let err = '';
      try {
        dropped = await drop(c.tdir, c.step, 3 - c.round, 'the step round handed off fail', { now });
      } catch (e) {
        err = (e as Error).message;
      }
      assert.deepEqual(dropped.length === 0 ? null : dropped, dr[i]!.dropped, `case ${i}: dropped`);
      assert.equal(err, dr[i]!.err);
      assert.ok((await masked(c.tdir, c.n)).equals(await masked(c.gdir, c.n)), `case ${i}: the dropped lines`);
      assert.equal((await read(c.tdir)).length, (await read(c.gdir)).length);
      if (dropped.length) droppedAny++;
    }
    assert.ok(droppedAny > 5, `${droppedAny} drops`);
    // 3. cross: Go reads T, TS reads G; a replay by Go on T and by TS on G
    const reads = runGo(cases.map((c) => ({ op: 'ledger_read', dir: c.tdir })));
    for (const [i, c] of cases.entries()) {
      assert.ok(gostd.encodeGoString(marshal(go.slice(Line), await read(c.tdir))).equals(unb64(reads[i]!.lines)), `case ${i}: Go's read of the TS-written ledger`);
    }
    const re = runGo(cases.map((c) => ({ op: 'pending_execute', dir: c.tdir, step: c.step, round: String(c.round), sink: c.sink2 })));
    for (const [i, c] of cases.entries()) {
      const t = await tsExecute(c.gdir, c.step, c.round, c.sink2);
      assert.deepEqual(t.calls, re[i]!.calls ?? [], `case ${i}: the replay's calls`);
      assert.deepEqual(t.outcomes, re[i]!.outcomes, `case ${i}: the replay's outcomes`);
      assert.equal(t.err, re[i]!.err, `case ${i}: the replay's error`);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
