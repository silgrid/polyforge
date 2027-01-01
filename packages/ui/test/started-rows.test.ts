// carries: packages/ui/src/session/session-activity.ts, packages/ui/src/session/model/session-groups.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Session, Workspace } from '@polyforge/contract';
import { groupSessions } from '../src/session/model/session-groups.ts';
import { withStarted } from '../src/session/session-activity.ts';
import type { SessionActivity } from '../src/session/session-activity.ts';

const row = (id: string, startedBy?: string): Session => ({ id, title: id, cwd: '/w/a', harness: 'pi', archived: false, workspace: '/w/a', general: false, startedBy });
const rows = [row('own'), row('a', 'own'), row('b', 'own'), row('other')];
const own = (activity: Record<string, SessionActivity>) => withStarted(id => activity[id], rows)('own');

test('a session shows that one it started waits for its user, whatever it does itself', () => {
  assert.equal(own({ a: 'running', b: 'awaiting' }), 'awaiting');
  assert.equal(own({ own: 'running', b: 'awaiting' }), 'awaiting');
});

test('a session at rest shows the work of those it started as background work, one at work its own', () => {
  assert.equal(own({ a: 'running' }), 'background');
  assert.equal(own({ own: 'unread', b: 'background' }), 'background');
  assert.equal(own({ own: 'running', a: 'running' }), 'running');
  assert.equal(own({ own: 'awaiting', a: 'running' }), 'awaiting');
});

test('those it started at rest change nothing, nor do sessions of others', () => {
  assert.equal(own({}), undefined);
  assert.equal(own({ own: 'unread', a: 'unread' }), 'unread');
  assert.equal(own({ a: 'unread', other: 'running' }), undefined);
});

const workspaces: Workspace[] = [{ id: 'workspace-a', path: '/w/a', name: 'A', bindings: [] }, { id: 'workspace-off', path: '/w/off', name: 'Off', bindings: [], disabled: true }];
const now = Date.now(), agent = { id: 'review', name: '代码审查' }, old = { modified: 1, lastMessageAt: 1 };
const at = (id: string, fields: Partial<Session> = {}): Session => ({ ...row(id), modified: now, lastMessageAt: now, ...fields });
const started = (id: string, fields: Partial<Session> = {}) => at(id, { startedBy: 'parent', ...fields });
const group = (sessions: Session[], { inUse = [], term = '', activity }: { inUse?: string[]; term?: string; activity?: (id: string) => SessionActivity | undefined } = {}) =>
  groupSessions({ sessions, workspaces, filter: { rules: ['draft'], showFiltered: false, days: 15 }, inUse: new Set(inUse), term, activity });
const listed = (groups: ReturnType<typeof group>) =>
  [...groups.workspaceGroups.flatMap(({ rows }) => rows), ...groups.agentRows, ...[...groups.deletedRows.values()].flat()].map(({ id }) => id);

test('what a listed session started without an agent is in no group and no number, while one with an agent is in agentGroups', () => {
  const groups = group([at('parent'), at('plain'), started('check'), started('pinned', { pinnedAt: 1 }), started('look', { agent }), started('old', old), started('draft')],
    { inUse: ['check', 'pinned'] });
  assert.deepEqual(listed(groups), ['parent', 'plain']);
  assert.deepEqual(groups.agentGroups.map(g => [g.id, g.recent.map(s => s.id)]), [['review', ['look']]]);
  assert.deepEqual([groups.shownCount, groups.filteredCount, groups.agedCount, groups.archivedCount], [2, 0, 0, 0]);
  assert.equal(groups.pickable.length, 7);
});

test('it is listed at its own place without the one that started it: archived, deleted, or one that edits an agent', () => {
  for (const parent of [[], [at('parent', { archived: true })]]) {
    const groups = group([...parent, started('check'), started('look', { agent }), started('old', old), started('draft')]);
    assert.deepEqual(groups.workspaceGroups.flatMap(({ rows }) => rows).map(({ id }) => id), ['check']);
    assert.deepEqual(groups.agentGroups.map(g => [g.id, g.recent.map(s => s.id)]), [['review', ['look']]]);
    assert.deepEqual(groups.agentRows, []);
  }
});

test('one archived is under 已归档, with the one that started it or by itself', () => {
  const groups = group([at('parent', { archived: true }), started('check', { archived: true }), started('look')]);
  assert.deepEqual(groups.archivedGroups.flatMap(({ rows }) => rows).map(({ id }) => id), ['parent', 'check']);
  assert.deepEqual(listed(groups), ['look']);
});

test('where the one that started it is old or hidden neither is listed, until one of them is in use', () => {
  for (const parent of [at('parent', old), at('parent', { title: 'draft' })]) {
    assert.deepEqual(listed(group([parent, started('check')])), []);
    assert.deepEqual(listed(group([parent, started('check')], { inUse: ['check'] })), ['parent']);
    assert.deepEqual(listed(group([parent, started('check')], { inUse: ['parent'] })), ['parent']);
  }
});

test('those of a disabled workspace are not listed, those of a deregistered one are, as before', () => {
  const off = { cwd: '/w/off', workspace: '/w/off' }, gone = { workspace: null, cwd: '/w/gone', deletedWorkspace: 'Gone' };
  assert.deepEqual(listed(group([at('parent', off), started('check', off)], { inUse: ['check'] })), []);
  assert.deepEqual(listed(group([at('parent', gone), started('check', gone)])), ['parent', 'check']);
});

test('a search finds a started one by itself, whatever its age, a hide rule or the one that started it', () => {
  const sessions = [started('old check', old), started('draft check', { agent })];
  for (const parent of [[], [at('parent')]]) assert.deepEqual(listed(group([...parent, ...sessions], { term: 'check' })), ['old check', 'draft check']);
  assert.deepEqual(listed(group([...sessions, started('archived check', { archived: true })], { term: 'archived' })), []);
});

test('startedGroups collects unarchived sub-agents per starter, splits live and done, and skips archived, blank, step and disabled ones', () => {
  const sessions = [
    at('parent'),
    at('other'),
    started('run-old', { lastMessageAt: 100 }),
    started('wait-new', { agent, lastMessageAt: 50 }),
    started('bg-mid', { lastMessageAt: 200 }),
    started('done-1', { lastMessageAt: 300 }),
    started('done-2', { agent, lastMessageAt: 400 }),
    started('arch', { archived: true, lastMessageAt: 500 }),
    started('blank', { blank: true, lastMessageAt: 600 }),
    started('step', { fromStep: { run: 'r1', step: 's1' }, lastMessageAt: 700 }),
    started('off', { workspace: '/w/off', cwd: '/w/off', lastMessageAt: 800 }),
  ];
  const states: Record<string, SessionActivity> = { 'run-old': 'running', 'wait-new': 'awaiting', 'bg-mid': 'background' };
  const groups = group(sessions, { activity: id => states[id] });
  const entry = groups.startedGroups.get('parent');
  assert.ok(entry);
  assert.equal(entry.total, 5);
  assert.equal(entry.running, 3);
  assert.equal(entry.awaiting, 1);
  assert.deepEqual(entry.live.map(s => s.id), ['wait-new', 'bg-mid', 'run-old']);
  assert.deepEqual(entry.done.map(s => s.id), ['done-2', 'done-1']);
  assert.equal(groups.startedGroups.get('other'), undefined);
});

test('startedGroups folds handed-over children into one entry and carries earlier children to the handed-over parent', () => {
  const sessions = [
    at('old-parent', { archived: true, handedTo: 'new-parent' }),
    at('new-parent'),
    at('c-first', { startedBy: 'old-parent', archived: true, handedTo: 'c-second', lastMessageAt: 10 }),
    at('c-second', { startedBy: 'old-parent', lastMessageAt: 20 }),
    at('c-arch-1', { startedBy: 'old-parent', archived: true, handedTo: 'c-arch-2', lastMessageAt: 30 }),
    at('c-arch-2', { startedBy: 'old-parent', archived: true, lastMessageAt: 40 }),
    at('c-gone', { startedBy: 'old-parent', archived: true, handedTo: 'missing', lastMessageAt: 50 }),
    at('c-new', { startedBy: 'new-parent', lastMessageAt: 60 }),
  ];
  const groups = group(sessions, { activity: id => id === 'c-second' ? 'running' : undefined });
  assert.equal(groups.startedGroups.get('old-parent'), undefined);
  const entry = groups.startedGroups.get('new-parent');
  assert.ok(entry);
  assert.equal(entry.total, 2);
  assert.equal(entry.running, 1);
  assert.equal(entry.awaiting, 0);
  assert.deepEqual(entry.live.map(s => s.id), ['c-second']);
  assert.deepEqual(entry.done.map(s => s.id), ['c-new']);
});
