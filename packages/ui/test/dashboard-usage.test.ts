// carries: packages/ui/src/workitem/dashboard/pages/usage.ts, packages/ui/src/workitem/dashboard/pages/Usage.tsx, packages/ui/src/workitem/dashboard/pages/usage.css, packages/ui/src/session/HarnessQuota.tsx, packages/ui/src/session/account/index.ts
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { buildSync } from 'esbuild';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { DashTicket, QuotaRow, TicketWork, UsageRow } from '@polyforge/contract';
import type * as HarnessQuotaModule from '../src/session/HarnessQuota.tsx';
import type { DashboardPageProps, HubTicketsSlice, UsageReadReply } from '../src/workitem/dashboard/board.ts';
import { timeBuckets, unkeptText } from '../src/workitem/dashboard/charts/buckets.ts';
import type * as UsageModule from '../src/workitem/dashboard/pages/Usage.tsx';
import {
  aggregateDrawerSessions,
  buildUsageModel,
  formatTokens,
  quotaReason,
  usageActor,
} from '../src/workitem/dashboard/pages/usage.ts';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const NOW = new Date(2026, 11, 31, 14, 6, 0, 0).getTime();

function makeRow(patch: Partial<UsageRow> & Pick<UsageRow, 'slot' | 'session'>): UsageRow {
  return {
    title: patch.session,
    harness: 'claude',
    kind: 'agent',
    turns: 1,
    input: 10_000,
    output: 2_000,
    cacheRead: 50_000,
    cacheWrite: 4_000,
    ...patch,
  };
}

function makeTicket(id: string, title: string, project = '商城前端'): DashTicket {
  return {
    id,
    slug: `${project}#${id}`,
    title,
    project,
    status: 'running',
    at: 'doing',
    created: NOW - DAY,
    started: NOW - 12 * HOUR,
    moved: NOW - HOUR,
  };
}

function makeTicketSlices(tickets: DashTicket[]): HubTicketsSlice[] {
  return [{
    profile: 'team',
    name: '团队',
    builtin: false,
    reading: false,
    refresh: () => {},
    value: {
      profile: 'team',
      people: { me: '你' },
      projects: ['商城前端', '订单服务', '运维脚本'],
      tickets,
      before: {},
    },
  }];
}

test('formatTokens scales raw token counts across units, ten-thousands, and hundred-millions', () => {
  assert.equal(formatTokens(0), '0');
  assert.equal(formatTokens(850), '850');
  assert.equal(formatTokens(9_800), '9,800');
  assert.equal(formatTokens(10_000), '1 万');
  assert.equal(formatTokens(385_800), '38.6 万');
  assert.equal(formatTokens(12_500_000), '1250 万');
  assert.equal(formatTokens(100_000_000), '1 亿');
  assert.equal(formatTokens(245_000_000), '2.5 亿');
  assert.equal(formatTokens(12_340_000_000), '123 亿');
});

test('usageActor separates main, step, butler, named agents including liaison, and ad-hoc harnesses', () => {
  assert.deepEqual(usageActor({ kind: 'main', harness: 'claude' }), { key: 'kind:main', name: '主会话' });
  assert.deepEqual(usageActor({ kind: 'step', harness: 'claude' }), { key: 'kind:step', name: '工作流步骤' });
  assert.deepEqual(usageActor({ kind: 'butler', harness: 'pi' }), { key: 'kind:butler', name: '启动智能体' });
  assert.deepEqual(
    usageActor({ kind: 'agent', harness: 'pi', agent: { id: 'liaison', name: '联络员' } }),
    { key: 'agent:liaison', name: '联络员' },
  );
  assert.deepEqual(usageActor({ kind: 'agent', harness: 'codex' }), { key: 'adhoc:codex', name: '临时开的 Codex' });
  assert.deepEqual(usageActor({ kind: 'agent', harness: 'pi' }), { key: 'adhoc:pi', name: '临时开的 Pi' });
});

test('buildUsageModel builds stacked harness series, matching four-column table and tooltips, and unkept days before since', () => {
  const since = new Date(2026, 11, 31, 9, 0, 0, 0).getTime();
  const reply: UsageReadReply = {
    buckets: timeBuckets('7d', NOW),
    since,
    silent: 3,
    rows: [
      makeRow({
        slot: 6,
        session: 'm-shop',
        title: '商城改版',
        harness: 'claude',
        model: 'claude-opus-5-5',
        kind: 'main',
        project: 'team/商城前端',
        turns: 4,
        input: 42_000,
        output: 9_800,
        cacheRead: 310_000,
        cacheWrite: 24_000,
      }),
      makeRow({
        slot: 6,
        session: 's-codex',
        title: '代码审查',
        harness: 'codex',
        model: 'gpt-5.3-codex',
        agent: { id: 'review', name: '代码审查' },
        kind: 'agent',
        project: 'team/商城前端',
        turns: 2,
        input: 18_500,
        output: 4_100,
        cacheRead: 95_000,
        cacheWrite: 8_200,
      }),
      makeRow({
        slot: 6,
        session: 's-noproject',
        title: '跨项目排查',
        harness: 'pi',
        model: 'polyforge-b6857920-1c2d-4e5f-8a9b-0c1d2e3f4a5b/glm-5.3',
        agent: { id: 'dig', name: '排查问题' },
        kind: 'agent',
        turns: 1,
        input: 15_000,
        output: 3_400,
        cacheRead: 62_000,
        cacheWrite: 5_000,
      }),
    ],
  };

  const model = buildUsageModel({
    filter: { range: '7d', from: NOW - 6 * DAY, to: NOW, before: NOW - 13 * DAY, beforeTo: NOW - 7 * DAY, project: '', scope: 'mine' },
    now: NOW,
    hubs: [{ profile: 'team', name: '团队', builtin: false, projects: ['商城前端'] }],
    reply,
    work: [],
    ticketSlices: [],
  });

  assert.equal(model.buckets.length, 7);
  assert.equal(model.hasUnkept, true);
  assert.equal(unkeptText(since), '12 月 31 日前没记');
  assert.equal(model.silent, 3);
  assert.equal(model.unprojectedTokens, 0);

  const claudeSeries = model.series.find(item => item.name === 'Claude Code')!;
  assert.deepEqual(claudeSeries.values.slice(0, 6), [null, null, null, null, null, null]);
  assert.equal(claudeSeries.values[6], 385_800);

  assert.deepEqual(model.table.headers, ['时间', '输入', '输出', '读缓存', '写缓存', '合计']);
  assert.deepEqual(model.table.rows[0]!.slice(1), ['无记录', '无记录', '无记录', '无记录', '无记录']);
  assert.deepEqual(model.table.rows[6]!.slice(1), ['7.6 万', '1.7 万', '46.7 万', '3.7 万', '59.7 万']);

  const tip = model.tipOf(6);
  assert.equal(tip.title, model.buckets[6]!.title);
  assert.deepEqual(
    tip.rows?.slice(0, 4).map(row => [row.label, row.value]),
    [
      ['输入', model.table.rows[6]![1]],
      ['输出', model.table.rows[6]![2]],
      ['读缓存', model.table.rows[6]![3]],
      ['写缓存', model.table.rows[6]![4]],
    ],
  );

  const filtered = buildUsageModel({
    filter: { range: '7d', from: NOW - 6 * DAY, to: NOW, before: NOW - 13 * DAY, beforeTo: NOW - 7 * DAY, project: 'team/商城前端', scope: 'mine' },
    now: NOW,
    hubs: [{ profile: 'team', name: '团队', builtin: false, projects: ['商城前端'] }],
    reply,
    work: [],
    ticketSlices: [],
  });
  assert.equal(filtered.total, 385_800 + 125_800);
  assert.equal(filtered.unprojectedTokens, 85_400);

  const afterMidnight = new Date(2027, 0, 1, 0, 0, 5, 0).getTime();
  const readBuckets = timeBuckets('7d', NOW);
  const crossed = buildUsageModel({
    filter: { range: '7d', from: afterMidnight - 6 * DAY, to: afterMidnight, before: afterMidnight - 13 * DAY, beforeTo: afterMidnight - 7 * DAY, project: '', scope: 'mine' },
    now: afterMidnight,
    hubs: [{ profile: 'team', name: '团队', builtin: false, projects: ['商城前端'] }],
    reply: { ...reply, buckets: readBuckets },
    work: [],
    ticketSlices: [],
  });
  assert.equal(crossed.buckets[6]!.title, readBuckets[6]!.title);
  assert.equal(crossed.table.rows[6]![0], readBuckets[6]!.title);
});

test('buildUsageModel attributes tickets to steps, ticket butlers, and latest agent attachment while excluding main sessions and workflow butlers', () => {
  const rows: UsageRow[] = [
    makeRow({
      slot: 6, session: 'm-shop', title: '商城改版', harness: 'claude', model: 'claude-opus-5-5',
      kind: 'main', project: 'team/商城前端', input: 100_000, output: 0, cacheRead: 0, cacheWrite: 0,
    }),
    makeRow({
      slot: 6, session: 'step-501', title: '写代码步骤', harness: 'claude', model: 'claude-opus-5-5',
      kind: 'step', project: 'team/商城前端', hub: 'team', wi: 'wi_501',
      input: 40_000, output: 0, cacheRead: 0, cacheWrite: 0,
    }),
    makeRow({
      slot: 6, session: 's-code', title: '结算页', harness: 'claude', model: 'claude-opus-5-5',
      kind: 'agent', agent: { id: 'code', name: '写代码' }, project: 'team/商城前端',
      input: 30_000, output: 0, cacheRead: 0, cacheWrite: 0,
    }),
    makeRow({
      slot: 6, session: 's-rev', title: '审查', harness: 'codex', model: 'gpt-5.3-codex',
      kind: 'agent', agent: { id: 'review', name: '代码审查' }, project: 'team/商城前端',
      input: 25_000, output: 0, cacheRead: 0, cacheWrite: 0,
    }),
    makeRow({
      slot: 5, session: 'butler-502', title: '票管家', harness: 'pi', model: 'glm-5.3',
      kind: 'butler', project: 'team/订单服务', hub: 'team', wi: 'wi_502',
      input: 15_000, output: 0, cacheRead: 0, cacheWrite: 0,
    }),
    makeRow({
      slot: 6, session: 'butler-wf', title: '发版检查 管家', harness: 'claude', model: 'claude-sonnet-5-5',
      kind: 'butler', project: 'team/运维脚本',
      input: 12_000, output: 0, cacheRead: 0, cacheWrite: 0,
    }),
    makeRow({
      slot: 6, session: 's-liaison', title: '联络员', harness: 'pi', model: 'glm-5.3',
      kind: 'agent', agent: { id: 'liaison', name: '联络员' },
      input: 9_000, output: 0, cacheRead: 0, cacheWrite: 0,
    }),
    makeRow({
      slot: 6, session: 's-adhoc-1', title: '临时 Codex 1', harness: 'codex', model: 'gpt-5.3-codex',
      kind: 'agent', input: 6_000, output: 0, cacheRead: 0, cacheWrite: 0,
    }),
    makeRow({
      slot: 5, session: 's-adhoc-2', title: '临时 Codex 2', harness: 'codex', model: 'gpt-5.3-codex',
      kind: 'agent', input: 5_000, output: 0, cacheRead: 0, cacheWrite: 0,
    }),
    makeRow({
      slot: 6, session: 's-adhoc-pi', title: '临时 Pi', harness: 'pi', model: 'glm-5.3',
      kind: 'agent', input: 4_000, output: 0, cacheRead: 0, cacheWrite: 0,
    }),
  ];

  const work: TicketWork[] = [
    {
      hub: 'team', wi: 'wi_501', rounds: 2, returned: 0,
      sessions: [
        { session: 's-code', name: '写代码', harness: 'claude', at: NOW - 110 * MIN },
        { session: 's-rev', name: '代码审查', harness: 'codex', at: NOW - 65 * MIN },
      ],
    },
    {
      hub: 'team', wi: 'wi_503', main: { session: 'm-shop', title: '商城改版' }, rounds: 1, returned: 0,
      sessions: [
        { session: 's-rev', name: '代码审查', harness: 'codex', at: NOW - 55 * MIN },
      ],
    },
  ];

  const model = buildUsageModel({
    filter: { range: '7d', from: NOW - 6 * DAY, to: NOW, before: NOW - 13 * DAY, beforeTo: NOW - 7 * DAY, project: '', scope: 'mine' },
    now: NOW,
    hubs: [{ profile: 'team', name: '团队', builtin: false, projects: ['商城前端', '订单服务', '运维脚本'] }],
    reply: { rows, silent: 0, buckets: timeBuckets('7d', NOW) },
    work,
    ticketSlices: makeTicketSlices([
      makeTicket('wi_501', '结算页支持叠加优惠券'),
      makeTicket('wi_502', '订单导出改成后台生成', '订单服务'),
      makeTicket('wi_503', '搜索结果支持拼音匹配'),
    ]),
  });

  assert.deepEqual(
    model.tickets.map(item => [item.entry?.ticket.id, item.name, item.parts.total]),
    [
      ['wi_501', '结算页支持叠加优惠券', 70_000],
      ['wi_503', '搜索结果支持拼音匹配', 25_000],
      ['wi_502', '订单导出改成后台生成', 15_000],
    ],
  );

  const actorTotals = Object.fromEntries(model.actors.map(item => [item.name, item.parts.total]));
  assert.equal(actorTotals['主会话'], 100_000);
  assert.equal(actorTotals['工作流步骤'], 40_000);
  assert.equal(actorTotals['启动智能体'], 27_000);
  assert.equal(actorTotals['联络员'], 9_000);
  assert.equal(actorTotals['临时开的 Codex'], 11_000);
  assert.equal(actorTotals['临时开的 Pi'], 4_000);
});

test('aggregateDrawerSessions merges rows per session, sorts by total tokens, and marks deleted sessions', () => {
  const hubs = [{ profile: 'team', name: '团队', builtin: false, projects: ['商城前端'] }];
  const items = aggregateDrawerSessions([
    makeRow({
      slot: 6, session: 's1', title: '多模型会话', harness: 'claude', model: 'claude-opus-5-5',
      agent: { id: 'code', name: '写代码' }, project: 'team/商城前端', turns: 2,
      input: 10_000, output: 0, cacheRead: 0, cacheWrite: 0,
    }),
    makeRow({
      slot: 6, session: 's1', title: '多模型会话', harness: 'claude', model: 'claude-sonnet-5-5',
      agent: { id: 'code', name: '写代码' }, project: 'team/商城前端', turns: 1,
      input: 20_000, output: 0, cacheRead: 0, cacheWrite: 0,
    }),
    makeRow({
      slot: 6, session: 's2', title: '已删的会话', harness: 'codex',
      agent: { id: 'review', name: '代码审查' }, turns: 1,
      input: 50_000, output: 0, cacheRead: 0, cacheWrite: 0, gone: true,
    }),
  ], hubs);

  assert.equal(items.length, 2);
  assert.equal(items[0]!.session, 's2');
  assert.equal(items[0]!.gone, true);
  assert.equal(items[0]!.value, '5 万');
  assert.match(items[0]!.meta ?? '', /已删/);
  assert.equal(items[1]!.session, 's1');
  assert.equal(items[1]!.value, '3 万');
  assert.match(items[1]!.meta ?? '', /3 轮/);
});

test('usage totals and models include internal tryout rows while drawer session details exclude them', () => {
  const hubs = [{ profile: 'team', name: '团队', builtin: false, projects: ['商城前端'] }];
  const now = Date.UTC(2026, 3, 21, 12, 0, 0);
  const reply = {
    buckets: timeBuckets('7d', now),
    rows: [
      makeRow({
        slot: 6, session: 's-real', title: '普通会话', harness: 'claude', model: 'claude-opus-5-5',
        kind: 'main', turns: 1, input: 10_000, output: 0, cacheRead: 0, cacheWrite: 0,
      }),
      makeRow({
        slot: 6, session: 's-try-live', title: '试用', harness: 'claude', model: 'claude-opus-5-5',
        kind: 'main', turns: 1, input: 4_000, output: 0, cacheRead: 0, cacheWrite: 0, internal: true,
      }),
      makeRow({
        slot: 6, session: 's-try-gone', title: '试用', harness: 'pi', model: 'pi-fast',
        kind: 'main', turns: 1, input: 3_000, output: 0, cacheRead: 0, cacheWrite: 0, internal: true, gone: true,
      }),
    ],
    silent: 0,
  };
  const model = buildUsageModel({
    filter: { range: '7d', from: now - 6 * DAY, to: now, before: now - 13 * DAY, beforeTo: now - 7 * DAY, project: '', scope: 'mine' },
    now,
    hubs,
    reply,
    ticketSlices: [],
  });

  assert.equal(model.total, 17_000);
  assert.equal(model.models.find(item => item.name.includes('pi-fast'))?.parts.total, 3_000);
  const sessions = aggregateDrawerSessions(model.rows, hubs);
  assert.deepEqual(sessions.map(item => item.session), ['s-real']);
});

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

test('quotaAgeText and quotaReason match Settings wording across ok, unavailable, failed, and unknown accounts', () => {
  const { quotaAgeText } = loadTsx<typeof HarnessQuotaModule>('../src/session/HarnessQuota.tsx');
  const checkedAt = new Date(NOW - 3 * MIN).toISOString();
  const dataAt = new Date(NOW - 2 * HOUR).toISOString();

  const ok = quotaAgeText({ status: 'ok', checkedAt, dataAt: checkedAt, meters: [] }, NOW);
  assert.equal(ok.stale, false);
  assert.match(ok.text, /更新$/);
  assert.equal(quotaReason({ status: 'ok', checkedAt, dataAt: checkedAt, meters: [] }), undefined);

  const okNoData = quotaAgeText({ status: 'ok', checkedAt, meters: [] }, NOW);
  assert.deepEqual(okNoData, { text: '额度未知', stale: false });

  const unavailable = quotaAgeText({ status: 'unavailable', checkedAt, meters: [] }, NOW);
  assert.equal(unavailable.stale, false);
  assert.match(unavailable.text, /查不到额度/);
  assert.equal(quotaReason({ status: 'unavailable', checkedAt, meters: [] }), '这个账号查不到额度。');
  assert.equal(quotaReason({ status: 'unavailable', checkedAt, meters: [{ type: 'limit', id: 'x', label: '每周', usedPercent: 10 }] }), undefined);

  const failed = quotaAgeText({ status: 'failed', checkedAt, dataAt, meters: [] }, NOW);
  assert.equal(failed.stale, true);
  assert.match(failed.text, /查询失败/);
  assert.equal(quotaReason({ status: 'failed', checkedAt, dataAt, meters: [] }), '上次查询失败，暂无额度数据。');

  assert.deepEqual(quotaAgeText(undefined, NOW), { text: '额度未知', stale: false });
  assert.equal(quotaReason(undefined), '还没有查到额度。');
});

test('Usage page renders the five cards, required notes, silent turns, and delegated quota meters', () => {
  const { quotaAgeText } = loadTsx<typeof HarnessQuotaModule>('../src/session/HarnessQuota.tsx');
  const { Usage } = loadTsx<typeof UsageModule>('../src/workitem/dashboard/pages/Usage.tsx');

  const accounts: QuotaRow[] = [
    {
      harness: 'codex',
      account: 'work',
      name: 'Codex 工作号',
      quota: {
        status: 'ok',
        checkedAt: new Date(NOW - 3 * MIN).toISOString(),
        dataAt: new Date(NOW - 3 * MIN).toISOString(),
        meters: [{ type: 'limit', id: 'codex:secondary', label: '每周', usedPercent: 37 }],
      },
    },
    {
      harness: 'claude',
      account: 'backup',
      name: 'Claude 备用号',
      quota: { status: 'unavailable', checkedAt: new Date(NOW - 3 * MIN).toISOString(), meters: [] },
    },
  ];
  const emptySlice = { reading: false, refresh: () => {} };
  const props: DashboardPageProps = {
    filter: { range: '7d', from: NOW - 6 * DAY, to: NOW, before: NOW - 13 * DAY, beforeTo: NOW - 7 * DAY, project: 'team/商城前端', scope: 'mine' },
    now: NOW,
    phone: false,
    hubs: [{ profile: 'team', name: '团队', builtin: false, projects: ['商城前端'] }],
    reads: {
      runs: emptySlice,
      agentRuns: emptySlice,
      turns: emptySlice,
      quota: { value: { accounts }, reading: false, refresh: () => {} },
      tasks: emptySlice,
      links: emptySlice,
      work: emptySlice,
      team: emptySlice,
      usage: {
        value: {
          buckets: timeBuckets('7d', NOW),
          silent: 3,
          rows: [
            makeRow({ slot: 6, session: 'm-shop', title: '商城改版', kind: 'main', project: 'team/商城前端', model: 'claude-opus-5-5' }),
            makeRow({ slot: 6, session: 's-other', title: '跨项目', kind: 'agent', agent: { id: 'dig', name: '排查问题' } }),
            makeRow({ slot: 6, session: 'step-501', title: '写代码', kind: 'step', project: 'team/商城前端', hub: 'team', wi: 'wi_501', input: 40_000, output: 0, cacheRead: 0, cacheWrite: 0 }),
            makeRow({ slot: 6, session: 'step-old', title: '旧票步骤', kind: 'step', project: 'team/商城前端', hub: 'team', wi: 'wi_old', input: 20_000, output: 0, cacheRead: 0, cacheWrite: 0 }),
          ],
        },
        reading: false,
        refresh: () => {},
      },
      tickets: makeTicketSlices([makeTicket('wi_501', '结算页支持叠加优惠券')]),
    },
    onClearAgent: () => {},
    onClearFocus: () => {},
    onNavigate: () => {},
    onOpenDrawer: () => {},
    onOpenSession: () => {},
    onWrite: () => {},
    openSettings: () => {},
    renderSessionMark: () => null,
    renderQuotaMeters: account => createElement('div', { 'data-meters': account?.meters.length ?? 0 }),
    quotaAge: quotaAgeText,
    waitingAsks: [],
    waitingSessions: [],
  };

  const html = renderToStaticMarkup(createElement(Usage, props));
  assert.match(html, /每天用了多少/);
  assert.match(html, /含读缓存/);
  assert.match(html, /包括主会话和工作流/);
  assert.match(html, /另有 6\.6 万没有项目，只算在全部里/);
  assert.match(html, /另有 3 轮没报用量/);
  assert.match(html, /账号额度/);
  assert.match(html, /不分项目/);
  assert.match(html, /Codex 工作号/);
  assert.match(html, /data-meters="1"/);
  assert.match(html, /查不到额度/);
  assert.match(html, /哪个模型用得多/);
  assert.match(html, /哪个智能体用得多/);
  assert.match(html, /哪张工单用得多/);
  assert.match(html, /主会话除外/);
  assert.match(html, /<button type="button" class="dash-rank-row"[^>]*>.*?结算页支持叠加优惠券/);
  assert.match(html, /<div class="dash-rank-row"[^>]*>.*?不在列表里的工单/);
});
