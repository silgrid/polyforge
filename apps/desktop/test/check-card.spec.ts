// carries: packages/ui/src/session/SessionTools.tsx, packages/ui/src/session/check-card.ts, packages/ui/src/session/session-tools.css
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { fold, open, routeHistory, thread } from './session-quiet.ts';
import type { Row } from './session-quiet.ts';
import { chooseTheme } from './theme-mist-fixture.ts';

// `pf run decide --done` refused. CHECK_SHOTS=<dir> also takes the review pictures.
const load = (name: string): Row[] => JSON.parse(readFileSync(resolve(`test/fixtures/check-card-${name}.json`), 'utf8')).rows;
const claude = load('claude');
const pi = load('pi');
const shots = process.env.CHECK_SHOTS;
const card = (page: Page) => thread(page).getByRole('group', { name: '完成检查没过' });
const withOutput = (rows: Row[], output: (text: string) => string): Row[] => rows.map(([id, row]) =>
  [id, row.type === 'tool' ? { ...row, output: output(row.output as string) } : row]);

test.beforeEach(async ({ request }) => {
  expect((await request.post('/__fixture/reset')).ok()).toBe(true);
});

test('Claude 会话：完成检查没过显示成一张卡，过程收起时也看得到', async ({ page }) => {
  await routeHistory(page, 'seed-claude', () => claude);
  await open(page, /^Claude 历史/);
  await expect(card(page).locator('p')).toHaveText('完成检查没过，缺 2 项');
  await expect(card(page).locator('li')).toHaveText(['full-gate 的证据最后一次跑在 3f2a91c，现在是 8c07d5e',
    '文件 artifacts/integrate/gate-decision.json没有这个文件', '交接里的 verdict', '收尾报告已登记']);
  await expect(card(page).locator('li[data-missing]')).toHaveCount(2);
  // The turn is over: its process is folded, the card inside it.
  await expect(fold(page)).toHaveAttribute('aria-expanded', 'false');
  await fold(page).click();
  await expect(card(page)).toHaveCount(1);
  await expect(thread(page).locator('.session-process-body').getByRole('group', { name: '完成检查没过' })).toBeVisible();
  await expect(thread(page).locator('details.session-tool')).toHaveCount(0);
  await fold(page).click();
  if (!shots) return;
  for (const [name, label] of [['mist', '雾青'], ['light', '浅色'], ['dark', '深色']] as const) {
    await chooseTheme(page, label);
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 800 });
      await expect(card(page)).toBeVisible();
      await page.screenshot({ path: `${shots}/check-card-${width}-${name}.png` });
    }
    await page.setViewportSize({ width: 1280, height: 800 });
  }
});

test('Pi 会话：同样显示成一张卡', async ({ page }) => {
  await routeHistory(page, 'seed-pi', () => pi);
  await open(page, /^Pi 历史/);
  await expect(card(page).locator('p')).toHaveText('完成检查没过，缺 1 项');
  await expect(card(page).locator('li')).toHaveText(['收尾报告还没登记收尾，先执行 pf run wrap',
    '交接里的 verdict', '文件 artifacts/verify/report.md', 'plan-light 的证据']);
  await expect(card(page).locator('li[data-missing]')).toHaveCount(1);
});

test('认不出就按普通命令输出显示；同一条命令还有别的输出时，卡片下面保留它', async ({ page }) => {
  let rows = withOutput(claude, text => text.replace('缺 2 项', '缺 3 项'));
  await routeHistory(page, 'seed-claude', () => rows);
  await open(page, /^Claude 历史/);
  await expect(thread(page).getByText('还不能完成')).toBeVisible();
  await expect(card(page)).toHaveCount(0);
  await fold(page).click();
  await expect(card(page)).toHaveCount(0);
  const plain = thread(page).locator('details.session-tool');
  await plain.locator('summary').click();
  await expect(plain.getByLabel('工具结果')).toContainText('完成检查没过，缺 3 项');
  rows = withOutput(claude, text => text.replace('pf: DAEMON-409', '收尾已登记\npf: DAEMON-409'));
  // The open tab is saved a moment after it opens; the reload brings back what is saved.
  await expect.poll(async () => (await page.request.get('/api/client-state')).text()).toContain('"active":"seed-claude"');
  await page.reload();
  await expect(card(page).locator('p')).toHaveText('完成检查没过，缺 2 项');
  await expect(plain).toHaveCount(1);
  await plain.locator('summary').click();
  await expect(plain.getByLabel('工具结果')).toContainText('收尾已登记');
});
