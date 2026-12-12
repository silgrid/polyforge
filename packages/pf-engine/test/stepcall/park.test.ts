// The park kinds: the constants against their single source, the AIHub note's prefix, and the kind read from a parked
// capsule (execution.json's blocked reason, the step's blocked hand-off on the ledger).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as capsule from '../../../execution/src/capsule/index.ts';
import { marshal } from '../../../contract/index.ts';
import {
  DefaultStepPark, KindResult, OutcomeOK, ParkKinds, ParkNotePrefix, StepParkKinds, VerbHandoff, append, parkKindOf, parkNote,
} from '../../src/stepcall/index.ts';

const T = { timeout: 20_000 };
const repo = fileURLToPath(new URL('../../../../', import.meta.url));

test('the park kinds are the table', T, async () => {
  const table = JSON.parse(await readFile(join(repo, 'conformance', 'tables', 'park-kinds.json'), 'utf8'));
  assert.deepEqual([...ParkKinds], table.kinds);
  assert.deepEqual([...StepParkKinds], table.step_kinds);
  assert.equal(DefaultStepPark, table.step_default);
  assert.equal(ParkNotePrefix, table.note_prefix);
});

test('parkNote opens the note with its kind once', T, () => {
  assert.equal(parkNote('question', 'which layout?'), 'parked:question: which layout?');
  assert.equal(parkNote('engine', 'parked:question: which layout?'), 'parked:question: which layout?');
});

async function scene(t: { after(fn: () => Promise<void>): void }, ex: capsule.Execution | null, park?: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'pf-park-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  if (ex !== null) {
    const p = join(dir, capsule.ExecutionJSON);
    await mkdir(dirname(p), { recursive: true });
    await writeFile(p, marshal(capsule.Execution, ex));
  }
  if (park !== undefined) {
    await append(dir, {
      kind: KindResult, verb: VerbHandoff, step: 'review', round: 1, spawn: 2, outcome: OutcomeOK, call: 1,
      handoff: { status: 'blocked', reason: 'x', ...(park === '' ? {} : { park }) },
    });
  }
  return dir;
}

const blocked = (reason: string): capsule.Execution => ({ work_item_id: 'wi', current_step: 'review', workflow_status: 'blocked', blocked_reason: reason });

test('parkKindOf reads the kind from the parked capsule', T, async (t) => {
  assert.equal(await parkKindOf(await scene(t, null)), '', 'no execution.json');
  assert.equal(await parkKindOf(await scene(t, { ...blocked(''), workflow_status: 'running' })), '', 'not blocked');
  assert.equal(await parkKindOf(await scene(t, blocked('rework exhausted: spent'))), 'rework-exhausted');
  assert.equal(await parkKindOf(await scene(t, blocked('step blocked: who decides? — evidence: '), 'question')), 'question');
  assert.equal(await parkKindOf(await scene(t, blocked('step blocked: the forge is down — evidence: '), '')), 'env', 'a blocked hand-off naming no kind');
  assert.equal(await parkKindOf(await scene(t, blocked('contract: the snapshot is newer'))), 'engine');
});
