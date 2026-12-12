// The lane loader's access against this module. pf-core judges a lane's `access` on its own (it may not import
// harness: harness depends on pf-core), so this test holds the two together — harness → pf-core is the allowed
// direction: the loader's StepAccess is this module's type (assignable both ways, a compile-time check) and the
// registry's sets are this module's (files, network, the action classes and actionGlobs' keys, the step keys), and
// the loader names each session key with its rewrite hint.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  AccessActionClasses, AccessFilesScopes, AccessNetworkValues, AccessSessionOnlyHints, accessKeys as loaderStepKeys,
  type StepAccess as LoaderStepAccess,
} from '@polyforge/pf-core/workflow';
import {
  accessKeys, actionClasses, actionGlobs, fileScopes, networks, stepAccessKeys, type StepAccess,
} from '../../src/access/index.ts';

const T = { timeout: 30_000 };

/** true only when A and B are assignable both ways; a drift is a typecheck error on the line below. */
type Mutual<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
const sameType: Mutual<LoaderStepAccess, StepAccess> = true;

test("the loader's StepAccess is this module's type", T, () => {
  assert.equal(sameType, true);
});

test("the registry's access sets are this module's", T, () => {
  assert.deepEqual([...AccessFilesScopes], [...fileScopes]);
  assert.deepEqual([...AccessNetworkValues], [...networks]);
  assert.deepEqual([...AccessActionClasses], [...actionClasses]);
  assert.deepEqual([...AccessActionClasses].sort(), Object.keys(actionGlobs).sort());
  assert.deepEqual([...loaderStepKeys.keys()].sort(), [...stepAccessKeys].sort());
  for (const key of accessKeys.filter(k => !(stepAccessKeys as readonly string[]).includes(k))) {
    assert.ok(AccessSessionOnlyHints.has(key), `the loader has no rewrite hint for the session key ${key}`);
  }
});
