// carries: packages/ui/src/session/model/session-groups.ts, packages/ui/src/kit/session-filter.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Session, Workspace } from '@polyforge/contract';
import { groupSessions } from '../src/session/model/session-groups.ts';

const row = (id: string, fields: Partial<Session> = {}): Session => ({
  id, title: id, cwd: '/w/a', harness: 'pi', archived: false, workspace: '/w/a', general: false, lastMessageAt: 1, ...fields,
});
const workspaces: Workspace[] = [
  { id: 'workspace-a', path: '/w/a', name: 'A', bindings: [] }, { id: 'workspace-off', path: '/w/off', name: 'Off', bindings: [], disabled: true },
];
const group = (sessions: Session[], { rules = [], term = '', inUse = [], days = 0 }: { rules?: string[]; term?: string; inUse?: string[]; days?: number } = {}) =>
  groupSessions({ sessions, workspaces, filter: { rules, showFiltered: false, days }, inUse: new Set(inUse), term });
const ids = (rows: readonly Session[]) => rows.map(item => item.id);

test('each session is listed at its place, the latest message first', () => {
  const groups = group([
    row('old', { lastMessageAt: 1 }), row('new', { lastMessageAt: 3 }), row('just-made', { lastMessageAt: undefined }), row('middle', { lastMessageAt: 2 }),
    row('talk', { workspace: null, general: true, cwd: '/w' }),
    row('loose', { workspace: null, cwd: '/tmp/x' }),
    row('gone', { workspace: null, cwd: '/w/gone', deletedWorkspace: 'Gone' }),
  ]);
  assert.deepEqual(groups.workspaceGroups.map(item => [item.path, ids(item.rows)]), [['/w/a', ['just-made', 'new', 'middle', 'old']]]);
  assert.deepEqual(ids(groups.generalRows), ['talk']);
  assert.deepEqual([...groups.directoryRows].map(([cwd, rows]) => [cwd, ids(rows)]), [['/tmp/x', ['loose']]]);
  assert.deepEqual([...groups.deletedRows].map(([name, rows]) => [name, ids(rows)]), [['Gone', ['gone']]]);
  assert.deepEqual(groups.groupKeys, ['w:/w/a', 'd:/tmp/x', 'x:Gone']);
  assert.equal(groups.shownCount, 7);
});

test('an archived session is listed under 已归档 only', () => {
  const groups = group([row('kept'), row('archived', { archived: true })]);
  assert.deepEqual(ids(groups.workspaceGroups[0].rows), ['kept']);
  assert.deepEqual(ids(groups.pickable), ['kept']);
  assert.deepEqual(groups.archivedGroups.map(item => [item.key, item.label, ids(item.rows)]), [['w:/w/a', 'A', ['archived']]]);
  assert.equal(groups.archivedCount, 1);
});

test('a session nothing was said in is in no group, picker or count, open in a tab or not', () => {
  const groups = group([row('kept'), row('blank', { blank: true }), row('blank-open', { blank: true }), row('blank-archived', { blank: true, archived: true })],
    { rules: ['blank'], inUse: ['blank-open'] });
  assert.deepEqual(ids(groups.workspaceGroups[0].rows), ['kept']);
  assert.deepEqual(ids(groups.pickable), ['kept']);
  assert.deepEqual([groups.shownCount, groups.filteredCount, groups.archivedCount, groups.archivedGroups], [1, 0, 0, []]);
});

test('a disabled workspace and its sessions are not listed, archived ones and pickers included', () => {
  const groups = group([row('off', { workspace: '/w/off' }), row('off-archived', { workspace: '/w/off', archived: true })]);
  assert.deepEqual(groups.workspaceGroups.map(item => item.path), ['/w/a']);
  assert.equal(groups.shownCount, 0);
  assert.deepEqual(groups.pickable, []);
  assert.equal(groups.archivedCount, 0);
});

test('a hide rule leaves a session in use listed', () => {
  const groups = group([row('draft one'), row('draft two'), row('plain')], { rules: ['draft'], inUse: ['draft two'] });
  assert.deepEqual(ids(groups.workspaceGroups[0].rows), ['draft two', 'plain']);
  assert.equal(groups.filteredCount, 1);
});

test('a search lists only the groups it matches', () => {
  const groups = group([row('one'), row('loose', { workspace: null, cwd: '/tmp/x' })], { term: 'loose' });
  assert.deepEqual(groups.groupKeys, ['d:/tmp/x']);
});

test('pinned sessions come first in their group, the earliest pin on top, whatever their latest message', () => {
  const talk = { workspace: null, general: true, cwd: '/w' };
  const sessions = [
    row('second', { lastMessageAt: 9, pinnedAt: 20 }), row('new', { lastMessageAt: 8 }), row('first', { lastMessageAt: 2, pinnedAt: 10 }), row('old', { lastMessageAt: 1 }),
    row('talk new', { ...talk, lastMessageAt: 5 }), row('talk pinned', { ...talk, lastMessageAt: 3, pinnedAt: 30 }),
  ];
  const groups = group(sessions);
  assert.deepEqual(ids(groups.workspaceGroups[0].rows), ['first', 'second', 'new', 'old']);
  assert.deepEqual(ids(groups.generalRows), ['talk pinned', 'talk new']);
  assert.deepEqual(ids(group(sessions, { term: 'e' }).workspaceGroups[0].rows), ['second', 'new']);
});

test('a pinned session stays listed however old it is and whatever hide rule its name meets, and is in neither count', () => {
  const modified = Date.now() - 40 * 24 * 60 * 60 * 1000;
  const groups = group([row('draft pinned', { pinnedAt: 1 }), row('draft'), row('aged pinned', { modified, pinnedAt: 2 }), row('aged', { modified }), row('plain')],
    { rules: ['draft'], days: 15 });
  assert.deepEqual(ids(groups.workspaceGroups[0].rows), ['draft pinned', 'aged pinned', 'plain']);
  assert.deepEqual([groups.filteredCount, groups.agedCount], [1, 1]);
});

test('a pinned session does not move its directory up', () => {
  const groups = group([row('x new', { workspace: null, cwd: '/tmp/x', lastMessageAt: 9 }),
    row('y new', { workspace: null, cwd: '/tmp/y', lastMessageAt: 5 }), row('y pinned', { workspace: null, cwd: '/tmp/y', lastMessageAt: 1, pinnedAt: 1 })]);
  assert.deepEqual([...groups.directoryRows].map(([cwd, rows]) => [cwd, ids(rows)]), [['/tmp/x', ['x new']], ['/tmp/y', ['y pinned', 'y new']]]);
});

test('a pin counts for nothing in 已归档 and in a deregistered workspace', () => {
  const gone = { workspace: null, cwd: '/w/gone', deletedWorkspace: 'Gone' };
  const groups = group([row('archived old', { archived: true, lastMessageAt: 1, pinnedAt: 1 }), row('archived new', { archived: true, lastMessageAt: 2 }),
    row('gone old', { ...gone, lastMessageAt: 1, pinnedAt: 1 }), row('gone new', { ...gone, lastMessageAt: 2 }),
    row('gone aged', { ...gone, modified: 1, pinnedAt: 1 })], { days: 15 });
  assert.deepEqual(ids(groups.archivedGroups[0].rows), ['archived new', 'archived old']);
  assert.deepEqual(ids(groups.deletedRows.get('Gone')!), ['gone new', 'gone old']);
  assert.equal(groups.agedCount, 1);
});
