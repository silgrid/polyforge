// replanned.test.ts — a claim over a parked capsule asks the hub whether a person sent the work item back to draft
// since its session last closed: the newest return to draft must be later than the newest session close.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DirRuntimeState, WorkflowStatusBlocked } from '../../../execution/src/capsule/index.ts';
import { replannedSinceClose } from '../../src/runtime/recover/recover.ts';

const T = { timeout: 10_000 };
type Ev = { id: number; type: string; payload?: unknown };

async function capsuleWith(exec: Record<string, unknown>): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'pf348-replanned-'));
  await mkdir(join(dir, DirRuntimeState), { recursive: true });
  await writeFile(join(dir, DirRuntimeState, 'execution.json'), JSON.stringify(exec));
  return dir;
}

async function ask(exec: Record<string, unknown>, events: Ev[] | 'throws' | 'none'): Promise<boolean> {
  const dir = await capsuleWith(exec);
  try {
    const hub = events === 'none' ? {} : { getWorkItemEvents: async () => {
      if (events === 'throws') throw new Error('hub down');
      return events;
    } };
    return await replannedSinceClose({ hub } as never, { wi: 'wi_x', capsuleDir: dir } as never);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const parked = { workflow_status: WorkflowStatusBlocked, blocked_reason: 'tests red', current_step: 'review' };
const closed: Ev = { id: 5, type: 'session_ended', payload: { status: 'parked' } };
const toDraft: Ev = { id: 7, type: 'wi_resumed', payload: { from: 'parked', to: 'draft', seal_cleared: true } };
const toReady: Ev = { id: 7, type: 'wi_resumed', payload: { from: 'parked', to: 'ready' } };

test('sent back to draft after the close: replanned', T, async () => {
  assert.equal(await ask(parked, [closed, toDraft]), true);
  assert.equal(await ask(parked, [closed, { ...toDraft, payload: { text: JSON.stringify(toDraft.payload) } }]), true, 'raw JSON payloads too');
});

test('another round, a close after the return, a running or replan-blocked capsule, no history: not replanned', T, async () => {
  assert.equal(await ask(parked, [closed, toReady]), false, 'another round');
  assert.equal(await ask(parked, [toDraft, { ...closed, id: 9 }]), false, 'a later close');
  assert.equal(await ask({ workflow_status: 'running' }, [closed, toDraft]), false, 'a running capsule');
  assert.equal(await ask({ ...parked, blocked_reason: 'replan: moved' }, [closed, toDraft]), false, 'already rewound by the run');
  assert.equal(await ask(parked, 'throws'), false, 'an unreadable history');
  assert.equal(await ask(parked, 'none'), false, 'a hub without the read');
});
