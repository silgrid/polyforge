// carries: packages/ui/src/kit/library/*, packages/ui/src/workflow/**, packages/contract/src/lane.ts
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { LANE_TRIAL_UNCHECKED, type LaneStep, type LaneTrial, type LaneTrialRow, type LaneTrialWords } from '@polyforge/contract';
import { signIn } from './page-fixture.ts';

const ticketWords: LaneTrialWords = {
  paths: { normal: '正常', rework: '返工', failed: '有一步失败', empty: '没东西可做' },
  engine: '真工单的检查',
  checked: '只查产出、证据、交接和合并、完成时的检查对不对得上。',
  unchecked: '说明文字、同步冲突、排队、发布和 PR 检查会不会过、收尾登记、项目里跳过的步骤、人工合并、权限、时限',
};

const steps: LaneStep[] = [
  { id: 'build', run: 'session', brief: 'steps/build.md', budget: '180m' },
  { id: 'review', run: 'session', brief: 'steps/review.md', budget: '60m', back: ['build'] },
  { id: 'sync', run: 'tool:sync' },
  { id: 'verify', run: 'session', brief: 'steps/verify.md', budget: '150m', back: ['build'] },
  { id: 'publish', run: 'tool:publish' }, { id: 'merge', run: 'tool:merge', back: ['sync'] },
];
const straight = steps.map(step => step.id);
const row = (path: LaneTrialRow['path'], walked = straight): LaneTrialRow =>
  ({ path, status: 'pass', steps: walked, end: 'done', engine: [], extra: [], mergeChecks: 1 });
const again = ['build', 'review', ...straight];
const passing: LaneTrial = { ok: true, missing: false, problems: [], words: ticketWords,
  paths: [row('normal'), row('rework', again), row('failed'), row('empty')] };
const naReason = '这条工作流没有事情可做时不会开票，所以没有这种情况。';
const failing: LaneTrial = { ok: false, missing: false, problems: [], words: ticketWords, paths: [
  row('normal'),
  { ...row('rework', again), status: 'fail', at: 'merge',
    engine: ['缺 evidence:plan-light：最后一次跑在第 3 版代码，现在是第 4 版代码', '要合入的提交没有验证过'],
    extra: ['build 少交了 file:artifacts/build/change-analysis.json，票管家按手册会退回去补'] },
  { ...row('failed', ['build', 'review']), end: 'ask' },
  { ...row('empty', []), status: 'na', reason: naReason, end: undefined },
] };
const missing: LaneTrial = { ok: false, missing: true, paths: [], problems: [], words: ticketWords };

const detail = (page: Page) => page.getByRole('region', { name: '工作流详情' });
const editor = (page: Page) => page.getByRole('region', { name: '工作流编辑页' });
const result = (page: Page) => page.getByRole('region', { name: '试跑结果' });
const path = (page: Page, name: string) => result(page).getByRole('group', { name: '试跑的四种情况' }).getByRole('button', { name });
const graph = (page: Page) => page.getByRole('img', { name: '主路径与返工' });
const node = (page: Page, id: string) => graph(page).locator('.wf-graph-node').filter({ has: page.getByText(id, { exact: true }) });
const run = (page: Page) => page.getByRole('button', { name: '试跑', exact: true }).click();
const unchecked = (page: Page, text = ticketWords.unchecked) => expect(result(page).getByText(`没有查：${text}。`)).toBeVisible();
const shot = async (page: Page, name: string) => {
  if (!process.env.WF_SCREENSHOT_DIR) return;
  await page.evaluate(() => Promise.all(document.getAnimations().map(animation => animation.finished)));
  await page.screenshot({ path: join(process.env.WF_SCREENSHOT_DIR, `${name}.png`) });
};

test.use({ viewport: { width: 1440, height: 900 } });

async function open(page: Page, laneTrial: LaneTrial, phone = false) {
  expect((await page.request.post('/__fixture/reset', { data: { laneSteps: steps, laneTrial, workspaces: { list: [
    { path: '/fixture/work', name: 'work', bindings: [{ profile: 'default', projects: ['lib'] }] }] } } })).ok()).toBe(true);
  await signIn(page, { ready: !phone });
  if (phone) await page.getByRole('button', { name: '会话导航', exact: true }).tap();
  await page.getByRole('complementary', { name: '会话导航' }).getByRole('button', { name: '工作流', exact: true }).click();
  await page.getByRole('navigation', { name: '工作流列表' }).getByRole('button', { name: /^demo/ }).click();
  await expect(graph(page)).toBeVisible();
}

test('没通过：默认打开没通过的那条，两类检查分开写，点另一条路流程图跟着变，「让 AI 改」带上原因', async ({ page }) => {
  await open(page, failing);
  const actions = detail(page).locator('.agents-actions button');
  await expect(actions).toHaveText(['开一次', '编辑', '复制一份', '试跑', '分析', '删除']);
  await expect(result(page)).toHaveCount(0);
  await expect(graph(page).locator('[data-trial]')).toHaveCount(0);
  const plain = await graph(page).evaluate(svg => svg.outerHTML);
  await run(page);
  await expect(result(page).getByRole('status')).toHaveText('试跑：2 条通过，1 条没通过，1 条不适用');
  await expect(path(page, '返工 没通过')).toHaveAttribute('aria-pressed', 'true');
  await expect(result(page).getByText('停在 merge', { exact: true })).toBeVisible();
  const engine = result(page).getByRole('list', { name: '真工单的检查' }), extra = result(page).getByRole('list', { name: '试跑另查的' });
  await expect(engine.getByRole('listitem')).toHaveText(failing.paths[1]!.engine);
  await expect(extra.getByRole('listitem')).toHaveText(failing.paths[1]!.extra);
  await unchecked(page);
  await expect(node(page, 'build')).toContainText('走了 2 次');
  await expect(node(page, 'sync')).toContainText('走到了');
  await expect(node(page, 'merge')).toContainText('停在这里');
  const stroke = (id: string) => node(page, id).locator('.wf-graph-box').evaluate(box => getComputedStyle(box).stroke);
  const red = await result(page).getByRole('status').evaluate(status => getComputedStyle(status).color);
  expect(await stroke('merge')).toBe(red);
  expect(await stroke('sync')).not.toBe(red);
  await shot(page, 'desktop-fail');

  await path(page, '正常 通过').click();
  await expect(path(page, '返工 没通过')).toHaveAttribute('aria-pressed', 'false');
  await expect(node(page, 'build')).toContainText('走到了');
  await expect(graph(page)).not.toContainText('停在这里');
  await expect(engine).toHaveCount(0);
  await expect(extra).toHaveCount(0);
  await unchecked(page);

  await path(page, '有一步失败 通过').click();
  await expect(result(page).getByText('走到停下来问人', { exact: true })).toBeVisible();
  await expect(node(page, 'publish')).toHaveText('publish工具 · 发布');
  const opacity = (id: string) => node(page, id).evaluate(step => Number(getComputedStyle(step).opacity));
  expect(await opacity('publish')).toBeLessThan(await opacity('review'));

  await path(page, '没东西可做 不适用').click();
  await expect(result(page).getByText(naReason)).toBeVisible();
  expect(await graph(page).evaluate(svg => svg.outerHTML)).toBe(plain);
  await unchecked(page);
  await shot(page, 'desktop-na');

  await result(page).getByRole('button', { name: '让 AI 改' }).click();
  const composer = editor(page).getByRole('textbox', { name: '消息', exact: true });
  await expect(composer).toHaveValue(/返工：停在 merge/);
  const said = await composer.inputValue();
  for (const line of [...failing.paths[1]!.engine, ...failing.paths[1]!.extra]) expect(said).toContain(line);
  expect(said).not.toContain('正常：');
});

test('全通过写绿字，不给「让 AI 改」；不属于哪一条路的问题归试跑另查的', async ({ page }) => {
  await open(page, passing);
  await run(page);
  await expect(result(page).getByRole('status')).toHaveText('试跑：四种情况都对得上');
  await expect(path(page, '正常 通过')).toHaveAttribute('aria-pressed', 'true');
  await expect(result(page).getByRole('list')).toHaveCount(0);
  await expect(result(page).getByRole('button', { name: /让 AI/ })).toHaveCount(0);
  await unchecked(page);
  await shot(page, 'desktop-pass');

  const problem = '没有一条路走到 deploy';
  expect((await page.request.post('/__fixture/reset', { data: { laneSteps: steps, laneTrial: { ...passing, ok: false, problems: [problem] } } })).ok()).toBe(true);
  await run(page);
  await expect(result(page).getByRole('status')).toHaveText('试跑：4 条通过，另有 1 处没对上');
  await expect(result(page).getByRole('list', { name: '试跑另查的' }).getByRole('listitem')).toHaveText([problem]);
  await expect(result(page).getByRole('button', { name: '让 AI 改' })).toBeVisible();

  const unread = 'trial.yaml 读不出来：缺右括号';
  expect((await page.request.post('/__fixture/reset', { data: { laneSteps: steps, laneTrial: { ok: false, missing: false, paths: [], problems: [unread], words: ticketWords } } })).ok()).toBe(true);
  await run(page);
  await expect(result(page).getByRole('status')).toHaveText('试跑：试跑数据读不出来');
  await expect(result(page).getByRole('list', { name: '试跑另查的' }).getByRole('listitem')).toHaveText([unread]);
});

test('非工单试跑不显示工单、合并、PR 和返工，发给 AI 的失败说明也用正式运行的说法', async ({ page }) => {
  const plainSteps: LaneStep[] = [
    { id: 'fetch', run: 'scripts/fetch.ts', budget: '5m' },
    { id: 'summarize', run: 'session', brief: 'steps/summarize.md' },
    { id: 'deliver', run: 'scripts/deliver.ts', budget: '5m', back: ['summarize'] },
  ];
  const plainFail: LaneTrial = {
    ok: false, missing: false, problems: [],
    paths: [
      { path: 'normal', status: 'pass', steps: ['fetch', 'summarize', 'deliver'], end: 'done', engine: [], extra: [], mergeChecks: 0 },
      { path: 'rework', status: 'fail', at: 'deliver', steps: ['fetch', 'summarize', 'deliver'],
        engine: ['退回超过 1 次，引擎停下'], extra: [], mergeChecks: 0 },
      { path: 'failed', status: 'pass', steps: ['fetch', 'summarize'], end: 'ask', engine: [], extra: [], mergeChecks: 0 },
      { path: 'empty', status: 'pass', steps: ['fetch'], end: 'ask', engine: [], extra: [], mergeChecks: 0 },
    ],
  };
  expect((await page.request.post('/__fixture/reset', { data: { laneSteps: plainSteps, laneTrial: plainFail } })).ok()).toBe(true);
  await signIn(page, { ready: true });
  await page.getByRole('complementary', { name: '会话导航' }).getByRole('button', { name: '工作流', exact: true }).click();
  await page.getByRole('navigation', { name: '工作流列表' }).getByRole('button', { name: /^demo/ }).click();
  await run(page);
  await expect(path(page, '退回重写 没通过')).toHaveAttribute('aria-pressed', 'true');
  await expect(result(page).getByRole('list', { name: '正式运行的检查' }).getByRole('listitem')).toHaveText(['退回超过 1 次，引擎停下']);
  await unchecked(page, LANE_TRIAL_UNCHECKED);
  const shown = await result(page).innerText();
  expect(shown).not.toMatch(/工单|返工|合并|PR|同步冲突/);
  await result(page).getByRole('button', { name: '让 AI 改' }).click();
  const said = await editor(page).getByRole('textbox', { name: '消息', exact: true }).inputValue();
  expect(said).toContain('退回重写：停在 deliver');
  expect(said).toContain('- 正式运行的检查：退回超过 1 次，引擎停下');
  expect(said).not.toMatch(/真工单|返工/);
});

test('没有数据：「让 AI 准备」打开编辑副本，话填在输入框里，没有发出去', async ({ page }) => {
  await open(page, missing);
  await run(page);
  await expect(result(page).getByRole('status')).toHaveText('还没有试跑数据');
  await expect(graph(page).locator('[data-trial]')).toHaveCount(0);
  await unchecked(page);
  await shot(page, 'desktop-missing');
  const sent: string[] = [];
  page.on('request', request => { if (request.postData()?.includes('trial.yaml') && request.url().includes('/api/agent/')) sent.push(request.url()); });
  await result(page).getByRole('button', { name: '让 AI 准备' }).click();
  const composer = editor(page).getByRole('textbox', { name: '消息', exact: true });
  await expect(composer).toHaveValue(/trial\.yaml[\s\S]*pf workflow trial \./);
  expect(sent).toEqual([]);
});

test('编辑副本里先写入刚打的字再试跑；再改就收起旧结果', async ({ page }) => {
  await open(page, failing);
  await detail(page).getByRole('button', { name: '编辑', exact: true }).click();
  const body = editor(page).getByRole('textbox', { name: '工作流正文 Markdown' });
  await expect(editor(page).locator('.agents-actions button')).toHaveText(['试跑', '保存', '放弃修改']);
  const calls: string[] = [];
  page.on('request', request => { if (/\/copies\/wf_/.test(request.url())) calls.push(`${request.method()} ${request.url().split('/').at(-1)}`); });
  await body.fill('先写入再试跑');
  await run(page);
  await expect(result(page).getByRole('status')).toHaveText('试跑：2 条通过，1 条没通过，1 条不适用');
  await expect.poll(() => calls).toEqual(['PUT wf_0123456789abcdef', 'GET trial']);
  await expect(node(page, 'merge')).toContainText('停在这里');
  await shot(page, 'desktop-editor');
  await result(page).getByRole('button', { name: '让 AI 改' }).click();
  await expect(editor(page).getByRole('textbox', { name: '消息', exact: true })).toHaveValue(/返工：停在 merge/);
  await body.fill('又改了');
  await expect(result(page)).toHaveCount(0);
  await expect(graph(page).locator('[data-trial]')).toHaveCount(0);
  await editor(page).getByRole('button', { name: 'trial.yaml', exact: true }).click();
  await expect(editor(page).getByRole('textbox', { name: 'trial.yaml 内容' })).toHaveValue('normal: [work]\n');
  await expect(editor(page).getByRole('heading', { name: '预览' })).toHaveCount(0);
  await editor(page).getByRole('button', { name: '保存', exact: true }).click();
  await page.getByRole('menu', { name: '保存方式', exact: true }).getByRole('menuitem', { name: /^新版本/ }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(editor(page)).toHaveCount(0);
  await expect.poll(() => calls.at(-1)).toBe('POST save');
});

test('试跑读不到结果时写出原因，可以再点', async ({ page }) => {
  await open(page, passing);
  await page.route('**/api/lanes/trial?**', route => route.fulfill({ status: 500, json: { error: '主机上没有 git' } }), { times: 1 });
  await run(page);
  await expect(detail(page).getByRole('alert')).toContainText('试跑没有跑完：主机上没有 git');
  await run(page);
  await expect(result(page).getByRole('status')).toHaveText('试跑：四种情况都对得上');
  await expect(detail(page).getByRole('alert')).toHaveCount(0);
});

test.describe('手机 390', () => {
  test.use({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true,
    userAgent: 'Mozilla/5.0 (Linux; Android 15; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Mobile Safari/537.36' });
  const fits = async (page: Page) => {
    const widest = await page.evaluate(() => Math.max(document.documentElement.scrollWidth, document.querySelector('.wf-page')!.scrollWidth));
    expect(widest).toBeLessThanOrEqual(390);
    const box = (await result(page).boundingBox())!;
    expect(box.x + box.width).toBeLessThanOrEqual(390);
  };

  test('四种样子都不横向滚动，「没有查」一直在，没有让 AI 动手的按钮，没有数据时说在电脑上打开', async ({ page }) => {
    const looks = async (name: string) => {
      await expect(result(page).getByRole('button', { name: /让 AI/ })).toHaveCount(0);
      await unchecked(page);
      await fits(page);
      await shot(page, name);
    };
    await open(page, failing, true);
    await run(page);
    await expect(path(page, '返工 没通过')).toBeVisible();
    await looks('phone-fail');
    await node(page, 'merge').scrollIntoViewIfNeeded();
    await fits(page);
    await path(page, '没东西可做 不适用').tap();
    await expect(result(page).getByText(naReason)).toBeVisible();
    await looks('phone-na');
    for (const [laneTrial, text, name] of [[passing, '试跑：四种情况都对得上', 'phone-pass'], [missing, '在电脑上打开，让 AI 准备', 'phone-missing']] as const) {
      expect((await page.request.post('/__fixture/reset', { data: { laneSteps: steps, laneTrial } })).ok()).toBe(true);
      await run(page);
      await expect(result(page).getByText(text)).toBeVisible();
      await looks(name);
    }
    const plainFail: LaneTrial = {
      ok: false, missing: false, problems: [],
      paths: [
        { path: 'normal', status: 'pass', steps: ['build'], end: 'done', engine: [], extra: [], mergeChecks: 0 },
        { path: 'rework', status: 'fail', at: 'review', steps: ['build', 'review'], engine: ['退回超过 1 次，引擎停下'], extra: [], mergeChecks: 0 },
        { path: 'failed', status: 'pass', steps: ['build'], end: 'ask', engine: [], extra: [], mergeChecks: 0 },
        { path: 'empty', status: 'pass', steps: ['build'], end: 'ask', engine: [], extra: [], mergeChecks: 0 },
      ],
    };
    expect((await page.request.post('/__fixture/reset', { data: { laneSteps: steps, laneTrial: plainFail } })).ok()).toBe(true);
    await run(page);
    await expect(path(page, '退回重写 没通过')).toBeVisible();
    await expect(result(page).getByRole('list', { name: '正式运行的检查' }).getByRole('listitem')).toHaveText(['退回超过 1 次，引擎停下']);
    await unchecked(page, LANE_TRIAL_UNCHECKED);
    expect(await result(page).innerText()).not.toMatch(/工单|返工|合并|PR|同步冲突/);
    await fits(page);
  });
});
