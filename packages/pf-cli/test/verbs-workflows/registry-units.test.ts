// registry-units.test.ts — the registry subcommands' pure pieces (polyforge#286 dev.31 REG-CLI): a name@vN, the
// derivation record's shape, the looser-access gate (OD-AM15), the clone's rename and the review's file diff.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  derivedFromProblem, inProject, looserRefusal, parseRef, parseVersion, reasonOf, registryRefusal, REGISTRY_ABSENT, REGISTRY_NOT_MIGRATED,
  REGISTRY_UNCONFIRMED, scopeText,
} from '../../src/verbs/workflows/registry.ts';
import { AihubError, type AihubClient } from '@polyforge/pf-core/aihub';
import { publishScopeProblem } from '../../src/verbs/workflows/publish.ts';
import { renamed } from '../../src/verbs/workflows/clone.ts';
import { diffFiles, unifiedPatch } from '../../src/verbs/workflows/diff.ts';

const T = { timeout: 10_000 };

test('parseRef: name, name@vN and name@N; a bad name or version names the verb', T, () => {
  assert.deepEqual(parseRef('alpha', 'v'), { name: 'alpha', version: null });
  assert.deepEqual(parseRef('alpha@v3', 'v'), { name: 'alpha', version: 3 });
  assert.deepEqual(parseRef('alpha@12', 'v'), { name: 'alpha', version: 12 });
  assert.throws(() => parseRef('Alpha', 'workflows install'), /^Error: workflows install: "Alpha" is not a workflow name/);
  for (const bad of ['alpha@', 'alpha@v0', 'alpha@v01', 'alpha@latest', 'alpha@v1.2']) assert.throws(() => parseRef(bad, 'x'), /names no version/, bad);
  assert.equal(parseVersion('v99999999999999999999'), null);
});

test('derivedFromProblem: builtin:<name>@<release>#sha256:<hex> or <name>@v<N>', T, () => {
  const hex = 'a'.repeat(64);
  for (const ok of [`builtin:develop@v0.3.0-dev.31#sha256:${hex}`, `builtin:develop@dev#sha256:${hex}`, 'alpha@v1']) assert.equal(derivedFromProblem(ok), null, ok);
  for (const bad of ['alpha', 'alpha@1', `builtin:develop#sha256:${hex}`, `builtin:develop@v1#sha256:${hex.slice(1)}`, 'Alpha@v1', 'alpha@v0']) {
    assert.match(derivedFromProblem(bad) ?? '', /is no derivation record/, bad);
  }
});

test('looserRefusal: no looser key, or confirmed, passes; else it names each looser key and the confirmation', T, () => {
  const looser = [{ step: 'research', key: 'network' as const, value: 'open' }, { step: 'docs', key: 'network' as const, value: 'open' }];
  assert.equal(looserRefusal('alpha@v1', [], false), null);
  assert.equal(looserRefusal('alpha@v1', looser, true), null);
  assert.equal(looserRefusal('alpha@v1', looser, false), 'alpha@v1 is looser than the default access — step research network open, step docs network open; confirm it (--yes)');
});

// owner 12-06: an AIHub whose program is current but whose store lacks the registry's schema must not read "too old".
// The probe is GET /api/v1/fleet/live (same release as the registry, registered unconditionally).
const probing = (answer: () => Promise<unknown>) => ({ fleetLive: answer }) as unknown as AihubClient;
const plain404 = () => Promise.reject(new AihubError('HTTP-404', 'HTTP 404: 404 page not found\n'));

test('registryRefusal: fleet/live also a 404 — the program predates the registry (REGISTRY_ABSENT)', T, async () => {
  const e = await registryRefusal(probing(plain404), new Error('HTTP 404: 404 page not found'));
  assert.equal(e.message, "HTTP-404: this AIHub's program predates public workflows (its administrator upgrades it); local lanes and drafts still work in this workspace");
  assert.equal(reasonOf(e), REGISTRY_ABSENT);
  assert.equal(reasonOf(new Error('x')), '');
});

test('registryRefusal: fleet/live answers — a current program whose database lacks the registry (REGISTRY_NOT_MIGRATED)', T, async () => {
  const e = await registryRefusal(probing(() => Promise.resolve({ as_of: 'x', machines: [] })), new Error('HTTP 404'));
  assert.equal(e.message, 'HTTP-404: this AIHub has not enabled public workflows yet (its database awaits the registry upgrade); local lanes and drafts still work in this workspace');
  assert.equal(reasonOf(e), REGISTRY_NOT_MIGRATED);
});

test('registryRefusal: the probe fails otherwise — neither case is claimed (REGISTRY_UNCONFIRMED)', T, async () => {
  const e = await registryRefusal(probing(() => Promise.reject(new AihubError('HTTP-502', 'bad gateway'))), new Error('HTTP 404'));
  assert.equal(e.message, 'HTTP-404: this AIHub has no public workflows (its program predates them, or its database awaits the registry upgrade); local lanes and drafts still work in this workspace');
  assert.equal(reasonOf(e), REGISTRY_UNCONFIRMED);
});

// Review (12-06): only the router's plain-text 404 says the route does not exist. A typed answer of the probe — a
// CORE-404 the AIHub itself wrote, or a refusal of the key (AUTH-401/403) — comes from a program that has the route,
// so neither case is claimed.
for (const [what, code] of [['a typed CORE-404', 'CORE-404'], ['a key refused (AUTH-401)', 'AUTH-401'], ['a key forbidden (AUTH-403)', 'AUTH-403']] as const) {
  test(`registryRefusal: the probe answers ${what} — REGISTRY_UNCONFIRMED, never "predates"`, T, async () => {
    const e = await registryRefusal(probing(() => Promise.reject(new AihubError(code, 'refused'))), new Error('HTTP 404'));
    assert.equal(reasonOf(e), REGISTRY_UNCONFIRMED);
    assert.doesNotMatch(e.message, /predates public workflows \(its administrator/);
  });
}

test('registryRefusal: one probe per AIHub client, however many registry reads fail', T, async () => {
  let probes = 0;
  const hub = probing(() => { probes++; return plain404(); });
  await registryRefusal(hub, new Error('a'));
  await registryRefusal(hub, new Error('b'));
  assert.equal(probes, 1);
});

test('renamed: only workflow.yaml\'s top-level name line changes', T, () => {
  const files = [
    { path: 'workflow.yaml', bytes: Buffer.from('# c\ncontract: 1\nname: develop\nsteps:\n  - id: build\n    name: keep\n') },
    { path: 'README.md', bytes: Buffer.from('name: develop\n') },
  ];
  const out = renamed(files, 'mine');
  assert.equal(Buffer.from(out[0]!.bytes).toString(), '# c\ncontract: 1\nname: mine\nsteps:\n  - id: build\n    name: keep\n');
  assert.equal(out[1], files[1]);
});

test('diffFiles: added, removed and modified files as unified hunks with three lines of context', T, () => {
  const before = new Map([['a.md', '1\n2\n3\n4\n5\n6\n7\n8\n'], ['gone.md', 'x\n']]);
  const after = new Map([['a.md', '1\n2\n3\n4\nfive\n6\n7\n8\n'], ['new.md', 'y\nz\n']]);
  assert.deepEqual(diffFiles(before, after), [
    { path: 'a.md', status: 'modified', patch: '@@ -2,7 +2,7 @@\n 2\n 3\n 4\n-5\n+five\n 6\n 7\n 8', added: 1, removed: 1 },
    { path: 'gone.md', status: 'removed', patch: '@@ -1,1 +0,0 @@\n-x', added: 0, removed: 1 },
    { path: 'new.md', status: 'added', patch: '@@ -0,0 +1,2 @@\n+y\n+z', added: 2, removed: 0 },
  ]);
  assert.deepEqual(diffFiles(new Map([['s', 'same\n']]), new Map([['s', 'same\n']])), []);
  assert.equal(unifiedPatch('a\n', 'a\n').patch, '');
});

test('publishScopeProblem: a new workflow names global or one project, never both; a new version may name none', T, () => {
  assert.equal(publishScopeProblem(0, 'global', ''), null);
  assert.equal(publishScopeProblem(0, 'project', 'proj'), null);
  assert.match(publishScopeProblem(0, undefined, '') ?? '', /^a new workflow names its scope: --project <p>/);
  assert.equal(publishScopeProblem(0, 'global', 'proj'), '--project and --global exclude each other');
  assert.equal(publishScopeProblem(2, 'project', ''), 'a project scope names its project (--project <p>)');
  assert.equal(publishScopeProblem(2, undefined, ''), null);
  assert.equal(publishScopeProblem(2, undefined, 'proj'), 'a project goes with the project scope (scope project)');
});

test('scopeText and inProject: a project workflow by its project\'s name or id', T, () => {
  assert.equal(scopeText({ scope: 'global' }), 'global');
  assert.equal(scopeText({ scope: 'project', project: 'proj', project_id: 'prj_1' }), 'project proj');
  assert.ok(inProject({ project: 'proj', project_id: 'prj_1' }, 'proj') && inProject({ project: 'proj', project_id: 'prj_1' }, 'prj_1'));
  assert.ok(!inProject({ project: 'proj', project_id: 'prj_1' }, 'other') && !inProject({ project: 'proj' }, ''));
});
