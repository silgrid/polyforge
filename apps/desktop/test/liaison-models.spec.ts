// carries: packages/ui/src/session/agents/page/LiaisonModels.tsx, packages/ui/src/session/agents/page/AgentPicks.tsx, apps/desktop/src/renderer/settings/SettingsWorkstations.tsx, apps/desktop/src/renderer/pages/SettingsPageView.tsx
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { changes, follow, prepare, world } from './agents-fixture.ts';
import { signIn } from './page-fixture.ts';
import { shot } from './run-world.ts';
import { goToSettings, settingsDialog, settingsTab } from './settings-nav.ts';

const block = (page: Page) => settingsDialog(page).getByRole('region', { name: '联络员的模型', exact: true });
const row = (page: Page, rank: string) => block(page).getByRole('listitem', { name: rank, exact: true });
const pick = (page: Page, rank: string, name: string, option: string) => row(page, rank).getByRole('combobox', { name, exact: true }).selectOption(option);
const shown = async (page: Page, rows: [rank: string, ...picks: string[]][]) => {
  await expect(block(page).getByRole('listitem')).toHaveCount(rows.length);
  for (const [rank, ...picks] of rows) await expect(row(page, rank).locator('option:checked')).toHaveText(picks);
};

async function open(page: Page) {
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await goToSettings(page, '此主机');
  await settingsTab(page, '默认模型').click();
}

test('the host settings hold which models the liaison uses, the first one and the ones behind it', async ({ page }) => {
  expect((await page.request.post('/__fixture/reset', { data: world })).ok()).toBe(true);
  await prepare(page);
  const sent = changes(page);
  await signIn(page);
  await open(page);
  await expect(block(page)).toContainText('没有设：用 Pi 和它的默认模型。');
  await expect(block(page).getByRole('combobox', { name: '权限' })).toHaveCount(0);
  await shot(page, '电脑-联络员的模型-没设');

  await block(page).getByRole('button', { name: '＋ 选一个模型' }).click();
  await pick(page, '首选', 'Harness', 'Claude Code');
  await pick(page, '首选', '模型', 'Sonnet 4.5');
  await block(page).getByRole('button', { name: '＋ 加一个备用' }).click();
  await pick(page, '备用 1', 'Harness', 'Pi');
  await shown(page, [['首选', 'Claude Code', 'Sonnet 4.5', follow], ['备用 1', 'Pi', follow, follow]]);
  await block(page).getByRole('button', { name: '上移备用 1' }).click();
  const saved = { action: 'change', id: 'liaison', change: { picks: { models: [{ harness: 'pi' }, { harness: 'claude', model: { id: 'claude-sonnet-4-5' } }] } } };
  await expect.poll(() => sent.at(-1)).toEqual(saved);

  await page.reload();
  await open(page);
  await shown(page, [['首选', 'Pi', follow, follow], ['备用 1', 'Claude Code', 'Sonnet 4.5', follow]]);
  await shot(page, '电脑-联络员的模型');
});

test('a change the host refuses is told in the block and the models stay as saved', async ({ page }) => {
  expect((await page.request.post('/__fixture/reset', { data: world })).ok()).toBe(true);
  await prepare(page);
  await signIn(page);
  await page.request.post('/api/settings/agents', { data: { action: 'change', id: 'liaison', change: { picks: { models: [{ harness: 'claude' }] } } } });
  await open(page);
  await page.route('**/api/settings/agents', route => route.request().method() === 'POST' ? route.fulfill({ status: 503, json: { error: '主机没有回应。' } }) : route.fallback());
  await block(page).getByRole('button', { name: '删除首选' }).click();
  await expect(block(page).getByRole('alert')).toHaveText('主机没有回应。');
  await shown(page, [['首选', 'Claude Code', follow, follow]]);
});
