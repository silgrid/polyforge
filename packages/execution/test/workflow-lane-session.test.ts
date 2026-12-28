import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { Sessions } from '@polyforge/session/host';
import { withLaneWrite } from '@polyforge/workflow/host';
import { ensureLaneSession } from '../src/station/lane-session.ts';

test('ensureLaneSession reconciles inside the write turn and probes the harness outside it', async t => {
  const custom = await mkdtemp(join(tmpdir(), 'lane-session-'));
  t.after(() => rm(custom, { recursive: true, force: true }));
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let entered!: () => void;
  const probing = new Promise<void>(resolve => { entered = resolve; });
  const sessions = {
    workflowBindings: () => [],
    async ensureWorkflowSession(_principal: unknown, input: { id: string; harness: string }) {
      entered(); await gate;
      return { success: true, sessionId: 's1', harness: input.harness, cwd: join(custom, '_drafts', input.id) };
    },
  } as unknown as Sessions;
  const pending = ensureLaneSession(sessions, custom, { id: 'wf_0000000000000000', harness: 'pi' });
  await probing;
  let wrote = false;
  await Promise.race([
    withLaneWrite(custom, async () => { wrote = true; }),
    new Promise((_, reject) => setTimeout(() => reject(new Error('harness probe blocked the workflow write queue')), 1000)),
  ]);
  assert.equal(wrote, true);
  release();
  assert.equal((await pending).sessionId, 's1');
});
