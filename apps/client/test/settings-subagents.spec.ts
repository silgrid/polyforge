// carries: apps/client/src/renderer/settings/SettingsSubagents.tsx apps/client/src/renderer/settings/nav.tsx apps/workstation/service/subagent-settings.ts apps/workstation/service/claude-subagent-settings.ts
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';

// 设置 → 子代理 (SettingsSubagents.tsx, a page of its own since dev.30: a section per Harness) against a scripted
// /api/settings/subagents in the shapes of the host's subagent-settings.ts (its own test runs them against pf's settings
// fixture).

const settings = (page: Page) => page.getByRole('dialog', { name: '设置', exact: true });
const detail = (page: Page) => settings(page).getByRole('region', { name: '子代理设置', exact: true });
const section = (page: Page, harness: 'Pi' | 'Claude Code' = 'Pi') => detail(page).getByRole('region', { name: harness, exact: true });

type Pi = { enabled: boolean; limit: number; model: string };
const tiers: Record<string, { model: string; label: string; thinking?: string } | undefined> = {
  strong: { model: 'fixture/swift', label: 'Fast Model · fixture', thinking: 'high' }, default: undefined,
};

type Claude = { enabled: boolean; limit: number | null; model: string };
const nativeClaude: Claude = { enabled: true, limit: null, model: 'native' };

function claudeSnapshot(claude: Claude) {
  const tier = claude.model.startsWith('tier:') ? claude.model.slice(5) : undefined;
  return {
    enabled: claude.enabled, limit: { value: claude.limit, min: 1, max: 32, native: 20 },
    model: { value: claude.model, options: [{ value: 'native', label: '沿用 Claude 默认' }, { value: 'parent', label: '跟随父会话' },
      { value: 'tier:default', label: '能力档 default（未配置）' }, { value: 'tier:strong', label: '能力档 strong' }],
    effective: !tier ? { kind: claude.model } : tier === 'strong' ? { kind: 'tier', tier, model: 'opus', label: 'Opus', effort: 'high' }
      : { kind: 'fallback', tier, reason: `能力档 ${tier} 未配置，子代理沿用父会话的模型。` } },
  };
}

function snapshot(pi: Pi, claude: Claude = nativeClaude) {
  const tier = pi.model.startsWith('tier:') ? pi.model.slice(5) : undefined;
  const resolved = tier ? tiers[tier] : undefined;
  return { harnesses: { claude: claudeSnapshot(claude), pi: {
    enabled: pi.enabled, limit: { value: pi.limit, min: 1, max: 32, default: 20 },
    model: { value: pi.model, options: [{ value: 'parent', label: '跟随父会话' }, { value: 'tier:default', label: '能力档 default（未配置）' },
      { value: 'tier:strong', label: '能力档 strong' }],
    effective: !tier ? { kind: 'parent' } : resolved ? { kind: 'tier', tier, ...resolved }
      : { kind: 'fallback', tier, reason: `能力档 ${tier} 未配置，子代理沿用父会话的模型。` } },
  } } };
}

async function openHarness(page: Page) {
  await page.goto('/');
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密码').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await settings(page).getByRole('navigation', { name: '设置分类' }).getByRole('button', { name: '子代理', exact: true }).click();
}

test.beforeEach(async ({ request }) => {
  expect((await request.post('/__fixture/reset', { data: {} })).ok()).toBe(true);
});

test('Pi\'s 子代理 section: 启用子代理, 子代理数量 within its bounds, 子代理模型 by tier with what it resolves to', async ({ page }) => {
  const pi: Pi = { enabled: true, limit: 20, model: 'parent' };
  let refuse: string | undefined;
  const posts: unknown[] = [];
  await page.route('**/api/settings/subagents', async route => {
    if (route.request().method() === 'GET') return route.fulfill({ json: snapshot(pi) });
    const saved = route.request().postDataJSON();
    posts.push(saved);
    if (refuse) return route.fulfill({ status: 503, json: { error: refuse } });
    if (saved.field === 'limit') pi.limit = Number(saved.value);
    if (saved.field === 'enabled') pi.enabled = saved.value === 'true';
    if (saved.field === 'model') pi.model = saved.value;
    await route.fulfill({ json: { ...snapshot(pi), saved } });
  });
  await openHarness(page);
  // A section per Harness, Pi first.
  await expect(detail(page).getByRole('heading', { level: 3 })).toHaveText(['Pi', 'Claude Code']);
  const enabled = section(page).getByRole('switch', { name: /启用子代理/ });
  const limit = section(page).getByRole('textbox', { name: '子代理数量', exact: true });
  const model = section(page).getByRole('combobox', { name: '子代理模型', exact: true });
  await expect(enabled).toBeChecked();
  await expect(limit).toHaveValue('20');
  await expect(model).toHaveValue('parent');
  await expect(section(page)).toContainText('每个 Pi 会话同时运行的子代理上限（前台、后台、继续运行的都算），1–32，默认 20。');
  await expect(section(page)).toContainText('子代理使用父会话当前的模型和思考档位（继续运行的子代理也一样）。');
  await expect(section(page)).toContainText('关闭后，新开的 Pi 会话不加载子代理扩展（没有 Agent 工具）');

  // 子代理数量: outside 1–32 or not a whole number says why and sends nothing; a valid one is saved.
  for (const value of ['0', '33', '2.5', 'abc']) {
    await limit.fill(value);
    await limit.press('Enter');
    await expect(section(page).getByText('子代理数量须为 1–32 之间的整数。')).toBeVisible();
  }
  expect(posts).toEqual([]);
  await limit.fill('012');
  await limit.press('Enter');
  await expect.poll(() => posts).toEqual([{ harness: 'pi', field: 'limit', value: '12' }]);
  await expect(section(page).getByRole('status', { name: '已保存' })).toBeVisible();
  await expect(limit).toHaveValue('12');

  // 启用子代理 off.
  await enabled.click();
  await expect.poll(() => posts.at(-1)).toEqual({ harness: 'pi', field: 'enabled', value: 'false' });
  await expect(enabled).not.toBeChecked();

  // 子代理模型: a configured tier names the model it resolves to; an unconfigured one says it falls back.
  await model.selectOption('tier:strong');
  await expect.poll(() => posts.at(-1)).toEqual({ harness: 'pi', field: 'model', value: 'tier:strong' });
  await expect(section(page)).toContainText('能力档 strong → Fast Model · fixture，思考 高。');
  await model.selectOption('tier:default');
  await expect(section(page)).toContainText('能力档 default 未配置，子代理沿用父会话的模型。');
  await expect(section(page).locator('[data-effective="fallback"]')).toBeVisible();

  // A host refusal says why and keeps the saved value.
  refuse = '无法保存主机的子代理设置。';
  await model.selectOption('parent');
  await expect(section(page).getByText(refuse)).toBeVisible();
  await expect(model).toHaveValue('tier:default');
  expect(pi.model).toBe('tier:default');

});

test('Claude Code\'s 子代理 section: native defaults, 子代理数量 empty for Claude\'s own 20, strict 跟随父会话 / tier, no nesting', async ({ page }) => {
  const claude: Claude = { ...nativeClaude };
  const posts: unknown[] = [];
  await page.route('**/api/settings/subagents', async route => {
    if (route.request().method() === 'GET') return route.fulfill({ json: snapshot({ enabled: true, limit: 20, model: 'parent' }, claude) });
    const saved = route.request().postDataJSON();
    posts.push(saved);
    if (saved.field === 'limit') claude.limit = saved.value === '' ? null : Number(saved.value);
    if (saved.field === 'enabled') claude.enabled = saved.value === 'true';
    if (saved.field === 'model') claude.model = saved.value;
    await route.fulfill({ json: { ...snapshot({ enabled: true, limit: 20, model: 'parent' }, claude), saved } });
  });
  await openHarness(page);
  const claudeSection = section(page, 'Claude Code');
  const enabled = claudeSection.getByRole('switch', { name: /启用子代理/ });
  const limit = claudeSection.getByRole('textbox', { name: '子代理数量', exact: true });
  const model = claudeSection.getByRole('combobox', { name: '子代理模型', exact: true });
  await expect(enabled).toBeChecked();
  await expect(limit).toHaveValue('');
  await expect(limit).toHaveAttribute('placeholder', '默认（20）');
  await expect(model).toHaveValue('native');
  await expect(claudeSection).toContainText('按 Claude 自己的规则：Agent 调用指定的模型，否则代理定义里的模型，否则跟随父会话。');
  await expect(claudeSection).toContainText('子代理不能再派子代理');
  await expect(claudeSection).toContainText('留空沿用 Claude 默认值 20');

  for (const value of ['0', '33', 'x']) {
    await limit.fill(value);
    await limit.press('Enter');
    await expect(claudeSection.getByText('子代理数量须为 1–32 之间的整数，或留空沿用 Claude 默认值。')).toBeVisible();
  }
  expect(posts).toEqual([]);
  await limit.fill('4');
  await limit.press('Enter');
  await expect.poll(() => posts).toEqual([{ harness: 'claude', field: 'limit', value: '4' }]);
  await expect(limit).toHaveValue('4');
  await limit.fill('');
  await limit.press('Enter');
  await expect.poll(() => posts.at(-1)).toEqual({ harness: 'claude', field: 'limit', value: '' });
  await expect(limit).toHaveValue('');

  // Strict modes say that the call's and the definitions' models are ignored.
  await model.selectOption('parent');
  await expect.poll(() => posts.at(-1)).toEqual({ harness: 'claude', field: 'model', value: 'parent' });
  await expect(claudeSection).toContainText('所有子代理（含工作流）使用父会话当前的模型，忽略调用和代理定义（含自定义类型）里指定的模型。');
  await model.selectOption('tier:strong');
  await expect(claudeSection).toContainText('能力档 strong → Opus，Effort 高。所有子代理使用这个模型，忽略调用和代理定义');
  await model.selectOption('tier:default');
  await expect(claudeSection.locator('[data-effective="fallback"]')).toHaveText('能力档 default 未配置，子代理沿用父会话的模型。');

  await enabled.click();
  await expect.poll(() => posts.at(-1)).toEqual({ harness: 'claude', field: 'enabled', value: 'false' });
  await expect(claudeSection.getByRole('note')).toHaveText('子代理已关闭，以下设置在重新启用后生效。');
  await claudeSection.screenshot({ path: test.info().outputPath('claude.png') });
});

test('a host from before dev.26 does not know the route, and the 子代理 section is not shown', async ({ page }) => {
  await page.route('**/api/settings/subagents', route => route.fulfill({ status: 404, json: { error: 'Not found.' } }));
  await openHarness(page);
  await expect(detail(page).getByRole('heading', { name: '子代理', exact: true, level: 2 })).toBeVisible();
  await expect(section(page)).toHaveCount(0);
  await expect(section(page, 'Claude Code')).toHaveCount(0);
});

test('an outdated app or image: the host\'s reason shows and the settings are read only', async ({ page }) => {
  await page.route('**/api/settings/subagents', route => route.fulfill({ json: {
    issue: '当前主机版本不支持修改子代理设置，请先升级主机。', ...snapshot({ enabled: true, limit: 20, model: 'parent' }) } }));
  await openHarness(page);
  await expect(section(page).getByRole('note')).toHaveText('当前主机版本不支持修改子代理设置，请先升级主机。');
  await expect(section(page).getByRole('switch', { name: /启用子代理/ })).toBeDisabled();
  await expect(section(page).getByRole('combobox', { name: '子代理模型', exact: true })).toBeDisabled();
  await section(page).screenshot({ path: test.info().outputPath('pi-readonly.png') });
});
