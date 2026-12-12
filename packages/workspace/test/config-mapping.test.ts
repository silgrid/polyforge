// Go internal/polyforge/mapping/plan_test.go replayed on the TS port.

import { tempDir } from '../../settings/test/config-helpers.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dirname, join } from 'node:path';
import { AmbiguityError, DuplicateError, KeyError, Plan, UnmappedError } from '../src/config/mapping.ts';

const home = () => process.env.HOME!;

test('TestBuildTildeExpansionAndAbsoluteKeys', () => {
  const wsAbs = tempDir();
  const p = Plan.build([{ workspace: '~/ws-tilde', projects: ['p1'] }, { workspace: wsAbs, projects: ['p2'] }]);
  assert.deepEqual(p.workspaces(), [join(home(), 'ws-tilde'), wsAbs]);
  for (const proj of ['p1', 'p2']) p.workspaceFor(proj);
});

test('TestBuildBareTildeKey', () => {
  assert.deepEqual(Plan.build([{ workspace: '~', projects: ['p'] }]).workspaces(), [home()]);
});

test('TestBuildRelativeKeyRejected', () => {
  assert.throws(() => Plan.build([{ workspace: 'rel/w113rel', projects: ['p'] }]), (err) => {
    assert.ok(err instanceof KeyError);
    assert.equal(err.message, 'workspace key "rel/w113rel": workspace keys must be absolute after ~ expansion (a relative path cannot anchor capsule placement)');
    return true;
  });
});

test('TestBuildTrailingSeparatorRejected', () => {
  const ws = tempDir();
  assert.throws(() => Plan.build([{ workspace: ws + '/', projects: ['p'] }]), {
    message: `workspace key "${ws}/": trailing path separator — write the workspace path without it`,
  });
});

test('TestBuildEmptyKeyRejected', () => {
  assert.throws(() => Plan.build([{ workspace: '', projects: ['p'] }]), { message: 'workspace key "": empty workspace key' });
  const ws = tempDir();
  assert.throws(() => Plan.build([{ workspace: ws, projects: [''] }]), { message: `workspace ${ws}: projects entries must be non-empty names` });
  assert.throws(() => Plan.build([{ workspace: ws, projects: [' \u0085'] }]), { message: `workspace ${ws}: projects entries must be non-empty names` });
});

test('TestBuildAmbiguousInverseRejected', () => {
  const wsA = tempDir();
  const wsB = tempDir();
  assert.throws(() => Plan.build([{ workspace: wsA, projects: ['acme-ops'] }, { workspace: wsB, projects: ['acme-ops'] }]), (err) => {
    assert.ok(err instanceof AmbiguityError);
    assert.deepEqual(err.workspaces, [wsA, wsB]);
    assert.equal(err.message, `project "acme-ops" is mapped under two workspaces (${wsA} and ${wsB}) — the project→workspace inverse must be a function; keep it in exactly one [workspace] section`);
    return true;
  });
});

test('TestBuildDuplicateWithinOneListRejected', () => {
  const ws = tempDir();
  assert.throws(() => Plan.build([{ workspace: ws, projects: ['e2e', 'e2e'] }]), (err) => {
    assert.ok(err instanceof DuplicateError);
    assert.equal(err.message, `project "e2e" is listed twice in workspace ${ws}'s projects array — remove the duplicate entry`);
    return true;
  });
});

test('TestViewsAreDeterministic', () => {
  const wsA = tempDir();
  const wsB = tempDir();
  const p = Plan.build([{ workspace: wsB, projects: ['b1', 'b2'] }, { workspace: wsA, projects: ['a1'] }]);
  for (let i = 0; i < 3; i++) {
    assert.equal(p.projects().join(','), 'b1,b2,a1');
    assert.equal(p.workspaces().join(','), wsB + ',' + wsA);
  }
});

test('TestWorkspaceForUnmappedTyped', () => {
  const p = Plan.build([{ workspace: tempDir(), projects: ['e2e'] }]);
  assert.throws(() => p.workspaceFor('ghostproj'), (err) => {
    assert.ok(err instanceof UnmappedError);
    assert.equal(err.message, 'project "ghostproj" is not mapped on this machine — placement needs a home: add a [workspace."<path>"] section listing "ghostproj" in cli.toml (`pf doctor` checks the mapping)');
    return true;
  });
  assert.equal(new UnmappedError('x', 'cli-a.toml').message.includes(' in cli-a.toml '), true);
});

test('TestNilPlanIsEmpty', () => {
  const p = Plan.empty();
  assert.ok(p.isEmpty());
  assert.throws(() => p.workspaceFor('x'), UnmappedError);
  assert.ok(p.equal(null));
  assert.ok(Plan.build([]).equal(p));
});

test('TestProjectsOf', () => {
  const wsA = tempDir();
  const wsB = tempDir();
  let p = Plan.build([{ workspace: wsA, projects: ['a1', 'a2'] }, { workspace: wsB, projects: ['b1'] }]);
  assert.deepEqual(p.projectsOf(wsA), ['a1', 'a2']);
  assert.deepEqual(p.projectsOf(wsB), ['b1']);
  assert.equal(p.projectsOf(tempDir()), null);
  const wsC = tempDir();
  p = Plan.build([{ workspace: wsC, projects: [] }]);
  assert.deepEqual(p.projectsOf(wsC), []);
});

test('TestMatchWorkspace', () => {
  const root = tempDir();
  const deep = join(root, 'deep');
  const other = tempDir();
  const p = Plan.build([
    { workspace: root, projects: ['p1'] },
    { workspace: deep, projects: ['p2'] },
    { workspace: other, projects: ['p3'] },
  ]);
  for (const [cwd, want] of [
    [root, root],
    [join(root, 'repos', 'x'), root],
    [deep, deep],
    [join(deep, 'capsules', 'g'), deep],
    [join(root, 'repos'), root],
    [other, other],
    [join(tempDir(), 'elsewhere'), ''],
    [dirname(root) + '-sibling', ''],
  ]) assert.equal(p.matchWorkspace(cwd!), want, cwd);
  assert.equal(p.matchWorkspace(root + '/capsules/../repos'), root);
  assert.equal(Plan.empty().matchWorkspace(root), '');
});

test('equal: order, projects and lengths all count', () => {
  const a = tempDir();
  const b = tempDir();
  const p1 = Plan.build([{ workspace: a, projects: ['x', 'y'] }, { workspace: b, projects: [] }]);
  assert.ok(p1.equal(Plan.build([{ workspace: a, projects: ['x', 'y'] }, { workspace: b, projects: [] }])));
  assert.ok(!p1.equal(Plan.build([{ workspace: b, projects: [] }, { workspace: a, projects: ['x', 'y'] }])));
  assert.ok(!p1.equal(Plan.build([{ workspace: a, projects: ['y', 'x'] }, { workspace: b, projects: [] }])));
  assert.ok(!p1.equal(Plan.empty()));
});

test('expandKey: an unknown home refuses a ~ key', () => {
  const saved = process.env.HOME;
  delete process.env.HOME;
  try {
    assert.throws(() => Plan.build([{ workspace: '~/x', projects: [] }]), { message: 'workspace key "~/x": cannot expand ~: home directory unknown' });
  } finally {
    process.env.HOME = saved;
  }
});
