// carries: packages/ui/src/workitem/dashboard/words.ts, packages/ui/src/workitem/dashboard/board.ts, packages/ui/src/workitem/dashboard/parts/*, packages/ui/src/workitem/dashboard/Drawer.tsx, packages/ui/src/workitem/dashboard/TicketDrawer.tsx
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { buildSync } from 'esbuild';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { TicketWork } from '@polyforge/contract';
import { HostError } from '../src/kit/host-login.ts';
import type { HubOption, HubTicketsSlice } from '../src/workitem/dashboard/board.ts';
import {
  collectHubProblems,
  collectTicketEntries,
  failReasonLabels,
  failReasonOrder,
  runStatusText,
  stepMeta,
  turnEnd,
  uniqueAgents,
} from '../src/workitem/dashboard/board.ts';
import type * as DrawerModule from '../src/workitem/dashboard/Drawer.tsx';
import type * as PartsModule from '../src/workitem/dashboard/parts/index.ts';
import type * as TicketDrawerModule from '../src/workitem/dashboard/TicketDrawer.tsx';
import {
  beforeWord,
  closedTicketSpanMs,
  DAY_MS,
  everyWord,
  HOUR_MS,
  idleDays,
  idleText,
  median,
  rangeWord,
  sinceText,
  starterLabel,
  thenWord,
  ticketSpanText,
  unprojectedText,
} from '../src/workitem/dashboard/words.ts';

function loadTsx<T>(relativePath: string): T {
  const bundled = buildSync({
    entryPoints: [new URL(relativePath, import.meta.url).pathname],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    external: ['react', 'react-dom', 'react/jsx-runtime', '@polyforge/contract'],
    conditions: ['source'],
    write: false,
    loader: { '.css': 'empty' },
  }).outputFiles[0]!.text;
  const mod = { exports: {} };
  new Function('module', 'require', bundled)(mod, createRequire(import.meta.url));
  return mod.exports as T;
}

test('words.ts provides consistent time units, range phrases, starter names, medians, and whole-day idle wording', () => {
  assert.equal(HOUR_MS, 3_600_000);
  assert.equal(DAY_MS, 86_400_000);

  assert.equal(rangeWord('today'), '今天');
  assert.equal(rangeWord('7d'), '这 7 天');
  assert.equal(rangeWord('30d'), '这 30 天');

  assert.equal(beforeWord('today'), '比昨天这时');
  assert.equal(beforeWord('7d'), '比前 7 天');
  assert.equal(beforeWord('30d'), '比前 30 天');

  assert.equal(thenWord('today'), '比今天零点');
  assert.equal(thenWord('7d'), '比这 7 天开始时');
  assert.equal(thenWord('30d'), '比这 30 天开始时');

  assert.equal(everyWord('today'), '每小时');
  assert.equal(everyWord('7d'), '每天');
  assert.equal(everyWord('30d'), '每天');

  assert.equal(starterLabel({ kind: 'user' }), '你');
  assert.equal(starterLabel({ kind: 'timer', timer: 'duty' }), '定时器');
  assert.equal(starterLabel({ kind: 'session', session: 'm1', title: '商城改版' }), '商城改版');

  assert.equal(median([]), undefined);
  const input = [30, 10, 20];
  assert.equal(median(input), 20);
  assert.deepEqual(input, [30, 10, 20]);
  assert.equal(median([10, 21]), 16);

  const now = new Date(2026, 11, 31, 14, 0, 0, 0).getTime();
  assert.equal(idleDays(now - 23 * HOUR_MS, 'doing', now), 0);
  assert.equal(idleText(now - 23 * HOUR_MS, 'doing', now), undefined);
  assert.equal(idleDays(now - 25 * HOUR_MS, 'doing', now), 1);
  assert.equal(idleText(now - 25 * HOUR_MS, 'doing', now), '1 天没动');
  assert.equal(idleDays(now - 52 * HOUR_MS, 'doing', now), 2);
  assert.equal(idleText(now - 52 * HOUR_MS, 'doing', now), '2 天没动');
  assert.equal(idleText(now - 48 * HOUR_MS, 'waiting', now), undefined);
  assert.equal(idleText(now - 48 * HOUR_MS, 'done', now), undefined);

  const dec29 = new Date(2026, 11, 29, 0, 0, 0, 0).getTime();
  assert.equal(sinceText(dec29, dec29 - DAY_MS), '从 12 月 29 日起记');
  assert.equal(sinceText(dec29, dec29 - DAY_MS, '任务'), '任务从 12 月 29 日起记');
  assert.equal(sinceText(dec29, dec29), undefined);
  assert.equal(sinceText(undefined, dec29 - DAY_MS), undefined);
  assert.equal(unprojectedText(0), undefined);
  assert.equal(unprojectedText(3), '另有 3 次没有项目');
});

test('closedTicketSpanMs and ticketSpanText treat closed tickets under 10s or without a start as 没记开工 while keeping open tickets separate', () => {
  const now = new Date(2026, 11, 31, 14, 0, 0, 0).getTime();
  assert.equal(closedTicketSpanMs({ started: now - 10_000, closed: now - 9_900 }), undefined);
  assert.equal(closedTicketSpanMs({ started: now - 20_000, closed: now - 10_001 }), undefined);
  assert.equal(closedTicketSpanMs({ started: now - 20_000, closed: now - 10_000 }), 10_000);
  assert.equal(closedTicketSpanMs({ started: now - 3 * HOUR_MS, closed: now - HOUR_MS }), 2 * HOUR_MS);
  assert.equal(closedTicketSpanMs({ closed: now - HOUR_MS }), undefined);
  assert.equal(closedTicketSpanMs({ started: now - 3_000 }), undefined);

  assert.equal(ticketSpanText({ started: now - 10_000, closed: now - 9_900 }, now), '没记开工');
  assert.equal(ticketSpanText({ started: now - 20_000, closed: now - 10_001 }, now), '没记开工');
  assert.equal(ticketSpanText({ started: now - 20_000, closed: now - 10_000 }, now), '10 秒');
  assert.equal(ticketSpanText({ started: now - 3 * HOUR_MS, closed: now - HOUR_MS }, now), '2 小时 0 分');
  assert.equal(ticketSpanText({ closed: now - HOUR_MS }, now), '没记开工');
  assert.equal(ticketSpanText({}, now), '还没开工');
  assert.equal(ticketSpanText({ started: now - 3_000 }, now), '3 秒');
});

test('board.ts shares failReasonOrder, runStatusText, uniqueAgents, hub problem detection, and ticket entry joining', () => {
  assert.deepEqual(failReasonOrder, ['rate', 'quota', 'signin', 'timeout', 'other']);
  assert.deepEqual([...failReasonOrder].sort(), Object.keys(failReasonLabels).sort());

  assert.equal(runStatusText({ state: undefined }), '无记录');
  assert.equal(runStatusText({ state: 'failed', why: 'rate' }), '失败 · 限流');
  assert.equal(runStatusText({ state: 'failed' }), '失败');
  assert.equal(runStatusText({ state: 'stopped' }), '已停止');
  assert.equal(runStatusText({ state: 'broken' }), '已中断');

  const work: TicketWork = {
    hub: 'team',
    wi: 'w1',
    rounds: 2,
    returned: 0,
    sessions: [
      { session: 's1', name: '写代码', harness: 'claude', at: 1 },
      { session: 's2', name: '写代码', harness: 'claude', at: 2, live: true },
      { session: 's3', name: '代码审查', harness: 'codex', at: 3 },
    ],
  };
  assert.deepEqual(uniqueAgents(work), [
    { name: '写代码', live: true },
    { name: '代码审查', live: false },
  ]);
  assert.deepEqual(uniqueAgents(undefined), []);

  const hubs: HubOption[] = [
    { profile: 'team', name: '团队', builtin: false, projects: ['商城前端'] },
    { profile: 'out', name: '外包', builtin: false, projects: ['会员小程序'] },
    { profile: 'stale', name: '旧版', builtin: false, projects: [], problem: '旧版接口', problemKind: 'old' },
    { profile: 'bad', name: '失效', builtin: false, projects: [], problem: '配置无效' },
  ];
  const slices: HubTicketsSlice[] = [
    {
      profile: 'team',
      name: '团队',
      builtin: false,
      value: {
        profile: 'team',
        people: { me: '你' },
        projects: ['商城前端'],
        before: {},
        tickets: [{ id: 'w1', slug: '#1', title: '一', project: '商城前端', status: 'running', at: 'doing', created: 1, moved: 1 }],
      },
      reading: false,
      refresh: () => {},
    },
    {
      profile: 'out',
      name: '外包',
      builtin: false,
      value: { profile: 'out', people: {}, projects: [], before: {}, tickets: [], issue: { reason: 'old' } },
      reading: false,
      refresh: () => {},
    },
  ];
  const problems = collectHubProblems(hubs, slices);
  assert.deepEqual(problems.map(p => [p.profile, p.kind, p.reason]), [
    ['out', 'old', '版本过低'],
    ['stale', 'old', '版本过低'],
    ['bad', 'down', '配置无效'],
  ]);

  const joined = collectTicketEntries(slices, [work], 'team/商城前端');
  assert.equal(joined.length, 1);
  assert.equal(joined[0]!.work?.rounds, 2);
  assert.equal(joined[0]!.people?.me, '你');

  const now = new Date(2026, 11, 31, 14, 0, 0, 0).getTime();
  assert.equal(turnEnd({ at: 100, state: 'broken' }, 500), 100);
  assert.equal(turnEnd({ at: 100, state: 'running' }, 500), 500);
  assert.equal(turnEnd({ at: 100, end: 250, state: 'done' }, 500), 250);

  const baseTicket = { id: 'w1', slug: '#1', title: '一', project: 'p', status: 'running', at: 'doing' as const, created: now - 30 * HOUR_MS, moved: now - 26 * HOUR_MS };
  assert.deepEqual(stepMeta({ ticket: { ...baseTicket, at: 'queued' } }, now), { effectiveAt: 'queued', idleDays: 0, stepText: '排队中' });
  assert.deepEqual(stepMeta({ ticket: { ...baseTicket, at: 'done' } }, now), { effectiveAt: 'done', idleDays: 0, stepText: '已完成' });
  assert.deepEqual(stepMeta({ ticket: { ...baseTicket, at: 'canceled' } }, now), { effectiveAt: 'canceled', idleDays: 0, stepText: '已取消' });
  assert.deepEqual(stepMeta({ ticket: { ...baseTicket, at: 'failed' } }, now), { effectiveAt: 'failed', idleDays: 0, stepText: '失败' });
  assert.equal(stepMeta({ ticket: { ...baseTicket, at: 'waiting', owner: 'u1' }, people: { u1: '王一' }, me: 'u1' }, now).stepText, '等你答复');
  assert.equal(stepMeta({ ticket: { ...baseTicket, at: 'waiting', owner: undefined, reporter: 'u1' }, me: 'u1' }, now).stepText, '等你答复');
  assert.equal(stepMeta({ ticket: { ...baseTicket, at: 'waiting', owner: 'lin', reporter: 'u1' }, people: { lin: '林川' }, me: 'u1' }, now).stepText, '等林川');
  assert.deepEqual(stepMeta({ ticket: { ...baseTicket, at: 'waiting', owner: 'lin' }, people: { lin: '林川' } }, now), { effectiveAt: 'waiting', idleDays: 0, stepText: '等林川', stepTone: 'wait' });
  assert.deepEqual(stepMeta({ ticket: { ...baseTicket, at: 'waiting' } }, now), { effectiveAt: 'waiting', idleDays: 0, stepText: '待答复', stepTone: 'wait' });
  assert.deepEqual(stepMeta({ ticket: baseTicket, work: { ...work, wait: { what: '确认', at: now - 26 * HOUR_MS } } }, now), { effectiveAt: 'waiting', idleDays: 0, stepText: '等你答复', stepTone: 'wait' });
  assert.deepEqual(stepMeta({ ticket: baseTicket }, now, true), { effectiveAt: 'waiting', idleDays: 0, stepText: '等你答复', stepTone: 'wait' });
  assert.deepEqual(stepMeta({ ticket: { ...baseTicket, lane: 'session', step: '审查', moved: now - HOUR_MS } }, now), { effectiveAt: 'doing', idleDays: 0, stepText: '进行中' });
  assert.deepEqual(stepMeta({ ticket: { ...baseTicket, step: '审查' }, work }, now), { effectiveAt: 'doing', idleDays: 1, stepText: '审查 · 1 天没动', stepTone: 'idle' });
  assert.deepEqual(stepMeta({ ticket: { ...baseTicket, step: '审查', moved: now - HOUR_MS }, work }, now), { effectiveAt: 'doing', idleDays: 0, stepText: '审查 · 第 2 轮' });
});

test('dashboard/parts renders Tile, SliceBody, ViewToggle, MissedRows, StepTrack, AgentFace, Delta, and paging consistently', () => {
  const parts = loadTsx<typeof PartsModule>('../src/workitem/dashboard/parts/index.ts');

  const tileHtml = renderToStaticMarkup(createElement(parts.Tile, {
    cols: 6,
    title: '示例卡片',
    note: '共 3 项',
    kind: 'rows',
    side: createElement(parts.ViewToggle, { table: false, onToggle: () => {} }),
    children: createElement('div', null, '内容'),
  }));
  assert.match(tileHtml, /data-kind="rows"/);
  assert.match(tileHtml, /aria-label="示例卡片"/);
  assert.match(tileHtml, /<header><h2>示例卡片<\/h2><small>共 3 项<\/small>/);
  assert.match(tileHtml, /aria-label="看表格"/);
  assert.match(tileHtml, /aria-pressed="false"/);

  const toggleTableHtml = renderToStaticMarkup(createElement(parts.ViewToggle, { table: true, onToggle: () => {} }));
  assert.match(toggleTableHtml, /aria-label="看图"/);
  assert.match(toggleTableHtml, /aria-pressed="true"/);

  const loadingHtml = renderToStaticMarkup(createElement(parts.SliceBody, {
    slice: { reading: true, refresh: () => {} },
    what: '工单',
    pad: true,
    children: createElement('span', null, 'ok'),
  }));
  assert.match(loadingHtml, /正在读取工单/);
  assert.match(loadingHtml, /dash-pad/);

  const errorHtml = renderToStaticMarkup(createElement(parts.SliceBody, {
    slice: { reading: false, error: new HostError('断了'), refresh: () => {} },
    what: '工单',
    children: createElement('span', null, 'ok'),
  }));
  assert.match(errorHtml, /断了/);
  assert.match(errorHtml, /重试/);

  const emptyHtml = renderToStaticMarkup(createElement(parts.SliceBody, {
    slice: { value: [], reading: false, refresh: () => {} },
    what: '工单',
    empty: true,
    emptyText: '没有数据。',
    children: createElement('span', null, 'ok'),
  }));
  assert.match(emptyHtml, /没有数据。/);

  const missedHtml = renderToStaticMarkup(createElement(parts.MissedRows, {
    items: [{ profile: 'out', name: '外包', kind: 'down', reason: '没读到', refresh: () => {} }],
  }));
  assert.match(missedHtml, /class="missed"/);
  assert.match(missedHtml, /<strong>外包<\/strong>没读到/);
  assert.match(missedHtml, /再试一次/);

  const trackHtml = renderToStaticMarkup(createElement(parts.StepTrack, {
    steps: [{ name: '写代码', state: 'done' }, { name: '审查', state: 'now' }, { name: '合入', state: 'next' }],
    idle: true,
  }));
  assert.match(trackHtml, /class="track"/);
  assert.match(trackHtml, /data-s="done"/);
  assert.match(trackHtml, /data-s="idle"/);
  assert.match(trackHtml, /data-s="next"/);

  const facesHtml = renderToStaticMarkup(createElement(parts.AgentFaces, {
    agents: [{ name: '写代码', live: true }],
    emptyText: '还没有',
  }));
  assert.match(facesHtml, /data-face="写"/);
  assert.match(facesHtml, /data-live=""/);
  assert.match(facesHtml, /写代码，运行中/);

  const largeFaceHtml = renderToStaticMarkup(createElement(parts.AgentFace, {
    name: '林川',
    large: true,
  }));
  assert.match(largeFaceHtml, /data-face="林"/);
  assert.match(largeFaceHtml, /data-size="lg"/);

  const deadActionHtml = renderToStaticMarkup(createElement(parts.DeadTile, {
    label: '团队',
    heading: '连上团队的 AIHub 才有这一页',
    message: '内置 AIHub 只有你自己',
    action: { label: '去设置', onClick: () => {} },
  }));
  assert.match(deadActionHtml, />去设置<\/button>/);

  const deltaUp = renderToStaticMarkup(createElement(parts.Delta, { current: 5, previous: 3, label: '比前 7 天', good: true }));
  assert.match(deltaUp, /data-good="true"/);
  assert.match(deltaUp, /比前 7 天 <b>多 2<\/b>/);
  const deltaSame = renderToStaticMarkup(createElement(parts.Delta, { current: 3, previous: 3, label: '比前 7 天' }));
  assert.match(deltaSame, /比前 7 天 <b>一样<\/b>/);

  assert.equal(parts.PAGE_SIZE, 10);
  const paged = parts.slicePage(Array.from({ length: 12 }, (_, i) => i), 5);
  assert.equal(paged.page, 1);
  assert.deepEqual(paged.rows, [10, 11]);
  assert.equal(paged.more, false);
});

test('Drawer and TicketDrawer both format idle tickets in whole days as N 天没动', () => {
  const { Drawer } = loadTsx<typeof DrawerModule>('../src/workitem/dashboard/Drawer.tsx');
  const { ticketIdleNote, trailEmptyText } = loadTsx<typeof TicketDrawerModule>('../src/workitem/dashboard/TicketDrawer.tsx');
  const now = new Date(2026, 11, 31, 14, 0, 0, 0).getTime();
  const entry = {
    hub: 'team',
    ticket: {
      id: 'w1',
      slug: 'shop#1',
      title: '导出超时',
      project: '商城前端',
      status: 'running',
      at: 'doing' as const,
      created: now - 30 * HOUR_MS,
      started: now - 29 * HOUR_MS,
      moved: now - 26 * HOUR_MS,
    },
  };
  const emptySlice = { reading: false, refresh: () => {} };
  const reads = {
    runs: emptySlice,
    agentRuns: emptySlice,
    turns: emptySlice,
    quota: emptySlice,
    tasks: emptySlice,
    links: emptySlice,
    work: emptySlice,
    team: emptySlice,
    usage: emptySlice,
    tickets: [],
  };
  const hubs: HubOption[] = [{ profile: 'team', name: '团队', builtin: false, projects: ['商城前端'] }];

  const listHtml = renderToStaticMarkup(createElement(Drawer, {
    open: { kind: 'list', title: '手上的票', tickets: [entry] },
    now,
    phone: false,
    hubs,
    reads,
    waitingAsks: [],
    onClose: () => {},
    onBack: () => {},
    onOpenTicket: () => {},
    onOpenSession: () => {},
    renderSessionMark: () => null,
  }));
  assert.match(listHtml, /1 天没动/);
  assert.doesNotMatch(listHtml, /1 天 2 小时没动/);

  assert.equal(ticketIdleNote(entry, now), '1 天没动，没有智能体接着做。');
  assert.equal(ticketIdleNote({ ...entry, ticket: { ...entry.ticket, moved: now - 23 * HOUR_MS } }, now), undefined);
  assert.equal(ticketIdleNote({
    ...entry,
    work: { hub: 'team', wi: 'w1', rounds: 1, returned: 0, sessions: [], wait: { what: '确认', at: now - 26 * HOUR_MS } },
  }, now), undefined);
  assert.equal(ticketIdleNote(entry, now, true), undefined);
  assert.equal(trailEmptyText({}), '还没开工，前面还有工单在做。');
  assert.equal(trailEmptyText({ closed: now - HOUR_MS }), '没有记到派活记录。');
  assert.equal(trailEmptyText({ started: now - HOUR_MS }), '没有记到派活记录。');
  assert.equal(trailEmptyText({ started: now - HOUR_MS, closed: now - HOUR_MS + 100 }), '没有记到派活记录。');

  const sessionsHtml = renderToStaticMarkup(createElement(Drawer, {
    open: {
      kind: 'list',
      title: '12-31 周四 · Claude Code',
      sessions: [{ session: 's1', title: '商城改版', harness: 'claude', meta: '主会话 · 2 轮', value: '5 万' }],
    },
    now,
    phone: false,
    hubs,
    reads,
    waitingAsks: [],
    onClose: () => {},
    onBack: () => {},
    onOpenTicket: () => {},
    onOpenSession: () => {},
    renderSessionMark: () => null,
  }));
  assert.match(sessionsHtml, /商城改版/);
  assert.doesNotMatch(sessionsHtml, /这段时间没有记录。/);

  const recordsHtml = renderToStaticMarkup(createElement(Drawer, {
    open: {
      kind: 'list',
      title: '你 ↔ 南乔',
      records: {
        label: '通信 42 封',
        items: Array.from({ length: 42 }, (_, i) => ({ title: `${i + 1} 封`, detail: '12-31 12:00' })),
        note: '只记次数，看不到内容。',
      },
    },
    now,
    phone: false,
    hubs,
    reads,
    waitingAsks: [],
    onClose: () => {},
    onBack: () => {},
    onOpenTicket: () => {},
    onOpenSession: () => {},
    renderSessionMark: () => null,
  }));
  assert.match(recordsHtml, /<h4>通信 42 封<\/h4>/);
  assert.match(recordsHtml, /只列最近 40 条。/);
  assert.match(recordsHtml, /只记次数，看不到内容。/);
});
