// carries: packages/ui/src/session/SessionTools.tsx, packages/ui/src/session/notice-card.ts, packages/ui/src/session/session-view.css, packages/ui/src/session/SessionView.tsx, packages/ui/src/session/useSessionPane.tsx, packages/ui/src/session/Composer.tsx, packages/ui/src/session/SessionList.tsx
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { chooseTheme } from './theme-mist-fixture.ts';
import { fold, open, routeHistory, thread } from './session-quiet.ts';
import type { Row } from './session-quiet.ts';

// A notice of background work that ended is a one-line card in the tool cards' look: what the work was (its call's
// description), how it ended and how long it took, 「定位」 to its call's card; open, the whole command. Words no rule
// reads stay one line until opened. PANEL_SHOTS=<dir> also takes its screenshots, light and dark.

const command = 'cd /workspace/scratch; umask 022; export PATH=$HOME/.local/bin:$PATH; bash tools/post-merge.sh pm-b8 apps/desktop > logs/pm.txt 2>&1; echo "pm=$?"';
const key = '00000000-0000-4000-8000-000000000384';
const say = (role: 'user' | 'assistant', text: string) => ({ role, content: [{ type: 'text', text }] });
const notice = (text: string, source = 'background_task') => ({ role: 'notice', source, content: [{ type: 'text', text }] });
const rows = (texts: [string, string][]): Row[] => [
  ['u1', say('user', '合入后跑检查')],
  ['bash', { type: 'tool', toolKey: key, toolName: 'Bash', ended: true, isError: false, args: { command, description: '合入后检查（pm-b8）',
    run_in_background: true }, output: 'Command running in background with ID: bq4wuq12r. Output is being written to: /tmp/bq4wuq12r.output' }],
  ['a1', say('assistant', '检查在后台跑。')],
  ...texts.map(([id, text]): Row => [id, notice(text, id === 'c1' ? 'compaction' : 'background_task')]),
  ['a2', say('assistant', '检查都过了。')],
];

test.beforeEach(async ({ request }) => {
  expect((await request.post('/__fixture/reset')).ok()).toBe(true);
});

async function show(page: Page, texts: [string, string][]) {
  await routeHistory(page, 'seed-claude', () => rows(texts));
  await open(page, /^Claude 历史/);
  await expect(thread(page).getByText('检查都过了。')).toBeVisible();
  // The turn ended: its rounds fold; open, the notice is among them.
  await fold(page).click();
}

test('a background command\'s end is a one-line card: its description, its state and time; open, its whole command; 定位 shows its call', async ({ page }) => {
  await show(page, [['n1', `Background task \`bq4wuq12r\` completed\ncommand: ${command} · duration 516.9s`]]);
  const row = thread(page).locator('.session-notice-row');
  const toggle = row.locator('.session-notice-toggle');
  await expect(row.locator('.session-notice-title')).toHaveText('后台任务：合入后检查（pm-b8）');
  await expect(row.locator('.session-notice-state')).toHaveText('已完成');
  await expect(row.locator('.session-notice-time')).toHaveText('8 分 36 秒');
  // One line, as a tool card's head; the command is not shown until opened.
  expect((await row.boundingBox())!.height).toBeLessThan(44);
  await expect(row.getByLabel('命令')).toHaveCount(0);
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  await expect(row.getByLabel('命令')).toHaveText(command);
  await expect(row.getByRole('button', { name: '复制', exact: true })).toHaveAttribute('title', '复制命令');
  // 定位: the card of the call that started it opens and takes the focus.
  await row.getByRole('button', { name: '定位' }).click();
  const card = thread(page).locator(`details[data-tool-key="${key}"]`);
  await expect(card).toHaveAttribute('open', '');
  await expect(card.locator('summary')).toBeFocused();
});

test('a failed command says its exit code; words no rule reads stay one line until opened; a compaction reads as a card too', async ({ page }) => {
  const unknown = '后台任务 build 已结束（退出码 0），输出见 bg_output。\n第二行细节';
  await show(page, [
    ['n1', 'Background task `bq4wuq12r` failed\ncommand: npm run build · exit code 2 · duration 8.2s · log: /tmp/x1.log'],
    ['n2', unknown],
    ['c1', '上下文已压缩'],
  ]);
  const [failed, raw, compaction] = [0, 1, 2].map(n => thread(page).locator('.session-notice-row').nth(n));
  await expect(failed.locator('.session-notice-card')).toHaveAttribute('data-state', 'failed');
  await expect(failed.locator('.session-notice-state')).toHaveText('失败（退出码 2）');
  await expect(failed.locator('.session-notice-time')).toHaveText('8 秒');
  await failed.locator('.session-notice-toggle').click();
  await expect(failed.locator('.session-notice-body')).toContainText('输出 /tmp/x1.log');
  await expect(raw.locator('.session-notice-title')).toHaveText('后台任务：后台任务 build 已结束（退出码 0），输出见 bg_output。');
  await expect(raw.locator('.session-notice-title')).toHaveCSS('white-space', 'nowrap');
  await raw.locator('.session-notice-toggle').click();
  await expect(raw.locator('.session-notice-body')).toHaveText(unknown);
  await expect(compaction.locator('.session-notice-title')).toHaveText('上下文：上下文已压缩');
  await expect(compaction.locator('.session-notice-toggle')).toBeDisabled();
});

test('notice card shots, light and dark', async ({ page }) => {
  test.skip(!process.env.PANEL_SHOTS, 'PANEL_SHOTS names no directory');
  const dir = process.env.PANEL_SHOTS!;
  mkdirSync(dir, { recursive: true });
  await show(page, [['n1', `Background task \`bq4wuq12r\` completed\ncommand: ${command} · duration 516.9s`],
    ['n2', 'Background task `x1` failed\ncommand: npm run build · exit code 2 · duration 8.2s · log: /tmp/x1.log']]);
  await thread(page).locator('.session-notice-row').first().locator('.session-notice-toggle').click();
  for (const theme of ['light', 'dark'] as const) {
    if (theme === 'dark') await chooseTheme(page, '深色');
    await page.mouse.move(1, 1);
    await page.waitForTimeout(200);
    await page.screenshot({ path: resolve(dir, `notice-${theme}.png`), animations: 'disabled', caret: 'hide' });
  }
});
