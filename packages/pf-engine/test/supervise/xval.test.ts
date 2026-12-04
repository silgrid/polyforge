// Go↔TS cross-implementation test of supervise (polyforge#286 dev.29 D3c). The Go half is
// conformance/go/d3cxval (the Go pf's exported supervise API), built once per run with GOWORK=off. Both sides
// run the same scripts — a tracker's thresholds and a sequence of Sink signals, clock steps, observation
// ticks, wait-call takes, snapshots and judgements — and every answer must be identical: each Snapshot field,
// each verdict's cause and evidence text (Go's Duration formatting, %q, the 240-byte cut), each wait call.
// The scripts are a fixed edge-case set plus seeded random ones over adversarial tool names and arguments.

import { before, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gotext } from '@polyforge/pf-core/config';
import { Link, type OutputKind, type Snapshot, type StepDead, clockStart, judge, judgeTask, stalestTool } from '../../src/supervise/index.ts';

const repoRoot = fileURLToPath(new URL('../../../../', import.meta.url));
const goBin = spawnSync('go', ['version'], { encoding: 'utf8' }).status === 0;
let tool = '';
let dir = '';

before(() => {
  if (!goBin) return;
  dir = mkdtempSync(join(tmpdir(), 'd3c-xval-'));
  tool = join(dir, 'd3cxval');
  const r = spawnSync('go', ['build', '-o', tool, './conformance/go/d3cxval'], {
    cwd: repoRoot,
    env: { ...process.env, GOWORK: 'off' },
    encoding: 'utf8',
  });
  assert.equal(r.status, 0, `go build d3cxval: ${r.stderr}`);
});

process.on('exit', () => {
  if (dir !== '') rmSync(dir, { recursive: true, force: true });
});

interface Op {
  op: string;
  ms?: number;
  id?: string;
  name?: string;
  args?: string;
  kind?: string;
  ok?: boolean;
  text?: string;
  code?: number;
  window?: number;
  cutoff_back_ms?: number | null;
  grace_ms?: number;
}

interface Scenario {
  start_ms: number;
  spawn: number;
  begin: boolean;
  zero_started_at: boolean;
  thresholds: Record<string, number>;
  ops: Op[];
}

const q = gotext.goQuote;
/** Go's answer writes the zero time as JSON null; here it is undefined. */
const inst = (d: Date | undefined): number | null => (d === undefined ? null : d.getTime());

function verdict(v: StepDead | null): unknown {
  if (v === null) return null;
  return { cause: v.cause, evidence: q(v.evidence), turn_error: q(v.turnError ?? ''), step: q(v.step), spawn_n: v.spawnN };
}

function snapshot(s: Snapshot): unknown {
  const st = stalestTool(s);
  return {
    spawn_n: s.spawnN, step: q(s.step), started_at: inst(s.startedAt), begun: s.begun,
    work: s.workSignals, noise: s.noiseCount, last_work: inst(s.lastWork), last_noise: inst(s.lastNoise),
    waiting: s.waiting, waiting_since: inst(s.waitingSince), last_output: inst(s.lastOutput),
    latencies_ms: s.modelCallLatenciesMs,
    tools: s.tools.map((r) => ({ id: q(r.id), name: q(r.name), args: q(r.args), summary: q(r.summary), since: inst(r.since), last_active: inst(r.lastActive), clock_start: inst(clockStart(r)) })),
    stalest: st === null ? null : q(st.id),
    turn_ended: s.turnEnded, turn_ended_at: inst(s.turnEndedAt), turn_error: s.turnError,
    turn_err_text: q(s.turnErrText), turn_err_at: inst(s.turnErrAt),
    tool_calls: s.toolCalls, recent_files: s.recentFiles.map(q), wait_calls: s.waitCalls, wait_seconds: s.waitSeconds,
    last_error: q(s.lastError),
    exit: s.exit === null ? null : { code: s.exit.code, signal: q(s.exit.signal ?? ''), last_error: q(s.exit.lastError ?? '') },
    context_windows: Object.fromEntries([...(s.contextWindows ?? new Map<string, number>())].map(([k, v]) => [q(k), v])),
  };
}

/** The TS run of one script: the same answers d3cxval prints. */
function runTS(sc: Scenario): unknown[] {
  let now = new Date(sc.start_ms);
  const l = new Link('xval');
  l.now = () => now;
  const tr = l.tracker(sc.spawn);
  if (sc.begin) {
    const t = sc.thresholds;
    tr.begin({
      kind: 'step_started', step: 's', spawnN: sc.spawn, harness: '', startedAt: sc.zero_started_at ? undefined : now,
      thresholds: {
        silenceMs: t.silence_ms, toolMs: t.tool_ms, stepTimeoutMs: t.step_timeout_ms, priorRuntimeMs: t.prior_runtime_ms,
        slowModelMedianLatencyMs: t.slow_median_ms, slowModelP90LatencyMs: t.slow_p90_ms, stepTimeoutFloorMs: t.step_timeout_floor_ms,
      },
    });
  }
  const out: unknown[] = [];
  for (const o of sc.ops) {
    switch (o.op) {
      case 'advance': now = new Date(now.getTime() + o.ms!); break;
      case 'alive': tr.alive(); break;
      case 'noise': tr.noise(); break;
      case 'waiting': tr.waitingModel(); break;
      case 'output': tr.modelOutput(o.kind as OutputKind); break;
      case 'tool_start': tr.toolStart(o.id!, o.name!, o.args!); break;
      case 'tool_end': tr.toolEnd(o.id!, o.name!); break;
      case 'tool_active': tr.toolActive(o.id!); break;
      case 'turn_end': tr.turnEnded(o.ok!, o.text!); break;
      case 'error': tr.errorSeen(o.text!); break;
      case 'exit': tr.processExit({ code: o.code!, lastError: o.text! }); break;
      case 'context_window': tr.contextWindow(o.name!, o.window!); break;
      case 'observe':
        tr.observeTick(o.cutoff_back_ms === null ? undefined : new Date(now.getTime() - o.cutoff_back_ms!), o.ms!);
        break;
      case 'finish_waits': tr.finishOpenWaitCalls(); break;
      case 'take_waits':
        out.push(tr.takeWaitCalls().map((w) => ({ form: w.form, seconds: w.seconds, argv: q(w.argv), id: q(w.toolCallId), at: inst(w.at), calls: w.waitCalls, secs: w.waitSeconds })));
        break;
      case 'snapshot': out.push(snapshot(tr.snapshot(now))); break;
      case 'judge': {
        const at = new Date(now.getTime() + o.ms!);
        out.push(verdict(judge(tr.snapshot(at), at, o.grace_ms!)));
        break;
      }
      case 'judge_task': {
        const at = new Date(now.getTime() + o.ms!);
        out.push(verdict(judgeTask(tr.snapshot(at), at)));
        break;
      }
      default: throw new Error(`unknown op ${o.op}`);
    }
  }
  return out;
}

function runGo(scs: Scenario[]): unknown[][] {
  const r = spawnSync(tool, [], { input: JSON.stringify(scs), encoding: 'utf8', maxBuffer: 1 << 28 });
  assert.equal(r.status, 0, `d3cxval: ${r.stderr}`);
  return JSON.parse(r.stdout) as unknown[][];
}

// --- the scripts -------------------------------------------------------------------------------------------

const SEC = 1000;
const MIN = 60 * SEC;
const HOUR = 60 * MIN;

/** mulberry32: a seeded PRNG, so a failing script is reproducible from its seed. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const names = ['bash', 'Bash', 'BASH', 'baſh', 'Agent', 'Task', 'subagent', 'edit', 'Edit', 'EDİT', 'MultiEdit', 'apply_patch', 'read', 'grep', 'custom', ''];
const cmd = (c: string): string => JSON.stringify({ command: c });
const argPool = [
  cmd('sleep 60'), cmd('sleep 2'), cmd('sleep 3'), cmd('sleep 3.5'), cmd('  sleep 1m 30s\n make'), cmd('sleep 0.5h'),
  cmd('sleep 30 2>/dev/null'), cmd('sleep 30>/dev/null'), cmd('sleep 99999999999999999999'), cmd('sleep 10  20'),
  cmd(' sleep 10'), cmd('﻿sleep 10'), cmd('sleep 1.2.3'), cmd('sleep 1.'), cmd('sleep .5m'), cmd('sleep $N'),
  cmd('make & wait'), cmd('(while :; do :; done) & wait'), cmd('make 2>&1 wait'), cmd('echo "x; wait"'), cmd('for p in $pids; do wait $p; done'),
  cmd('go test ./...'), cmd('until ready; do sleep 2; done'), JSON.stringify({ cmd: 'wait' }), JSON.stringify({ argv: ['sleep', '45'] }),
  JSON.stringify({ argv: [1, 'x'] }), JSON.stringify({ argv: [] }), JSON.stringify({ path: 'a.go', old: 'x' }), JSON.stringify({ file_path: 'b.go' }),
  JSON.stringify({ filePath: ' c.go ' }), JSON.stringify({ file: 'd.go' }), JSON.stringify({ path: '  ', pattern: 'TODO' }),
  JSON.stringify({ query: 'q', url: 'u' }), JSON.stringify({ glob: '*.go' }), JSON.stringify({ description: 'unit u1' }),
  JSON.stringify({ constructor: 'x', path: 'p.go' }), 'not json', '', 'null', '[1,2]', '{"path":"x.go","path":"y.go"}',
  // the 240-byte evidence cut inside a 2-, 3- and 4-byte character, and a long ASCII command
  cmd('x' + 'é'.repeat(140)), cmd('xy' + '中'.repeat(90)), cmd('x' + '😀'.repeat(70)), cmd('sleep 9 # ' + 'é'.repeat(300)),
  cmd('sleep 600 && ' + 'z'.repeat(300)),
];
const ids = ['a', 'b', 'c', ''];
const texts = ['', 'boom', '429 rate limit', 'é'.repeat(5)];

function pick<T>(r: () => number, xs: readonly T[]): T {
  return xs[Math.floor(r() * xs.length)]!;
}

function duration(r: () => number): number {
  switch (Math.floor(r() * 5)) {
    case 0: return Math.floor(r() * 1000);
    case 1: return Math.floor(r() * 60) * SEC + (r() < 0.5 ? 500 : 0);
    case 2: return Math.floor(r() * 40) * MIN + Math.floor(r() * 60) * SEC;
    case 3: return Math.floor(r() * 3) * HOUR + Math.floor(r() * 60) * MIN;
    default: return pick(r, [0, MIN, 10 * MIN, 30 * MIN, 45 * MIN, 90 * MIN]);
  }
}

function randomScenario(seed: number): Scenario {
  const r = rng(seed);
  const bound = (): number => pick(r, [0, 0, MIN, 10 * MIN, 30 * MIN, 90 * MIN, 45 * MIN + 500]);
  const sc: Scenario = {
    start_ms: 1_700_000_000_000 + Math.floor(r() * 1e9),
    spawn: 1 + Math.floor(r() * 3),
    begin: r() < 0.9,
    zero_started_at: r() < 0.1,
    thresholds: {
      silence_ms: bound(), tool_ms: bound(), step_timeout_ms: bound(), prior_runtime_ms: pick(r, [0, 0, 30 * MIN, 77 * MIN + 22 * SEC]),
      slow_median_ms: pick(r, [0, 0, 30 * SEC]), slow_p90_ms: pick(r, [0, 0, 90 * SEC]), step_timeout_floor_ms: 0,
    },
    ops: [],
  };
  const n = 10 + Math.floor(r() * 50);
  for (let i = 0; i < n; i++) {
    const k = Math.floor(r() * 20);
    switch (k) {
      case 0: case 1: case 2: sc.ops.push({ op: 'advance', ms: duration(r) }); break;
      case 3: sc.ops.push({ op: 'alive' }); break;
      case 4: sc.ops.push({ op: 'noise' }); break;
      case 5: sc.ops.push({ op: 'waiting' }); break;
      case 6: sc.ops.push({ op: 'output', kind: pick(r, ['thinking', 'text', 'toolcall']) }); break;
      case 7: case 8:
        // tools start at distinct instants: Go orders equal starts by map iteration (unspecified), TS by start order
        sc.ops.push({ op: 'advance', ms: 1 }, { op: 'tool_start', id: pick(r, ids), name: pick(r, names), args: pick(r, argPool) });
        break;
      case 9: sc.ops.push({ op: 'tool_end', id: pick(r, ids), name: pick(r, names) }); break;
      case 10: sc.ops.push({ op: 'tool_active', id: pick(r, ids) }); break;
      case 11: sc.ops.push({ op: 'turn_end', ok: r() < 0.5, text: pick(r, texts) }); break;
      case 12: sc.ops.push({ op: 'error', text: pick(r, texts) }); break;
      case 13: sc.ops.push({ op: 'context_window', name: pick(r, ['m', 'n', '']), window: pick(r, [0, -1, 200000, 1000000]) }); break;
      case 14: sc.ops.push({ op: 'observe', cutoff_back_ms: r() < 0.2 ? null : duration(r), ms: pick(r, [0, duration(r)]) }); break;
      case 15: sc.ops.push({ op: 'finish_waits' }); break;
      case 16: sc.ops.push({ op: 'take_waits' }); break;
      case 17: sc.ops.push({ op: 'snapshot' }); break;
      case 18: sc.ops.push({ op: r() < 0.8 ? 'judge' : 'judge_task', ms: pick(r, [0, duration(r), 2 * HOUR]), grace_ms: pick(r, [0, MIN, 30 * SEC]) }); break;
      default: if (r() < 0.2) sc.ops.push({ op: 'exit', code: 1, text: pick(r, texts) }); break;
    }
  }
  sc.ops.push({ op: 'snapshot' }, { op: 'finish_waits' }, { op: 'take_waits' });
  for (const ahead of [0, MIN, 10 * MIN, 31 * MIN, 91 * MIN, 3 * HOUR]) sc.ops.push({ op: 'judge', ms: ahead, grace_ms: MIN }, { op: 'judge_task', ms: ahead });
  return sc;
}

/** Fixed scripts at the edges: every rule's evidence text, rounding halves, rule 4's slow-model split. */
function edgeScenarios(): Scenario[] {
  const base = (thresholds: Record<string, number>, ops: Op[]): Scenario => ({ start_ms: 1_000_000, spawn: 1, begin: true, zero_started_at: false, thresholds, ops });
  const judges = (...ahead: number[]): Op[] => ahead.flatMap((ms) => [{ op: 'judge', ms, grace_ms: MIN }, { op: 'judge_task', ms }]);
  const slow: Op[] = [];
  for (let i = 0; i < 6; i++) slow.push({ op: 'waiting' }, { op: 'advance', ms: 14 * MIN + 499 }, { op: 'tool_start', id: 'c' + i, name: 'bash', args: '' }, { op: 'tool_end', id: 'c' + i, name: 'bash' });
  return [
    base({ silence_ms: 10 * MIN }, [{ op: 'noise' }, ...judges(10 * MIN - 1, 10 * MIN, 10 * MIN + 500, 10 * MIN + 1500)]),
    base({ silence_ms: 10 * MIN, tool_ms: 30 * MIN }, [{ op: 'waiting' }, { op: 'turn_end', ok: false, text: 'auth "failed"' }, ...judges(59_999, 60_000, 90_500)]),
    base({ silence_ms: 10 * MIN }, [{ op: 'waiting' }, { op: 'turn_end', ok: true, text: '' }, ...judges(60_499, 60_500)]),
    base({ silence_ms: 10 * MIN, tool_ms: 30 * MIN }, [{ op: 'tool_start', id: 'x', name: 'Ba\u0007sh"', args: cmd('x' + 'é'.repeat(140)) }, ...judges(30 * MIN, 31 * MIN + 499)]),
    base({ tool_ms: 30 * MIN }, [{ op: 'tool_start', id: 'a', name: 'Agent', args: '{}' }, { op: 'advance', ms: 20 * MIN }, { op: 'tool_active', id: 'a' }, ...judges(30 * MIN, 45 * MIN)]),
    base({ step_timeout_ms: 90 * MIN, silence_ms: 10 * HOUR, tool_ms: HOUR }, [...slow, { op: 'advance', ms: 7 * MIN }, { op: 'snapshot' }, ...judges(0, 1)]),
    base({ step_timeout_ms: 90 * MIN, prior_runtime_ms: 77 * MIN + 22 * SEC }, [{ op: 'alive' }, ...judges(12 * MIN + 37_500, 12 * MIN + 38 * SEC)]),
    base({ silence_ms: 10 * MIN }, [{ op: 'waiting' }, { op: 'advance', ms: 2 * MIN }, { op: 'turn_end', ok: false, text: '' }, { op: 'observe', cutoff_back_ms: MIN, ms: 3 * MIN }, { op: 'snapshot' }]),
    { ...base({ silence_ms: MIN }, [{ op: 'snapshot' }, ...judges(2 * MIN)]), zero_started_at: true },
    { ...base({}, [{ op: 'alive' }, { op: 'observe', cutoff_back_ms: 0, ms: MIN }, { op: 'snapshot' }]), begin: false },
  ];
}

test('d3cxval: the Go supervise and the TS port answer every script alike', { timeout: 300_000 }, (t) => {
  if (!goBin) {
    t.skip('no go toolchain');
    return;
  }
  const scenarios = [...edgeScenarios(), ...Array.from({ length: 600 }, (_, i) => randomScenario(1000 + i))];
  const goAnswers = runGo(scenarios);
  assert.equal(goAnswers.length, scenarios.length);
  let compared = 0;
  scenarios.forEach((sc, i) => {
    const ts = runTS(sc);
    assert.deepStrictEqual(ts, goAnswers[i], `script ${i} (${i < 10 ? 'edge' : `seed ${1000 + i - 10}`})`);
    compared += ts.length;
  });
  assert.ok(compared > 10_000, `only ${compared} answers compared`);
  // not vacuous: the scripts reach every cause, a cut inside a character and both wait-call forms
  const flat = JSON.stringify(goAnswers);
  for (const cause of ['harness_silent', 'model_error', 'ended_without_result', 'model_hung', 'tool_hung', 'step_timeout_long_task', 'step_timeout_slow_model']) {
    assert.ok(flat.includes(`"cause":"${cause}"`), `no script reached ${cause}`);
  }
  assert.ok(flat.includes('\\\\x'), 'no evidence cut inside a multi-byte character');
  assert.ok(flat.includes('"form":"sleep"') && flat.includes('"form":"wait"'), 'both wait-call forms');
});
