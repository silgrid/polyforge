import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { Sessions } from '@polyforge/session/service';
import { withWorkspaceWrite } from '@polyforge/workflow';
import { ensureLaneSession } from '../src/workflow/lane-session.ts';

test('ensureLaneSession reconciles inside the write turn and probes the harness outside it', async t => {
  const workspace = await mkdtemp(join(tmpdir(), 'lane-session-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let entered!: () => void;
  const probing = new Promise<void>(resolve => { entered = resolve; });
  const sessions = {
    workflowBindings: () => [],
    async ensureWorkflowSession(_principal: unknown, input: { workspace: string; id: string; harness: string }) {
      entered(); await gate;
      return { success: true, sessionId: 's1', harness: input.harness, cwd: join(input.workspace, '.polyforge', 'workflows', '_drafts', input.id) };
    },
  } as unknown as Sessions;
  const pending = ensureLaneSession(sessions, { workspace, id: 'wf_0000000000000000', harness: 'pi' });
  await probing;
  let wrote = false;
  await Promise.race([
    withWorkspaceWrite(workspace, async () => { wrote = true; }),
    new Promise((_, reject) => setTimeout(() => reject(new Error('harness probe blocked the workspace write queue')), 1000)),
  ]);
  assert.equal(wrote, true);
  release();
  assert.equal((await pending).sessionId, 's1');
});
