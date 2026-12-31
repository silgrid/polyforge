import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { Sessions } from '@polyforge/session/host';
import { withLaneWrite, workflow } from '@polyforge/workflow/host';
import { ensureLaneSession, laneSessionPort } from '../src/station/lane-session.ts';

test('reconcile runs inside the write turn while ensureLaneSession probes the harness outside it and preserves built-in history', async t => {
  const root = await mkdtemp(join(tmpdir(), 'lane-session-'));
  const factory = join(root, 'factory');
  const custom = join(root, 'custom');
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(factory, 'seed'), { recursive: true });
  await writeFile(join(factory, 'seed/LANE.md'), '---\nformat: 1\nlane: seed\nsummary: seed\nsteps:\n  - {id: work, run: session, brief: work.md}\n---\nbody\n');
  await writeFile(join(factory, 'seed/work.md'), 'work\n');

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

  const { lanes } = workflow({ factory, custom, sessions: laneSessionPort(sessions) });
  const edit = await lanes.openCopy({ kind: 'edit', name: 'seed' });
  await lanes.writeCopy(edit.id, { path: 'work.md', content: 'local\n' });
  await lanes.saveCopy(edit.id);
  await lanes.useVersion('seed');
  await lanes.discardCopy(edit.id);
  const manifestPath = join(custom, '_versions/lanes.json');
  const doc = JSON.parse(await readFile(manifestPath, 'utf8'));
  delete doc.lanes.seed.seen;
  await writeFile(manifestPath, JSON.stringify(doc));

  const pending = (async () => {
    await lanes.reconcile();
    return await ensureLaneSession(sessions, { id: 'wf_0000000000000000', harness: 'pi' });
  })();
  await probing;
  let wrote = false;
  await Promise.race([
    withLaneWrite(custom, async () => { wrote = true; }),
    new Promise((_, reject) => setTimeout(() => reject(new Error('harness probe blocked the workflow write queue')), 1000)),
  ]);
  assert.equal(wrote, true);
  release();
  assert.equal((await pending).sessionId, 's1');
  assert.equal((await lanes.versions('seed')).length, 1);
});
