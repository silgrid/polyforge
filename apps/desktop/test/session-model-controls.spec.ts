// carries: packages/ui/src/kit/model-controls.tsx, packages/ui/src/session/SessionView.tsx, packages/ui/src/session/useSessionPane.tsx, packages/ui/src/session/Composer.tsx, packages/ui/src/session/SessionList.tsx, packages/ui/src/kit/useSessionOptions.ts, packages/ui/src/kit/model-controls.css, packages/contract/src/harness-options.ts
import { readFileSync } from 'node:fs';
import { test, expect } from '@playwright/test';
import type { HarnessOptions, HarnessPicks } from '@polyforge/contract';

for (const size of [{ width: 1440, height: 980 }, { width: 390, height: 844 }]) {
  test(`Composer model and Effort at ${size.width}px`, async ({ page, request }, info) => {
    expect((await request.post('/__fixture/reset')).ok()).toBe(true);
    await page.setViewportSize(size);
    const model = { id: 'pi-standard', provider: 'fixture' };
    // A connection added in 设置 → Harness: Pi lists it under an internal provider key, the host adds its name.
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

    await page.goto('/');
    await page.getByRole('button', { name: '设置主机', exact: true }).click();
    await page.getByLabel('主机密钥').fill('fixture-secret');
    await page.getByRole('button', { name: '连接', exact: true }).click();
    await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
    const history = page.getByRole('complementary', { name: '会话导航' }).getByRole('button', { name: /^Pi 历史/ });
    if (!(await history.isVisible())) {
      const navigation = page.getByRole('button', { name: '会话导航', exact: true });
      if (await navigation.isVisible()) await navigation.click();
    }
    await history.click();
    const modelButton = page.getByRole('button', { name: '选择模型', exact: true });
    const effortButton = page.getByRole('button', { name: '选择 Effort', exact: true });
    const composer = page.getByLabel('消息', { exact: true });
    await composer.fill('保留草稿并配置首轮');
    // Model and Effort facts live in the chips' titles; there is no facts row under the composer.
    await expect(page.getByRole('group', { name: '模型与 Effort', exact: true })).toHaveCount(0);
    await modelButton.click();
    // Under each model its connection's name, or Pi's own provider; never the internal key.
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
    // minimal reads 最低 here as on every page (CU2).
    await expect(page.getByRole('option', { name: '最低', exact: true })).toBeVisible();
    await expect(page.getByRole('option', { name: '低', exact: true })).toBeInViewport({ ratio: 1 });
    await expect(effort).toBeInViewport({ ratio: 1 });
    await page.screenshot({ path: info.outputPath(`composer-effort-${size.width}.png`) });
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
}

test('the controls lay their pickers out in one row without the session stylesheet', async ({ page }) => {
  const kit = readFileSync(new URL('../../../packages/ui/src/kit/model-controls.css', import.meta.url), 'utf8');
  const session = readFileSync(new URL('../../../packages/ui/src/session/session-view.css', import.meta.url), 'utf8');
  expect(kit).toMatch(/\.session-picker-group\s*\{[^}]*display:\s*flex;[^}]*gap:\s*2px;[^}]*min-width:\s*0;/);
  expect(session).not.toMatch(/\.session-picker-group\s*\{/);
  await page.setContent(`<style>${kit}</style><div class="session-picker-group">
    <div class="session-option-anchor"><button class="session-chip" type="button">Harness</button></div>
    <div class="session-option-anchor"><button class="session-chip" type="button">Model</button></div>
    <div class="session-option-anchor"><button class="session-chip" type="button">Effort</button></div>
  </div>`);
  const boxes = await page.locator('.session-picker-group .session-chip').evaluateAll(buttons =>
    buttons.map(button => { const box = button.getBoundingClientRect(); return { top: Math.round(box.top), left: box.left }; }));
  expect(new Set(boxes.map(box => box.top)).size).toBe(1);
  expect(boxes[0].left).toBeLessThan(boxes[1].left);
  expect(boxes[1].left).toBeLessThan(boxes[2].left);
});

test('an empty model catalog says so under the composer before the menu opens, and blocks sending', async ({ page, request }) => {
  expect((await request.post('/__fixture/reset')).ok()).toBe(true);
  await page.route('**/api/agent/*', async route => {
    const body = route.request().method() === 'POST' ? route.request().postDataJSON() : undefined;
    if (body?.type !== 'get_harness_options') return route.continue();
    return route.fulfill({ json: { requested: {}, runtime: {}, locked: false, ...(body.catalog ? { catalog: { models: [] } } : {}) } });
  });
  await page.goto('/');
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密钥').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await page.getByRole('complementary', { name: '会话导航' }).getByRole('button', { name: /^Pi 历史/ }).click();
  const modelButton = page.getByRole('button', { name: '选择模型', exact: true });
  const hint = page.locator('.session-composer-hint');
  await expect(hint).toContainText('暂无可用模型。');
  await expect(hint.getByRole('button', { name: '管理连接', exact: true })).toBeVisible();
  await expect(modelButton).toHaveText('暂无可用模型');
  await page.getByLabel('消息', { exact: true }).fill('没有模型时不发送');
  await expect(page.getByRole('button', { name: '发送', exact: true })).toBeDisabled();
  await modelButton.click();
  await expect(page.locator('.session-option-menu')).toContainText('暂无可用模型。');
  const trace: { type?: string }[] = await (await request.get('/__fixture/trace')).json();
  expect(trace.filter(entry => entry.type === 'prompt')).toEqual([]);
});
