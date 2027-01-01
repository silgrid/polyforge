// carries: packages/ui/src/session/model/session-groups.ts, packages/ui/src/kit/session-filter.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Agent, Session, Workspace } from '@polyforge/contract';
import { agentsKey, groupSessions, placeLabel, recentAgentLimit, stepStarter, workspaceProjectLabel } from '../src/session/model/session-groups.ts';
import type { ActivityOf, SessionActivity } from '../src/session/session-activity.ts';

const row = (id: string, fields: Partial<Session> = {}): Session => ({
  id, title: id, cwd: '/w/a', harness: 'pi', archived: false, workspace: '/w/a', general: false, lastMessageAt: 1, ...fields,
});
const workspaces: Workspace[] = [
  { id: 'workspace-a', path: '/w/a', name: 'A', bindings: [] }, { id: 'workspace-off', path: '/w/off', name: 'Off', bindings: [], disabled: true },
];
const group = (sessions: Session[], { rules = [], term = '', inUse = [], days = 0, spaces = workspaces, agents, activity }:
  { rules?: string[]; term?: string; inUse?: string[]; days?: number; spaces?: Workspace[]; agents?: Pick<Agent, 'id' | 'name' | 'builtin' | 'onDuty' | 'origin'>[]; activity?: ActivityOf } = {}) =>
  groupSessions({ sessions, workspaces: spaces, filter: { rules, showFiltered: false, days }, inUse: new Set(inUse), term, agents, activity });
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
  assert.deepEqual(groups.groupKeys, ['w:/w/a', 'd:/tmp/x', 'x:Gone']);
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
  assert.deepEqual(groups.agentRows, []);
  assert.deepEqual(ids(group(sessions, { spaces, rules: ['draft'], days: 15, term: 'own' }).agentRows), ['own']);
  assert.equal(groups.shownCount, 4);
  assert.equal(groups.pickable.length, 6);
  assert.deepEqual(['z-a', 'root'].map(id => placeLabel(sessions.find(item => item.id === id)!, spaces)), ['z · A', '对话']);
  assert.deepEqual(group(sessions, { spaces, term: 'z · b' }).groupKeys, []);
});

test('the liaison is in agentGroups, but in no other list of sessions, archived or not, and not to be picked', () => {
  const liaison: Partial<Session> = { agent: { id: 'liaison', name: '联络员' }, onDuty: true, ...talk };
  const groups = group([row('own'), row('now', liaison), row('before', { ...liaison, archived: true })], { term: '' });
  assert.deepEqual(ids(groups.pickable), ['own']);
  assert.deepEqual([groups.dutyRows, groups.agentRows, groups.generalRows].flatMap(ids), []);
  assert.equal(groups.archivedCount, 0);
  assert.equal(groups.agentGroups.length, 1);
  assert.equal(groups.agentGroups[0]!.id, 'liaison');
  assert.deepEqual(ids(groups.agentGroups[0]!.duty), ['now']);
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
  const sessions = [row('plain'), row('old', { ...review, lastMessageAt: 1 }), row('new', { ...review, lastMessageAt: 5 }),
    row('talk', talk), row('talk of docs', { ...talk, ...docs, lastMessageAt: 3 }), row('pinned', { ...docs, lastMessageAt: 1, pinnedAt: 1 }),
    row('loose', { ...review, workspace: null, cwd: '/tmp/x', lastMessageAt: 2 }), row('blank', { ...review, blank: true })];
  const groups = group(sessions);
  assert.deepEqual(groups.agentRows, []);
  assert.deepEqual(groups.agentGroups.map(g => [g.id, ids(g.recent)]), [['review', ['new', 'loose', 'old']], ['docs', ['pinned', 'talk of docs']]]);
  assert.deepEqual(ids(group(sessions, { term: 'pi' }).agentRows), ['pinned', 'new', 'talk of docs', 'loose', 'old']);
  assert.deepEqual(ids(groups.workspaceGroups[0].rows), ['plain']);
  assert.deepEqual(ids(groups.generalRows), ['talk']);
  assert.equal(groups.directoryRows.size, 0);
  assert.deepEqual(groups.groupKeys, ['w:/w/a']);
  assert.equal(groups.shownCount, 2);
  assert.equal(groups.pickable.length, 7);
});

test('an archived session of an agent is under 智能体 in 已归档, one of a deregistered workspace stays in that workspace', () => {
  const gone = { workspace: null, cwd: '/w/gone', deletedWorkspace: 'Gone' };
  const groups = group([row('kept', review), row('archived', { archived: true }), row('archived review', { ...review, archived: true, lastMessageAt: 3 }),
    row('archived docs', { ...talk, ...docs, archived: true, lastMessageAt: 2 }), row('gone', { ...gone, ...review })]);
  assert.deepEqual(groups.agentRows, []);
  assert.deepEqual(groups.agentGroups.map(g => [g.id, ids(g.recent)]), [['review', ['kept']]]);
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
  assert.deepEqual(found.groupKeys, []);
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

test('what a step sent out is left out of the list, a search still finds it, and it says which step that was', () => {
  const sent = row('look it over', { startedBy: 'gone', fromStep: { run: 'note · run_8', step: 'write' } }), sessions = [row('plain'), sent];
  assert.deepEqual(ids(group(sessions).workspaceGroups[0]!.rows), ['plain']);
  assert.deepEqual(ids(group(sessions, { term: 'look' }).workspaceGroups[0]!.rows), ['look it over']);
  assert.deepEqual([stepStarter(sent), stepStarter({ ...sent, fromStep: {} }), stepStarter(row('plain'))],
    ['由 note · run_8 的步骤 write 派出', '派它的步骤已经不在了', undefined]);
});

test('agentGroups folds each agent into one row across manual, started, general and liaison sessions, excluding step-started, archived and disabled workspaces', () => {
  const old = Date.now() - 40 * 86_400_000;
  const sessions = [
    row('parent'),
    row('r-manual', { ...review, lastMessageAt: 100 }),
    row('r-started', { ...review, startedBy: 'parent', lastMessageAt: 200 }),
    row('r-talk', { ...review, ...talk, lastMessageAt: 150 }),
    row('r-old', { ...review, lastMessageAt: 50, modified: old }),
    row('r-step', { ...review, startedBy: 'gone', fromStep: { run: 'r1', step: 'review' }, lastMessageAt: 300 }),
    row('r-archived', { ...review, archived: true, lastMessageAt: 400 }),
    row('r-off', { ...review, workspace: '/w/off', lastMessageAt: 500 }),
    row('r-gone', { ...review, workspace: null, cwd: '/w/gone', deletedWorkspace: 'Gone', lastMessageAt: 600 }),
    row('r-blank', { ...review, blank: true, lastMessageAt: 700 }),
    row('r-continued', { ...review, continued: true, lastMessageAt: 800 }),
    row('l-now', { agent: { id: 'liaison', name: '联络员' }, onDuty: true, ...talk, lastMessageAt: 10 }),
    row('l-arch', { agent: { id: 'liaison', name: '联络员' }, onDuty: true, ...talk, archived: true, lastMessageAt: 20 }),
    row('d-deleted', { agent: { id: 'removed', name: '已删智能体' }, lastMessageAt: 90 }),
  ];
  const states: Record<string, SessionActivity> = { 'r-started': 'awaiting', 'r-manual': 'running' };
  const agents = [
    { id: 'review', name: '新名字审查', builtin: true, onDuty: false },
    { id: 'liaison', name: '联络员', builtin: true, onDuty: true },
    { id: 'unused', name: '没会话的', builtin: false, onDuty: false },
  ];
  const groups = group(sessions, { days: 15, agents, activity: id => states[id] });
  assert.deepEqual(groups.agentGroups.map(g => g.id), ['liaison', 'review', 'removed']);

  const liaisonGroup = groups.agentGroups[0]!;
  assert.equal(liaisonGroup.name, '联络员');
  assert.equal(liaisonGroup.onDuty, true);
  assert.deepEqual(ids(liaisonGroup.duty), ['l-now']);
  assert.equal(groups.pickable.some(s => s.agent?.id === 'liaison'), false);
  assert.equal(groups.archivedGroups.some(g => g.rows.some(s => s.agent?.id === 'liaison')), false);

  const reviewGroup = groups.agentGroups[1]!;
  assert.equal(reviewGroup.name, '新名字审查');
  assert.equal(reviewGroup.running, 2);
  assert.equal(reviewGroup.awaiting, true);
  assert.deepEqual(ids(reviewGroup.live), ['r-started', 'r-manual']);
  assert.deepEqual(ids(reviewGroup.recent), ['r-talk', 'r-old']);

  const removedGroup = groups.agentGroups[2]!;
  assert.equal(removedGroup.name, '已删智能体');
  assert.deepEqual(ids(removedGroup.recent), ['d-deleted']);
});

test('agentGroups keeps all duty sessions, caps recent at 8 without old pins crowding out newer ones, and tracks recentTotal beyond the cap', () => {
  const duty = row('duty-idle', { ...review, onDuty: true, lastMessageAt: 1 });
  const live = row('live-1', { ...review, lastMessageAt: 2 });
  const done = Array.from({ length: recentAgentLimit + 2 }, (_, at) =>
    row(`done-${at + 1}`, { ...review, lastMessageAt: 100 + at, ...(at === 0 ? { pinnedAt: 1 } : at === recentAgentLimit - 1 ? { pinnedAt: 2 } : {}) }));
  const groups = group([duty, live, ...done], { activity: id => id === 'live-1' ? 'background' : undefined });
  const g = groups.agentGroups[0]!;
  assert.deepEqual(ids(g.duty), ['duty-idle']);
  assert.deepEqual(ids(g.live), ['live-1']);
  assert.equal(g.running, 1);
  assert.equal(g.recent.length, recentAgentLimit);
  assert.equal(g.recentTotal, recentAgentLimit + 2);
  assert.equal(g.recent[0]!.id, `done-${recentAgentLimit}`);
  assert.equal(g.recent.some(s => s.id === 'done-1'), false);
});

test('parent and child agent sessions do not double-count running when using sessionActivity', () => {
  const parent = row('p', { ...docs, lastMessageAt: 10 });
  const child = row('c', { ...review, startedBy: 'p', lastMessageAt: 20 });
  const ownActivity: ActivityOf = id => id === 'c' ? 'running' : undefined;
  const groups = group([parent, child], { activity: ownActivity });
  const byId = new Map(groups.agentGroups.map(g => [g.id, g]));
  assert.equal(byId.get('review')!.running, 1);
  assert.equal(byId.get('docs')!.running, 0);
});

test('agent sessions matching hide rules or older than recent days are excluded from filteredCount and agedCount, stay in agentGroups, and remain searchable', () => {
  const now = Date.now();
  const old = now - 40 * 86_400_000;
  const sessions = [
    row('plain', { lastMessageAt: now }),
    row('draft plain', { title: 'draft plain', lastMessageAt: now }),
    row('aged plain', { modified: old, lastMessageAt: old }),
    row('draft agent', { ...review, title: 'draft agent', lastMessageAt: now }),
    row('aged agent', { ...review, modified: old, lastMessageAt: old }),
  ];
  const groups = group(sessions, { rules: ['draft'], days: 15 });
  assert.deepEqual([groups.filteredCount, groups.agedCount], [1, 1]);
  assert.deepEqual(ids(groups.agentGroups[0]!.recent), ['draft agent', 'aged agent']);
  assert.deepEqual(ids(group(sessions, { rules: ['draft'], days: 15, term: 'draft agent' }).agentRows), ['draft agent']);
  assert.deepEqual(ids(group(sessions, { rules: ['draft'], days: 15, term: 'aged agent' }).agentRows), ['aged agent']);
});

test('workspaceProjectLabel shows workspace and project, omits project for on-duty on multi-project workspace, and shows 对话 for general', () => {
  const one: Workspace = { id: 'w1', path: '/w/one', name: 'one', bindings: [{ profile: 'p', projects: ['alpha'] }] };
  const many: Workspace = { id: 'w2', path: '/w/many', name: 'many', bindings: [{ profile: 'p', projects: ['alpha', 'beta'] }] };
  const spaces = [one, many];
  assert.equal(workspaceProjectLabel(row('a', { workspace: '/w/one', ...review }), spaces), 'one · alpha');
  assert.equal(workspaceProjectLabel(row('b', { workspace: '/w/one', ...review, onDuty: true }), spaces), 'one · alpha');
  assert.equal(workspaceProjectLabel(row('c', { workspace: '/w/many', agent: { ...review.agent, project: 'p/beta' } }), spaces), 'many · beta');
  assert.equal(workspaceProjectLabel(row('d', { workspace: '/w/many', ...review }), spaces), 'many');
  assert.equal(workspaceProjectLabel(row('e', { workspace: '/w/many', agent: { ...review.agent, project: 'p/beta' }, onDuty: true }), spaces), 'many');
  assert.equal(workspaceProjectLabel(row('f', { ...talk, ...review }), spaces), '对话');
});

test('agentGroups carries origin from agent metadata', () => {
  const origin = { hub: 'team', user: 'u1', item: 'hub-agent', by: '小满', version: '20261230.1', at: '2026-12-30T00:00:00Z', hash: 'h1' };
  const sessions = [
    row('s-hub', { agent: { id: 'hub-agent', name: '共享智能体' }, lastMessageAt: 20 }),
    row('s-own', { agent: { id: 'own-agent', name: '自建智能体' }, lastMessageAt: 10 }),
  ];
  const agents = [
    { id: 'hub-agent', name: '共享智能体', builtin: false, origin },
    { id: 'own-agent', name: '自建智能体', builtin: false },
  ];
  const groups = group(sessions, { agents });
  assert.deepEqual(groups.agentGroups.find(item => item.id === 'hub-agent')?.origin, origin);
  assert.equal(groups.agentGroups.find(item => item.id === 'own-agent')?.origin, undefined);
});
