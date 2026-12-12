// Gate G3 at driver.collected (polyforge#286 dev.29 D2c; Go driver.go:789 `crashpoint.At("driver.collected:"+id)`):
// a driver SIGKILLed after it collected a dispatch's hand-off and before it settled it leaves the hand-off on the
// call ledger; the restarted driver settles that hand-off without dispatching the step again, and the ledger
// holds the one hand-off — delivered exactly once.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as capsule from '../../../execution/src/capsule/index.ts';
import { read, stepHandoffs } from '../../src/stepcall/index.ts';
import { newDriver, run } from '../../src/driver/loop/driver.ts';
import { FakeSpawner, testLane } from './helpers.ts';

const child = fileURLToPath(new URL('./crash-child.ts', import.meta.url));

function runChild(dir: string): Promise<{ code: number | null; signal: NodeJS.Signals | null; out: string }> {
  return new Promise((resolve, reject) => {
    // a closed environment (the E3 rule): nothing of the machine's own config is inherited, HOME is the temp capsule
    const env: NodeJS.ProcessEnv = { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: dir, XDG_CONFIG_HOME: join(dir, '.config'), PF_CRASH_AT: 'driver.collected:s' };
    const p = spawn(process.execPath, ['--conditions=source', child, dir], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    p.stdout.on('data', (b: Buffer) => (out += b.toString()));
    p.stderr.on('data', (b: Buffer) => (out += b.toString()));
    const timer = setTimeout(() => p.kill('SIGKILL'), 20_000);
    p.on('error', reject);
    p.on('exit', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, out });
    });
  });
}

test('G3 driver.collected: the restart settles the collected hand-off once, no re-dispatch', { timeout: 60_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'd2c-crash-'));
  try {
    const r = await runChild(dir);
    assert.equal(r.signal, 'SIGKILL', `the child must die at the crash point (exit ${r.code}): ${r.out}`);
    const execPath = join(dir, capsule.ExecutionJSON);
    const before = JSON.parse(await readFile(execPath, 'utf8')) as capsule.Execution;
    assert.equal(before.steps?.s?.status, capsule.StepInProgress, 'the crash left the step in progress');
    assert.equal(Number(before.steps?.s?.dispatch), 1);
    assert.equal(stepHandoffs(await read(dir), 's').length, 1, 'the hand-off is on the ledger');

    const sp = new FakeSpawner(); // an empty script: any dispatch rejects
    const d = await newDriver({
      wi: { id: 'wi_crash', capsuleDir: dir, bundleName: 'b' },
      execPath,
      workflow: testLane(4, { id: 's' }),
      spawner: sp,
      sleep: async () => undefined,
    });
    await run(d, AbortSignal.timeout(20_000));
    assert.deepEqual(sp.dispatched(), [], 'the restart dispatched nothing');
    const after = JSON.parse(await readFile(execPath, 'utf8')) as capsule.Execution;
    assert.equal(after.workflow_status, 'completed');
    assert.equal(after.steps?.s?.status, capsule.StepDone);
    assert.deepEqual(after.steps?.s?.attempts?.map((a) => a.cause), ['accepted'], 'one accepted attempt');
    assert.equal(stepHandoffs(await read(dir), 's').length, 1, 'still exactly one hand-off');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
