// carries: apps/desktop/src/renderer/pages/WorkflowPage.tsx, apps/desktop/src/renderer/workflow-analysis.tsx, packages/ui/src/workflow/**
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { join } from 'node:path';
import { viteHarness } from './vite-harness.ts';
const home = '/workspace/polyforge';
type Json = Record<string, unknown>;
const phoneAgent = 'Mozilla/5.0 (Linux; Android 15; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Mobile Safari/537.36';

async function fakeHost(page: Page, options: { noLanes?: boolean; projects?: string[];
  analyses?: { starts: Json[]; existing?: Json[]; then?: Json } } = {}) {
  const bodies: { path: string; method: string; body: Json }[] = [];
  const analyses = [...options.analyses?.existing ?? []];
  await page.route('**/api/**', async route => {
    const request = route.request();
    const { pathname, searchParams } = new URL(request.url());
    const method = request.method();
    const send = (json: unknown, status = 200) => route.fulfill({ json, status });
    const body = method === 'GET' ? {} : request.postDataJSON() as Json;
    if (method !== 'GET') bodies.push({ path: pathname, method, body });
    if (pathname === '/api/workspaces') return send({ root: '/workspace', hostRoot: null, cells: [], unregistered: [],
      workspaces: page.url().includes('empty=1') ? [] : [{ path: home, name: 'polyforge', bindings: [
        { profile:'public', projects: options.projects ?? ['polyforge'] }] }, { path:'/workspace/web',name:'web',bindings:[] }] });
    if (pathname === '/api/client-state') return send({state:{}});
    if (pathname === '/api/lanes') return send({lanes: options.noLanes ? [] : [
      {name:'develop',source:'factory',version:1}, {name:'team-review',source:'workspace',version:1},
      {name:'tools',source:'registry',version:2}]});
    if (pathname === '/api/lanes/read') {
      const lane = searchParams.get('name');
      return send({header:{format:1,lane,summary:'检查',steps:[{id:'merge',run:'tool:merge'}]},
        files:{'LANE.md':'---\nformat: 1\n---\n正文'}});
    }
    if (pathname === '/api/workflow-analyses' && method === 'POST') {
      const next = options.analyses?.starts.shift();
      if (!next) return send({ error: '没有完成车道分析：DAEMON-503: this AIHub keeps no run summaries', code: 'DAEMON-503' }, 503);
      const started = { ...next, lane: body.lane, project: body.project };
      analyses.unshift(started);
      return send(started);
    }
    if (pathname === '/api/workflow-analyses' && method === 'GET') {
      return send({ analyses: analyses.filter(item => item.lane === searchParams.get('lane') && item.project === searchParams.get('project'))
        .map(item => ({ id: item.id, state: item.state })) });
    }
    const analysisMatch = pathname.match(/^\/api\/workflow-analyses\/(la_[0-9a-f]+)$/);
    if (analysisMatch && method === 'GET') {
      const at = analyses.findIndex(item => item.id === analysisMatch[1]);
      if (at < 0) return send({ error: '分析不存在。', code: 'not-found' }, 404);
      if (analyses[at].state === 'running' && options.analyses?.then) analyses[at] = { ...analyses[at], ...options.analyses.then };
      return send(analyses[at]);
    }
    return send({error:pathname},404);
  });
  return { bodies };
}
let vite: Awaited<ReturnType<typeof viteHarness>>;
let url: string;
test.use({ viewport: { width: 1440, height: 900 } });
test.beforeAll(async ({}, testInfo) => {
  vite = await viteHarness('test/workflows-fixture.tsx', join(testInfo.project.outputDir, 'workflows-vite-cache'));
  url = `${vite.origin}/test/workflows-fixture.html`;
});
test.afterAll(async () => { await vite?.close(); });

const list = (page: Page) => page.getByRole('navigation', { name: '工作流列表' });
const group = (page: Page, _name: string) => list(page).getByRole('region', { name: '已安装', exact: true });
const detail = (page: Page) => page.getByRole('region', { name: '工作流详情' });
test('a host with no installed lane and a workspace with none: the empty list says where a lane comes from, and offers no 初始化车道', async ({ page }) => {
  await fakeHost(page, { noLanes: true });
  await page.goto(url);
  await expect(group(page, '工作流')).toContainText('还没有工作流：新建一条，或在工作空间的 .polyforge/workflows/ 里加一条。');
  await expect(page.getByRole('button', { name: '初始化车道' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: '工作流市场' })).toHaveCount(0);
});


test('search, open and edit a workspace lane; a workspace without bindings still has local editing', async ({page}) => {
  await fakeHost(page);
  await page.goto(url);
  const search = page.getByRole('searchbox', {name:'搜索工作流'});
  await search.fill('team');
  await expect(list(page).getByRole('button',{name:'develop'})).toHaveCount(0);
  await list(page).getByRole('button',{name:'team-review'}).click();
  await expect(page.getByLabel('摘要')).toHaveValue('检查');
  await expect(page.getByLabel('正文 Markdown')).toHaveValue(/正文/);
  await page.getByRole('group',{name:'数据范围'}).getByRole('button').click();
  await page.getByText('未配置 AIHub · 项目').last().click();
  await expect(page.getByRole('button',{name:'新建',exact:true})).toBeVisible();
  await expect(page.getByRole('button',{name:/安装 tools/})).toHaveCount(0);
});
test('without a signed-in host or a workspace the page says what is needed', async ({ page }) => {
  await fakeHost(page);
  await page.goto(`${url}?blocked=${encodeURIComponent('请先登录主机。')}`);
  await expect(page.getByText('请先登录主机。')).toBeVisible();
  await page.goto(`${url}?empty=1`);
  await expect(page.getByText('尚未添加工作空间', { exact: false })).toBeVisible();
  await expect(page.getByRole('button', { name: '添加工作空间' })).toBeVisible();
});


// A lane analysis record as the station answers it (execution lane_analysis.ts), counted by hand: five tickets, three
// reworked by review, one parked when its rework ran out.
const block = (tickets: number, firstPass: number | null) => ({ tickets, final: { done: tickets - 1, parked: 1, failed: 0 },
  parked: { tickets: 1, by_kind: [{ kind: 'rework_exhausted', count: 1, tickets: ['polyforge#4'] }] }, failed: { tickets: 0, by_kind: [] },
  first_pass: { yes: 2, no: 3, unknown: 0, rate: firstPass }, rework: { '0': 2, '1': 1, '2': 2, '3+': 0, exhausted: 1 },
  step_failures: [{ step: 'build', count: 2, tickets: ['polyforge#3', 'polyforge#5'] }],
  durations: [{ step: 'build', n: 8, median_s: 1500, p90_s: 2700 }, { step: 'review', n: 8, median_s: 240, p90_s: 400 }],
  tokens: { tickets_known: tickets, total: { input: 10, cache_read: 0, cache_write: 0, output: 52000 } } });
const findingsOf = [
  { id: 'F1', kind: 'parked', key: 'rework_exhausted', count: 1, tickets: ['polyforge#4'], metric: 'park_rate', text: '1 张票搁置，原因：返工次数用完' },
  { id: 'F2', kind: 'rewind', key: 'review→build', count: 5, tickets: ['polyforge#2', 'polyforge#3', 'polyforge#4'], metric: 'rework_rounds',
    text: 'review 退回 build 5 次，涉及 3 张票' },
];
const suggestionsOf = [
  { finding: 'F2', problem: 'review 反复退回 build', change: '在 build 的说明里加一份交付前自查清单', metric: 'rework_rounds', expected: '返工轮数下降',
    evidence: { kind: 'rewind', key: 'review→build', count: 5, tickets: ['polyforge#2', 'polyforge#3', 'polyforge#4'] } },
  { finding: 'F1', problem: '返工次数用完后搁置', change: '把 max_rewinds 从 2 调到 3', metric: 'park_rate', expected: '',
    evidence: { kind: 'parked', key: 'rework_exhausted', count: 1, tickets: ['polyforge#4'] } },
];
const analysisOf = (over: Json = {}) => ({ id: 'la_00000000000000a1', project: 'polyforge', lane: 'team-review', version: null, all_projects: false,
  since: '2026-09-08T00:00:00Z', until: '2026-12-07T00:00:00Z', created_at: '2026-12-07T00:00:00Z', state: 'done', verdict: 'ask', rows: 9, skipped: 0,
  truncated: false, stats: { tickets: 5, versions: ['v1', 'v2'], overall: block(5, 0.4), by_version: { v1: block(3, 0), v2: block(2, 1) } },
  findings: findingsOf, task_id: 'task_1', suggestions: suggestionsOf, dropped: 1, error: '', ...over });
const analysisDialog = (page: Page, lane: string) => page.getByRole('dialog', { name: `分析 ${lane}` });

test('分析 an installed lane: its statistics, versions, findings and the suggestions that stand on them; 改进 edits it with the chosen ones', async ({ page }, info) => {
  const { bodies } = await fakeHost(page, { analyses: { starts: [analysisOf({ state: 'running', suggestions: [], dropped: 0 })], then: { state: 'done', suggestions: suggestionsOf, dropped: 1 } } });
  await page.goto(url);
  await group(page, '已安装').getByRole('button', { name: /^team-review/ }).click();
  await detail(page).getByRole('button', { name: '分析' }).click();
  const dialog = analysisDialog(page, 'team-review');
  await expect(dialog.getByText('这条工作流还没有分析过。')).toBeVisible();
  await dialog.getByRole('button', { name: '开始分析' }).click();
  expect(bodies.filter(item => item.path === '/api/workflow-analyses').map(item => ({ ...item.body, since: typeof item.body.since }))).toEqual([
    { workspace: home, profile: 'public', project: 'polyforge', lane: 'team-review', since: 'string' }]);
  // Running, then read again until its task ended.
  await expect(dialog.getByText('改进意见（2）')).toBeVisible();
  await expect(dialog.getByRole('region', { name: '运行统计' })).toContainText('首轮审查通过率40%');
  await expect(dialog.getByRole('region', { name: '版本对比' }).locator('tbody tr')).toHaveText([/v1.*3.*0%/, /v2.*2.*100%/]);
  await expect(dialog.locator('[data-finding="F2"]')).toContainText('review 退回 build 5 次，涉及 3 张票工单：polyforge#2、polyforge#3、polyforge#4');
  await expect(dialog.locator('[data-suggestion="F2"]')).toContainText('证据：polyforge#2、polyforge#3、polyforge#4，共 5 次（F2）');
  await expect(dialog.getByText('另有 1 条意见没有对应的发现，已略去。')).toBeVisible();
  await page.screenshot({ path: info.outputPath('analysis-1440.png') });
  // One of the two chosen; 改进 edits the installed lane under its own name.
  await dialog.locator('[data-suggestion="F1"]').getByRole('checkbox').uncheck();
  await dialog.getByRole('button', { name: '改进（1 条）' }).click();
  const composer = page.getByRole('textbox', { name: '对话输入框' });
  await expect(composer).toHaveValue(/^请按下面 1 条改进意见修改工作流 team-review。/);
  await expect(composer).toHaveValue(/证据：polyforge#2、polyforge#3、polyforge#4，共 5 次（发现 F2）\n   建议改动：在 build 的说明里加一份交付前自查清单/);
  await expect(composer).not.toHaveValue(/max_rewinds/);
});

test('分析 opens with the latest analysis\'s own choices — all projects, its window, its version — and another project with its own or the defaults', async ({ page }, info) => {
  await fakeHost(page, { projects: ['polyforge', 'sandbox', 'web'], analyses: { starts: [], existing: [
    analysisOf({ all_projects: true, version: 'v2', since: '2026-11-07T00:00:00Z' }),
    analysisOf({ id: 'la_00000000000000b2', project: 'sandbox', since: '2026-06-10T00:00:00Z' })] } });
  await page.goto(url);
  await group(page, '已安装').getByRole('button', { name: /^team-review/ }).click();
  await detail(page).getByRole('button', { name: '分析' }).click();
  const dialog = analysisDialog(page, 'team-review');
  const all = dialog.getByRole('checkbox', { name: '包括这个 AIHub 上我能读的所有项目' });
  const days = dialog.getByRole('combobox', { name: '时间' });
  const version = dialog.getByRole('combobox', { name: '版本' });
  const choices = async (checked: boolean, window: string, picked: string) => {
    await expect(all).toBeChecked({ checked });
    await expect(days).toHaveValue(window);
    await expect(version).toHaveValue(picked);
  };
  // Run over all readable projects, the last 30 days, v2: the choices say so, as the result line does.
  await expect(dialog.locator('[data-analysis]')).toContainText('版本 v2 · 2026-11-07 至 2026-12-07 · 所有可读项目');
  await choices(true, '30', 'v2');
  await page.screenshot({ path: info.outputPath('analysis-choices-1440.png') });
  // The owner may change them before 重新分析; another project reads its own latest.
  await all.uncheck();
  await days.selectOption('90');
  await dialog.getByRole('combobox', { name: '项目' }).selectOption({ label: 'sandbox' });
  await expect(dialog.locator('[data-analysis]')).toContainText('2026-06-10 至 2026-12-07 · 项目 sandbox');
  await choices(false, '180', '');
  // A project never analyzed: the defaults.
  await dialog.getByRole('combobox', { name: '项目' }).selectOption({ label: 'web' });
  await expect(dialog.getByText('这条工作流还没有分析过。')).toBeVisible();
  await choices(false, '90', '');
  await dialog.getByRole('combobox', { name: '项目' }).selectOption({ label: 'polyforge' });
  await choices(true, '30', 'v2');
});

test.describe('on a phone, the latest analysis\'s choices', () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, userAgent: phoneAgent });

  test('read with it, nothing to change', async ({ page }, info) => {
    await fakeHost(page, { analyses: { starts: [], existing: [analysisOf({ all_projects: true })] } });
    await page.goto(url);
    await group(page, '已安装').getByRole('button', { name: /^team-review/ }).click();
    await detail(page).getByRole('button', { name: '分析' }).click();
    const dialog = analysisDialog(page, 'team-review');
    await expect(dialog.locator('[data-analysis]')).toContainText('所有可读项目');
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    await page.screenshot({ path: info.outputPath('analysis-choices-390.png'), fullPage: true });
  });
});

test('分析 says when there is nothing to improve, and too few tickets', async ({ page }) => {
  await fakeHost(page, { analyses: { starts: [analysisOf({ lane: 'develop', verdict: 'none', findings: [], suggestions: [], task_id: null, dropped: 0 }),
    analysisOf({ id: 'la_00000000000000a2', verdict: 'insufficient', findings: [], suggestions: [], task_id: null, dropped: 0,
      stats: { tickets: 2, versions: ['builtin'], overall: block(2, null), by_version: { builtin: block(2, null) } } })] } });
  await page.goto(url);
  await group(page, '内置工作流').getByRole('button', { name: /^develop/ }).click();
  await detail(page).getByRole('button', { name: '分析' }).click();
  const dialog = analysisDialog(page, 'develop');
  await dialog.getByRole('button', { name: '开始分析' }).click();
  await expect(dialog.getByRole('status').filter({ hasText: '没有改进意见' })).toHaveText('没有改进意见：这段时间里没有发现反复出现的问题。');
  await expect(dialog.getByRole('button', { name: /^改进/ })).toHaveCount(0);
  await dialog.getByRole('button', { name: '重新分析' }).click();
  await expect(dialog.getByText('样本不足（2 张工单），没有改进意见。')).toBeVisible();
});

test.describe('on a phone, a lane\'s analysis', () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, userAgent: phoneAgent });

  test('reads the latest one, with nothing to start or improve', async ({ page }) => {
    await fakeHost(page, { analyses: { starts: [], existing: [analysisOf()] } });
    await page.goto(url);
    await group(page, '已安装').getByRole('button', { name: /^team-review/ }).click();
    await detail(page).getByRole('button', { name: '分析' }).click();
    const dialog = analysisDialog(page, 'team-review');
    await expect(dialog.getByText('改进意见（2）')).toBeVisible();
    await expect(dialog.getByRole('button', { name: /^(开始分析|重新分析)$/ })).toHaveCount(0);
    await expect(dialog.getByRole('button', { name: /^改进/ })).toHaveCount(0);
    await expect(dialog.getByRole('checkbox', { name: /返工/ })).toHaveCount(0);
  });
});

test('改进 an installed lane where the host writes them edits it under its own name; a station that cannot read run summaries says why', async ({ page }) => {
  await fakeHost(page, { analyses: { starts: [analysisOf({ lane: 'develop' })] } });
  await page.goto(url);
  await group(page, '内置工作流').getByRole('button', { name: /^develop/ }).click();
  await detail(page).getByRole('button', { name: '分析' }).click();
  const dialog = analysisDialog(page, 'develop');
  await dialog.getByRole('button', { name: '开始分析' }).click();
  await dialog.getByRole('button', { name: '改进（2 条）' }).click();
  await expect(page.getByRole('textbox', { name: '对话输入框' })).toHaveValue(/^请按下面 2 条改进意见修改工作流 develop/);
  // The next start finds an AIHub that keeps no run summaries.
  await detail(page).getByRole('button', { name: '分析' }).click();
  await dialog.getByRole('button', { name: '重新分析' }).click();
  await expect(dialog.getByRole('alert')).toContainText('没有开始分析：没有完成车道分析：DAEMON-503');
});
