// carries: packages/ui/src/kit/client-state.ts, packages/ui/src/kit/session-filter.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ClientStateStore, decodeClientState, defaultClientState, withFileTree } from '@polyforge/ui/kit/state';
import { filterSessions, hideRules } from '@polyforge/ui/kit/browser';

type Sent = { method: string; body?: Record<string, unknown>; keepalive?: boolean };

function workstation(saved: Record<string, unknown> = {}) {
  const sent: Sent[] = [];
  const replies = { read: 200, write: 200 };
  let release: Promise<void> | undefined;
  let releaseWrite: Promise<void> | undefined;
  const request = async (path: string, init: RequestInit) => {
    assert.equal(path, '/api/client-state');
    const method = init.method ?? 'GET';
    if (method === 'GET') {
      sent.push({ method });
      const snap = structuredClone(saved);
      await release;
      if (replies.read === 0) throw new TypeError('network down');
      return replies.read === 200 ? Response.json({ state: snap }) : Response.json({ error: 'no' }, { status: replies.read });
    }
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    sent.push({ method, body, keepalive: init.keepalive });
    await releaseWrite;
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
    holdWrite() { let open!: () => void; releaseWrite = new Promise(resolve => { open = resolve; }); return () => { releaseWrite = undefined; open(); }; },
    patches: () => sent.filter(row => row.method === 'PATCH').map(row => row.body),
  };
}

test('only known, valid saved values are taken', () => {
  assert.deepEqual(decodeClientState({
    theme: 'dark', aihubTheme: 'dark', chatFontSize: '18', chatContentWidth: 'wide', compact: true,
    leftSidebarWidth: 300, rightSidebarWidth: -4, contactsWidth: '120',
    conversationPanel: 'files', memoryPanel: 'drawer', paneLayout: { tree: {} }, generalSessions: ['a', 'b'],
    fileTrees: ['/w/a', '/w/a/docs', 4], workflowTiers: { a: 'strong', b: 1 }, unknown: 1,
    fileTabs: { paths: ['/w/a/a.md', '/w/b/b.ts', 3], active: '/w/b/b.ts' },
    dataWorkspace: '/workspace/polyforge', sessionHideRules: [' Execute ', '', 7, 'execute ', 'Review'], showFilteredSessions: true,
    sessionRecentDays: 30,
  }), {
    theme: 'dark', chatFontSize: '18', chatContentWidth: 'tiled', compact: true, leftSidebarWidth: 300,
    conversationPanel: 'files', paneLayout: { tree: {} },
    fileTrees: ['/w/a', '/w/a/docs'],
    fileTabs: { paths: ['/w/a/a.md', '/w/b/b.ts'], active: '/w/b/b.ts' },
    dataWorkspace: '/workspace/polyforge', sessionHideRules: ['Execute', 'execute', 'Review'], showFilteredSessions: true, sessionRecentDays: 30,
  });
  assert.deepEqual(decodeClientState({ conversationPanel: 'debug', memoryPanel: 'debug' }), { conversationPanel: 'debug', memoryPanel: 'debug' });
  assert.deepEqual(decodeClientState({ agentsPanel: 'files' }), { agentsPanel: 'files' });
  assert.deepEqual(decodeClientState({ skillsPanel: 'files' }), { skillsPanel: 'files' });
  assert.deepEqual(decodeClientState({ automationsPanel: 'files' }), { automationsPanel: 'files' });
  assert.deepEqual(decodeClientState({ dataWorkspace: 'relative', sessionRecentDays: 400, showFilteredSessions: 'yes' }), {});
  assert.deepEqual(decodeClientState({ sessionRecentDays: 1.5 }), {});
  assert.deepEqual(decodeClientState({ fileTreeWidth: 240, fileTreeHidden: true }), { fileTreeWidth: 240, fileTreeHidden: true });
  assert.deepEqual(decodeClientState({ fileTreeWidth: -1, fileTreeHidden: 'yes' }), {});
  assert.deepEqual(decodeClientState({ workflowSessionShare: 0.62 }), { workflowSessionShare: 0.62 });
  for (const workflowSessionShare of [0, 1, -0.2, 480, '0.5']) assert.deepEqual(decodeClientState({ workflowSessionShare }), {});
  assert.deepEqual(decodeClientState({ deletedWorkspacesFolded: true }), { deletedWorkspacesFolded: true });
  assert.deepEqual(decodeClientState({ deletedWorkspacesFolded: false }), { deletedWorkspacesFolded: false });
  assert.deepEqual(decodeClientState({ deletedWorkspacesFolded: 'yes' }), {});
  assert.deepEqual(decodeClientState({ polyforgeFolded: true }), {});
  assert.deepEqual(decodeClientState({ polyforgeFolded: false }), {});
  assert.deepEqual(decodeClientState({ abilitiesFolded: true }), { abilitiesFolded: true });
  assert.deepEqual(decodeClientState({ abilitiesFolded: 'yes' }), {});
  assert.deepEqual(decodeClientState({ agentsFolded: true }), { agentsFolded: true });
  assert.deepEqual(decodeClientState({ agentsFolded: 'yes' }), {});
  assert.deepEqual(decodeClientState({
    skillsInstalledFolded: true,
    agentsInstalledFolded: false,
    workflowsInstalledFolded: true,
    automationsInstalledFolded: false,
  }), {
    skillsInstalledFolded: true,
    agentsInstalledFolded: false,
    workflowsInstalledFolded: true,
    automationsInstalledFolded: false,
  });
  assert.deepEqual(decodeClientState({
    skillsInstalledFolded: 'yes',
    agentsInstalledFolded: 1,
    workflowsInstalledFolded: null,
    automationsInstalledFolded: {},
  }), {});
  assert.deepEqual(decodeClientState({ sessionRecentDays: 0 }), { sessionRecentDays: 0 });
  assert.equal(defaultClientState.theme, 'system');
  assert.deepEqual(decodeClientState({ theme: 'system', aihubTheme: 'dark' }), { theme: 'system' });
  assert.equal('aihubTheme' in defaultClientState, false);
  assert.deepEqual({ ...defaultClientState }.sessionRecentDays, 15);
  assert.deepEqual(defaultClientState.sessionHideRules, []);
  assert.deepEqual(decodeClientState(null), {});
  assert.deepEqual(decodeClientState([]), {});
});

test('the dashboard keeps its AIHub, page, range and scope; unknown and retired values are dropped', { timeout: 10_000 }, () => {
  assert.deepEqual(decodeClientState({
    dashboardAihub: 'team-a', dashboardTab: 'tickets', dashboardRange: '30d', dashboardScope: 'team', dashboardPanel: 'jobs',
  }), {
    dashboardAihub: 'team-a', dashboardTab: 'tickets', dashboardRange: '30d', dashboardScope: 'team', dashboardPanel: 'jobs',
  });
  assert.deepEqual(decodeClientState({ dashboardTab: 'team' }), { dashboardTab: 'team' });
  assert.deepEqual(decodeClientState({ dashboardTab: 'usage' }), { dashboardTab: 'usage' });
  assert.deepEqual(decodeClientState({
    dashboardAihub: '../x', dashboardTab: 'pools', dashboardRange: '30', dashboardScope: 'all', dashboardPanel: 'side',
  }), {});
  for (const key of ['dashboardAihub', 'dashboardTab', 'dashboardRange', 'dashboardScope']) {
    assert.equal(key in defaultClientState, false, key);
  }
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

test('a save settles with the host\'s answer: stored, refused, not reached, or not sent before the saved state is known', async () => {
  const station = workstation();
  const store = new ClientStateStore(station.request);
  await assert.rejects(store.save({ theme: 'dark' }), /未保存到主机：尚未读取到主机上的界面设置/);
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
  await assert.rejects(store.saveFirst({ sessionHideRules: ['a'] }), /保存失败：尚未读取到主机上的界面设置。/);
  assert.deepEqual(station.patches(), []);
  await store.load();
  for (const [reply, reason] of [[503, /保存失败：主机答复 HTTP 503，请重试。/], [0, /保存失败：无法连接主机，请重试。/]] as const) {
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

  const folders = Array.from({ length: 200 }, (_, index) => `/w/p${index}`);
  assert.deepEqual(withFileTree(folders), folders.slice(-128));
});

test('files opened and folders unfolded per session, as an earlier version saved them, read as none', () => {
  assert.deepEqual(decodeClientState({ fileTrees: { s1: ['docs'] }, fileTabs: { s1: { paths: ['a.md'], active: 'a.md' } } }), {});
  assert.deepEqual([defaultClientState.fileTrees, defaultClientState.fileTabs], [[], { paths: [], active: '' }]);
});

test('a saved terminal panel reads as nothing saved, and a terminal height is a share of the screen', () => {
  assert.deepEqual(decodeClientState({
    conversationPanel: 'shell', memoryPanel: 'shell', workItemsPanel: 'shell',
    workflowsPanel: 'shell', dashboardPanel: 'shell', agentsPanel: 'shell',
  }), {});
  assert.deepEqual(decodeClientState({ terminalShare: 0.42, phoneTerminalShare: 0.65 }), {
    terminalShare: 0.42, phoneTerminalShare: 0.65,
  });
  for (const bad of [0, 1, -0.3, 1.5, NaN, '0.4']) {
    assert.deepEqual(decodeClientState({ terminalShare: bad, phoneTerminalShare: bad }), {});
  }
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

test('decodeClientState keeps only positive finite timestamps in automationFailedSeen', () => {
  assert.deepEqual(decodeClientState({
    automationFailedSeen: {
      'ci-watch': 1767340000000,
      'pr-watch': 1767340005000,
      '': 1000,
      '   ': 2000,
      zero: 0,
      negative: -5,
      nanVal: Number.NaN,
      infVal: Number.POSITIVE_INFINITY,
      strVal: 'arun_1',
      nullVal: null,
      objVal: { at: 1 },
    },
  }), {
    automationFailedSeen: { 'ci-watch': 1767340000000, 'pr-watch': 1767340005000 },
  });
  for (const bad of [{}, { '': 100, a: 0, b: 'r1' }, null, ['a'], 'arun_1', 1]) {
    assert.deepEqual(decodeClientState({ automationFailedSeen: bad }), {});
  }
});

test('ClientStateStore merges automationFailedSeen by latest timestamp across reload, stale reads, and two windows', async () => {
  const station = workstation({ theme: 'light' });
  const store = new ClientStateStore(station.request);
  assert.equal(await store.reload(), false, 'reload does nothing before initial load');
  assert.equal(station.sent.length, 0);

  assert.equal(await store.load(), true);

  station.saved().theme = 'mist';
  station.saved().automationFailedSeen = { 'ci-watch': 1000 };
  store.update({ theme: 'dark' });
  const releaseWrite = station.holdWrite();
  const pendingFlush = store.flush();

  let notified = 0;
  const unsubscribe = store.subscribe(() => { notified++; });
  assert.equal(await store.reload(), true);
  unsubscribe();
  assert.equal(notified, 1);
  assert.deepEqual(store.snapshot().automationFailedSeen, { 'ci-watch': 1000 });
  assert.equal(store.snapshot().theme, 'dark', 'in-flight local change stays intact');

  releaseWrite();
  await pendingFlush;
  assert.equal(station.saved().theme, 'dark');

  station.replies.read = 503;
  assert.equal(await store.reload(), false);
  station.replies.read = 0;
  assert.equal(await store.reload(), false);
  station.replies.read = 200;
  await store.save({ compact: true });
  assert.equal(station.saved().compact, true, 'failed reload does not clear synced state');

  const staleReloadGate = station.hold();
  const staleReload = store.reload();
  await store.save({ automationFailedSeen: { 'ci-watch': 2000 } });
  staleReloadGate();
  assert.equal(await staleReload, true);
  assert.deepEqual(store.snapshot().automationFailedSeen, { 'ci-watch': 2000 },
    'stale reload response settling after PATCH keeps the newer seen timestamp');

  const host = workstation();
  const winA = new ClientStateStore(host.request);
  const winB = new ClientStateStore(host.request);
  await winA.load();
  await winB.load();
  await winA.save({ automationFailedSeen: { a: 1000, shared: 1500 } });
  await winB.save({ automationFailedSeen: { b: 2000, shared: 1200 } });
  assert.deepEqual(host.saved().automationFailedSeen, { b: 2000, shared: 1200 });

  assert.equal(await winA.reload(), true);
  assert.deepEqual(winA.snapshot().automationFailedSeen, { b: 2000, shared: 1500, a: 1000 });
  await winA.flush();
  assert.deepEqual(host.saved().automationFailedSeen, { b: 2000, shared: 1500, a: 1000 });

  assert.equal(await winB.reload(), true);
  assert.deepEqual(winB.snapshot().automationFailedSeen, { b: 2000, shared: 1500, a: 1000 });

  const winC = new ClientStateStore(host.request);
  winC.update({ automationFailedSeen: { c: 3000, shared: 2500 } });
  assert.equal(await winC.load(), true);
  assert.deepEqual(winC.snapshot().automationFailedSeen, { b: 2000, shared: 2500, a: 1000, c: 3000 });
  await winC.flush();
  assert.deepEqual(host.saved().automationFailedSeen, { b: 2000, shared: 2500, a: 1000, c: 3000 });

  const holdRead = station.hold();
  const reloading = store.reload();
  store.detach();
  holdRead();
  assert.equal(await reloading, false);
});
