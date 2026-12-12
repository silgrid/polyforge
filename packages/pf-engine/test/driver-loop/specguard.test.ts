// specguard.test.ts — a work item whose goal or acceptance moved goes back to draft at the next step boundary: the
// workflow rewinds to its first step and blocks with the replan reason; an unchanged or unreadable work item runs on.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import * as capsule from '../../../execution/src/capsule/index.ts';
import { ReplanReasonPrefix, isReplanBlock } from '../../../execution/src/index.ts';
import { currentSpawnN, resumeCurrent, run } from '../../src/driver/loop/driver.ts';
import { TransReplan, transition } from '../../src/driver/state/index.ts';
import { done, incomplete, runEnv, spec } from './helpers.ts';
import type { StepSpec } from '../../src/driver/state/index.ts';

const T = { timeout: 20_000 };
const claimed = { goal: 'make it fast', content: '## 验收\n\n- AC1 it is fast\n' };

async function writeClaim(dir: string): Promise<void> {
  await mkdir(join(dir, capsule.DirRuntimeState), { recursive: true });
  await writeFile(join(dir, capsule.WorkItemJSON), JSON.stringify({ id: 'wi_run', goal: claimed.goal, content: claimed.content }));
}

test('the acceptance moved after the first step: blocked with the replan reason before the second, rewound to the first', T, async () => {
  let live = { ...claimed };
  const env = await runEnv([spec('build'), spec('review'), spec('merge')], (cfg) => {
    cfg.ticketSpec = async () => live;
  });
  try {
    await writeClaim(env.dir);
    // the acceptance changes while build runs
    env.sp.script = [{ ...done(), act: () => {
      live = { ...claimed, content: '## 验收\n\n- AC1 it is fast\n- AC2 and small\n' };
    } }, done(), done()];
    await run(env.d, new AbortController().signal);
    assert.deepEqual(env.sp.dispatched().map((s) => s.split('@')[0]), ['build'], 'review never dispatched');
    const ex = JSON.parse(await readFile(env.execPath, 'utf8')) as capsule.Execution;
    assert.equal(ex.workflow_status, capsule.WorkflowStatusBlocked);
    assert.ok(isReplanBlock(ex.blocked_reason), ex.blocked_reason);
    assert.equal(ex.current_step, 'build', 'the lane starts over at its first step');
    assert.notEqual(ex.steps?.['build']?.status, capsule.StepDone, 'the first step is pending again');
    assert.ok(env.log.entries.some((e) => e.kind === 'blocked'), 'a blocked event');
  } finally {
    await env.cleanup();
  }
});

test('blanks only, or a read that fails: the lane runs to its end', T, async () => {
  for (const read of [async () => ({ goal: ' make it fast ', content: '## 验收\n\n- AC1 it is fast   \n\n\n' }), async () => {
    throw new Error('hub down');
  }]) {
    const env = await runEnv([spec('build'), spec('review')], (cfg) => {
      cfg.ticketSpec = read;
    });
    try {
      await writeClaim(env.dir);
      env.sp.script = [done(), done()];
      await run(env.d, new AbortController().signal);
      assert.deepEqual(env.sp.dispatched().map((s) => s.split('@')[0]), ['build', 'review']);
      const ex = JSON.parse(await readFile(env.execPath, 'utf8')) as capsule.Execution;
      assert.equal(ex.workflow_status, capsule.WorkflowStatusCompleted);
    } finally {
      await env.cleanup();
    }
  }
});

test('a parked work item a person sent back to draft: the start rewinds to the first step, then resumes there', T, async () => {
  const env = await runEnv([spec('build'), spec('review')]);
  try {
    // build done, review blocked (a plain park)
    env.sp.script = [done(), incomplete()];
    await run(env.d, new AbortController().signal);
    assert.equal(env.d.exec.workflow_status, capsule.WorkflowStatusBlocked);
    assert.equal(env.d.exec.current_step, 'review');
    // the claim's replanned flag: what start() does before its resume
    await transition(env.d, { kind: TransReplan, reason: ReplanReasonPrefix + 'a new direction', spawnN: currentSpawnN(env.d) });
    assert.equal(env.d.exec.current_step, 'build');
    await resumeCurrent(env.d);
    env.sp.script = [done(), done()];
    await run(env.d, new AbortController().signal);
    assert.deepEqual(env.sp.dispatched().map((s) => s.split('@')[0]), ['build', 'review', 'build', 'review']);
    assert.equal(env.d.exec.workflow_status, capsule.WorkflowStatusCompleted);
  } finally {
    await env.cleanup();
  }
});

test('an edit while the lane reaches its wrap step: the wrap runs, the work item is not sent back to draft', T, async () => {
  let live = { ...claimed };
  const wrap: StepSpec = { id: 'wrap', wrap: true };
  const env = await runEnv([spec('build'), wrap], (cfg) => {
    cfg.ticketSpec = async () => live;
  });
  try {
    await writeClaim(env.dir);
    env.sp.script = [{ ...done(), act: () => {
      live = { ...claimed, goal: 'make it fast and small' };
    } }, done()];
    await run(env.d, new AbortController().signal);
    assert.deepEqual(env.sp.dispatched().map((s) => s.split('@')[0]), ['build', 'wrap']);
    assert.equal(env.d.exec.workflow_status, capsule.WorkflowStatusCompleted);
  } finally {
    await env.cleanup();
  }
});
