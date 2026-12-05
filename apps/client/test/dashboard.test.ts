// carries: apps/client/src/renderer/dashboard/model.ts, apps/client/src/renderer/dashboard/reads.ts, apps/client/src/renderer/dashboard/*.tsx
// The AIHub 大盘's pure parts (design v2, polyforge#286 dev.30): its numbers' words, a page's order and groups, and the
// copy rules every one of its sentences keeps (B11).
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import ts from 'typescript';
import type { Row } from '@polyforge/shared';
import {
  countText, dashboardTabs, groupPage, itemNumber, later, laterText, rangeText, sinceText, sortPage, spanText, stepOverdue, stepOverdueMinutes,
  stepStartOf, tagged,
} from '../src/renderer/dashboard/model.ts';
import { dashboardPaths } from '../src/renderer/dashboard/reads.ts';

/** The words no page of this product shows (design v1 §10; tools/release/lib/common.sh PAGE_FORBIDDEN and more). */
const forbiddenWords = ['工作站', '客户端', '宿主机', 'Cell'];
const row = (id: string, extra: Partial<Row> = {}): Row => ({ id, slug: `polyforge#${id.slice(3)}`, project: 'polyforge', goal: id, status: 'running', ...extra });

test('dev.30 shows four sub-pages: 运行态势, 执行, 执行池, 项目 (v2 §18-Q1, B3)', { timeout: 10_000 }, () => {
  assert.deepEqual(dashboardTabs.map(tab => tab.label), ['运行态势', '执行', '执行池', '项目']);
});

test('a count reads — when unknown and 200+ when its read stopped at 200', { timeout: 10_000 }, () => {
  assert.equal(countText(null), '—');
  assert.equal(countText(undefined), '—');
  assert.equal(countText(0), '0');
  assert.equal(countText(200, true), '200+');
  assert.equal(countText(37), '37');
});

test('spans of time are coarse and Chinese', { timeout: 10_000 }, () => {
  assert.equal(spanText(45), '45 秒');
  assert.equal(spanText(39 * 60 + 5), '39 分钟');
  assert.equal(spanText(2 * 3600 + 34 * 60), '2 小时 34 分');
  assert.equal(spanText(3 * 86_400 + 2 * 3600), '3 天 2 小时');
  assert.equal(spanText(-5), '0 秒');
  assert.equal(sinceText('2026-12-05T10:00:00Z', Date.parse('2026-12-05T10:25:00Z')), '25 分钟');
  assert.equal(sinceText(undefined, 0), undefined);
});

test('a placeholder names the release and the reason, and has no number of its own', { timeout: 10_000 }, () => {
  assert.equal(laterText(later.throughput), 'v0.4 M1 起提供 · 现有工单列表按创建时间排序，算不准近 1 小时完成数');
  assert.equal(laterText(later.slots), 'dev.31 起提供 · 总槽位与已用槽位要心跳 live');
  for (const [name, entry] of Object.entries(later)) assert.match(entry.since, /^(dev\.31|v0\.4 M[1-4])$/, name);
});

test('a placeholder of 只看我的\'s queue is gone: dev.31 counts it (v2 §18-Q2)', { timeout: 10_000 }, () => {
  assert.equal('mineQueued' in later, false);
});

test('a current step past 60 minutes is overdue, exactly 60 is not; its start is the heartbeat\'s, else this host\'s job\'s (v2 §18-Q4)', { timeout: 10_000 }, () => {
  assert.equal(stepOverdueMinutes, 60);
  const now = Date.parse('2026-12-05T12:00:00Z');
  const local = (startedAt: string) => row('wi_1', { local: { step: 'build', stepStartedAt: startedAt } });
  assert.equal(stepOverdue(local('2026-12-05T11:00:00Z'), now), false);
  assert.equal(stepOverdue(local('2026-12-05T10:59:59Z'), now), true);
  assert.equal(stepOverdue(local('2026-12-05T11:00:00.001Z'), now), false);
  assert.equal(stepOverdue(local('2026-12-05T10:59:59.999Z'), now), true);
  // no known step start: never marked, however long the session ran
  assert.equal(stepOverdue(row('wi_2', { startedAt: '2026-12-05T01:00:00Z' }), now), false);
  assert.equal(stepOverdue(row('wi_3', { local: { step: 'build' } }), now), false);
  // the live face wins over this host's own snapshot
  const live = { step: 'build', round: 1, harness: 'pi', model: 'glm', stepStartedAt: '2026-12-05T10:00:00Z', throttled: false };
  const both = row('wi_4', { live, local: { step: 'build', stepStartedAt: '2026-12-05T11:30:00Z' } });
  assert.equal(stepStartOf(both), '2026-12-05T10:00:00Z');
  assert.equal(stepOverdue(both, now), true);
});

test('a page of 执行: the longest running first, the longest queued first, within the page', { timeout: 10_000 }, () => {
  const running = [row('wi_1', { startedAt: '2026-12-05T10:20:00Z' }), row('wi_2', { startedAt: '2026-12-05T09:00:00Z' }), row('wi_3'),
    row('wi_4', { startedAt: '2026-12-05T10:00:00Z' })];
  assert.deepEqual(sortPage(running, 'running').map(item => item.id), ['wi_2', 'wi_4', 'wi_1', 'wi_3']);
  const queued = [row('wi_5', { status: 'queued', updatedAt: '2026-12-05T10:00:00Z' }), row('wi_6', { status: 'queued', updatedAt: '2026-12-05T08:00:00Z' })];
  assert.deepEqual(sortPage(queued, 'queued').map(item => item.id), ['wi_6', 'wi_5']);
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
  assert.equal(new URL(dashboardPaths.active('team', 'queued', 'ops', { cursor: 'c/2+=' }), 'http://x').searchParams.get('cursor'), 'c/2+=');
  assert.equal(dashboardPaths.machines('team'), '/api/dashboard/machines?profile=team');
});

/** Every string the dashboard's sources write (literals, template parts, JSX text), comments left out. */
function sourceTexts() {
  const dir = new URL('../src/renderer/dashboard/', import.meta.url);
  const texts: { file: string; text: string }[] = [];
  for (const file of readdirSync(dir).filter(name => /\.tsx?$/.test(name))) {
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

test('no sentence of the dashboard says 工作站, 客户端, 宿主机 or Cell (v1 §10, B11)', { timeout: 10_000 }, () => {
  const texts = sourceTexts();
  assert.ok(texts.some(({ text }) => text.includes('起提供')), 'the scan reads the sources');
  const found = texts.filter(({ text }) => forbiddenWords.some(word => text.includes(word)));
  assert.deepEqual(found, []);
  for (const entry of Object.values(later)) for (const word of forbiddenWords) assert.ok(!laterText(entry).includes(word), word);
});

test('the dashboard only reads: no request of its own names a method, none bypasses hostJson (B2)', { timeout: 10_000 }, () => {
  const dir = new URL('../src/renderer/dashboard/', import.meta.url);
  for (const file of readdirSync(dir).filter(name => /\.tsx?$/.test(name))) {
    const text = readFileSync(new URL(file, dir), 'utf8');
    assert.doesNotMatch(text, /\bmethod\s*:/, file);
    assert.doesNotMatch(text, /\bfetch\(/, file);
  }
});
