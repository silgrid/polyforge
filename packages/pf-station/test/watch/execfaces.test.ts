// execfaces.test.ts — execFaces, the status face's per-job reading of execution.json that E6's statusJobs takes
// (polyforge#286 dev.29 E3; Go internal/polyforge/daemon/watchsnap.go execFaces). Go tests it only through
// GET /status (E6's); this pins the export's filter and its keying: only a running job with a live agent and a capsule
// is read, a job whose reading is the zero face is not keyed, an open `pf ask` of the current dispatch is its
// question id.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { capsule } from '@polyforge/pf-core';
import { StatePaused } from '@polyforge/pf-engine/runtime/state';
import { execFaces } from '../../src/watch/index.ts';
import { T, fakeRT, jobInfo, tempDir, testFns } from './fixtures.ts';

async function capsuleWith(dir: string, ex: capsule.Execution, asks: capsule.AskLine[] = []): Promise<string> {
  await mkdir(join(dir, 'runtime-state'), { recursive: true });
  await writeFile(join(dir, capsule.ExecutionJSON), JSON.stringify(ex));
  if (asks.length > 0) await writeFile(join(dir, capsule.AsksJSONL), asks.map((a) => JSON.stringify(a) + '\n').join(''));
  return dir;
}

test('execFaces keys a running job with an open ask by its question id; paused, agentless, capsuleless and quiet jobs are not keyed', T, async (t) => {
  const root = await tempDir(t);
  const running: capsule.Execution = {
    work_item_id: 'wi_ask',
    workflow_status: 'running',
    current_step: 'build',
    steps: { build: { status: 'in_progress', dispatch: 2 } },
  };
  const ask: capsule.AskLine = { at: '2026-12-04T10:00:00Z', step: 'build', spawn: 2, kind: 'ask', text: 'which branch?' };
  const asking = await capsuleWith(join(root, 'ask'), running, [ask]);
  const quiet = await capsuleWith(join(root, 'quiet'), { ...running, work_item_id: 'wi_quiet' });
  const paused = await capsuleWith(join(root, 'paused'), running, [ask]);
  const agentless = await capsuleWith(join(root, 'agentless'), running, [ask]);
  const rt = fakeRT([
    jobInfo({ workItem: 'wi_ask', capsuleDir: asking }),
    jobInfo({ workItem: 'wi_quiet', capsuleDir: quiet }),
    jobInfo({ workItem: 'wi_paused', capsuleDir: paused, state: StatePaused }),
    jobInfo({ workItem: 'wi_agentless', capsuleDir: agentless, agent: null }),
    jobInfo({ workItem: 'wi_nocapsule', capsuleDir: '' }),
  ]);
  const faces = await execFaces({ rt }, new Date('2026-12-04T10:01:00Z'), testFns());
  assert.deepEqual([...faces.entries()], [['wi_ask', { questionID: '2026-12-04T10:00:00Z', retryInMs: 0, retryCause: '' }]]);
});

test('execFaces: a replied ask is no longer open', T, async (t) => {
  const root = await tempDir(t);
  const ex: capsule.Execution = { workflow_status: 'running', current_step: 'build', steps: { build: { status: 'in_progress', dispatch: 1 } } };
  const dir = await capsuleWith(root, ex, [
    { at: '2026-12-04T10:00:00Z', step: 'build', spawn: 1, kind: 'ask', text: 'go?' },
    { at: '2026-12-04T10:00:05Z', step: 'build', spawn: 1, kind: 'reply', ask_at: '2026-12-04T10:00:00Z', text: 'yes', by: 'usr_1' },
  ]);
  const faces = await execFaces({ rt: fakeRT([jobInfo({ workItem: 'wi_r', capsuleDir: dir })]) }, new Date(), testFns());
  assert.equal(faces.size, 0);
});
