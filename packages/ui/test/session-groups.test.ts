// carries: packages/ui/src/session/model/session-groups.ts, packages/ui/src/kit/session-filter.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Session, Workspace } from '@polyforge/contract';
import { agentsKey, groupSessions, placeLabel } from '../src/session/model/session-groups.ts';

const row = (id: string, fields: Partial<Session> = {}): Session => ({
  id, title: id, cwd: '/w/a', harness: 'pi', archived: false, workspace: '/w/a', general: false, lastMessageAt: 1, ...fields,
});
const workspaces: Workspace[] = [
  { id: 'workspace-a', path: '/w/a', name: 'A', bindings: [] }, { id: 'workspace-off', path: '/w/off', name: 'Off', bindings: [], disabled: true },
];
const group = (sessions: Session[], { rules = [], term = '', inUse = [], days = 0, spaces = workspaces }:
  { rules?: string[]; term?: string; inUse?: string[]; days?: number; spaces?: Workspace[] } = {}) =>
  groupSessions({ sessions, workspaces: spaces, filter: { rules, showFiltered: false, days }, inUse: new Set(inUse), term });
const talk = { workspace: null, general: true, cwd: '/w' };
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
  assert.deepEqual(groups.agentRows, []);
  assert.deepEqual(groups.groupKeys, ['w:/w/a', 'd:/tmp/x', 'x:Gone', agentsKey]);
  assert.equal(groups.shownCount, 7);
});

test('the sessions on duty are apart from the others of 智能体, by agent and workspace, whatever their age and the hide rules', () => {
  const spaces: Workspace[] = [...workspaces, { id: 'workspace-b', path: '/w/b', name: 'B', bindings: [] }];
  const duty = (id: string, name: string, fields: Partial<Session> = {}) => row(id, { agent: { id: name, name }, onDuty: true, modified: 1, ...fields });
  const sessions = [duty('z-b', 'z', { workspace: '/w/b', lastMessageAt: 9 }), duty('z-a', 'z', { pinnedAt: 1 }), duty('hidden', 'a', { title: 'draft' }),
    duty('off', 'a', { workspace: '/w/off' }), duty('root', 'b', { ...talk, title: 'b' }), row('own', { agent: { id: 'z', name: 'z' }, lastMessageAt: Date.now() }),
    row('sent', { agent: { id: 'z', name: 'z' }, startedBy: 'z-a', lastMessageAt: Date.now() })];
  const groups = group(sessions, { spaces, rules: ['draft'], days: 15 });
  assert.deepEqual(ids(groups.dutyRows), ['hidden', 'root', 'z-a', 'z-b']);
  assert.deepEqual(ids(groups.agentRows), ['own']);
  assert.deepEqual(ids(groups.started.get('z-a')!), ['sent']);
  assert.equal(groups.shownCount, 5);
  assert.equal(groups.pickable.length, 6);
  assert.deepEqual(['z-a', 'root'].map(id => placeLabel(sessions.find(item => item.id === id)!, spaces)), ['z · A', '对话']);
  assert.deepEqual(group(sessions, { spaces, term: 'z · b' }).groupKeys, [agentsKey]);
});

test('a search finds what a session on duty started, however old and though the one on duty does not match', () => {
  const sessions = [row('watch', { agent: { id: 'z', name: 'z' }, onDuty: true }), row('draft sent', { startedBy: 'watch', modified: 1 })];
  const groups = group(sessions, { rules: ['draft'], days: 15, term: 'sent' });
  assert.deepEqual(groups.dutyRows, []);
  assert.deepEqual(groups.workspaceGroups.map(item => ids(item.rows)), [['draft sent']]);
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

test("a project's name finds the sessions of its workspace", () => {
  const spaces: Workspace[] = [
    { id: 'workspace-shop', path: '/w/shop', name: '商城', bindings: [{ profile: 'team', projects: ['Admin', 'api'] }, { profile: 'lab', projects: ['web'] }] },
    { id: 'workspace-a', path: '/w/a', name: 'A', bindings: [{ profile: 'lab', projects: ['notes'] }] },
  ];
  const sessions = [row('one', { workspace: '/w/shop', cwd: '/w/shop' }), row('two', { workspace: '/w/shop', cwd: '/w/shop', archived: true }),
    row('three'), row('talk', talk), row('loose', { workspace: null, cwd: '/tmp/x' })];
  for (const term of ['admin', 'web']) {
    const found = group(sessions, { term, spaces });
    assert.deepEqual(found.groupKeys, ['w:/w/shop'], term);
    assert.deepEqual(ids(found.workspaceGroups[0].rows), ['one'], term);
    assert.deepEqual(found.archivedGroups.map(item => ids(item.rows)), [['two']], term);
    assert.equal(found.shownCount, 1, term);
  }
  assert.equal(group(sessions, { term: 'team', spaces }).shownCount, 0);
});

test('pinned sessions come first in their group, the earliest pin on top, whatever their latest message', () => {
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

const review = { agent: { id: 'review', name: '代码审查' } }, docs = { agent: { id: 'docs', name: '写文档' } };

test('a session of an agent is listed under 智能体 only, the pinned first', () => {
  const groups = group([row('plain'), row('old', { ...review, lastMessageAt: 1 }), row('new', { ...review, lastMessageAt: 5 }),
    row('talk', talk), row('talk of docs', { ...talk, ...docs, lastMessageAt: 3 }), row('pinned', { ...docs, lastMessageAt: 1, pinnedAt: 1 }),
    row('loose', { ...review, workspace: null, cwd: '/tmp/x', lastMessageAt: 2 }), row('blank', { ...review, blank: true })]);
  assert.deepEqual(ids(groups.agentRows), ['pinned', 'new', 'talk of docs', 'loose', 'old']);
  assert.deepEqual(ids(groups.workspaceGroups[0].rows), ['plain']);
  assert.deepEqual(ids(groups.generalRows), ['talk']);
  assert.equal(groups.directoryRows.size, 0);
  assert.deepEqual(groups.groupKeys, ['w:/w/a', agentsKey]);
  assert.equal(groups.shownCount, 7);
  assert.equal(groups.pickable.length, 7);
});

test('an archived session of an agent is under 智能体 in 已归档, one of a deregistered workspace stays in that workspace', () => {
  const gone = { workspace: null, cwd: '/w/gone', deletedWorkspace: 'Gone' };
  const groups = group([row('kept', review), row('archived', { archived: true }), row('archived review', { ...review, archived: true, lastMessageAt: 3 }),
    row('archived docs', { ...talk, ...docs, archived: true, lastMessageAt: 2 }), row('gone', { ...gone, ...review })]);
  assert.deepEqual(ids(groups.agentRows), ['kept']);
  assert.deepEqual(ids(groups.deletedRows.get('Gone')!), ['gone']);
  assert.deepEqual(groups.archivedGroups.map(item => [item.key, item.label, ids(item.rows)]),
    [[agentsKey, '智能体', ['archived review', 'archived docs']], ['w:/w/a', 'A', ['archived']]]);
});

test('a session of an agent in a disabled workspace is not listed', () => {
  const groups = group([row('off', { ...review, workspace: '/w/off' }), row('off archived', { ...review, workspace: '/w/off', archived: true })]);
  assert.deepEqual(groups.agentRows, []);
  assert.deepEqual([groups.pickable.length, groups.archivedCount], [0, 0]);
});

test('a search finds the sessions of an agent by its name, and leaves 智能体 out when none matches', () => {
  const sessions = [row('one', review), row('two', docs), row('plain')];
  const found = group(sessions, { term: '代码审查' });
  assert.deepEqual(ids(found.agentRows), ['one']);
  assert.deepEqual(found.groupKeys, [agentsKey]);
  assert.deepEqual(group(sessions, { term: 'plain' }).groupKeys, ['w:/w/a']);
});

test('the place of a session names its agent and workspace, or the agent alone outside any workspace', () => {
  assert.equal(placeLabel(row('one', review), workspaces), '代码审查 · A');
  assert.equal(placeLabel(row('two', { ...talk, ...docs }), workspaces), '写文档');
  assert.equal(placeLabel(row('plain'), workspaces), 'A');
  assert.equal(placeLabel(row('talk', talk), workspaces), '对话');
});

test('the place of a session names its project too, where its workspace has several', () => {
  const bound = (...projects: string[]) => [{ ...workspaces[0]!, bindings: [{ profile: 'gmi', projects }] }];
  const place = (at: Workspace[], project?: string) => placeLabel(row('one', { agent: { ...review.agent, project } }), at);
  assert.equal(place(bound('polyforge', '网关'), 'gmi/网关'), '代码审查 · 网关 · A');
  assert.equal(place(bound('polyforge', '网关')), '代码审查 · A');
  assert.equal(place(bound('polyforge'), 'gmi/polyforge'), '代码审查 · A');
});

const started = { startedBy: 'parent' };

test('a session another one started is listed below that one only, whatever its own place, age or hide rule', () => {
  const groups = group([row('parent', { modified: Date.now() }), row('plain', { modified: Date.now() }), row('old', { ...started, modified: 1, lastMessageAt: 1 }),
    row('draft', { ...started, ...review, lastMessageAt: 3 }), row('pinned', { ...started, lastMessageAt: 2, pinnedAt: 1 }), row('archived', { ...started, archived: true })],
  { rules: ['draft'], days: 15 });
  assert.deepEqual([...groups.started].map(([id, rows]) => [id, ids(rows)]), [['parent', ['pinned', 'draft', 'old']]]);
  assert.deepEqual(ids(groups.workspaceGroups[0].rows), ['parent', 'plain']);
  assert.deepEqual(groups.agentRows, []);
  assert.deepEqual([groups.shownCount, groups.filteredCount, groups.agedCount, groups.archivedCount], [2, 0, 0, 1]);
  assert.equal(groups.pickable.length, 5);
});

test('a search lists a started session by itself, and what is below the other one stays known', () => {
  const sessions = [row('parent'), row('old check', { ...started, modified: 1 }), row('check', { ...started, ...review, lastMessageAt: 2 })];
  const found = group(sessions, { term: 'check', days: 15 });
  assert.deepEqual(ids(found.workspaceGroups[0].rows), ['old check']);
  assert.deepEqual(ids(found.agentRows), ['check']);
  assert.deepEqual(ids(found.started.get('parent')!), ['check', 'old check']);
});

test('a started session is listed at its own place while the one that started it is not listed', () => {
  const children = [row('check', { ...started, modified: Date.now() }), row('look', { ...started, ...review, modified: Date.now() })];
  for (const parent of [[], [row('parent', { archived: true })], [row('parent', { modified: 1 })]]) {
    const groups = group([...parent, ...children], { days: 15 });
    assert.equal(groups.started.size, 0);
    assert.deepEqual(ids(groups.workspaceGroups[0].rows), ['check']);
    assert.deepEqual(ids(groups.agentRows), ['look']);
  }
  const gone = { workspace: null, cwd: '/w/gone', deletedWorkspace: 'Gone' };
  assert.deepEqual(ids(group([row('parent', gone), row('check', { ...gone, ...started })]).deletedRows.get('Gone')!), ['parent', 'check']);
});
