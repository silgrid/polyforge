// carries: packages/ui/src/workflow/**, packages/ui/src/kit/settings/rows.css, apps/desktop/src/renderer/settings-view.css, apps/desktop/test/project-settings.ts
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { signIn } from './page-fixture.ts';
import { fromDrawer } from './phone-fixture.ts';
import { boundWork, resetProjects, seedProject, settingsPuts, workflowLane } from './project-settings.ts';

const lanes = [workflowLane('develop', 'factory', [{ id: 'build', run: 'session' }, { id: 'review', run: 'session' }, { id: 'merge', run: 'tool:merge' }], { audit: 'on' })];
const own = (page: Page) => page.getByRole('region', { name: '按项目单独设置', exact: true });

async function expectFits(page: Page) {
  expect(await page.locator('.wf-detail-pane').evaluate(pane => [pane, ...pane.querySelectorAll('.wf-own-set, .pf-set-row')]
    .filter(node => node.scrollWidth > node.clientWidth + 1).map(node => `${node.className}: ${node.textContent}`))).toEqual([]);
}

async function openFlow(page: Page, settings: Record<string, unknown>, host: Record<string, unknown> = {}) {
  await resetProjects(page, undefined, { workspaces: boundWork, lanes, ...host });
  expect((await seedProject(page, settings, 2)).ok()).toBe(true);
  await signIn(page);
  await fromDrawer(page, '工作流');
  await page.getByRole('navigation', { name: '工作流列表' }).getByRole('button', { name: /^develop/ }).tap();
}

test('a project\'s own settings are changed on a phone, the start agent is only read @phone-390-only', async ({ page }) => {
  const puts = settingsPuts(page);
  await openFlow(page, { workflows: { develop: { agent: { note: '先跑测试' } } } });
  const agent = page.getByRole('region', { name: '启动智能体', exact: true });
  await expect(agent).toContainText('没有另外写，只用内置手册。');
  await expect(agent.locator('textarea, select, button')).toHaveCount(0);
  await expect(page.getByRole('button', { name: /^(编辑|克隆并编辑)$/ })).toHaveCount(0);
  await own(page).getByRole('button', { name: /^polyforge/ }).tap();
  const note = own(page).getByRole('textbox', { name: '补充说明', exact: true });
  await expect(note).toHaveValue('先跑测试');
  await expectFits(page);
  await note.fill('先跑测试，再开工');
  await own(page).getByRole('button', { name: '保存', exact: true }).tap();
  await expect.poll(() => puts.length).toBe(1);
  await own(page).getByRole('button', { name: '步骤 merge', exact: true }).tap();
  await own(page).getByRole('switch', { name: '人工合并', exact: true }).tap();
  await expect.poll(() => puts[1]).toEqual({ settings: { workflows: { develop: {
    agent: { note: '先跑测试，再开工' }, step: { merge: { by: 'human' } } } } }, expected_rev: '3' });
  await expectFits(page);
});

test('a model row shows its whole name, with its connection, rank and 删除 on the line below @phone-390-only', async ({ page }) => {
  await openFlow(page, { workflows: { develop: { agent: { models: ['pi:gateway-fixture/swift:high', 'pi:fixture/swift'] } } } }, { harnessCatalogs: { pi: [
    { id: 'swift', name: 'Gateway Model Long', provider: 'gateway-fixture', providerName: 'gateway-fixture', efforts: ['off', 'high'] },
    { id: 'swift', name: 'Fast Model', provider: 'fixture', providerName: 'fixture', efforts: ['off', 'high'] }] } });
  await own(page).getByRole('button', { name: /^polyforge/ }).tap();
  const row = own(page).locator('.pf-settings-candidates > li').first();
  for (const width of [390, 360]) {
    await page.setViewportSize({ width, height: 844 });
    expect(await row.locator('.session-chip, .pf-settings-muted').evaluateAll(nodes => nodes.flatMap(node => [node, ...node.querySelectorAll('*')])
      .filter(node => node.scrollWidth > node.clientWidth + 1 && getComputedStyle(node).overflowX === 'hidden').map(node => node.textContent))).toEqual([]);
    const [name, connection, rank, remove] = await Promise.all([row.getByText('Gateway Model Long', { exact: true }), row.getByText('gateway-fixture', { exact: true }),
      row.getByText('首选', { exact: true }), row.getByRole('button', { name: /^删除/ })].map(async part => (await part.boundingBox())!));
    for (const part of [connection!, rank!, remove!]) expect(part.y).toBeGreaterThanOrEqual(name!.y + name!.height);
    expect(Math.abs(connection!.y + connection!.height / 2 - remove!.y - remove!.height / 2)).toBeLessThan(4);
  }
});

test('a project whose settings have a problem is to be mended on a computer @phone-390-only', async ({ page }) => {
  await openFlow(page, { old: 1 });
  const row = own(page).getByRole('group', { name: 'polyforge', exact: true });
  await expect(row).toContainText('不认识的设置：old');
  await expect(row).toContainText('到电脑上修');
  await expect(row.locator('a, button')).toHaveCount(0);
  await expectFits(page);
});
