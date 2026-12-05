// driver/loop's frozen face (polyforge#286 dev.29 D2c, F19): the Handle start() answers fits every face the
// station binds it to (the runtime's agent handle, the observe monitor's exit, the owner's message face), the
// seams aliases name the loop's own types, and the entry exports exactly the frozen names.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { driver, observe, runtime } from '../../src/seams/index.ts';
import type { Handle, StartConfig } from '../../src/driver/loop/index.ts';

type Assignable<T, U extends T> = U;
type Same<T, U extends T> = [T] extends [U] ? U : never;
export type Checks = [
  Assignable<runtime.AgentHandle, Handle>,
  Assignable<observe.Handle, Handle>,
  Assignable<runtime.DriverAnswerFace, Handle>,
  Same<driver.Handle, Handle>,
  Same<driver.StartConfig, StartConfig>,
];

test('driver/loop exports the frozen names', { timeout: 10_000 }, async () => {
  const loop = await import('../../src/driver/loop/index.ts');
  assert.deepEqual(Object.keys(loop).sort(), [
    'ClassifiedByAdded',
    'ClassifiedByBuiltin',
    'ClassifiedByFallback',
    'ErrDriverStalled',
    'ErrDriverStopped',
    'EvWaitCall',
    'Handle',
    'claimRepos',
    // G9FIX: the station binds the step classifier to the task runner through it (a task imports no driver module)
    'classifyExitFacts',
    'currentSpawnN',
    'fact',
    'newDriver',
    'readWorkItemDoc',
    'repoDir',
    'resumeCurrent',
    'run',
    'snapshot',
    'spawnN',
    'start',
    'stepRound',
    'stopWrites',
    'takeUnbooked',
  ]);
});
