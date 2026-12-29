// carries: packages/contract/src/workspaces.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { matchWorkspace, takenProjects } from '../src/workspaces.ts';

test('matchWorkspace: the registered path that equals cwd or holds it, the longest winning', { timeout: 10_000 }, () => {
  const list = [{ path: '/w/a' }, { path: '/w/a/b' }, { path: '/w/ab' }, { path: '/r/' }];
  const expected: [string, string | undefined][] = [
    ['/w/a', '/w/a'], ['/w/a/b/c', '/w/a/b'], ['/w/ab', '/w/ab'], ['/w/abc', undefined], ['/w', undefined],
    ['/r/x', '/r/'], ['/r', undefined], ['/elsewhere', undefined],
  ];
  for (const [cwd, path] of expected) assert.equal(matchWorkspace(list, cwd), path, cwd);
});

test('takenProjects: what a Cell maps to other directories, registered ones by name', { timeout: 10_000 }, () => {
  const index = {
    workspaces: [
      { id: 'workspace-a', path: '/w/a', name: 'a', bindings: [{ profile: 'default', projects: ['p1'] }, { profile: 'other', projects: ['p2'] }] },
      { id: 'workspace-b', path: '/w/b', name: 'b', bindings: [{ profile: 'default', projects: ['p3'] }] },
    ],
    unregistered: [{ path: '/w/c', profile: 'default', projects: ['p4'] }],
  };
  assert.deepEqual([...takenProjects(index, 'default', '/w/b')], [['p1', { path: '/w/a', name: 'a' }], ['p4', { path: '/w/c', name: null }]]);
  assert.deepEqual([...takenProjects(index, 'other')], [['p2', { path: '/w/a', name: 'a' }]]);
});
