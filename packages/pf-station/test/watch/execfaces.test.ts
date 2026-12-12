// execfaces.test.ts — execFaces, the status face's per-job reading of execution.json that E6's statusJobs takes
// (polyforge#286 dev.29 E3; Go internal/polyforge/daemon/watchsnap.go execFaces). Go tests it only through
// GET /status (E6's); this pins the export's filter and its keying: only a running job with a live agent and a capsule
// is read, and a job whose reading is the zero face is not keyed.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import * as capsule from '../../../execution/src/capsule/index.ts';
import { StatePaused } from '@polyforge/pf-engine/runtime/state';
import { execFaces } from '../../src/watch/index.ts';
import { T, fakeRT, jobInfo, tempDir, testFns } from './fixtures.ts';

async function capsuleWith(dir: string, ex: capsule.Execution, asks: capsule.AskLine[] = []): Promise<string> {
  await mkdir(join(dir, 'runtime-state'), { recursive: true });
  await writeFile(join(dir, capsule.ExecutionJSON), JSON.stringify(ex));
  if (asks.length > 0) await writeFile(join(dir, capsule.AsksJSONL), asks.map((a) => JSON.stringify(a) + '\n').join(''));
  return dir;
}

test('execFaces keys a running job by its current step; paused, agentless, capsuleless and stepless jobs are not keyed', T, async (t) => {
  const root = await tempDir(t);
  const running: capsule.Execution = {
    work_item_id: 'wi_ask',
    workflow_status: 'running',
    current_step: 'build',
    steps: { build: { status: 'in_progress', dispatch: 2, round: 3, step_started_at: '2026-12-04T09:59:00Z' } },
  };
  const asking = await capsuleWith(join(root, 'ask'), running);
  const quiet = await capsuleWith(join(root, 'quiet'), { ...running, work_item_id: 'wi_quiet' });
  const paused = await capsuleWith(join(root, 'paused'), running);
  const agentless = await capsuleWith(join(root, 'agentless'), running);
  const stepless = await capsuleWith(join(root, 'stepless'), { work_item_id: 'wi_stepless', workflow_status: 'running' });
  const rt = fakeRT([
    jobInfo({ workItem: 'wi_ask', capsuleDir: asking }),
    jobInfo({ workItem: 'wi_quiet', capsuleDir: quiet }),
    jobInfo({ workItem: 'wi_stepless', capsuleDir: stepless }),
    jobInfo({ workItem: 'wi_paused', capsuleDir: paused, state: StatePaused }),
    jobInfo({ workItem: 'wi_agentless', capsuleDir: agentless, agent: null }),
    jobInfo({ workItem: 'wi_nocapsule', capsuleDir: '' }),
  ]);
  const faces = await execFaces({ rt }, new Date('2026-12-04T10:01:00Z'), testFns());
  // the live summary (FLEET) reads the same file: the step, its round and dispatch start
  const step = { step: 'build', round: 3, stepStartedAt: '2026-12-04T09:59:00Z' };
  assert.deepEqual(
    [...faces.entries()],
    [
      ['wi_ask', { retryInMs: 0, retryCause: '', ...step }],
      ['wi_quiet', { retryInMs: 0, retryCause: '', ...step }],
    ],
  );
});
