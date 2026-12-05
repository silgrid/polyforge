// The lane loader's access against this module (polyforge#286 dev.31 AUTH-STEP-KEY). pf-core judges a lane's
// `access` on its own (it may not import harness: harness depends on pf-core), so this test holds the two together —
// harness → pf-core is the allowed direction: the loader's StepAccess is this module's type (assignable both ways, a
// compile-time check), the registry's sets are this module's (files, network, the action classes and actionGlobs'
// keys, the session-only keys, the step keys), and a declaration the loader takes normalizeStep takes to the same
// point, one it refuses normalizeStep refuses — save a repeated action, which the loader refuses (each at most once)
// and normalizeStep folds.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  AccessActionClasses, AccessFilesScopes, AccessNetworkValues, AccessSessionOnlyHints, accessKeys, ContractVersion, load,
  type StepAccess as LoaderStepAccess,
} from '@polyforge/pf-core/workflow';
import {
  AccessError, actionClasses, actionGlobs, fileScopes, networks, normalizeStep, sameActions, sessionOnlyKeys, stepAccessKeys,
  type StepAccess,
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
  assert.deepEqual([...AccessSessionOnlyHints.keys()].sort(), [...sessionOnlyKeys].sort());
  assert.deepEqual([...accessKeys.keys()].sort(), [...stepAccessKeys].sort());
});

/** The loader's answer for one step declaring value (written as JSON, a YAML flow node): its access, or its defects. */
function loaderAccess(value: unknown): { access?: LoaderStepAccess; errors: string[] } {
  const root = mkdtempSync(join(tmpdir(), 'harness-access-loader-'));
  try {
    const dir = join(root, 'demo');
    mkdirSync(join(dir, 'steps'), { recursive: true });
    writeFileSync(join(dir, 'workflow.yaml'),
      `contract: ${ContractVersion}\nname: demo\ndescription: d\nsteps:\n  - id: x\n    access: ${JSON.stringify(value)}\n`);
    writeFileSync(join(dir, 'steps', 'x.md'), '---\nname: x\ndescription: d\n---\n\nRun x.\n');
    const { lane, errors } = load(dir);
    return { access: lane?.steps[0]?.access, errors: errors.map(e => `${e.code} ${e.path}: ${e.message}`) };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test('a declaration the loader takes is the point normalizeStep reads; one it refuses normalizeStep refuses', T, () => {
  const taken: unknown[] = [
    { files: 'read-only' }, { files: 'workspace', network: 'off' }, { network: 'open' }, { deny: [] },
    { deny: ['push', 'cmd:  git \t push   *  ', 'install', 'cmd:docker push *', 'destructive'] },
    { files: 'any', network: 'open', deny: ['cmd:rm -rf /'] },
  ];
  for (const value of taken) {
    const got = loaderAccess(value);
    assert.deepEqual(got.errors, [], JSON.stringify(value));
    const want = normalizeStep(value);
    assert.equal(got.access?.files, want.files, JSON.stringify(value));
    assert.equal(got.access?.network, want.network, JSON.stringify(value));
    assert.ok(sameActions(got.access?.deny ?? [], want.deny ?? []), `${JSON.stringify(value)}: ${got.access?.deny} vs ${want.deny}`);
    assert.equal(got.access?.deny === undefined, want.deny === undefined, JSON.stringify(value));
  }
  const refused: unknown[] = [
    ['files'], { autonomy: 'ask' }, { confirm: ['push'] }, { enforce: 'hard' }, { paths: ['repos'] }, { files: 'everywhere' },
    { network: 'closed' }, { network: true }, { deny: 'push' }, { deny: ['rm'] }, { deny: ['cmd:'] }, { deny: ['cmd: \t '] },
    { deny: ['cmd:a\u0001b'] }, { deny: ['cmd:a\nb'] }, { deny: [7] },
  ];
  for (const value of refused) {
    assert.notDeepEqual(loaderAccess(value).errors, [], `the loader takes ${JSON.stringify(value)}`);
    assert.throws(() => normalizeStep(value), AccessError, `normalizeStep takes ${JSON.stringify(value)}`);
  }
  // the one difference: a repeated action is the loader's defect, normalizeStep's fold
  assert.deepEqual(loaderAccess({ deny: ['push', 'push'] }).errors, ['WFC-112 steps[0](x).access.deny[1]: action "push" is listed twice']);
  assert.deepEqual(normalizeStep({ deny: ['push', 'push'] }).deny, ['push']);
});
