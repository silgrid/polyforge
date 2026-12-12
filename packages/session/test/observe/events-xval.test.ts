// The events log against Go's (polyforge#286 dev.29 D3d, gate G4). events/ is a frozen on-disk format
// (plan-arch §5.1): seeded entries over every oracle kind (conformance/go/oracle/observe), driver kinds, the
// station scope and work-item ids url.PathEscape changes, with bodies of every JSON shape (HTML characters, astral
// runes, numbers Go writes in exponent form, nested maps whose keys Go sorts), are
//
//   - written by internal/polyforge/observe (through conformance/go/d3dxval) and read by the TS port;
//   - appended by the TS port and read by Go — and the files the two write are byte-identical but for `at`;
//   - written by both in turn over one directory (each side continues the other's seq after a reopen);
//   - read by both from hand-made files (torn, foreign, zero-seq, case-folded, CRLF and very long lines).
//
// Every read answer is compared as json.Marshal bytes of the []protocol.EventEntry. Go's answers are frozen in
// conformance/tables/d3d-events-vectors.json (recorded before the Go pf was deleted; frozengo.ts).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { go, marshal, protocol } from '../../../contract/index.ts';
import * as observe from '../../src/observe/index.ts';
import { newEventLog, eventsFileName } from '../../src/observe/events.ts';
import { PfError } from '@polyforge/kernel';
import { OversizeRefusal } from '../../../pf-engine/src/gitops/index.ts';
import { FakeClock, newTickDrivenMonitor, writeExec } from './fake.ts';
import { Gen, runGo } from './xvalkit.ts';

const TIMEOUT = { timeout: 120_000 };

const WIS = ['wi_a', '', 'proj#12', 'a/b c', '中文-1', 'x%y?z', 'wi_b'];
const DRIVER_KINDS = ['step_started', 'needs_input', 'answered', 'step_failed', 'step_dead', 'terminal', '<k&>'];
const BODIES: (string | null)[] = [
  null,
  'null',
  '{"spawn_n":1}',
  '{"reason":"agent_death","detail":"agent process exited","spawn_n":3}',
  '{"version":7,"local_commit":"abc","pushed":true,"commit_ms":12,"push_ms":340}',
  '{"error":"x <y> & z","note":"push retries reached their longest delay"}',
  '{"z":1,"a":{"c":[1,2.5,null,true],"b":"中文"},"M":"upper first"}',
  '"just a string"',
  '[1,"two",{"3":4}]',
  '42',
  '1e21',
  '123456789012345678901234',
  '0.000001',
  '1e-7',
  '-0',
  'true',
  '{}',
  '[]',
  '{"text":"<line>\\n\\t\\u2028\\u2029\\u007f\\u0001"}',
  '{"emoji":"😀𝄞","quote":"\\"q\\"\\\\"}',
  '{"big":4611686018427387905,"neg":-1.5e-7,"f":3.14159}',
  '{"oversize":[{"path":"artifacts/ci/trace.zip","blob":"3333","size":30347165,"commit":"4444"}],"range":"1..2"}',
];

interface Ent {
  wi: string;
  kind: string;
  body?: string;
}

function seeded(seed: number, n: number, kinds: readonly string[]): Ent[] {
  const g = new Gen(seed);
  const out: Ent[] = [];
  for (let i = 0; i < n; i++) {
    const body = g.pick(BODIES);
    const e: Ent = { wi: g.pick(WIS), kind: i < kinds.length ? kinds[i]! : g.pick(kinds) };
    if (body !== null) e.body = body;
    out.push(e);
  }
  return out;
}

/** The TS writer's clock: pinned, so the files Go reads back are the same bytes every run (the frozen answers). */
const tsNow = () => new Date(Date.UTC(2026, 11, 4, 12, 0, 0, 120));

async function tsAppend(dir: string, entries: readonly Ent[]): Promise<void> {
  const l = await newEventLog(dir, tsNow);
  for (const e of entries) await l.append(e.wi, e.kind, e.body === undefined ? undefined : JSON.parse(e.body));
  l.close();
}

const entriesType = go.slice(protocol.EventEntry);

/** The TS read answer: the json.Marshal bytes Go answers ("null" for Go's nil = TS []), and the last seq. */
async function tsRead(dir: string, wi: string, after: number): Promise<{ entries: string; lastSeq: string }> {
  const l = await newEventLog(dir);
  const es = await l.sinceAfter(wi, after);
  const lastSeq = String(await l.lastSeq(wi));
  l.close();
  return { entries: es.length === 0 ? '[]' : marshal(entriesType, es), lastSeq };
}

function goEntries(a: Record<string, any>): string {
  return a.entries === 'null' ? '[]' : a.entries;
}

/** Every (wi, cursor) pair worth reading: 0, the middle, the last and past the last. */
function cursors(): number[] {
  return [0, 1, 3, 7, 1000];
}

async function compareReads(dir: string, what: string): Promise<void> {
  const ops: Record<string, unknown>[] = [];
  const keys: [string, number][] = [];
  for (const wi of [...WIS, 'wi_never']) {
    for (const after of cursors()) {
      ops.push({ op: 'read', dir, wi, after: String(after) });
      keys.push([wi, after]);
    }
  }
  const answers = runGo(ops);
  for (let i = 0; i < keys.length; i++) {
    const [wi, after] = keys[i]!;
    const ts = await tsRead(dir, wi, after);
    assert.equal(ts.entries, goEntries(answers[i]!), `${what}: sinceAfter(${JSON.stringify(wi)}, ${after})`);
    assert.equal(ts.lastSeq, answers[i]!.last_seq, `${what}: lastSeq(${JSON.stringify(wi)})`);
  }
}

/** The directory's files with each line's `at` blanked (the one field the two writers stamp differently). */
function filesSansAt(dir: string): Map<string, string> {
  const out = new Map<string, string>();
  const ev = join(dir, observe.EventsDir);
  for (const name of readdirSync(ev).sort()) {
    const text = readFileSync(join(ev, name), 'utf8');
    out.set(name, text.replace(/^\{"at":"[^"]*"/gm, '{"at":""'));
  }
  return out;
}

function tmp(t: { after: (fn: () => void) => void }): string {
  const d = mkdtempSync(join(tmpdir(), 'd3d-events-xval-'));
  t.after(() => rmSync(d, { recursive: true, force: true }));
  return d;
}

test('the kind vocabulary is the oracle\'s, less the cut kinds (TS-SPLIT §9.1 E-3; the reload pair, dev.30 D5)', TIMEOUT, () => {
  const [a] = runGo([{ op: 'kinds' }]);
  const oracle = new Set<string>(a!.kinds);
  const ts = new Set(
    Object.entries(observe)
      .filter(([k]) => /^Ev[A-Z]/.test(k))
      .map(([, v]) => v as string),
  );
  assert.equal(ts.size, 18);
  for (const k of ts) assert.ok(oracle.has(k), `TS kind ${k} is not in the oracle`);
  assert.deepEqual([...oracle].filter((k) => !ts.has(k)).sort(), ['config_reload', 'config_reload_failed', 'model_unhealthy', 'retired_env_ignored']);
});

test('Go writes events/, TS reads it: every entry, cursor and last seq agree', TIMEOUT, async (t) => {
  const [k] = runGo([{ op: 'kinds' }]);
  const kinds = [...(k!.kinds as string[]), ...DRIVER_KINDS];
  const dir = tmp(t);
  const entries = seeded(0xd3d1, 160, kinds);
  const [w] = runGo([{ op: 'append', dir, entries }]);
  assert.ok((w!.errors as string[]).every((e) => e === ''), 'Go appends');
  await compareReads(dir, 'Go-written');
  // the TS reader re-marshals each line Go wrote to the very bytes Go wrote
  const l = await newEventLog(dir);
  for (const wi of WIS) {
    const file = join(dir, observe.EventsDir, eventsFileName(wi));
    const lines = readFileSync(file, 'utf8').split('\n').filter(Boolean);
    const es = await l.sinceAfter(wi, 0);
    assert.deepEqual(es.map((e) => marshal(protocol.EventEntry, e)), lines, `re-marshal of ${JSON.stringify(wi)}`);
  }
  l.close();
});

test('TS appends, Go reads: the files are byte-identical to Go\'s but for `at`', TIMEOUT, async (t) => {
  const [k] = runGo([{ op: 'kinds' }]);
  const kinds = [...(k!.kinds as string[]), ...DRIVER_KINDS];
  const goDir = tmp(t);
  const tsDir = tmp(t);
  const entries = seeded(0xd3d2, 160, kinds);
  runGo([{ op: 'append', dir: goDir, entries }]);
  await tsAppend(tsDir, entries);
  assert.deepEqual(filesSansAt(tsDir), filesSansAt(goDir));
  await compareReads(tsDir, 'TS-written');
  // `at` is RFC 3339 UTC with fractional seconds trimmed, as time.RFC3339Nano writes it
  for (const name of readdirSync(join(tsDir, observe.EventsDir))) {
    for (const line of readFileSync(join(tsDir, observe.EventsDir, name), 'utf8').split('\n').filter(Boolean)) {
      assert.match(line, /^\{"at":"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d*[1-9])?Z","kind":/);
    }
  }
});

test('Go and TS append in turn over one directory: each continues the other\'s seq', TIMEOUT, async (t) => {
  const dir = tmp(t);
  const kinds = ['job_started', 'published', 'step_started'];
  const a = seeded(0xd3d3, 40, kinds);
  const b = seeded(0xd3d4, 40, kinds);
  const c = seeded(0xd3d5, 40, kinds);
  runGo([{ op: 'append', dir, entries: a }]);
  await tsAppend(dir, b);
  runGo([{ op: 'append', dir, entries: c }]);
  await compareReads(dir, 'interleaved');
  // per work item the seq runs 1..n without a gap or a repeat
  const l = await newEventLog(dir);
  for (const wi of WIS) {
    const seqs = (await l.sinceAfter(wi, 0)).map((e) => e.seq);
    assert.deepEqual(seqs, seqs.map((_, i) => i + 1), `seq of ${JSON.stringify(wi)}`);
  }
  l.close();
});

test('hand-made files: torn, foreign and odd lines are read the same by both', TIMEOUT, async (t) => {
  const dir = tmp(t);
  const ev = join(dir, observe.EventsDir);
  mkdirSync(ev, { recursive: true });
  const long = 'x'.repeat(3 << 20);
  const lines = [
    '{"at":"2026-01-02T03:04:05Z","kind":"a","work_item":"wi_a","seq":1}',
    '{"at":"2026-01-02T03:04:05Z","kind":"b","work_item":"wi_a","body":{"z":1, "a" : [ 1 , 2 ]},"seq":2}\r',
    '',
    '{"at":"t","kind":"zero","work_item":"wi_a","seq":0}',
    '{"at":"t","kind":"neg","work_item":"wi_a","seq":-4}',
    '{"at":"t","kind":"str","work_item":"wi_a","seq":"5"}',
    '{"at":"t","kind":"float","work_item":"wi_a","seq":5.5}',
    '{"at":"t","kind":"foreign","work_item":"wi_other","seq":9}',
    '{"AT":"t","KIND":"folded","Work_Item":"wi_a","SEQ":3,"Body":"<&>"}',
    'not json at all',
    '[1,2,3]',
    `{"at":"t","kind":"long","work_item":"wi_a","body":{"text":"${long}"},"seq":4}`,
    '{"at":"t","kind":"dup","work_item":"wi_a","seq":1,"seq":6}',
    '{"at":"t","kind":"trailing","work_item":"wi_a","seq":7} junk',
    '{"at":5,"kind":"badat","work_item":"wi_a","seq":8}',
    '{"at":"t","kind":"nullbody","work_item":"wi_a","body":null,"seq":10}',
    '{"at":"t","kind":"unknown-field","work_item":"wi_a","extra":{"x":1},"seq":11}',
    '{"at":"t","kind":"torn","work_item":"wi_a","se',
  ];
  writeFileSync(join(ev, eventsFileName('wi_a')), lines.join('\n'));
  writeFileSync(join(ev, eventsFileName('')), '{"at":"t","kind":"machine","seq":3}\n{"at":"t","kind":"machine2","work_item":"","seq":4}\n');
  const ops: Record<string, unknown>[] = [];
  const keys: [string, number][] = [];
  for (const wi of ['wi_a', '', 'wi_other']) {
    for (const after of [0, 1, 2, 5, 10, 11]) {
      ops.push({ op: 'read', dir, wi, after: String(after) });
      keys.push([wi, after]);
    }
  }
  const answers = runGo(ops);
  for (let i = 0; i < keys.length; i++) {
    const [wi, after] = keys[i]!;
    const ts = await tsRead(dir, wi, after);
    assert.equal(ts.entries, goEntries(answers[i]!), `sinceAfter(${JSON.stringify(wi)}, ${after})`);
    assert.equal(ts.lastSeq, answers[i]!.last_seq, `lastSeq(${JSON.stringify(wi)})`);
  }
});

// The monitor's push_failed body for a size refusal is Go's byte for byte: the map's keys sorted, the refused
// blobs in RefusedBlob's struct field order (Go encodes the typed slice), the refusal's error text.
test('the push_failed body of a size refusal is Go\'s bytes', TIMEOUT, async (t) => {
  const cases = [
    {
      limit: 16777216,
      range: '1111111111111111111111111111111111111111..2222222222222222222222222222222222222222',
      blobs: [
        { path: 'artifacts/ci/trace.zip', blob: '3333333333333333333333333333333333333333', size: 30347165, commit: '4444444444444444444444444444444444444444' },
        { path: '', blob: '5555555555555555555555555555555555555555', size: 17000000 },
      ],
      detail: 'remote: aihub: blob exceeds the 16777216-byte limit <&>',
      version: 3,
    },
    { limit: 1, range: 'abc', blobs: [{ path: 'a b/c<d>.bin', blob: 'ff', size: 2, commit: 'ee' }], detail: '', version: 1 },
  ];
  const answers = runGo(cases.map((c) => ({ op: 'pushfailed', ...c })));
  for (let i = 0; i < cases.length; i++) {
    const c = cases[i]!;
    const clk = new FakeClock(Date.UTC(2026, 11, 4));
    const refusal = new OversizeRefusal(c.limit, c.range, c.blobs, new PfError('GIT-500', c.detail));
    const { m } = await newTickDrivenMonitor(t, clk, 1000, (cfg) => {
      cfg.push = (async () => ({ sha: '', pushed: false, timings: { commitMs: 0, pushMs: 0 }, err: refusal })) as typeof cfg.push;
    });
    writeExec(m, c.version, 'code');
    await m.drainFacts();
    await m.onPushResult(await m.pushTask!);
    const e = (await m.log.sinceAfter('wi_test', 0)).find((x) => x.kind === observe.EvPushFailed);
    assert.ok(e, 'a push_failed event');
    assert.equal((e!.body as { text: string }).text, answers[i]!.body, `case ${i}`);
  }
});
