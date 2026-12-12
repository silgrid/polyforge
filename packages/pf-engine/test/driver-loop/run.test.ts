// Whole run() passes against Go (polyforge#286 dev.29 D2c, plan-test G4 for the loop; the acceptance slice "a
// one-step lane: dispatch → hand-off → settle"): conformance/tables/d2c-run.json holds, per scenario, Go's dispatch
// order, Run's error, the event kinds and execution.json's bytes after a Run over a scripted spawner and a fixed
// clock (internal/polyforge/driver/d2c_vectors_test.go TestD2cRunVectors). Each is replayed through the TS loop.
// "model error with no chain waits then retries" is this port's own: the Go driver blocked there.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as capsule from '../../../execution/src/capsule/index.ts';
import { ExitedError } from '../../src/driver/prompt/index.ts';
import type { StepSpec } from '../../src/driver/state/index.ts';
import { newDriver, run } from '../../src/driver/loop/driver.ts';
import { done, EventLog, FakeSpawner, gateFAIL, incomplete, testLane, type FakeEntry } from './helpers.ts';

interface Scenario {
  name: string;
  steps: { id: string; gate?: boolean; on_fail?: string }[];
  script: { kind: string; exit_code?: number; last_error?: string; turn_error?: boolean }[];
  dispatched: string[];
  run_error: string;
  events: string[];
  execution: string;
}

const tablePath = fileURLToPath(new URL('../../../../conformance/tables/d2c-run.json', import.meta.url));
const table = JSON.parse(readFileSync(tablePath, 'utf8')) as { clock: string; wi: string; scenarios: Scenario[] };

function entryOf(e: Scenario['script'][number]): FakeEntry {
  switch (e.kind) {
    case 'done':
      return done();
    case 'fail':
      return gateFAIL();
    case 'blocked':
      return incomplete();
    case 'exit':
      return { err: new ExitedError({ exitCode: e.exit_code ?? 0, lastError: e.last_error ?? '', turnError: e.turn_error ?? false }) };
  }
  throw new Error(`unknown entry kind ${e.kind}`);
}

for (const sc of table.scenarios) {
  test(`Go Run vector: ${sc.name}`, { timeout: 20_000 }, async () => {
    const dir = await mkdtemp(join(tmpdir(), 'd2c-run-'));
    try {
      const steps: StepSpec[] = sc.steps.map((s) => ({ id: s.id, gate: s.gate ?? false, ...(s.on_fail ? { onFail: { target: s.on_fail } } : {}) }));
      const sp = new FakeSpawner(sc.script.map(entryOf));
      const log = new EventLog();
      const clock = new Date(table.clock);
      const execPath = join(dir, capsule.ExecutionJSON);
      const d = await newDriver({
        wi: { id: table.wi, capsuleDir: dir, bundleName: 'b' },
        execPath,
        workflow: testLane(4, ...steps),
        spawner: sp,
        log,
        now: () => clock,
        sleep: async () => undefined,
      });
      let runError = '';
      try {
        await run(d, AbortSignal.timeout(10_000));
      } catch (err) {
        runError = err instanceof Error ? err.message : String(err);
      }
      assert.equal(runError, sc.run_error, 'run error');
      assert.deepEqual(sp.dispatched(), sc.dispatched, 'dispatch order');
      // dispatch_ended (dev.31 FLEET) is the TS loop's own local event, one per dispatch end; Go never wrote it, so the
      // Go kinds are compared without it and its count is pinned to the dispatches
      assert.deepEqual(log.kinds().filter((k) => k !== 'dispatch_ended'), sc.events, 'event kinds');
      assert.equal(log.count('dispatch_ended'), sc.dispatched.length, 'one dispatch_ended per dispatch');
      assert.equal(await readFile(execPath, 'utf8'), sc.execution, 'execution.json bytes');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
}
