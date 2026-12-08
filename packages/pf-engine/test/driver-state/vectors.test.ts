// G4 for the execution.json state machine (polyforge#286 dev.29 D2a): every scenario of
// conformance/tables/d2a-transitions.json (written by the Go driver, internal/polyforge/driver/d2a_vectors_test.go)
// replayed through the TS port — the same workflow, starting file, clock and operations — and, after every
// operation, the same execution.json bytes, events, error and spawn counter.
//
// dev.30 D2a rewrote two scenarios' outputs for the Go behaviours fixed as bugs: "epic" (an epic_resume that moves
// the position now emits owner_rewind and epic_resume) and "intents" (the refused intent write of op 6 no longer
// leaves its 700 ms wall for the next write to persist).
//
// The outputs of "step-failed", "candidate-switch" and "slow-model" from the first model-class death with no candidate
// left are this port's own: such a step waits (model_wait) where the Go driver blocked, so the ops written for the
// block that follow (an owner's resume of a running step is refused) record what this state machine does.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { breakPersist, newVectorDriver, request, type VecFailure, type VecOp, type VecScenario } from './helpers.ts';
import { transition } from '../../src/driver/state/index.ts';

interface VecOut {
  err: string;
  exec: string;
  exec_same?: boolean;
  events: { kind: string; body: string }[];
  spawn_n: number;
  failure?: VecFailure;
}

interface VecFile {
  clock_start: string;
  clock_step_ms: number;
  wi: string;
  scenarios: (VecScenario & { new_err?: string; out: VecOut[] | null })[];
}

const repoRoot = fileURLToPath(new URL('../../../../', import.meta.url));
const file = JSON.parse(readFileSync(join(repoRoot, 'conformance', 'tables', 'd2a-transitions.json'), 'utf8')) as VecFile;

/** Error texts that carry an OS or JSON parser message: Go's and Node's words differ after the driver's own prefix. */
const osTailPrefixes = [
  'driver: execution.json persist failed; the driver stops and the restart recovers from disk: ',
  'driver: execution.json unparsable: ',
];

function assertErr(got: string, want: string, where: string): void {
  for (const p of osTailPrefixes) {
    if (want.startsWith(p)) {
      assert.ok(got.startsWith(p), `${where}: error ${JSON.stringify(got)} should start ${JSON.stringify(p)}`);
      return;
    }
  }
  assert.equal(got, want, `${where}: error`);
}

/**
 * The Go state machine rewound past a spent budget (the hand-off refused that FAIL before it got there); this one parks.
 * A vector workflow declaring no max_rewinds runs over a budget no vector spends, so its frozen outputs still apply.
 */
function withBudget<S extends VecScenario>(sc: S): S {
  return sc.workflow.max_rewinds === undefined ? { ...sc, workflow: { ...sc.workflow, max_rewinds: 99 } } : sc;
}

test('the vector file covers every transition kind', { timeout: 10_000 }, () => {
  const kinds = new Set<string>();
  for (const sc of file.scenarios) for (const op of sc.ops) if (op.req) kinds.add(op.req.kind);
  for (const k of ['init', 'step_start', 'step_result', 'terminal', 'interrupted', 'unblock', 'step_failed', 'claim_reentry', 'blocked', 'step_skipped', 'lease_reentry', 'lease_mark', 'epic_resume']) {
    assert.ok(kinds.has(k), `no scenario runs ${k}`);
  }
  assert.ok(file.scenarios.length >= 15);
});

for (const sc of file.scenarios) {
  test(`d2a vectors: ${sc.name}`, { timeout: 30_000 }, async () => {
    const dir = await mkdtemp(join(tmpdir(), 'd2a-vec-'));
    try {
      const norm = (s: string): string => s.split(dir).join('<capsule>');
      let d;
      const events: { kind: string; body: string }[] = [];
      try {
        d = await newVectorDriver(withBudget(sc), dir, file, events);
      } catch (e) {
        assert.ok(sc.new_err, `${sc.name}: the driver failed to load: ${(e as Error).message}`);
        assertErr(norm((e as Error).message), sc.new_err!, `${sc.name}: new`);
        return;
      }
      assert.equal(sc.new_err ?? '', '', `${sc.name}: Go refused to load the scenario`);
      let prev = sc.initial_exec ?? '';
      sc.ops.forEach((op: VecOp, i: number) => assert.ok(op && sc.out![i], `${sc.name}: op ${i} has an output`));
      for (let i = 0; i < sc.ops.length; i++) {
        const op = sc.ops[i]!;
        const want = sc.out![i]!;
        const where = `${sc.name} op ${i} (${op.op}${op.req ? ':' + op.req.kind : ''})`;
        events.length = 0;
        let err = '';
        let failure: VecFailure | undefined;
        switch (op.op) {
          case 'transition': {
            const req = request(op.req!);
            try {
              await transition(d, req);
            } catch (e) {
              err = norm((e as Error).message);
            }
            if (req.failure) {
              failure = { cause: req.failure.cause ?? '', detail: req.failure.detail ?? '', backoff_ms: Math.trunc(req.failure.backoffMs ?? 0) };
            }
            break;
          }
          case 'cands':
            d.cands = op.cands ? new Map(Object.entries(op.cands)) : null;
            break;
          case 'break_persist':
            await breakPersist(d.execPath);
            break;
          default:
            assert.fail(`${where}: unknown op`);
        }
        assertErr(err, want.err, where);
        let exec = '';
        try {
          exec = await readFile(d.execPath, 'utf8');
        } catch {
          exec = '';
        }
        const wantExec = want.exec_same ? prev : want.exec;
        assert.equal(exec, wantExec, `${where}: execution.json`);
        prev = wantExec;
        assert.deepEqual(events, want.events, `${where}: events`);
        assert.equal(d.spawnN, want.spawn_n, `${where}: spawn_n`);
        if (want.failure || failure) {
          const w = want.failure!;
          assert.deepEqual(
            { cause: failure?.cause ?? '', detail: failure?.detail ?? '', backoff_ms: failure?.backoff_ms ?? 0 },
            { cause: w.cause ?? '', detail: w.detail ?? '', backoff_ms: w.backoff_ms ?? 0 },
            `${where}: the request's failure record after the write`,
          );
        }
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
}
