// carries: packages/ui/src/settings/settings/SettingsSubagents.tsx packages/ui/src/settings/settings/SettingsDefaultChain.tsx apps/desktop/src/renderer/settings/nav.tsx apps/station/src/settings/subagent-settings.ts packages/settings/src/subagent-model.ts packages/settings/src/claude-subagent-settings.ts
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';

// 设置 › Harness › Pi / Claude Code › 子代理 (SettingsSubagents.tsx; a tab of each Harness,
// that harness's settings and the types it can use, read once each time the tab shows) against a scripted
// /api/settings/subagents in the shapes of the host's subagent-settings.ts (its own test runs them against pf's settings
// fixture).

const settings = (page: Page) => page.getByRole('dialog', { name: '设置', exact: true });
const detail = (page: Page) => settings(page).getByRole('region', { name: 'Harness 详情', exact: true });
/** The 子代理 section of the Harness shown (openHarness picks it). */
const section = (page: Page) => detail(page).getByRole('region', { name: '子代理', exact: true });

type Pi = { enabled: boolean; limit: number; model: string };
// The host default chain's first usable model per Harness; chain.set false is the chain unconfigured.
const chain = { set: true };
const chainOption = () => ({ value: 'default', label: chain.set ? '主机默认回退链' : '主机默认回退链（未配置）' });
const unconfigured = { kind: 'fallback', reason: '主机默认回退链未配置，子代理沿用父会话的模型。' } as const;

type Claude = { enabled: boolean; limit: number | null; model: string };
const nativeClaude: Claude = { enabled: true, limit: null, model: 'native' };

function claudeSnapshot(claude: Claude) {
  return {
    enabled: claude.enabled, limit: { value: claude.limit, min: 1, max: 32, native: 20 },
    model: { value: claude.model, options: [{ value: 'native', label: '沿用 Claude 默认' }, { value: 'parent', label: '跟随父会话' }, chainOption()],
      effective: claude.model !== 'default' ? { kind: claude.model }
        : chain.set ? { kind: 'chain', model: 'opus', label: 'Opus', effort: 'high' } : unconfigured },
  };
}

function snapshot(pi: Pi, claude: Claude = nativeClaude) {
  return { harnesses: { claude: claudeSnapshot(claude), pi: {
    enabled: pi.enabled, limit: { value: pi.limit, min: 1, max: 32, default: 20 },
    model: { value: pi.model, options: [{ value: 'parent', label: '跟随父会话' }, chainOption()],
      effective: pi.model !== 'default' ? { kind: 'parent' }
        : chain.set ? { kind: 'chain', model: 'fixture/swift', label: 'Fast Model · fixture', thinking: 'high' } : unconfigured },
  } } };
}

/** Harness › `harness` › 子代理: the Harness row, the harness in its list, then its 子代理 tab. */
async function openHarness(page: Page, harness: 'Pi' | 'Claude Code' = 'Pi') {
  await page.goto('/');
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密钥').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await settings(page).getByRole('navigation', { name: '设置分类', exact: true }).getByRole('group', { name: 'Harness', exact: true }).getByRole('button', { name: 'Pi', exact: true }).click();
  await settings(page).getByRole('navigation', { name: '设置分类', exact: true }).getByRole('group', { name: 'Harness', exact: true }).getByRole('button', { name: harness, exact: true }).click();
  await detail(page).getByRole('tab', { name: '子代理', exact: true }).click();
}

test.beforeEach(async ({ request }) => {
  chain.set = true;
  expect((await request.post('/__fixture/reset', { data: {} })).ok()).toBe(true);
});

test('Pi\'s 子代理 section: 启用子代理, 子代理数量 within its bounds, 子代理模型 on the host default chain with what it resolves to', async ({ page }) => {
  const pi: Pi = { enabled: true, limit: 20, model: 'parent' };
  let refuse: string | undefined;
  let gets = 0;
  const posts: unknown[] = [];
  await page.route('**/api/settings/subagents', async route => {
    if (route.request().method() === 'GET') {
      gets++;
      return route.fulfill({ json: snapshot(pi) });
    }
    const saved = route.request().postDataJSON();
    posts.push(saved);
    if (refuse) return route.fulfill({ status: 503, json: { error: refuse } });
    if (saved.field === 'limit') pi.limit = Number(saved.value);
    if (saved.field === 'enabled') pi.enabled = saved.value === 'true';
    if (saved.field === 'model') pi.model = saved.value;
    await route.fulfill({ json: { ...snapshot(pi), saved } });
  });
  await openHarness(page);
  // The tab is Pi's own: one section for its settings (no types in this snapshot), read once; where it writes is the
  // page's, said beside the page's title (UI-COPY A22).
  await expect(detail(page).getByRole('tab', { name: '子代理', exact: true })).toHaveAttribute('aria-selected', 'true');
  await expect(detail(page).getByRole('heading', { level: 3 })).toHaveText(['子代理']);
  await expect(section(page).locator('.pf-settings-scope-tag')).toHaveCount(0);
  expect(gets).toBe(1);
  const enabled = section(page).getByRole('switch', { name: /启用子代理/ });
  const limit = section(page).getByRole('textbox', { name: '子代理数量', exact: true });
  const model = section(page).getByRole('combobox', { name: '子代理模型', exact: true });
  await expect(enabled).toBeChecked();
  await expect(limit).toHaveValue('20');
  await expect(model).toHaveValue('parent');
  // Ordinary explanations sit behind 「?」 and open on demand; the effective model stays visible.
  await expect(section(page).locator('.pf-set-row')).toHaveCount(3);
  await expect(section(page)).toContainText('子代理用父会话当前的模型和思考档位。');
  await section(page).getByRole('button', { name: '说明：每个会话同时运行的上限，1–32，默认 20；每个约 110 MB。', exact: true }).click();
  const limitTip = section(page).getByRole('tooltip');
  await expect(limitTip).toHaveText('每个会话同时运行的上限，1–32，默认 20；每个约 110 MB。');
  expect((await limit.getAttribute('aria-describedby'))?.split(' ')).toContain((await limitTip.getAttribute('id'))!);
  await page.keyboard.press('Escape');
  await section(page).getByRole('button', { name: '说明：关闭后新会话没有 Agent 工具，运行中的会话不再派新子代理。', exact: true }).click();
  await expect(section(page).getByRole('tooltip')).toHaveText('关闭后新会话没有 Agent 工具，运行中的会话不再派新子代理。');
  expect((await enabled.getAttribute('aria-describedby'))?.split(' ')).toContain((await section(page).getByRole('tooltip').getAttribute('id'))!);
  await page.keyboard.press('Escape');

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

  // 子代理模型: the host default chain names the model it resolves to; unconfigured, it says it falls back.
  await expect(model.locator('option')).toHaveText(['跟随父会话', '主机默认回退链']);
  await model.selectOption('default');
  await expect.poll(() => posts.at(-1)).toEqual({ harness: 'pi', field: 'model', value: 'default' });
  await expect(section(page)).toContainText('实际：Fast Model · fixture，思考 高（主机默认回退链首个可用 Pi 模型）。');
  await model.selectOption('parent');
  await expect.poll(() => posts.at(-1)).toEqual({ harness: 'pi', field: 'model', value: 'parent' });
  chain.set = false;
  await model.selectOption('default');
  await expect(section(page)).toContainText('主机默认回退链未配置，子代理沿用父会话的模型。');
  await expect(section(page).locator('[data-effective="fallback"]')).toBeVisible();
  // The chain names where its models are set: 「去主机默认回退链 ›」 goes there.
  await expect(section(page).getByRole('button', { name: '去主机默认回退链 ›', exact: true })).toBeVisible();

  // A host refusal says why and keeps the saved value.
  refuse = '无法保存主机的子代理设置。';
  await model.selectOption('parent');
  await expect(section(page).getByText(refuse)).toBeVisible();
  await expect(model).toHaveValue('default');
  expect(pi.model).toBe('default');

  await section(page).getByRole('button', { name: '去主机默认回退链 ›', exact: true }).click();
  await expect(settings(page).getByRole('region', { name: '主机默认回退链', exact: true })).toBeInViewport();
});

test('Claude Code\'s 子代理 section: native defaults, 子代理数量 empty for Claude\'s own 20, strict 跟随父会话 / the host default chain, no nesting', async ({ page }) => {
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
  await openHarness(page, 'Claude Code');
  const claudeSection = section(page);
  const enabled = claudeSection.getByRole('switch', { name: /启用子代理/ });
  const limit = claudeSection.getByRole('textbox', { name: '子代理数量', exact: true });
  const model = claudeSection.getByRole('combobox', { name: '子代理模型', exact: true });
  await expect(enabled).toBeChecked();
  await expect(limit).toHaveValue('');
  await expect(limit).toHaveAttribute('placeholder', '默认（20）');
  await expect(model).toHaveValue('native');
  await expect(claudeSection).toContainText('按 Claude 规则：调用指定 > 类型定义 > 父会话。');
  // The limit help carries the limit, nesting and future-session rules behind 「?」.
  const limitHelp = claudeSection.getByRole('button', { name: /^说明：每个会话同时运行的上限，1–32；留空用默认 20。/ });
  await expect(claudeSection.getByRole('tooltip')).toHaveCount(0);
  await limitHelp.click();
  await expect(claudeSection.getByRole('tooltip')).toContainText('子代理不能再派子代理');
  await expect(claudeSection.getByRole('tooltip')).toContainText('留空用默认 20');
  await page.keyboard.press('Escape');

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
  await expect(claudeSection).toContainText('所有子代理用父会话的模型，忽略调用和类型里的指定。');
  await model.selectOption('default');
  await expect(claudeSection).toContainText('实际：Opus，思考档位 高；忽略调用和类型里的指定。');
  await model.selectOption('parent');
  chain.set = false;
  await model.selectOption('default');
  await expect(claudeSection.locator('[data-effective="fallback"]')).toHaveText('主机默认回退链未配置，子代理沿用父会话的模型。');

  await enabled.click();
  await expect.poll(() => posts.at(-1)).toEqual({ harness: 'claude', field: 'enabled', value: 'false' });
  await claudeSection.screenshot({ path: test.info().outputPath('claude.png') });
});

test('a host from before dev.26 does not know the route: the tab says it has no 子代理 settings', async ({ page }) => {
  await page.route('**/api/settings/subagents', route => route.fulfill({ status: 404, json: { error: 'Not found.' } }));
  await openHarness(page);
  await expect(section(page).getByText('此主机版本没有子代理设置，请先升级主机。', { exact: true })).toBeVisible();
  await expect(section(page).getByRole('switch')).toHaveCount(0);
  await detail(page).getByRole('tab', { name: '安装与登录', exact: true }).click();
  await settings(page).getByRole('navigation', { name: '设置分类', exact: true }).getByRole('group', { name: 'Harness', exact: true }).getByRole('button', { name: 'Claude Code', exact: true }).click();
  await detail(page).getByRole('tab', { name: '子代理', exact: true }).click();
  await expect(section(page).getByText('此主机版本没有子代理设置，请先升级主机。', { exact: true })).toBeVisible();
});

test('the page says it is reading, and a failed read says why under 「详情」 with 「重试」 beside it', async ({ page }) => {
  const held = Promise.withResolvers<void>();
  let fail = true;
  await page.route('**/api/settings/subagents', async route => {
    await held.promise;
    if (fail) return route.fulfill({ status: 503, json: { error: '主机暂时无法读取子代理设置。' } });
    return route.fulfill({ json: snapshot({ enabled: true, limit: 20, model: 'parent' }) });
  });
  await openHarness(page);
  await expect(section(page).getByRole('status')).toHaveText('正在读取子代理设置…');
  held.resolve();
  await expect(section(page).getByRole('alert')).toContainText('无法读取子代理设置。');
  await section(page).getByText('详情', { exact: true }).click();
  await expect(section(page).getByRole('alert')).toContainText('主机暂时无法读取子代理设置。');
  fail = false;
  await section(page).getByRole('button', { name: '重试', exact: true }).click();
  await expect(section(page).getByRole('switch', { name: /启用子代理/ })).toBeChecked();
  await expect(section(page).getByRole('alert')).toHaveCount(0);
});

test('an outdated app or image: the host\'s reason shows and the settings are read only', async ({ page }) => {
  await page.route('**/api/settings/subagents', route => route.fulfill({ json: {
    issue: '当前主机版本不支持修改子代理设置，请先升级主机。', ...snapshot({ enabled: true, limit: 20, model: 'parent' }) } }));
  await openHarness(page);
  // The reason shows once, atop the tab.
  await expect(section(page).getByRole('note')).toHaveText('当前主机版本不支持修改子代理设置，请先升级主机。');
  await expect(section(page).getByRole('switch', { name: /启用子代理/ })).toBeDisabled();
  await expect(section(page).getByRole('combobox', { name: '子代理模型', exact: true })).toBeDisabled();
  await section(page).screenshot({ path: test.info().outputPath('pi-readonly.png') });
});

test('openSettings(\'models\', { harness, section: \'subagents\' }) shows that Harness\'s 子代理 tab; switching Harness keeps the tab and reads nothing again', async ({ page }) => {
  let gets = 0;
  await page.route('**/api/settings/subagents', route => {
    gets++;
    return route.fulfill({ json: snapshot({ enabled: true, limit: 12, model: 'parent' }, { enabled: false, limit: 4, model: 'parent' }) });
  });
  await openHarness(page);
  await expect(section(page).getByRole('textbox', { name: '子代理数量', exact: true })).toHaveValue('12');
  await settings(page).getByRole('navigation', { name: '设置分类', exact: true }).getByRole('group', { name: 'Harness', exact: true }).getByRole('button', { name: 'Claude Code', exact: true }).click();
  await expect(detail(page).getByRole('tab', { name: '子代理', exact: true })).toHaveAttribute('aria-selected', 'true');
  await expect(section(page).getByRole('textbox', { name: '子代理数量', exact: true })).toHaveValue('4');
  await expect(section(page).getByRole('switch', { name: /启用子代理/ })).not.toBeChecked();
  expect(gets).toBe(1);
  // No first-level row of its own.
  await expect(settings(page).getByRole('navigation', { name: '设置分类' }).getByRole('button', { name: '子代理', exact: true })).toHaveCount(0);
});
