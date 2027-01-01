// carries: packages/ui/src/kit/page-range.ts, packages/ui/src/session/model/dashboard-sessions.ts, packages/ui/src/workitem/dashboard/board.ts, packages/ui/src/workitem/dashboard/reads.ts, packages/ui/src/workitem/dashboard/*.tsx, packages/ui/src/workitem/dashboard/pages/*.tsx
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import ts from 'typescript';
import type { Session, Workspace } from '@polyforge/contract';
import { rangeText } from '../src/kit/page-range.ts';
import { countLiveAgentSessions, waitingDashboardSessions } from '../src/session/model/dashboard-sessions.ts';
import {
  dashboardPages, followProjectFilter, hasScopeSwitch, matchesProject, pageScope, parseProjectFilter,
  projectDisplay, projectKey,
} from '../src/workitem/dashboard/board.ts';
import { timeBuckets, timeRange } from '../src/workitem/dashboard/charts/buckets.ts';
import { bucketEdges, dashApi } from '../src/workitem/dashboard/reads.ts';
import { idleDays, starterLabel } from '../src/workitem/dashboard/words.ts';

const forbiddenWords = ['工作站', '客户端', '宿主机', 'Cell'];
const HOUR = 60 * 60_000;

test('the seven pages are in order; team is always team, usage is local only, and only tickets and links switch scope', () => {
  assert.deepEqual(dashboardPages.map(page => [page.id, page.label]), [
    ['overview', '总览'],
    ['tickets', '工单'],
    ['tasks', '任务'],
    ['agents', '智能体'],
    ['links', '协作'],
    ['team', '团队'],
    ['usage', '用量'],
  ]);
  assert.deepEqual(dashboardPages.filter(page => page.localOnly).map(page => page.id), ['tasks', 'agents', 'usage']);
  assert.deepEqual(dashboardPages.filter(page => hasScopeSwitch(page.id)).map(page => page.id), ['tickets', 'links']);
  assert.equal(pageScope('overview', 'team'), 'mine');
  assert.equal(pageScope('tasks', 'team'), 'mine');
  assert.equal(pageScope('agents', 'team'), 'mine');
  assert.equal(pageScope('usage', 'team'), 'mine');
  assert.equal(pageScope('team', 'mine'), 'team');
  assert.equal(pageScope('team', 'team'), 'team');
  assert.equal(pageScope('tickets', 'team'), 'team');
  assert.equal(pageScope('links', 'team'), 'team');
  assert.equal(pageScope('tickets', 'mine'), 'mine');
  assert.equal(starterLabel({ kind: 'event', listener: 'l1' }), '事件');
});

test('project keys and filters match all, a whole AIHub, or one project, keeping unprojected rows only under all', () => {
  assert.equal(projectKey('team', '商城前端'), 'team/商城前端');
  assert.deepEqual(parseProjectFilter(''), { kind: 'all' });
  assert.deepEqual(parseProjectFilter('hub:team'), { kind: 'hub', profile: 'team' });
  assert.deepEqual(parseProjectFilter('team/商城前端'), { kind: 'project', profile: 'team', project: '商城前端' });

  assert.equal(matchesProject('team/商城前端', ''), true);
  assert.equal(matchesProject(undefined, ''), true);
  assert.equal(matchesProject('team/商城前端', 'hub:team'), true);
  assert.equal(matchesProject('out/会员小程序', 'hub:team'), false);
  assert.equal(matchesProject(undefined, 'hub:team'), false);
  assert.equal(matchesProject('team/商城前端', 'team/商城前端'), true);
  assert.equal(matchesProject('team/订单服务', 'team/商城前端'), false);
  assert.equal(matchesProject(undefined, 'team/商城前端'), false);
});

test('switching to team follows the chosen project to its AIHub, clearing a built-in project', () => {
  const hubs = [
    { profile: 'team', name: '团队', builtin: false, projects: ['商城前端'] },
    { profile: 'out', name: '外包', builtin: false, projects: ['会员小程序'] },
    { profile: 'own', name: '内置 AIHub', builtin: true, projects: ['个人笔记'] },
  ];
  assert.deepEqual(followProjectFilter('out/会员小程序', 'team', hubs, 'team'), { hub: 'out', project: 'out/会员小程序' });
  assert.deepEqual(followProjectFilter('hub:out', 'team', hubs, 'team'), { hub: 'out', project: '' });
  assert.deepEqual(followProjectFilter('own/个人笔记', 'team', hubs, 'team'), { hub: 'team', project: '' });
  assert.deepEqual(followProjectFilter('hub:own', 'team', hubs, 'team'), { hub: 'team', project: '' });
  assert.deepEqual(followProjectFilter('team/商城前端', 'mine', hubs, 'out'), { hub: 'out', project: 'team/商城前端' });
});

test('timeRange aligns today, 7d and 30d to calendar days and compares today against yesterday up to the same time', () => {
  const now = new Date(2026, 11, 31, 14, 30, 0).getTime();
  const today = timeRange('today', now);
  assert.equal(today.from, new Date(2026, 11, 31, 0, 0, 0).getTime());
  assert.equal(today.to, now);
  assert.equal(today.before, new Date(2026, 11, 30, 0, 0, 0).getTime());
  assert.equal(today.beforeTo, new Date(2026, 11, 30, 14, 30, 0).getTime());

  const week = timeRange('7d', now);
  assert.equal(week.days, 7);
  assert.equal(week.from, new Date(2026, 11, 25, 0, 0, 0).getTime());
  assert.equal(week.before, new Date(2026, 11, 18, 0, 0, 0).getTime());

  const month = timeRange('30d', now);
  assert.equal(month.days, 30);
  assert.equal(month.from, new Date(2026, 11, 2, 0, 0, 0).getTime());
});

test('live agent session count and waiting sessions apply the session rules and project attribution', () => {
  const workspaces: Workspace[] = [
    { id: 'w1', path: '/ws/one', name: 'one', bindings: [{ profile: 'team', projects: ['商城前端'] }] },
    { id: 'w2', path: '/ws/multi', name: 'multi', bindings: [{ profile: 'team', projects: ['商城前端', '订单服务'] }] },
  ];
  const base: Omit<Session, 'id' | 'title'> = {
    cwd: '/ws/one', harness: 'claude', archived: false, workspace: '/ws/one', general: false,
  };
  const sessions: Session[] = [
    { ...base, id: 's-agent', title: '审代码', agent: { id: 'review', name: '审代码', project: 'team/订单服务' } },
    { ...base, id: 's-started', title: '派出去的', startedBy: 's-main' },
    { ...base, id: 's-step', title: '步骤', agent: { id: 'code', name: '改代码' }, fromStep: { run: 'r1' } },
    { ...base, id: 's-butler', title: '管家', run: { hub: 'team', project: '移动端', wi: 'wi_1' } },
    { ...base, id: 's-multi', title: '多项目', cwd: '/ws/multi', workspace: '/ws/multi' },
    { ...base, id: 's-liaison', title: '联络官', agent: { id: 'liaison', name: '联络官', project: 'team/商城前端' } },
  ];
  assert.equal(countLiveAgentSessions(sessions, ['s-agent', 's-step', 's-butler'], ['s-started']), 2);
  const waiting = waitingDashboardSessions(sessions, ['s-agent', 's-started', 's-butler', 's-multi', 's-liaison'], workspaces);
  assert.deepEqual(waiting.map(item => [item.id, item.project]), [
    ['s-agent', 'team/订单服务'],
    ['s-started', 'team/商城前端'],
    ['s-butler', 'team/移动端'],
    ['s-multi', undefined],
    ['s-liaison', undefined],
  ]);
});

test('a doing ticket idle for over a day is flagged, while 23 hours or waiting tickets are not', () => {
  const now = Date.UTC(2026, 11, 31, 12, 0, 0);
  assert.equal(idleDays(now - 25 * HOUR, 'doing', now) > 0, true);
  assert.equal(idleDays(now - 23 * HOUR, 'doing', now) > 0, false);
  assert.equal(idleDays(now - 48 * HOUR, 'waiting', now) > 0, false);
  assert.equal(idleDays(now - 48 * HOUR, 'done', now) > 0, false);
});

test('project display prefixes the AIHub name only when more than one AIHub is connected', () => {
  const two = [
    { profile: 'team', name: '团队', builtin: false, projects: ['商城前端'] },
    { profile: 'out', name: '外包', builtin: false, projects: ['会员小程序'] },
  ];
  assert.equal(projectDisplay('team/商城前端', two), '团队·商城前端');
  assert.equal(projectDisplay('team/商城前端', two.slice(0, 1)), '商城前端');
});

test('the range line: 第 26–50 条，共 112 条; without a total only the range', () => {
  assert.equal(rangeText(1, 25, 25, '112'), '第 26–50 条，共 112 条');
  assert.equal(rangeText(0, 7, 25, '200+'), '第 1–7 条，共 200+ 条');
  assert.equal(rangeText(2, 3, 25), '第 51–53 条');
  assert.equal(rangeText(0, 0, 25, '0'), '共 0 条');
});

test('dashboard API paths carry only the parameters given', () => {
  assert.equal(dashApi.runs({ from: 10, to: 20, before: 0 }), '/api/dashboard/runs?from=10&to=20&before=0');
  assert.equal(dashApi.runs({ agent: 'code:v2' }), '/api/dashboard/runs?agent=code%3Av2');
  assert.equal(dashApi.turns(10, 20), '/api/dashboard/turns?from=10&to=20');
  assert.equal(dashApi.quota(), '/api/dashboard/quota');
  assert.equal(dashApi.tasks(10, 20, 0), '/api/dashboard/tasks?from=10&to=20&before=0');
  assert.equal(dashApi.links(10, 20), '/api/dashboard/links?from=10&to=20');
  assert.equal(dashApi.tickets('team', 10, 20, 0, 'mine'), '/api/dashboard/tickets?profile=team&from=10&to=20&before=0&scope=mine');
  assert.equal(dashApi.work(10, 20), '/api/dashboard/work?from=10&to=20');
  assert.equal(dashApi.ticket('team', 'wi_501'), '/api/dashboard/ticket?hub=team&wi=wi_501');
  assert.equal(dashApi.team('team', 10, 20), '/api/dashboard/team?profile=team&from=10&to=20');
  assert.equal(dashApi.agents('team'), '/api/dashboard/agents?profile=team');
  assert.equal(dashApi.item('team', 'wi_501'), '/api/dashboard/item?profile=team&wi=wi_501');
  assert.equal(dashApi.usage([100, 200, 300]), '/api/dashboard/usage?at=100,200,300');
});

test('the usage read asks for strictly increasing slot edges within the 32-edge API limit', () => {
  const now = new Date(2026, 11, 31, 14, 30, 0).getTime();
  for (const [range, expected] of [['today', 16], ['7d', 8], ['30d', 31]] as const) {
    const at = bucketEdges(timeBuckets(range, now));
    assert.equal(at.length, expected);
    assert.ok(at.length >= 2 && at.length <= 32);
    for (let i = 1; i < at.length; i++) assert.ok(at[i]! > at[i - 1]!);
  }
});

function collectSources(dir: URL, prefix = ''): { file: string; url: URL }[] {
  const out: { file: string; url: URL }[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const next = new URL(entry.name + (entry.isDirectory() ? '/' : ''), dir);
    if (entry.isDirectory()) out.push(...collectSources(next, `${prefix}${entry.name}/`));
    else if (/\.tsx?$/.test(entry.name)) out.push({ file: `${prefix}${entry.name}`, url: next });
  }
  return out;
}

test('no sentence of the dashboard says 工作站, 客户端, 宿主机 or Cell', () => {
  const dir = new URL('../src/workitem/dashboard/', import.meta.url);
  const texts: { file: string; text: string }[] = [];
  for (const { file, url } of collectSources(dir)) {
    const source = ts.createSourceFile(file, readFileSync(url, 'utf8'), ts.ScriptTarget.Latest, true,
      file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
    const visit = (node: ts.Node) => {
      if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node)
        || ts.isTemplateTail(node) || ts.isJsxText(node)) texts.push({ file, text: node.text });
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  assert.ok(texts.some(({ text }) => text.includes('总览')), 'the scan reads the sources');
  const found = texts.filter(({ text }) => forbiddenWords.some(word => text.includes(word)));
  assert.deepEqual(found, []);
});

test('the dashboard is read-only and never bypasses hostJson', () => {
  const dir = new URL('../src/workitem/dashboard/', import.meta.url);
  for (const { file, url } of collectSources(dir)) {
    const source = readFileSync(url, 'utf8');
    assert.doesNotMatch(source, /\bmethod\s*:/, file);
    assert.doesNotMatch(source, /\bfetch\(/, file);
  }
});
