// carries: packages/ui/src/models/model-controls.tsx, packages/ui/src/session/SessionView.tsx, packages/ui/src/session/useSessionPane.tsx, packages/ui/src/session/useThreadScroll.ts, packages/ui/src/session/live/*, packages/ui/src/session/composer-state.ts, packages/ui/src/session/reading-position.ts, packages/ui/src/session/session-panel-props.ts, packages/ui/src/session/Composer.tsx, packages/ui/src/session/SessionList.tsx, packages/ui/src/models/useSessionOptions.ts, packages/ui/src/models/model-controls.css, packages/contract/src/harness-options.ts
import { test, expect } from '@playwright/test';
import { signIn } from './page-fixture.ts';
import type { HarnessOptions, HarnessPicks } from '@polyforge/contract';
import { cardOf, conversation, openPane, world } from './run-world.ts';

test('Composer model and Effort', async ({ page, request }, info) => {
  expect((await request.post('/__fixture/reset')).ok()).toBe(true);
  await page.setViewportSize({ width: 1440, height: 980 });
  const model = { id: 'pi-standard', provider: 'fixture' };
  const managed = { id: 'team-chat', provider: 'polyforge-303e0d39-c89f-47b2-82b9-303985308626', providerName: '团队网关', name: 'Team Chat' };
  const catalog = { models: [{ ...model, name: 'Pi Standard', efforts: ['minimal', 'low', 'medium', 'high', 'xhigh'] }, managed] };
  let requested: HarnessPicks = {};
  let runtime: HarnessPicks = {};
  let running = false;
  const changes: HarnessPicks[] = [];
  await page.route('**/api/agent/*', async route => {
    const req = route.request();
    if (req.method() !== 'POST') return route.continue();
    const body = req.postDataJSON();
    if (body.type === 'prompt') {
      runtime = { model, effort: 'high' };
      running = true;
      return route.continue();
    }
    if (body.type === 'get_harness_options' || body.type === 'set_harness_options') {
      if (body.type === 'set_harness_options') {
        changes.push(body.change);
        requested = { ...requested, ...body.change };
      }
      const value: HarnessOptions = { requested, runtime, locked: running, ...(body.catalog ? { catalog } : {}) };
      return route.fulfill({ json: value });
    }
    return route.continue();
  });

  await signIn(page);
  await page.getByRole('complementary', { name: '会话导航' }).getByRole('button', { name: /^Pi 历史/ }).click();
  const modelButton = page.getByRole('button', { name: '选择模型', exact: true });
  const effortButton = page.getByRole('button', { name: '选择 Effort', exact: true });
  const composer = page.getByLabel('消息', { exact: true });
  await composer.fill('保留草稿并配置首轮');
  await expect(page.getByRole('group', { name: '模型与 Effort', exact: true })).toHaveCount(0);
  await modelButton.click();
  await expect(page.getByRole('option', { name: /Team Chat/ }).locator('small')).toHaveText('团队网关');
  await expect(page.getByRole('option', { name: /Pi Standard/ }).locator('small')).toHaveText('fixture');
  await expect(page.locator('.session-option-menu')).not.toContainText('polyforge-');
  const modelOption = page.getByRole('option', { name: /Pi Standard/ });
  await expect(modelOption).toBeInViewport();
  await modelOption.click();
  await expect(modelButton).toHaveText('Pi Standard');
  await expect(modelButton).toHaveAttribute('title', '选择模型，当前为 Pi Standard');
  await effortButton.click();
  const effort = page.getByRole('option', { name: '极高', exact: true });
  await expect(page.getByRole('option', { name: '最低', exact: true })).toBeVisible();
  await expect(page.getByRole('option', { name: '低', exact: true })).toBeInViewport({ ratio: 1 });
  await expect(effort).toBeInViewport({ ratio: 1 });
  await page.screenshot({ path: info.outputPath('composer-effort.png') });
  await effort.click();
  await expect(composer).toHaveValue('保留草稿并配置首轮');
  await expect(effortButton).toHaveText('Effort 极高');
  await expect(effortButton).toHaveAttribute('title', '调整 Effort，当前为极高');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await expect(modelButton).toBeDisabled();
  await expect(effortButton).toBeDisabled();
  await expect(modelButton).toHaveAttribute('title', '选择模型，当前为 Pi Standard；运行时 fixture / pi-standard · Effort 高');
  await expect(effortButton).toContainText('极高');
  expect(changes).toEqual([{ model }, { effort: 'xhigh' }]);
  running = false;
  const release = await request.post('/__fixture/release', { data: { id: 'seed-pi' } });
  expect(release.ok()).toBe(true);
  await expect(effortButton).toBeEnabled();
});

for (const butlerFirst of [false, true]) test(`a session and a ticket butler in one directory each list their own Effort, the ${butlerFirst ? 'butler' : 'session'} opened first`, async ({ page }) => {
  const five = ['低', '中', '高', '极高', '最高'], levels = ['low', 'medium', 'high', 'xhigh', 'max'];
  const model = { id: 'astra', name: 'Astra' };
  await page.route('**/api/agent/*', route => {
    const body = route.request().method() === 'POST' ? route.request().postDataJSON() : undefined;
    if (body?.type !== 'get_harness_options') return route.fallback();
    const efforts = route.request().url().includes('/butler-') ? levels : [...levels, 'ultra', 'persistent'];
    return route.fulfill({ json: { requested: { model: { id: model.id } }, runtime: {}, locked: false, ...(body.catalog && { catalog: { models: [{ ...model, efforts }] } }) } satisfies HarnessOptions });
  });
  const options = page.getByRole('listbox').getByRole('option');
  const session = async () => {
    await page.getByRole('complementary', { name: '会话导航' }).getByRole('button', { name: /^Claude 历史/ }).click();
    await page.locator('.conversation-pane[data-selected="true"]').getByRole('button', { name: '选择 Effort', exact: true }).click();
    await expect(options).toHaveText([...five, /^极限/, /^持续/]);
    await page.keyboard.press('Escape');
  };
  const butler = async () => {
    await cardOf(page, 'polyforge#500').click();
    await conversation(page).getByRole('button', { name: '选择 Effort', exact: true }).click();
    await expect(options).toHaveText(five);
    await page.keyboard.press('Escape');
  };
  await page.setViewportSize({ width: 1440, height: 980 });
  await openPane(page, world({ wi: 'wi_a' }));
  for (const open of butlerFirst ? [butler, session] : [session, butler]) await open();
});
