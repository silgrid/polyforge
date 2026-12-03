// carries: v0.3.0/client/src/renderer/settings/aihub-first-use.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { firstUseProfile, suggestedProject } from '../src/renderer/settings/aihub-first-use.ts';
import type { HostAihub } from '../src/renderer/settings/aihub-client.ts';
import type { WorkspaceIndex } from '../src/shared/workspaces.ts';

const hub: HostAihub = { supported: true, identity: 'builtin', enabled: true, state: 'running', dataPath: null, snapshots: [],
  admin: { userId: 'usr_owner', displayName: '张三' } };
const index = (extra: Partial<WorkspaceIndex> = {}): WorkspaceIndex => ({ root: '/workspace', hostRoot: null, unregistered: [],
  workspaces: [{ path: '/workspace/work', name: 'work', bindings: [] }],
  cells: [{ profile: 'default', state: 'serving', configHash: 'sha', builtin: 'running' }, { profile: 'public', state: 'serving', configHash: 'p' }],
  ...extra });

test('the first use: the built-in AIHub runs and nothing maps a project of it', () => {
  assert.equal(firstUseProfile(hub, index()), 'default');
  // Another Cell's bindings do not count.
  assert.equal(firstUseProfile(hub, index({ workspaces: [{ path: '/workspace/work', name: 'work', bindings: [{ profile: 'public', projects: ['web'] }] }] })), 'default');
  // A workspace or an unregistered directory bound to it ends it.
  assert.equal(firstUseProfile(hub, index({ workspaces: [{ path: '/workspace/work', name: 'work', bindings: [{ profile: 'default', projects: ['notes'] }] }] })), undefined);
  assert.equal(firstUseProfile(hub, index({ unregistered: [{ path: '/workspace/old', profile: 'default', projects: ['notes'] }] })), undefined);
});

test('no first use while the hub is not running, a start or stop runs, the host has none, or the index is unknown', () => {
  for (const state of ['starting', 'stopped', 'failed', 'disabled', 'unknown'] as const) assert.equal(firstUseProfile({ ...hub, state }, index()), undefined, state);
  assert.equal(firstUseProfile({ ...hub, pending: 'stop' }, index()), undefined);
  assert.equal(firstUseProfile({ ...hub, supported: false }, index()), undefined);
  assert.equal(firstUseProfile({ ...hub, identity: 'foreign' }, index()), undefined);
  assert.equal(firstUseProfile(undefined, index()), undefined);
  assert.equal(firstUseProfile(hub, undefined), undefined);
  assert.equal(firstUseProfile(hub, index({ unavailable: 'pf failed' })), undefined);
  // A remote host off by default: its default Cell is pf's placeholder, not the built-in AIHub.
  assert.equal(firstUseProfile(hub, index({ cells: [{ profile: 'default', state: 'degraded', configHash: 'sha', placeholder: true }] })), undefined);
  assert.equal(firstUseProfile(hub, index({ cells: [{ profile: 'default', state: 'serving', configHash: null, builtin: 'running', unreadable: true }] })), undefined);
});

test('the project name offered for a folder is a valid AIHub project name, or none', () => {
  assert.equal(suggestedProject('work'), 'work');
  assert.equal(suggestedProject('My Notes'), 'my-notes');
  assert.equal(suggestedProject('polyforge_286.v2'), 'polyforge_286-v2');
  assert.equal(suggestedProject('--Alpha  Beta--'), 'alpha-beta');
  assert.equal(suggestedProject('数据 2026'), '2026');
  assert.equal(suggestedProject('笔记'), undefined);
  assert.equal(suggestedProject('...'), undefined);
  assert.equal(suggestedProject('a'.repeat(50)), 'a'.repeat(40));
  assert.equal(suggestedProject(`${'a'.repeat(39)} b`), 'a'.repeat(39));
});
