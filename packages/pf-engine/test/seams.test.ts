// seams (polyforge#286 dev.29 K0 F3): the engine's cross-package types. They only have to typecheck; this file
// pins, at compile time, that the merged implementations already fit them (the shared AIHub client is the
// runtime's Aihub and observe's SessionVerifier; the token registry is both token faces) and, at run time, that
// the type-only modules load under type stripping.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AihubClient } from '@polyforge/hub';
import type { driver, observe, runtime } from '../src/seams/index.ts';
import type { Handle as SpawnHandle } from '../../session/src/spawn/index.ts';
import { TokenRegistry, type TokenIssuer, type TokenResolver } from '@polyforge/identity';

type Assignable<T, U extends T> = U;
export type Checks = [
  Assignable<runtime.Aihub, AihubClient>,
  Assignable<observe.SessionVerifier, AihubClient>,
  Assignable<TokenIssuer, TokenRegistry>,
  Assignable<TokenResolver, TokenRegistry>,
  Assignable<SpawnHandle, runtime.AgentHandle>,
  Assignable<driver.StepRun, driver.StepRun & driver.MetaRun>,
];

test('the seam modules load (type-only, erasable)', { timeout: 10_000 }, async () => {
  const seams = await import('../src/seams/index.ts');
  assert.deepEqual(Object.keys(seams).sort(), ['driver', 'observe', 'runtime']);
  const identity = await import('@polyforge/identity');
  assert.equal(identity.TokenRegistry, TokenRegistry);
  assert.ok(new TokenRegistry());
});
