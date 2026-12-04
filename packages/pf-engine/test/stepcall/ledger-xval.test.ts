// The call ledger against the Go oracle (polyforge#286 dev.29 D3a, gate G4):
// conformance/go/d3axval runs the frozen oracle copy of stepcall
// (conformance/go/oracle/stepcall) on ledgers this test scripts twice in a
// fresh temp dir — G/<case> written by Go, T/<case> by TS, the same seeded
// script of appends and raw writes (torn lines, foreign lines, case-folded
// keys, duplicate keys, invalid UTF-8, out-of-range numbers, seq wrap) — and
// every answer is compared, both directions:
//
//   1. Go writes, TS reads: TS read() of G equals the oracle's Read of G (the
//      json.Marshal bytes of the lines), and every query (HandoffOf,
//      StepHandoffs, PendingOps, Executions, EndedWith, LastHandoff,
//      WritesUnfinished, WrapAttrs) equals the oracle's on the same lines;
//   2. TS writes, Go reads: TS append() answers the oracle's Append answer
//      line for line, the files G and T are byte-identical, and the oracle's
//      Read of T equals TS read() of T;
//   3. a line at the 8 MiB scanner bound: both read the lines before it and
//      fail with the same error, and an append after it fails alike.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { decode, go, marshal } from '@polyforge/pf-core/contract';
import { gotext } from '@polyforge/pf-core/config';
import {
  Line, LedgerReadError, MaxLineBytes, append, endedWith, executions, handoffOf, lastHandoff, path, pendingOps, read, stepHandoffs,
  writesUnfinished, Op,
} from '@polyforge/pf-engine/stepcall';
import { wrapAttrs } from '@polyforge/pf-engine/pendingwrites';
import { checkAny, normalizeDecoded } from '../../src/sessionjsonl/goio.ts';
import { Gen, INVALID, NUMBERS, STRINGS, b64, bytes, js, runGo, skipNoGo, unb64 } from './xvalkit.ts';

type Step = { append: Buffer } | { raw: Buffer };

const STEPS = ['build', 'review', 'close', '', '步骤'];
const INTS = ['0', '1', '2', '3', '1', '2', '9007199254740993', '-1'];
const RAWS = [
  '{"status":"done","body":"<b>x</b> & y"}',
  ' [ 1 , 2 ,3 ] ',
  '"str"',
  'null',
  '{ "a" : 1e21 , "b":"\\u2028" }',
  '{"k":"key:K1","n":[{"x":"key:K2"}]}',
  '0',
  'true',
  `{"bad":"${INVALID.ff}"}`,
  '{"z":1,"a":2}',
  '""',
];

function member(k: string, raw: string): string {
  return js(k) + ':' + raw;
}

function genHandoff(g: Gen): string {
  if (g.chance(0.1)) return 'null';
  const m = [member('status', js(g.pick(['done', 'fail', 'blocked', 'cancel', 'waive', 'rewind', '', 'done'])))];
  if (g.chance(0.4)) m.push(member('to', js(g.pick(STEPS))));
  if (g.chance(0.4)) m.push(member('per_owner', js(g.pick(['2026-11-11T10:00:00Z', 't1', '', g.pick(STRINGS)]))));
  if (g.chance(0.4)) m.push(member('reason', js(g.pick(STRINGS))));
  if (g.chance(0.4)) m.push(member('evidence', g.chance(0.2) ? 'null' : `[${[js(g.pick(STRINGS)), g.chance(0.2) ? 'null' : js('artifacts/x.json')].join(',')}]`));
  if (g.chance(0.4)) m.push(member('heads', g.chance(0.2) ? 'null' : `{${member('app', js('abc'))},${member(g.pick(STRINGS), g.chance(0.2) ? 'null' : js('def'))}}`));
  if (g.chance(0.3)) m.push(member('candidate', js(g.pick(STRINGS))));
  if (g.chance(0.3)) m.push(member('started_at', js('2026-12-04T09:00:00Z')));
  return `{${m.join(',')}}`;
}

function genOp(g: Gen, id: string): string {
  const m = [member('verb', js(g.pick(['file', 'attrs', 'wrap-attrs', 'attrs', 'get', ''])))];
  if (g.chance(0.9)) m.push(member('id', js(id)));
  for (const k of ['key', 'project', 'lane', 'goal', 'content', 'priority', 'target', 'per_owner', 'name']) {
    if (g.chance(0.35)) m.push(member(k, js(k === 'target' ? g.pick(['key:K1', 'key:K2', 'wi_a', g.pick(STRINGS)]) : k === 'key' ? g.pick(['K1', 'K2', g.pick(STRINGS)]) : g.pick(STRINGS))));
  }
  if (g.chance(0.3)) m.push(member('labels', g.chance(0.2) ? 'null' : `[${js(g.pick(STRINGS))},${js('a')}]`));
  if (g.chance(0.4)) {
    const vals = [js(g.pick(STRINGS)), g.pick(NUMBERS), 'true', 'null', `[${g.pick(NUMBERS)},${js('key:K1')}]`, `{"n":${g.pick(NUMBERS)}}`];
    m.push(member('if', g.chance(0.15) ? 'null' : `{${member('integration.state', g.pick(vals))},${member(g.pick(STRINGS), g.pick(vals))}}`));
  }
  if (g.chance(0.25)) m.push(member('owner_message', g.chance(0.2) ? 'null' : `{${member('words', js(g.pick(STRINGS)))},${member('by', js('u_owner'))},${member('at', js('t1'))}}`));
  if (g.chance(0.5)) m.push(member('value', g.pick(RAWS)));
  return `{${m.join(',')}}`;
}

/** One ledger line's JSON (markers for invalid bytes); an accepted hand-off is common. */
function genLine(g: Gen, i: number): string {
  const m: string[] = [];
  const handoffish = g.chance(0.35);
  m.push(member('kind', js(handoffish ? 'result' : g.chance(0.03) ? '' : g.pick(['call', 'result', 'exec']))));
  m.push(member('at', js(`2026-12-04T10:00:${String(i % 60).padStart(2, '0')}.${g.int(1e6)}Z`)));
  if (g.chance(0.12)) m.push(member('seq', g.pick(['5', '100', '9223372036854775806', '-4', '0'])));
  m.push(member('step', js(g.pick(STEPS))));
  if (g.chance(0.8)) m.push(member('round', g.pick(INTS)));
  if (g.chance(0.8)) m.push(member('spawn', g.pick(INTS)));
  if (handoffish || g.chance(0.6)) m.push(member('verb', js(handoffish ? 'handoff' : g.pick(['handoff', 'hub.batch', 'ask', 'recall', '']))));
  if (g.chance(0.3)) m.push(member('args', g.pick(RAWS)));
  if (g.chance(0.3)) m.push(member('call', g.pick(INTS)));
  if (handoffish || g.chance(0.6)) m.push(member('outcome', js(handoffish ? 'ok' : g.pick(['ok', 'refused', 'failed', 'done', 'dropped', '']))));
  if (g.chance(0.15)) m.push(member('code', js(g.pick(['DAEMON-409', 'CORE-400', '']))));
  if (g.chance(0.15)) m.push(member('error', js(g.pick(STRINGS))));
  if (handoffish || g.chance(0.15)) m.push(member('handoff', genHandoff(g)));
  if (g.chance(0.3)) {
    const n = g.int(4);
    const ops = Array.from({ length: n }, (_, k) => genOp(g, `${i}.${k + 1}`));
    m.push(member('pending', g.chance(0.1) ? 'null' : `[${ops.join(',')}]`));
  }
  if (g.chance(0.25)) m.push(member('op', js(g.chance(0.7) ? `${g.int(i + 1)}.${1 + g.int(3)}` : g.pick(STRINGS))));
  if (g.chance(0.2)) m.push(member('ref', js(g.pick(['proj#10', g.pick(STRINGS)]))));
  return `{${m.join(',')}}`;
}

/** Raw writes: what a crash, a foreign writer or an older shape leaves on the ledger. */
const RAW_LINES = [
  '{"seq":2,"kind":"res', // torn (a crash mid-append): no newline
  'not json\n',
  '[1,2]\n',
  '\n',
  '{"seq":0,"kind":"call","at":"x"}\n',
  '{"seq":5}\n',
  '{"SEQ":7,"KIND":"call","At":"t","Step":"build"}\n',
  '{"seq":3,"seq":9,"kind":"call","at":"dup"}\n',
  ' {"seq":11,"kind":"call","at":"nbsp"}　\r\n',
  '{"seq":"12","kind":"call"}\n',
  '{"seq":1.0,"kind":"call"}\n',
  '{"seq":13,"kind":"result","pending":[{"verb":"attrs","if":{"a":1e400}}]}\n',
  `{"seq":14,"kind":"call","at":"inv","step":"s${INVALID.ff}${INVALID.surrogate}"}\n`,
  `{"seq":15,"kind":"call","at":"raw","args":{"x":"${INVALID.ff}<&>"}}\n`,
  '{"seq":16,"kind":"result","handoff":null,"pending":null,"args":null}\n',
  '{"seq":17,"kind":"result","outcome":"ok","step":"close","round":2,"pending":[null,{"verb":"attrs","id":"17.2","labels":[null]}]}\n',
  '{"seq":18,"kind":"call","at":"u","unknown":1e999}\n',
  '{"seq":19,"kind":"call","at":"big","round":-5,"spawn":9007199254740993}\n',
  '{"seq":9223372036854775807,"kind":"call","at":"max"}\n',
  '{"seq":9223372036854775808,"kind":"call","at":"over"}\n',
  '{"seq":20,"kind":"result","verb":"handoff","outcome":"ok","step":"build","spawn":1,"handoff":{"status":"done","heads":{"a":null},"evidence":[null]}}\n',
  '{"seq":21,"kind":"exec","op":"17.2","outcome":"dropped","error":"x"}\n',
  '{"seq":22,"kind":"call"}\r\n',
  '   \t  \n',
  '{"seq":23,"kind":"result","verb":"handoff","outcome":"ok","step":"build","spawn":1,"handoff":{"status":"fail"}}\n',
  '"just a string"\n',
  'null\n',
  '{"seq":24,"kind":"call","owner_message":{"words":"x"}}\n',
  // a wrap attr made, a later one of the same name, and one not made
  '{"seq":25,"kind":"result","outcome":"ok","step":"close","round":2,"pending":[{"id":"w.1","verb":"wrap-attrs","name":"landing","value":{"state":"green"}},{"id":"w.2","verb":"attrs","target":"x","name":"n","value":1},{"id":"w.3","verb":"wrap-attrs","name":"landing","value":{"state":"red"}}]}\n' +
    '{"seq":26,"kind":"exec","op":"w.1","outcome":"done"}\n{"seq":27,"kind":"exec","op":"w.3","outcome":"failed"}\n{"kind":"exec","seq":28,"op":"w.2","outcome":"done"}\n',
];

function genScript(seed: number, n: number): Step[] {
  const g = new Gen(seed);
  const out: Step[] = [];
  for (let i = 1; i <= n; i++) {
    if (g.chance(0.22)) out.push({ raw: bytes(g.pick(RAW_LINES)) });
    else out.push({ append: bytes(genLine(g, i)) });
  }
  if (g.chance(0.5)) out.push({ raw: bytes('{"seq":99,"kind":"call","at":"torn-last') });
  return out;
}

/** json.Unmarshal(raw, &l) of an append input, as the Go tool does it (an invalid byte in a string is U+FFFD, a RawMessage keeps it). */
function lineInput(raw: Buffer): Line {
  const l = decode(Line, gotext.decodeGoString(raw));
  for (const op of l?.pending ?? []) checkAny(op?.if);
  return normalizeDecoded(l) as Line;
}

/** The oracle's json.Marshal of a []Line (nil when empty). */
function linesJSON(lines: readonly Line[]): Buffer {
  return gotext.encodeGoString(lines.length === 0 ? 'null' : marshal(go.slice(Line), lines));
}

async function runTS(dir: string, steps: readonly Step[]): Promise<{ line?: Buffer; err: string }[]> {
  const out: { line?: Buffer; err: string }[] = [];
  for (const s of steps) {
    if ('append' in s) {
      let l: Line;
      try {
        l = lineInput(s.append);
      } catch (e) {
        out.push({ err: 'decode: ' + (e as Error).message });
        continue;
      }
      try {
        const got = await append(dir, l);
        out.push({ line: gotext.encodeGoString(marshal(Line, got)), err: '' });
      } catch (e) {
        out.push({ line: gotext.encodeGoString(marshal(Line, { ...l, seq: l.seq ?? 0, at: l.at ?? '', kind: l.kind ?? '' })), err: (e as Error).message });
      }
      continue;
    }
    mkdirSync(join(dir, 'runtime-state'), { recursive: true });
    appendFileSync(path(dir), s.raw);
    out.push({ err: '' });
  }
  return out;
}

async function tsRead(dir: string): Promise<{ lines: Line[]; err: string }> {
  try {
    return { lines: await read(dir), err: '' };
  } catch (e) {
    return { lines: e instanceof LedgerReadError ? e.lines : [], err: (e as Error).message };
  }
}

const SEEDS = Array.from({ length: 40 }, (_, i) => 1000 + i);
const QUERIES: [string, string, string][] = [];
for (const step of ['build', 'review', 'close', '']) for (const n of ['0', '1', '2']) QUERIES.push([step, n, n === '0' ? '2' : n]);

function opsJSON(ops: readonly Op[]): Buffer {
  return gotext.encodeGoString(ops.length === 0 ? 'null' : marshal(go.slice(Op), ops));
}

test('ledger xval 1: Go writes, TS reads — read() and every query equal the oracle', { skip: skipNoGo, timeout: 600_000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'd3a-ledger-g-'));
  try {
    const scripts = SEEDS.map((seed) => ({ dir: join(root, `G${seed}`), steps: genScript(seed, 30) }));
    runGo(scripts.map((s) => ({ op: 'ledger_script', dir: s.dir, steps: s.steps.map((x) => ('append' in x ? { append: b64(x.append) } : { raw: b64(x.raw) })) })));
    const reads = runGo(scripts.map((s) => ({ op: 'ledger_read', dir: s.dir })));
    let compared = 0;
    const hits = { lines: 0, handoffOf: 0, pendingOps: 0, unfinished: 0, wrapAttrs: 0, rawArgs: 0 };
    for (const [i, s] of scripts.entries()) {
      const ts = await tsRead(s.dir);
      assert.equal(ts.err, reads[i]!.err, `${s.dir}: read error`);
      assert.equal(ts.lines.length, reads[i]!.n, `${s.dir}: line count`);
      assert.deepEqual(linesJSON(ts.lines), unb64(reads[i]!.lines), `${s.dir}: the lines read`);
      hits.lines += ts.lines.length;
      hits.rawArgs += ts.lines.filter((l) => l.args !== undefined).length;
      const qs = runGo(QUERIES.map(([step, spawn, round]) => ({ op: 'ledger_query', dir: s.dir, step, spawn, round })));
      for (const [k, [step, spawn, round]] of QUERIES.entries()) {
        const q = qs[k]!;
        const what = `${s.dir} ${step}/${spawn}/${round}`;
        const of = handoffOf(ts.lines, step, BigInt(spawn));
        assert.deepEqual(of ? gotext.encodeGoString(marshal(Line, of)) : null, q.handoff_of === null ? null : unb64(q.handoff_of), `${what}: handoffOf`);
        assert.deepEqual(linesJSON(stepHandoffs(ts.lines, step)), unb64(q.step_handoffs), `${what}: stepHandoffs`);
        assert.deepEqual(opsJSON(pendingOps(ts.lines, step, BigInt(round))), unb64(q.pending_ops), `${what}: pendingOps`);
        assert.deepEqual(gotext.encodeGoString(marshal(go.map(Line), executions(ts.lines))), unb64(q.executions), `${what}: executions`);
        assert.equal(endedWith(ts.lines, step, BigInt(spawn)), q.ended_with, `${what}: endedWith`);
        const last = lastHandoff(ts.lines, step);
        assert.deepEqual(last ? gotext.encodeGoString(marshal(Line, last)) : null, q.last_handoff === null ? null : unb64(q.last_handoff), `${what}: lastHandoff`);
        assert.equal(writesUnfinished(ts.lines, step, BigInt(round)), q.writes_unfinished, `${what}: writesUnfinished`);
        assert.deepEqual(gotext.encodeGoString(marshal(go.map(go.raw), wrapAttrs(ts.lines))), unb64(q.wrap_attrs), `${what}: wrapAttrs`);
        compared++;
        if (of) hits.handoffOf++;
        if (q.pending_ops !== b64('null')) hits.pendingOps++;
        if (q.writes_unfinished) hits.unfinished++;
        if (q.wrap_attrs !== b64('{}')) hits.wrapAttrs++;
      }
    }
    assert.ok(compared >= SEEDS.length * QUERIES.length);
    t.diagnostic(`compared ${compared} queries; hits ${JSON.stringify(hits)}`);
    for (const [k, v] of Object.entries(hits)) assert.ok(v > 0, `the fixtures never exercise ${k}`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('ledger xval 2: TS writes, Go reads — append answers, file bytes and reads equal the oracle', { skip: skipNoGo, timeout: 600_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'd3a-ledger-t-'));
  try {
    const scripts = SEEDS.map((seed) => ({ g: join(root, `G${seed}`), t: join(root, `T${seed}`), steps: genScript(seed + 7_000, 30) }));
    const goAns = runGo(scripts.map((s) => ({ op: 'ledger_script', dir: s.g, steps: s.steps.map((x) => ('append' in x ? { append: b64(x.append) } : { raw: b64(x.raw) })) })));
    for (const [i, s] of scripts.entries()) {
      const tsAns = await runTS(s.t, s.steps);
      for (const [k, a] of goAns[i]!.steps.entries()) {
        const t = tsAns[k]!;
        if (a.err.startsWith('decode: ')) {
          assert.ok(t.err.startsWith('decode: '), `${s.t} step ${k}: Go refused the input (${a.err}), TS took it`);
          continue;
        }
        assert.equal(t.err, a.err, `${s.t} step ${k}: append error`);
        if (a.line !== undefined && a.err === '') assert.deepEqual(t.line, unb64(a.line), `${s.t} step ${k}: the line appended`);
      }
      assert.deepEqual(readFileSync(path(s.t)), readFileSync(path(s.g)), `${s.t}: the ledger bytes`);
    }
    const reads = runGo(scripts.map((s) => ({ op: 'ledger_read', dir: s.t })));
    for (const [i, s] of scripts.entries()) {
      const ts = await tsRead(s.t);
      assert.equal(ts.err, reads[i]!.err);
      assert.deepEqual(linesJSON(ts.lines), unb64(reads[i]!.lines), `${s.t}: Go's read of the TS-written ledger`);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('ledger xval 3: a line at the 8 MiB scanner bound', { skip: skipNoGo, timeout: 600_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'd3a-ledger-long-'));
  try {
    const head = '{"seq":1,"kind":"call","at":"t","error":"';
    const fill = (len: number) => head + 'x'.repeat(len - head.length - 2) + '"}';
    const cases: [string, string[]][] = [
      ['under', [fill(MaxLineBytes - 1) + '\n', '{"seq":2,"kind":"call","at":"u"}\n']],
      ['at', ['{"seq":1,"kind":"call","at":"a"}\n', fill(MaxLineBytes) + '\n', '{"seq":3,"kind":"call","at":"c"}\n']],
      ['cr', ['{"seq":1,"kind":"call","at":"a"}\n', fill(MaxLineBytes - 1) + '\r\n']],
      ['tornlast-under', ['{"seq":1,"kind":"call","at":"a"}\n', fill(MaxLineBytes - 1)]],
      ['tornlast-at', ['{"seq":1,"kind":"call","at":"a"}\n', fill(MaxLineBytes)]],
    ];
    const after = Buffer.from('{"kind":"call","at":"after"}');
    for (const [name, rows] of cases) {
      const g = join(root, 'G' + name);
      const t = join(root, 'T' + name);
      runGo([{ op: 'ledger_script', dir: g, steps: rows.map((r) => ({ raw: b64(r) })) }]);
      await runTS(t, rows.map((r) => ({ raw: Buffer.from(r) })));
      const [gr, tr] = runGo([
        { op: 'ledger_read', dir: g },
        { op: 'ledger_read', dir: t },
      ]);
      for (const [dir, ans] of [[g, gr!], [t, tr!]] as const) {
        const ts = await tsRead(dir);
        assert.equal(ts.err, ans.err, `${name}: the read error`);
        // equals, not deepEqual: a diff of two 8 MiB buffers would swamp the runner
        assert.ok(linesJSON(ts.lines).equals(unb64(ans.lines)), `${name}: the lines before the bound`);
      }
      const [ga] = runGo([{ op: 'ledger_script', dir: g, steps: [{ append: b64(after) }] }]);
      const [ta] = await runTS(t, [{ append: after }]);
      assert.equal(ta!.err, ga!.steps[0].err, `${name}: an append after it`);
      if (ga!.steps[0].err === '') assert.ok(readFileSync(path(t)).equals(readFileSync(path(g))), `${name}: bytes after the append`);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
