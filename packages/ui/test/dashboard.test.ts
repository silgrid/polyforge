// carries: packages/ui/src/workitem/dashboard/model.ts, packages/ui/src/workitem/dashboard/reads.ts, packages/ui/src/workitem/dashboard/*.tsx
// The AIHub 大盘's pure parts (design v2): its numbers' words, a page's order and groups, and the
// copy rules every one of its sentences keeps (B11).
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import ts from 'typescript';
import type { DashboardLiveJob, Row, RowLive } from '@polyforge/contract';
import {
  byModel, countText, dashboardTabs, filtered, groupPage, groupValue, itemNumber, later, laterLine, laterText, modelText, rangeText, sinceText, sortPage,
  stepOverdue, stepOverdueMinutes, stepStartOf, stepText, tagged, unreportedText,
} from '../src/workitem/dashboard/model.ts';
import { formatDuration } from '../src/kit/format.ts';
import { shownLens } from '../src/workitem/dashboard/model.ts';
import { dashboardPaths } from '../src/workitem/dashboard/reads.ts';

/** The words no page of this product shows (design v1 §10; tools/release/lib/common.sh PAGE_FORBIDDEN and more). */
const forbiddenWords = ['工作站', '客户端', '宿主机', 'Cell'];
const row = (id: string, extra: Partial<Row> = {}): Row => ({ id, slug: `polyforge#${id.slice(3)}`, project: 'polyforge', goal: id, status: 'running', ...extra });

test('the sub-pages with data: dev.30\'s four and dev.31\'s 模型与 harness', { timeout: 10_000 }, () => {
  assert.deepEqual(dashboardTabs.map(tab => tab.label), ['运行态势', '执行', '执行池', '项目', '模型与 harness']);
});

test('the lens: an admin opens on 运维视角, anyone else on 只看我的, until a choice is saved', { timeout: 10_000 }, () => {
  assert.equal(shownLens(undefined, true), 'ops');
  assert.equal(shownLens(undefined, false), 'mine');
  // Not known yet whether the key is an admin's: no lens, the page waits.
  assert.equal(shownLens(undefined, undefined), undefined);
  assert.equal(shownLens('mine', true), 'mine');
  assert.equal(shownLens('ops', false), 'ops');
});

test('a count reads — when unknown and 200+ when its read stopped at 200', { timeout: 10_000 }, () => {
  assert.equal(countText(null), '—');
  assert.equal(countText(undefined), '—');
  assert.equal(countText(0), '0');
  assert.equal(countText(200, true), '200+');
  assert.equal(countText(37), '37');
});

test('spans of time are coarse and Chinese', { timeout: 10_000 }, () => {
  const spanText = (seconds: number) => formatDuration(seconds * 1000, true);
  assert.equal(spanText(45), '45 秒');
  assert.equal(spanText(39 * 60 + 5), '39 分钟');
  assert.equal(spanText(2 * 3600 + 34 * 60), '2 小时 34 分');
  assert.equal(spanText(3 * 86_400 + 2 * 3600), '3 天 2 小时');
  assert.equal(spanText(-5), '0 秒');
  // The precise duration keeps its own words; both are the one formatter now.
  assert.equal(formatDuration(3 * 60_000 + 5_000), '3 分 5 秒');
  assert.equal(sinceText('2026-12-05T10:00:00Z', Date.parse('2026-12-05T10:25:00Z')), '25 分钟');
  assert.equal(sinceText(undefined, 0), undefined);
});

test('a placeholder names the release and the reason, and has no number of its own', { timeout: 10_000 }, () => {
  assert.equal(laterText(later.throughput), 'v0.4 M1 起提供 · 现有工单列表按创建时间排序，算不准近 1 小时完成数');
  // The slots, the fleet's questions and the rate-limited jobs come from the live view
  for (const name of ['slots', 'fleetAwaiting', 'throttled']) assert.equal(name in later, false, name);
  for (const [name, entry] of Object.entries(later)) assert.match(entry.since, /^v0\.4 M[1-4]$/, name);
});

test('the numbers of a later release share one line per block, grouped by release, their reasons kept for its title (UI-COPY)', { timeout: 10_000 }, () => {
  assert.deepEqual(laterLine([['每小时吞吐', later.throughput], ['成功率', later.successRate]]), {
    text: 'v0.4 M1 起提供：每小时吞吐、成功率',
    reasons: '每小时吞吐：现有工单列表按创建时间排序，算不准近 1 小时完成数\n成功率：要派发记录',
  });
  assert.equal(laterLine([['甲', { since: 'v0.4 M1', why: '一' }], ['乙', { since: 'v0.4 M3', why: '二' }], ['丙', { since: 'v0.4 M1', why: '三' }]]).text,
    'v0.4 M1 起提供：甲、丙；v0.4 M3 起提供：乙');
});

test('a placeholder of 只看我的\'s queue is gone: dev.31 counts it (v2 §18-Q2)', { timeout: 10_000 }, () => {
  assert.equal('mineQueued' in later, false);
});

const live = (extra: Partial<RowLive> = {}): RowLive =>
  ({ state: 'running', step: 'build', round: 1, harness: 'pi', model: 'glm-5.3', stepStartedAt: '', throttled: false, ...extra });

test('a current step past 60 minutes is overdue, exactly 60 is not; its start is its host\'s live summary\'s (v2 §18-Q4)', { timeout: 10_000 }, () => {
  assert.equal(stepOverdueMinutes, 60);
  const now = Date.parse('2026-12-05T12:00:00Z');
  const at = (startedAt: string) => row('wi_1', { live: live({ stepStartedAt: startedAt }) });
  assert.equal(stepOverdue(at('2026-12-05T11:00:00Z'), now), false);
  assert.equal(stepOverdue(at('2026-12-05T10:59:59Z'), now), true);
  assert.equal(stepOverdue(at('2026-12-05T11:00:00.001Z'), now), false);
  assert.equal(stepOverdue(at('2026-12-05T10:59:59.999Z'), now), true);
  // no known step start: never marked, however long the session ran (no live summary, or one without a start)
  assert.equal(stepOverdue(row('wi_2', { startedAt: '2026-12-05T01:00:00Z' }), now), false);
  assert.equal(stepOverdue(row('wi_3', { live: live() }), now), false);
  assert.equal(stepStartOf(row('wi_3', { live: live() })), undefined);
  // this host's own job has no second source: the live summary is the one
  assert.equal(stepOverdue(row('wi_4', { local: {}, live: live({ stepStartedAt: '2026-12-05T10:00:00Z' }) }), now), true);
});

test('dev.31 live faces: model and step words, why a row has none, and 现在在跑 per model', { timeout: 10_000 }, () => {
  assert.equal(modelText(live({ harness: 'claude', model: 'claude-opus-5-5' })), 'Claude Code · claude-opus-5-5');
  assert.equal(modelText(live({ harness: 'antigravity', model: 'gemini-4-neon-low' })), 'Antigravity · gemini-4-neon-low');
  assert.equal(modelText(live({ model: '' })), 'Pi · 默认模型');
  assert.equal(modelText(undefined), undefined);
  assert.equal(stepText(live({ step: 'build', round: 2 }), step => `「${step}」`), '「build」（第 2 轮）');
  assert.equal(stepText(live({ step: '' }), step => step), undefined);
  assert.equal(unreportedText(row('wi_5', { unreported: { version: '0.3.0-dev.30' } })), '该机器版本不上报（0.3.0-dev.30）');
  assert.equal(unreportedText(row('wi_6', { unreported: {} })), '该机器版本不上报');
  assert.equal(unreportedText(row('wi_7')), undefined);
  const job = (wi: string, extra: Partial<RowLive>): DashboardLiveJob => ({ ...live(extra), wi, slug: wi, project: 'polyforge', machine: 'm' });
  assert.deepEqual(byModel([job('a', {}), job('b', { throttled: true }), job('c', { harness: 'claude', model: 'opus' }), job('d', { harness: '', model: '' })]), [
    { model: 'Pi · glm-5.3', running: 2, throttled: 1 },
    { model: 'Claude Code · opus', running: 1, throttled: 0 },
    { model: '未上报', running: 1, throttled: 0 },
  ]);
});

test('dev.31 running rows filter and group by step, harness, model and machine over all of them; 仅看 rate-limited', { timeout: 10_000 }, () => {
  const rows = [row('wi_1', { machine: 'm-a', live: live({ step: 'build' }) }), row('wi_2', { machine: 'm-b', live: live({ step: 'review', harness: 'claude', model: 'opus', throttled: true }) }),
    row('wi_3', { machine: 'm-a', unreported: {} }), row('wi_4', { machine: 'm-b', local: {}, live: live({}) })];
  assert.equal(groupValue(rows[1]!, 'harness'), 'Claude Code');
  assert.equal(groupValue(rows[2]!, 'step'), undefined);
  assert.deepEqual(filtered(rows, { model: 'Pi · glm-5.3' }).map(item => item.id), ['wi_1', 'wi_4']);
  assert.deepEqual(filtered(rows, { machine: 'm-b', step: 'review' }).map(item => item.id), ['wi_2']);
  assert.deepEqual(filtered(rows, {}).length, 4);
  assert.deepEqual(groupPage(rows, 'step').map(group => [group.label, group.rows.length]), [['步骤：build', 2], ['步骤：review', 1], ['步骤：未上报', 1]]);
  assert.deepEqual(groupPage(rows, 'model').map(group => group.label), ['模型：Pi · glm-5.3', '模型：Claude Code · opus', '模型：未上报']);
  assert.deepEqual(tagged(rows, { kind: 'throttled' }, undefined).map(item => item.id), ['wi_2']);
});

test('a page of 执行: the longest running first, the longest queued first, within the page', { timeout: 10_000 }, () => {
  const running = [row('wi_1', { startedAt: '2026-12-05T10:20:00Z' }), row('wi_2', { startedAt: '2026-12-05T09:00:00Z' }), row('wi_3'),
    row('wi_4', { startedAt: '2026-12-05T10:00:00Z' })];
  assert.deepEqual(sortPage(running, 'running').map(item => item.id), ['wi_2', 'wi_4', 'wi_1', 'wi_3']);
  const queued = [row('wi_5', { status: 'ready', updatedAt: '2026-12-05T10:00:00Z' }), row('wi_6', { status: 'ready', updatedAt: '2026-12-05T08:00:00Z' })];
  assert.deepEqual(sortPage(queued, 'ready').map(item => item.id), ['wi_6', 'wi_5']);
});

test('grouping a page by project, workflow or machine keeps the first appearance order and names the group', { timeout: 10_000 }, () => {
  const rows = [row('wi_1', { bundle: 'develop', machine: 'm-a' }), row('wi_2', { project: 'sandbox', slug: 'sandbox#2', local: {} }),
    row('wi_3', { bundle: 'develop', machine: 'm-a' })];
  assert.deepEqual(groupPage(rows, 'none').map(group => [group.label, group.rows.length]), [['', 3]]);
  assert.deepEqual(groupPage(rows, 'project').map(group => [group.label, group.rows.map(item => item.id)]),
    [['项目：polyforge', ['wi_1', 'wi_3']], ['项目：sandbox', ['wi_2']]]);
  assert.deepEqual(groupPage(rows, 'bundle').map(group => group.label), ['工作流：develop', '工作流：无']);
  assert.deepEqual(groupPage(rows, 'machine').map(group => group.label), ['机器：m-a', '机器：本机']);
  assert.equal(itemNumber(rows[1]), '#2');
});

test('「仅看」 narrows the page: the work items stale machines hold, or one machine', { timeout: 10_000 }, () => {
  const rows = [row('wi_1', { machine: 'm-old' }), row('wi_2', { machine: 'm-ok' }), row('wi_3', { machine: 'm-ok' })];
  const stale = { machines: ['m-old'], items: ['wi_3'] };
  assert.deepEqual(tagged(rows, { kind: 'stale' }, stale).map(item => item.id), ['wi_1', 'wi_3']);
  assert.deepEqual(tagged(rows, { kind: 'machine', machine: 'm-ok' }, stale).map(item => item.id), ['wi_2', 'wi_3']);
  assert.equal(tagged(rows, undefined, stale).length, 3);
});

test('the range line: 第 26–50 条，共 112 条; without a total only the range', { timeout: 10_000 }, () => {
  assert.equal(rangeText(1, 25, 25, '112'), '第 26–50 条，共 112 条');
  assert.equal(rangeText(0, 7, 25, '200+'), '第 1–7 条，共 200+ 条');
  assert.equal(rangeText(2, 3, 25), '第 51–53 条');
  assert.equal(rangeText(0, 0, 25, '0'), '共 0 条');
});

test('the host paths carry only the parameters given, the cursor as it came', { timeout: 10_000 }, () => {
  assert.equal(dashboardPaths.overview('team', 'ops'), '/api/dashboard?profile=team&lens=ops');
  assert.equal(dashboardPaths.active('team', 'running', 'mine', { project: 'polyforge', bundle: 'develop', cursor: 'c/2+=' }),
    '/api/dashboard/active?profile=team&status=running&project=polyforge&bundle=develop&lens=mine&cursor=c%2F2%2B%3D');
  assert.equal(new URL(dashboardPaths.active('team', 'ready', 'ops', { cursor: 'c/2+=' }), 'http://x').searchParams.get('cursor'), 'c/2+=');
  assert.equal(dashboardPaths.machines('team'), '/api/dashboard/machines?profile=team');
});

const sources = (dir: URL) => readdirSync(dir).filter(name => /\.tsx?$/.test(name));

/** Every string the dashboard's sources write (literals, template parts, JSX text), comments left out. */
function sourceTexts() {
  const dir = new URL('../src/workitem/dashboard/', import.meta.url);
  const texts: { file: string; text: string }[] = [];
  for (const file of sources(dir)) {
    const source = ts.createSourceFile(file, readFileSync(new URL(file, dir), 'utf8'), ts.ScriptTarget.Latest, true,
      file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
    const visit = (node: ts.Node) => {
      if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node)
        || ts.isTemplateTail(node) || ts.isJsxText(node)) texts.push({ file, text: node.text });
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return texts;
}

test('no sentence of the dashboard says 工作站, 客户端, 宿主机 or Cell', { timeout: 10_000 }, () => {
  const texts = sourceTexts();
  assert.ok(texts.some(({ text }) => text.includes('起提供')), 'the scan reads the sources');
  const found = texts.filter(({ text }) => forbiddenWords.some(word => text.includes(word)));
  assert.deepEqual(found, []);
  for (const entry of Object.values(later)) for (const word of forbiddenWords) assert.ok(!laterText(entry).includes(word), word);
});

test('the dashboard only reads: no request of its own names a method, none bypasses hostJson', { timeout: 10_000 }, () => {
  const dir = new URL('../src/workitem/dashboard/', import.meta.url);
  for (const file of sources(dir)) {
    const text = readFileSync(new URL(file, dir), 'utf8');
    assert.doesNotMatch(text, /\bmethod\s*:/, file);
    assert.doesNotMatch(text, /\bfetch\(/, file);
  }
});
