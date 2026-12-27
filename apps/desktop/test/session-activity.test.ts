// carries: packages/ui/src/session/session-activity.ts packages/ui/src/kit/background-store.ts
// A session's status mark (pi-web's order: waiting for an answer, running, messages not seen yet), one reading for the
// sidebar's row and the session's tab: by session id from the host's list, so a tab's own older copy of the row never
// decides; and the sessions in view, whose messages are seen as they arrive (no green dot).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Session } from '@polyforge/contract';
import type { Pane } from '@polyforge/ui/session/model';
import { backgroundSessions, sessionActivity, sessionsInView, unread } from '@polyforge/ui/session/model';
import { hostBackground, hostBackgroundFrame, hostBackgroundLost } from '@polyforge/ui/kit/browser';

const session = (id: string, lastMessageAt?: number, seenAt?: number): Session => ({
  id, title: id, cwd: '/workspace', harness: 'pi', archived: false, workspace: null, general: true,
  ...(lastMessageAt !== undefined && { lastMessageAt }), ...(seenAt !== undefined && { seenAt }),
});
const pane = (id: number, tabs: string[], active?: string): Pane => ({ kind: 'pane', id, tabs: tabs.map(tab => session(tab)), active });

test('waiting comes before running, running before unread; a seen session or one without times has none', { timeout: 5_000 }, () => {
  const rows = [session('both', 20, 10), session('runs', 20, 10), session('new', 20, 10), session('seen', 20, 20), session('bare')];
  const activity = sessionActivity(rows, { running: ['both', 'runs'], awaiting: ['both'] }, new Set());
  assert.deepEqual(['both', 'runs', 'new', 'seen', 'bare', 'unlisted'].map(activity), ['awaiting', 'running', 'unread', undefined, undefined, undefined]);
  assert.deepEqual([unread(session('a', 20, 10)), unread(session('b', 20, 20)), unread(session('c', 20)), unread(session('d'))], [true, false, false, false]);
  // No list read yet: nothing runs or waits.
  assert.equal(sessionActivity([session('runs')], undefined, new Set())('runs'), undefined);
});

test('a session in view shows no green dot, yet still shows that it runs or waits', { timeout: 5_000 }, () => {
  const rows = [session('shown', 20, 10), session('waits', 20, 10)];
  const activity = sessionActivity(rows, { running: [], awaiting: ['waits'] }, new Set(['shown', 'waits']));
  assert.deepEqual([activity('shown'), activity('waits')], [undefined, 'awaiting']);
});

test('the sidebar row and the tab read one answer by id: the list\'s row decides, not the tab\'s older copy', { timeout: 5_000 }, () => {
  // The page marked it seen in the list (App.tsx patchSession leaves the tabs' copies until the next list read).
  const listed = [session('s1', 30, 30), session('s2', 40, 10)];
  const tabCopies = [session('s1', 30, 10), session('s2', 40, 40)];
  const activity = sessionActivity(listed, { running: [], awaiting: [] }, new Set());
  assert.deepEqual(tabCopies.map(row => activity(row.id)), listed.map(row => activity(row.id)));
  assert.deepEqual(tabCopies.map(row => activity(row.id)), [undefined, 'unread']);
});

test('in view: on the conversation page the active tab of every pane shown — a phone shows only the selected pane', { timeout: 5_000 }, () => {
  const panes = [pane(0, ['a', 'b'], 'a'), pane(2, ['c', 'd'], 'd'), pane(3, [])];
  assert.deepEqual([...sessionsInView(panes, { page: true, narrow: false, selected: 2 })], ['a', 'd']);
  assert.deepEqual([...sessionsInView(panes, { page: true, narrow: true, selected: 2 })], ['d']);
  assert.deepEqual([...sessionsInView(panes, { page: true, narrow: true, selected: 3 })], []);
  // Another page (工单, 记忆…) covers the panes: nothing is in view.
  assert.deepEqual([...sessionsInView(panes, { page: false, narrow: false, selected: 0 })], []);
});

test('background work comes after waiting and running, before unread; the host\'s frames decide while live, else the list', { timeout: 5_000 }, () => {
  const rows = [session('waits'), session('runs'), session('bg', 20, 10), session('new', 20, 10)];
  const list = { running: ['runs'], awaiting: ['waits'], background: ['waits', 'runs', 'bg'] };
  const idle = { live: false, sessions: new Map() };
  const activity = sessionActivity(rows, list, new Set(), backgroundSessions(list, idle));
  assert.deepEqual(['waits', 'runs', 'bg', 'new'].map(activity), ['awaiting', 'running', 'background', 'unread']);
  const live = { live: true, sessions: new Map([['new', [{ taskId: 'bg-1', kind: 'bash' as const, label: 'npm run dev', status: 'running' as const }]]]) };
  assert.deepEqual([...backgroundSessions(list, live)], ['new']);
});

test('a session with only a timer has no mark', { timeout: 5_000 }, () => {
  const timer = { taskId: 'cron-1', kind: 'cron' as const, label: '看时间', status: 'running' as const, nextAt: 1_798_383_361_177 };
  const agent = { taskId: 'lane', kind: 'agent' as const, label: '复核', status: 'running' as const };
  const live = { live: true, sessions: new Map([['timer', [timer]], ['both', [timer, agent]]]) };
  assert.deepEqual([...backgroundSessions(undefined, live)], ['both']);
});

test('the host\'s frames: a snapshot makes the store live, each report changes one session, a lost stream is no longer live', { timeout: 5_000 }, () => {
  const task = { taskId: 'bg-1', kind: 'bash', label: 'npm run dev', status: 'running', startedAt: 1_764_900_000_000 };
  // Reports before a snapshot are not trusted: the store may have missed what came before.
  hostBackgroundFrame({ type: 'background', session: 's1', task });
  assert.equal(hostBackground().live, false);
  hostBackgroundFrame({ type: 'stream', id: 'page-1', backgrounds: [{ session: 's1', task }, { session: 'bad id!', task }, { session: 's2', task: { taskId: 'x' } }] });
  assert.deepEqual([...hostBackground().sessions], [['s1', [task]]]);
  assert.equal(hostBackground().live, true);
  hostBackgroundFrame({ type: 'background', session: 's2', task: { ...task, taskId: 'bg-2' } });
  hostBackgroundFrame({ type: 'background', session: 's1', task: { ...task, status: 'completed' } });
  assert.deepEqual([...hostBackground().sessions], [['s2', [{ ...task, taskId: 'bg-2' }]]]);
  hostBackgroundFrame({ type: 'host-memory', oomKills: 1 });
  hostBackgroundLost();
  assert.deepEqual(hostBackground().live, false);
  hostBackgroundFrame({ type: 'stream', id: 'page-2', mine: 1 });
  assert.equal(hostBackground().live, false, 'a host that sends no snapshot');
  hostBackgroundFrame({ type: 'stream', id: 'page-3', backgrounds: [] });
  assert.deepEqual(hostBackground(), { live: true, sessions: new Map() });
});
