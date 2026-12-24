// carries: packages/ui/src/kit/client-state.ts, packages/ui/src/kit/session-filter.ts, packages/ui/src/kit/dashboard/model.ts (the tab ids)
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ClientStateStore, decodeClientState, defaultClientState, maxFileTabs, withFileTabs, withFileTree } from '@polyforge/ui/kit/state';
import { filterSessions, hideRules } from '@polyforge/ui/kit/browser';

type Sent = { method: string; body?: Record<string, unknown>; keepalive?: boolean };

/** A workstation double that merges PATCH bodies key by key, like the service. */
function workstation(saved: Record<string, unknown> = {}) {
  const sent: Sent[] = [];
  const replies = { read: 200, write: 200 };
  let release: Promise<void> | undefined;
  const request = async (path: string, init: RequestInit) => {
    assert.equal(path, '/api/client-state');
    const method = init.method ?? 'GET';
    if (method === 'GET') {
      sent.push({ method });
      await release;
      if (replies.read === 0) throw new TypeError('network down');
      return replies.read === 200 ? Response.json({ state: saved }) : Response.json({ error: 'no' }, { status: replies.read });
    }
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    sent.push({ method, body, keepalive: init.keepalive });
    if (replies.write === 0) throw new TypeError('network down');
    if (replies.write !== 200) return Response.json({ error: 'no' }, { status: replies.write });
    for (const [key, value] of Object.entries(body)) {
      if (value === null) delete saved[key];
      else saved[key] = value;
    }
    return Response.json({ state: saved });
  };
  return {
    request, sent, replies, saved: () => saved,
    hold() { let open!: () => void; release = new Promise(resolve => { open = resolve; }); return () => { release = undefined; open(); }; },
    patches: () => sent.filter(row => row.method === 'PATCH').map(row => row.body),
  };
}

test('only known, valid saved values are taken', () => {
  assert.deepEqual(decodeClientState({
    theme: 'dark', aihubTheme: 'dark', chatFontSize: '18', chatContentWidth: 'wide', compact: true,
    leftSidebarWidth: 300, rightSidebarWidth: -4, contactsWidth: '120',
    conversationPanel: 'files', memoryPanel: 'drawer', paneLayout: { tree: {} }, generalSessions: ['a', 'b'],
    fileTrees: { s1: ['', 'docs', 4], s2: 'docs' }, workflowTiers: { a: 'strong', b: 1 }, unknown: 1,
    fileTabs: { s1: { paths: ['a.md', 'a.md', 'b.ts', '', 3], active: 'b.ts' }, s2: { paths: ['c.md'], active: 'gone.md' }, s3: { paths: [] }, s4: 'x' },
    dataWorkspace: '/workspace/polyforge', sessionHideRules: [' Execute ', '', 7, 'execute ', 'Review'], showFilteredSessions: true,
    sessionRecentDays: 30,
  }), {
    theme: 'dark', chatFontSize: '18', chatContentWidth: 'tiled', compact: true, leftSidebarWidth: 300,
    conversationPanel: 'files', paneLayout: { tree: {} },
    // The session directory itself is always open: a saved '' is dropped.
    // The removed browser-only tier suggestions (workflowTiers, Settings → Polyforge → Workflow) are not read back.
    fileTrees: { s1: ['docs'] },
    fileTabs: { s1: { paths: ['a.md', 'b.ts'], active: 'b.ts' }, s2: { paths: ['c.md'], active: '' } },
    dataWorkspace: '/workspace/polyforge', sessionHideRules: ['Execute', 'execute', 'Review'], showFilteredSessions: true, sessionRecentDays: 30,
  });
  // 调试 is the side panel's fifth; an older page drops it the way this one drops 'drawer'.
  assert.deepEqual(decodeClientState({ conversationPanel: 'debug', memoryPanel: 'debug' }), { conversationPanel: 'debug', memoryPanel: 'debug' });
  // The removed general-conversation list is not read back; out-of-range or relative values keep their defaults.
  assert.deepEqual(decodeClientState({ dataWorkspace: 'relative', sessionRecentDays: 400, showFilteredSessions: 'yes' }), {});
  assert.deepEqual(decodeClientState({ sessionRecentDays: 1.5 }), {});
  // The files panel's tree beside the file: its width and whether it is hidden.
  assert.deepEqual(decodeClientState({ fileTreeWidth: 240, fileTreeHidden: true }), { fileTreeWidth: 240, fileTreeHidden: true });
  assert.deepEqual(decodeClientState({ fileTreeWidth: -1, fileTreeHidden: 'yes' }), {});
  // The workflow edit page's conversation column, as a share of the page.
  assert.deepEqual(decodeClientState({ workflowSessionShare: 0.62 }), { workflowSessionShare: 0.62 });
  for (const workflowSessionShare of [0, 1, -0.2, 480, '0.5']) assert.deepEqual(decodeClientState({ workflowSessionShare }), {});
  // The sidebar's 已注销的工作空间 fold.
  assert.deepEqual(decodeClientState({ deletedWorkspacesFolded: true }), { deletedWorkspacesFolded: true });
  assert.deepEqual(decodeClientState({ deletedWorkspacesFolded: false }), { deletedWorkspacesFolded: false });
  assert.deepEqual(decodeClientState({ deletedWorkspacesFolded: 'yes' }), {});
  // The sidebar's polyforge card fold.
  assert.deepEqual(decodeClientState({ polyforgeFolded: true }), { polyforgeFolded: true });
  assert.deepEqual(decodeClientState({ polyforgeFolded: false }), { polyforgeFolded: false });
  assert.deepEqual(decodeClientState({ polyforgeFolded: 'yes' }), {});
  assert.deepEqual(decodeClientState({ sessionRecentDays: 0 }), { sessionRecentDays: 0 });
  // The client's theme defaults to and may be saved as 'system' (follow the OS). The removed AIHub page's own theme
  // (aihubTheme) is not read back.
  assert.equal(defaultClientState.theme, 'system');
  assert.deepEqual(decodeClientState({ theme: 'system', aihubTheme: 'dark' }), { theme: 'system' });
  assert.equal('aihubTheme' in defaultClientState, false);
  assert.deepEqual({ ...defaultClientState }.sessionRecentDays, 15);
  assert.deepEqual(defaultClientState.sessionHideRules, []);
  assert.deepEqual(decodeClientState(null), {});
  assert.deepEqual(decodeClientState([]), {});
});

test('the AIHub page keeps its AIHub, sub-page and lens; unknown values are dropped', { timeout: 10_000 }, () => {
  assert.deepEqual(decodeClientState({ dashboardAihub: 'team-a', dashboardTab: 'pools', dashboardLens: 'mine', dashboardPanel: 'jobs' }),
    { dashboardAihub: 'team-a', dashboardTab: 'pools', dashboardLens: 'mine', dashboardPanel: 'jobs' });
  // 模型与 harness, 用量, 操作记录 are not dev.30 sub-pages (design v2 §18-Q1); a profile is a Cell name.
  assert.deepEqual(decodeClientState({ dashboardAihub: '../x', dashboardTab: 'usage', dashboardLens: 'all', dashboardPanel: 'side' }), {});
  for (const key of ['dashboardAihub', 'dashboardTab', 'dashboardLens']) assert.equal(key in defaultClientState, false, key);
});

test("the lens: a choice is saved in the host's UI state like every other, and read back after the next load", { timeout: 10_000 }, async () => {
  // (The lens itself resolves in the dashboard's model, beside its page: ui/workitem/dashboard/model.ts.)
  const host = workstation({ theme: 'dark' });
  const store = new ClientStateStore(host.request);
  await store.load();
  store.update({ dashboardLens: 'mine' });
  await store.flush();
  assert.deepEqual(host.patches(), [{ dashboardLens: 'mine' }]);
  const again = new ClientStateStore(workstation(host.saved()).request);
  await again.load();
  assert.equal(again.snapshot().dashboardLens, 'mine');
});

test('a load replaces the defaults, keeps changes made before it, and saves those', async () => {
  const station = workstation({ theme: 'dark', chatFontSize: '18', contactsWidth: 150 });
  const store = new ClientStateStore(station.request);
  store.update({ compact: true });
  await store.flush();
  assert.deepEqual(station.patches(), [], 'nothing is saved before the saved state is known');
  assert.equal(await store.load(), true);
  assert.deepEqual(store.snapshot(), { ...defaultClientState, theme: 'dark', chatFontSize: '18', contactsWidth: 150, compact: true });
  await store.flush();
  assert.deepEqual(station.patches(), [{ compact: true }]);

  store.update({ theme: 'dark', paneLayout: { tree: { kind: 'pane', id: 0, tabs: [] } } });
  store.update({ paneLayout: { tree: { kind: 'pane', id: 0, tabs: [] } }, contactsWidth: undefined });
  await store.flush();
  assert.deepEqual(station.patches().at(-1), { paneLayout: { tree: { kind: 'pane', id: 0, tabs: [] } }, contactsWidth: null });
  assert.deepEqual(station.saved(), { theme: 'dark', chatFontSize: '18', compact: true, paneLayout: { tree: { kind: 'pane', id: 0, tabs: [] } } });
});

test('changes save after a short pause, in one request per pause', async () => {
  const station = workstation();
  const store = new ClientStateStore(station.request);
  await store.load();
  for (const width of [200, 220, 240]) store.update({ leftSidebarWidth: width });
  store.update({ theme: 'dark' });
  assert.deepEqual(station.patches(), []);
  await new Promise(resolve => setTimeout(resolve, 450));
  assert.deepEqual(station.patches(), [{ leftSidebarWidth: 240, theme: 'dark' }]);
});

test('without a saved state nothing is written', async () => {
  for (const read of [401, 404, 503, 0]) {
    const station = workstation({ theme: 'dark' });
    station.replies.read = read;
    const store = new ClientStateStore(station.request);
    assert.equal(await store.load(), false);
    store.update({ compact: true });
    await store.flush();
    assert.deepEqual(store.snapshot(), { ...defaultClientState, compact: true });
    assert.deepEqual(station.patches(), []);
  }
});

test('a failed save is sent again with the newest values; a refused value is dropped', async () => {
  const station = workstation();
  const store = new ClientStateStore(station.request);
  await store.load();
  station.replies.write = 503;
  store.update({ theme: 'dark' });
  await store.flush();
  station.replies.write = 200;
  store.update({ compact: true });
  await store.flush();
  assert.deepEqual(station.patches(), [{ theme: 'dark' }, { compact: true, theme: 'dark' }]);
  station.replies.write = 413;
  store.update({ chatFontSize: '20' });
  await store.flush();
  station.replies.write = 200;
  store.update({ chatSendKey: 'modifier' });
  await store.flush();
  assert.deepEqual(station.patches().at(-1), { chatSendKey: 'modifier' });
});

// C3 (SETFIX): 设置's ✓ follows the host's answer. A save goes out at once and settles with it; one the host
// did not store says why, and one it may store later stays pending for the next save or load.
test('a save settles with the host\'s answer: stored, refused, not reached, or not sent before the saved state is known', async () => {
  const station = workstation();
  const store = new ClientStateStore(station.request);
  await assert.rejects(store.save({ theme: 'dark' }), /未保存到主机：还没读到主机上的界面设置/);
  assert.deepEqual(station.patches(), [], 'nothing is sent before the saved state is known');
  assert.equal(store.snapshot().theme, 'dark', 'the page still shows the change');

  assert.equal(await store.load(), true);
  await store.flush();
  await store.save({ compact: true });
  assert.deepEqual(station.patches().at(-1), { compact: true }, 'sent at once, not after the pause');
  assert.deepEqual(station.saved(), { theme: 'dark', compact: true });

  station.replies.write = 503;
  await assert.rejects(store.save({ chatSendKey: 'modifier' }), /未能保存到主机（HTTP 503），下次改动时会再试。/);
  station.replies.write = 0;
  await assert.rejects(store.save({ chatFontSize: '18' }), /未能连到主机保存，下次改动时会再试。/);
  station.replies.write = 200;
  await store.save({ chatContentWidth: 'narrow' });
  assert.deepEqual(station.patches().at(-1), { chatSendKey: 'modifier', chatFontSize: '18', chatContentWidth: 'narrow' },
    'what the host did not store goes out again with the next save');

  station.replies.write = 413;
  await assert.rejects(store.save({ paneMinWidth: '520' }), /主机拒绝保存（HTTP 413），改动只在此页面生效。/);
  station.replies.write = 400;
  await assert.rejects(store.save({ paneMinWidth: '540' }), /主机拒绝保存（HTTP 400），改动只在此页面生效。/);
  station.replies.write = 200;
  await store.save({ compact: false });
  assert.deepEqual(station.patches().at(-1), { compact: false }, 'a refused value is not sent again');
});

test('a change that waits for the host shows once stored; one not stored changes nothing and is not sent again', async () => {
  const station = workstation({ sessionHideRules: ['a', 'b'] });
  const store = new ClientStateStore(station.request);
  await assert.rejects(store.saveFirst({ sessionHideRules: ['a'] }), /没有保存：还没读到主机上的界面设置。/);
  assert.deepEqual(station.patches(), []);
  await store.load();
  for (const [reply, reason] of [[503, /没有保存：主机答复 HTTP 503，请再试一次。/], [0, /没有保存：连不上主机，请再试一次。/]] as const) {
    station.replies.write = reply;
    await assert.rejects(store.saveFirst({ sessionHideRules: ['a'] }), reason);
    assert.deepEqual(store.snapshot().sessionHideRules, ['a', 'b']);
  }
  station.replies.write = 200;
  await store.save({ compact: true });
  assert.deepEqual(station.patches().at(-1), { compact: true });
  const saving = store.saveFirst({ sessionHideRules: ['a'] });
  assert.deepEqual(store.snapshot().sessionHideRules, ['a', 'b'], 'not shown before the host stored it');
  await saving;
  assert.deepEqual(store.snapshot().sessionHideRules, ['a']);
  assert.deepEqual(station.saved(), { sessionHideRules: ['a'], compact: true });
});

test('detaching saves what is pending and stops saving until the next load', async () => {
  const station = workstation();
  const store = new ClientStateStore(station.request);
  await store.load();
  store.update({ theme: 'dark' });
  store.detach();
  store.update({ compact: true });
  await store.flush();
  assert.deepEqual(station.patches(), [{ theme: 'dark' }]);
  assert.equal(await store.load(), true);
  await store.flush();
  assert.deepEqual(station.patches(), [{ theme: 'dark' }, { compact: true }]);

  // A load that a sign-out overtook does not apply.
  const open = station.hold();
  const pending = store.load();
  store.detach();
  open();
  assert.equal(await pending, false);
});

test('a page being hidden sends at once with keepalive', async () => {
  const station = workstation();
  const store = new ClientStateStore(station.request);
  await store.load();
  store.update({ theme: 'dark' });
  await store.flush(true);
  assert.deepEqual(station.sent.at(-1), { method: 'PATCH', body: { theme: 'dark' }, keepalive: true });
});

test('saved lists stay bounded', () => {
  const rules = hideRules([...Array.from({ length: 80 }, (_, index) => `rule-${index}`), 'x'.repeat(300)]);
  assert.equal(rules.length, 64);
  assert.equal(hideRules(['x'.repeat(300)])[0].length, 200);

  let trees: Record<string, readonly string[]> = {};
  for (let index = 0; index < 20; index++) trees = withFileTree(trees, `s${index}`, ['', `dir${index}`]);
  assert.deepEqual(Object.keys(trees), Array.from({ length: 16 }, (_, index) => `s${index + 4}`));
  trees = withFileTree(trees, 's4', Array.from({ length: 200 }, (_, index) => `p${index}`));
  assert.equal(Object.keys(trees).at(-1), 's4');
  assert.equal(trees.s4.length, 128);
  const long = Array.from({ length: 128 }, (_, index) => `${'x'.repeat(300)}${index}`);
  trees = withFileTree(trees, 'big', long);
  assert.ok(JSON.stringify(trees).length <= 32 * 1024 || Object.keys(trees).length === 1);
  assert.equal(Object.keys(trees).at(-1), 'big');

  // Open file tabs: ten per session, sixteen sessions, 32 KB in all; a session without tabs is removed.
  let tabs = {};
  for (let index = 0; index < 20; index++) tabs = withFileTabs(tabs, `s${index}`, { paths: [`f${index}.md`], active: `f${index}.md` });
  assert.deepEqual(Object.keys(tabs), Array.from({ length: 16 }, (_, index) => `s${index + 4}`));
  const many = Array.from({ length: 14 }, (_, index) => `n${index}.txt`);
  tabs = withFileTabs(tabs, 's4', { paths: many, active: 'n0.txt' });
  assert.equal(Object.keys(tabs).at(-1), 's4');
  assert.deepEqual(withFileTabs(tabs, 's4', { paths: many, active: 'n13.txt' }).s4, { paths: many.slice(-maxFileTabs), active: 'n13.txt' });
  assert.deepEqual(withFileTabs(tabs, 's4', { paths: many, active: 'n0.txt' }).s4.active, '');
  assert.equal(withFileTabs(tabs, 's4', { paths: [], active: '' }).s4, undefined);
  const wide = Array.from({ length: 10 }, (_, index) => `${'y'.repeat(1_000)}${index}`);
  for (let index = 0; index < 6; index++) tabs = withFileTabs(tabs, `w${index}`, { paths: wide, active: '' });
  assert.ok(JSON.stringify(tabs).length <= 32 * 1024);
  assert.equal(Object.keys(tabs).at(-1), 'w5');
});

test('the session filter hides by rule and last activity, counts both, and never hides a session in use or without a last-activity time', () => {
  const now = Date.UTC(2026, 10, 30);
  const day = 24 * 60 * 60 * 1000;
  const rows = [
    { id: 'a', title: 'Execute the pinned skill entry', modified: now - day },
    { id: 'b', title: '日常对话', modified: now - day },
    { id: 'c', title: '旧的 EXECUTE 会话', modified: now - 20 * day },
    { id: 'd', title: '很久以前', modified: now - 40 * day },
    { id: 'e', title: '没有最近活动时间的会话' },
    { id: 'f', title: 'execute 但正在用', modified: now - 40 * day },
  ];
  const ids = (result: { visible: { id: string }[] }) => result.visible.map(row => row.id);
  const inUse = new Set(['f']);
  const hidden = filterSessions(rows, { rules: ['execute'], showFiltered: false, days: 15 }, inUse, now);
  assert.deepEqual(ids(hidden), ['b', 'e', 'f']);
  assert.deepEqual([hidden.filtered, hidden.aged], [1, 2]);
  const shown = filterSessions(rows, { rules: ['execute'], showFiltered: true, days: 15 }, inUse, now);
  assert.deepEqual(ids(shown), ['a', 'b', 'e', 'f']);
  assert.equal(shown.filtered, 1, 'the count stays while the hidden sessions are listed');
  const all = filterSessions(rows, { rules: [], showFiltered: false, days: 0 }, new Set(), now);
  assert.deepEqual(ids(all), ['a', 'b', 'c', 'd', 'e', 'f']);
  assert.deepEqual([all.filtered, all.aged], [0, 0]);
  assert.equal(filterSessions(rows, { rules: ['EXECUTE'], showFiltered: false, days: 0 }, new Set(), now).filtered, 3, 'rules ignore case');
});
