// carries: packages/contract/src/workspaces.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { matchWorkspace, takenProjects } from '../src/workspaces.ts';
import { workspaceBrowse, workspaceFolder, workspaceFolderDeleted } from '../src/index.ts';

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
      { path: '/w/a', name: 'a', bindings: [{ profile: 'default', projects: ['p1'] }, { profile: 'other', projects: ['p2'] }] },
      { path: '/w/b', name: 'b', bindings: [{ profile: 'default', projects: ['p3'] }] },
    ],
    unregistered: [{ path: '/w/c', profile: 'default', projects: ['p4'] }],
  };
  assert.deepEqual([...takenProjects(index, 'default', '/w/b')], [['p1', { path: '/w/a', name: 'a' }], ['p4', { path: '/w/c', name: null }]]);
  assert.deepEqual([...takenProjects(index, 'other')], [['p2', { path: '/w/a', name: 'a' }]]);
});

test('browse and folder replies parse strict shapes and reject invalid ones', () => {
  const ref = { path: '/w/a', name: 'a' };
  const entries = [
    { state: 'ok', name: 'a', path: '/w/a', enterable: true, link: true },
    { state: 'registered', workspace: ref, name: 'b', path: '/w/b', enterable: true },
    { state: 'protected', reason: 'mac-home', name: 'c', path: '/w/c', enterable: false },
    { state: 'contains-registered', workspaces: [ref], name: 'd', path: '/w/d', enterable: true },
    { state: 'inside-registered', workspace: ref, name: 'e', path: '/w/e', enterable: true },
    { state: 'protected', reason: 'name-invalid', name: 'f"g', path: '/w/f"g', enterable: true },
  ];
  const browse = { state: 'protected', reason: 'root', path: '/', home: '/home/example', parent: null, hidden: false, truncated: false, entries };
  assert.deepEqual(workspaceBrowse(browse), browse);
  assert.equal(workspaceBrowse({ ...browse, state: 'ok', entries: [], truncated: true, parent: '/w' }).parent, '/w');
  const quoted = { ...browse, path: '/w/f"g', parent: '/w', entries: [{ state: 'protected', reason: 'name-invalid', name: 'f"g', path: '/w/f"g', enterable: true }] };
  assert.deepEqual(workspaceBrowse(quoted), quoted);
  assert.deepEqual(workspaceFolder({ state: 'registered', workspace: ref, path: '/w/a' }),
    { state: 'registered', workspace: ref, path: '/w/a' });
  assert.deepEqual(workspaceFolderDeleted({ deleted: true, path: '/w/a' }), { deleted: true, path: '/w/a' });
  for (const broken of [
    { ...browse, state: 'gone' },
    { ...browse, state: 'protected', reason: 'other' },
    { ...browse, home: 'relative' },
    { ...browse, parent: undefined },
    { ...browse, hidden: 'no' },
    { ...browse, entries: [{ ...entries[0], enterable: 'yes' }] },
    { ...browse, entries: [{ ...entries[1], workspace: { path: '/w/b', name: '' } }] },
    { ...browse, entries: [{ ...entries[3], workspaces: [] }] },
    { ...browse, entries: [{ ...entries[0], path: '/w/../x' }] },
    { ...browse, entries: [{ ...entries[0], path: '/w/\0x' }] },
    { ...browse, entries: [{ ...entries[0], path: 'relative' }] },
    { ...browse, entries: [{ ...entries[0], link: 'yes' }] },
    { ...browse, entries: [{ ...entries[0], name: 'a/b' }] },
    { ...browse, entries: [{ ...entries[0], name: 'x'.repeat(256) }] },
  ]) assert.throws(() => workspaceBrowse(broken), /无效的工作空间数据/, JSON.stringify(broken));
  assert.throws(() => workspaceFolder({ state: 'ok', path: 'relative' }), /无效的工作空间数据/);
  assert.throws(() => workspaceFolder({ state: 'ok', path: '/w/a"b' }), /无效的工作空间数据/);
  for (const broken of [{ deleted: true, path: 'relative' }, { deleted: true, path: '/w/../x' }, { deleted: false, path: '/w/a' },
    { deleted: true, path: '/w/a\0b' }, { path: '/w/a' }]) {
    assert.throws(() => workspaceFolderDeleted(broken), /无效的工作空间数据/, JSON.stringify(broken));
  }
});
