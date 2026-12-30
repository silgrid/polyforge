// carries: packages/ui/src/settings/settings/SettingsModels.tsx, packages/ui/src/settings/settings/HarnessEnv.tsx, packages/ui/src/settings/settings/HarnessInstructions.tsx, packages/ui/src/models/model-controls.tsx, packages/ui/src/session/agents/page/AgentPicks.tsx, apps/desktop/src/renderer/App.tsx, apps/desktop/src/renderer/useDesktop.tsx, apps/desktop/test/codex-fixture.mjs
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { plainSession } from './new-session.ts';
import { signIn } from './page-fixture.ts';
import { defaultPermission } from './permission-views.ts';
import { shot } from './run-world.ts';
import { goToSettings, pickSettings, settingsDialog, settingsNav, settingsPage, settingsTab, settingsTabs } from './settings-nav.ts';

const installed = { pi: { state: 'ready', version: '1.0.0' }, claude: { state: 'ready', version: '2.0.0' },
  antigravity: { state: 'ready', version: '1.6.1' }, codex: { state: 'ready', version: '0.180.0' } };
const workspaces = { list: [{ path: '/fixture/work', name: 'work', bindings: [] }] };
const codexDefaults = { harness: 'codex', model: 'gpt-6.1-sol', modelOptions: [{ value: '', label: '沿用原生默认值' },
  { value: 'gpt-6.1-sol', label: 'GPT-6.1 Sol' }, { value: 'gpt-6.1-luna', label: 'GPT-6.1 Luna' }, { value: 'gpt-6.3-astra', label: 'GPT-6.3 Astra' }],
effort: '', effortOptions: [['', '沿用原生默认值'], ['low', '低'], ['medium', '中'], ['high', '高'], ['xhigh', '极高'], ['max', '最高'], ['ultra', 'ultra'], ['persistent', 'persistent']]
  .map(([value, label]) => ({ value, label })), permission: defaultPermission('claude'), context: '' };

const claudeDefaults = { ...codexDefaults, harness: 'claude', context: undefined };

const ultraNote = 'ultra：派子代理一起做，可能跑很久、很费额度', persistentNote = 'persistent：会跑很久、很费额度';
const five = ['低', '中', '高', '极高', '最高'];
const seven = [...five, `极限${ultraNote}`, `持续${persistentNote}`];

const section = (page: Page, name: string) => settingsPage(page).getByRole('region', { name, exact: true });

async function reset(page: Page, data: Record<string, unknown>) {
  expect((await page.request.post('/__fixture/reset', { data })).ok()).toBe(true);
}

async function hostSettings(page: Page) {
  const defaults: unknown[] = [];
  const saved: unknown[] = [];
  let context = '';
  let codex = { file: '~/.codex/AGENTS.md', exists: false, content: '', version: 'missing' };
  await page.route('**/api/settings/session-defaults', route => {
    if (route.request().method() === 'POST') {
      const change = route.request().postDataJSON();
      defaults.push(change);
      if (change.field === 'context') context = change.value;
    }
    return route.fulfill({ json: { harnessDefaults: [{ ...codexDefaults, context }, claudeDefaults] } });
  });
  await page.route('**/api/settings/connections', route => route.fulfill({ json: { connections: [] } }));
  await page.route('**/api/settings/harness-instructions', route => {
    if (route.request().method() === 'POST') {
      const body = route.request().postDataJSON();
      saved.push(body);
      codex = { ...codex, exists: true, content: body.content, version: 'v1' };
    }
    return route.fulfill({ json: { codex } });
  });
  return { defaults, saved };
}

async function openCodex(page: Page) {
  await signIn(page);
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await pickSettings(page, 'Harness', 'Codex');
}

test('Codex is installed from its page like Claude Code, and then shows the tabs it has: no MCP, no 子代理', async ({ page }) => {
  await reset(page, { harnesses: { ...installed, codex: 'missing' } });
  await hostSettings(page);
  await openCodex(page);
  const install = section(page, '安装状态');
  await expect(install.getByRole('status').first()).toHaveText('未安装');
  await expect(install.getByRole('combobox', { name: 'npm 源', exact: true })).toHaveAttribute('title', /。用 npm 安装的 Harness 共用。$/);
  await shot(page, '电脑-没装');
  await install.getByRole('button', { name: '初始化 Codex', exact: true }).click();
  await expect.poll(async () => (await page.request.post('/__fixture/harness-finish', { data: { harness: 'codex' } })).ok()).toBe(true);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(install.getByRole('status').first()).toHaveText(/^已安装/, { timeout: 15_000 });
  await expect(settingsTabs(page)).toHaveText(['安装与登录', '模型', '默认值', '环境变量', 'AGENTS.md']);
  await expect(settingsPage(page).getByRole('button', { name: /网关|添加连接/ })).toHaveCount(0);
  await expect(settingsPage(page).getByRole('button', { name: '说明：改的是 Pi / Claude Code / Antigravity / Codex 自己的配置，直接使用它们时也生效。', exact: true })).toBeVisible();
  await shot(page, '电脑-安装与登录');
});

test('Codex\'s models list their thinking levels, its defaults offer one, and its variables are not edited here', async ({ page }) => {
  await reset(page, { harnesses: installed });
  const { defaults } = await hostSettings(page);
  await openCodex(page);
  await settingsTab(page, '模型').click();
  const models = section(page, '模型列表管理');
  const sol = models.getByRole('group', { name: 'GPT-6.1 Sol', exact: true });
  await expect(sol.locator('small')).toHaveText('思考 低/中/高/极高/最高/极限');
  await expect(models.getByRole('group', { name: 'GPT-6.1 Luna', exact: true }).locator('small')).toHaveText('思考 低/中/高');
  await sol.getByRole('button').first().click();
  await expect(models.getByRole('list', { name: '目录报告的思考档位' }).getByRole('listitem')).toHaveText(['低', '中', '高', '极高', '最高', '极限']);
  await shot(page, '电脑-模型');
  await settingsTab(page, '默认值').click();
  await expect(section(page, '默认值').getByRole('combobox', { name: '模型', exact: true })).toHaveValue('gpt-6.1-sol');
  await shot(page, '电脑-默认值');
  await section(page, '默认值').getByRole('combobox', { name: '思考', exact: true }).selectOption('high');
  await expect.poll(() => defaults).toEqual([{ harness: 'codex', field: 'effort', value: 'high' }]);
  await settingsTab(page, '环境变量').click();
  await expect(section(page, '环境变量')).toContainText('Codex 暂不支持在主机环境变量中配置。');
  await shot(page, '电脑-环境变量');
});

test('Codex\'s AGENTS.md is ~/.codex/AGENTS.md, which steps do not read', async ({ page }) => {
  await reset(page, { harnesses: installed });
  const { saved } = await hostSettings(page);
  await openCodex(page);
  await settingsTab(page, 'AGENTS.md').click();
  const file = section(page, 'AGENTS.md');
  await expect(file).toContainText('~/.codex/AGENTS.md');
  await expect(file.getByRole('button', { name: '说明：工单步骤不读这个文件。', exact: true })).toBeVisible();
  await file.getByRole('textbox', { name: 'Codex 的 AGENTS.md', exact: true }).fill('# 我的规则\n');
  await file.getByRole('button', { name: '保存', exact: true }).click();
  await expect(file.getByRole('status')).toHaveText('已保存。');
  expect(saved).toEqual([{ harness: 'codex', content: '# 我的规则\n', version: 'missing' }]);
  await shot(page, '电脑-AGENTS');
});

test('a model list Codex does not give is said to be Codex\'s', async ({ page }) => {
  await reset(page, { harnesses: installed, codex: { models: null } });
  await hostSettings(page);
  await openCodex(page);
  await settingsTab(page, '模型').click();
  await expect(section(page, '模型列表管理')).toHaveText('模型列表管理无法读取 Codex 模型目录。');
});

test('a Codex session has an Effort to pick, an Antigravity one still none', async ({ page }) => {
  await reset(page, { harnesses: installed, workspaces });
  await signIn(page);
  await plainSession(page.getByRole('button', { name: '在 work 新建会话', exact: true }));
  const pane = page.locator('.conversation-pane[data-selected="true"]');
  const harness = pane.getByRole('button', { name: '选择 Harness', exact: true });
  const effort = pane.getByRole('button', { name: '选择 Effort', exact: true });
  await harness.click();
  await page.getByRole('option', { name: 'Codex', exact: true }).click();
  await expect(harness).toHaveText('Codex');
  await effort.click();
  await expect(page.getByRole('listbox').getByRole('option')).toHaveText(['低', '中', '高', '极高', '最高', `极限${ultraNote}`]);
  await shot(page, '电脑-会话选档位');
  await page.getByRole('option', { name: '极高', exact: true }).click();
  await expect(effort).toHaveText('Effort 极高');
  await harness.click();
  await page.getByRole('option', { name: 'antigravity', exact: true }).click();
  await expect(harness).toHaveText('antigravity');
  await expect(effort).toHaveCount(0);
});

test('an agent runs on Codex too: its session offers it, and its page takes the permissions of the first harness', async ({ page }) => {
  await reset(page, { harnesses: installed, workspaces });
  const { permission } = codexDefaults;
  const claude = { ...claudeDefaults, permission: { ...permission, presets: permission.presets.filter(preset => preset.id === 'guard') } };
  await page.route('**/api/settings/session-defaults', route => route.fulfill({ json: { harnessDefaults: [codexDefaults, claude] } }));
  await page.addInitScript(() => sessionStorage.setItem('polyforge.reload-place', '{"page":"agents"}'));
  await signIn(page);
  await page.reload();
  const agent = page.getByRole('region', { name: '智能体详情' });
  await expect(agent.getByRole('button', { name: '开始会话', exact: true })).toBeVisible({ timeout: 30_000 });
  const access = agent.getByRole('combobox', { name: '权限', exact: true }).locator('option');
  await expect(access.filter({ hasText: '防误操作' })).toHaveCount(1);
  await expect(access.filter({ hasText: '全部放行' })).toHaveCount(1);
  await agent.getByRole('button', { name: '开始会话', exact: true }).click();
  await page.getByRole('menu', { name: '在哪个项目干活？' }).getByRole('menuitem').first().click();
  await page.locator('.conversation-pane[data-selected="true"]').getByRole('button', { name: '选择 Harness', exact: true }).click();
  await expect(page.getByRole('listbox', { name: '选择 Harness', exact: true }).getByRole('option')).toHaveText(['pi', 'Claude Code', 'antigravity', 'Codex']);
});

const contextNote = '只管这台主机上新开或重启的 Codex 会话，不改你自己的 ~/.codex/config.toml；工单步骤和票管家不跟。实际上限因模型而异。对话越长，可能消耗更多额度。';

test('the context limit of Codex is its default until it is set to the largest; Claude Code has none', async ({ page }) => {
  await reset(page, { harnesses: installed });
  const { defaults } = await hostSettings(page);
  await openCodex(page);
  await settingsTab(page, '默认值').click();
  const limit = section(page, '默认值').getByRole('combobox', { name: '上下文上限', exact: true });
  await expect(limit.locator('option')).toHaveText(['跟随 Codex 默认', '开到最大']);
  await expect(limit).toHaveValue('');
  await expect(section(page, '默认值').getByText(contextNote, { exact: true })).toBeVisible();
  await limit.selectOption('max');
  await expect.poll(() => defaults).toEqual([{ harness: 'codex', field: 'context', value: 'max' }]);
  await expect(limit).toHaveValue('max');
  await expect(section(page, '默认值').getByText(contextNote, { exact: true })).toBeVisible();
  await shot(page, '电脑-上下文上限');
  await page.reload();
  await pickSettings(page, 'Harness', 'Codex');
  await settingsTab(page, '默认值').click();
  await expect(limit).toHaveValue('max');
  await pickSettings(page, 'Harness', 'Claude Code');
  await settingsTab(page, '默认值').click();
  await expect(section(page, '默认值').getByRole('combobox', { name: '思考', exact: true })).toBeVisible();
  await expect(limit).toHaveCount(0);
});

const nightly = { id: 'night', name: '夜里优化性能', note: '', prompt: '一直优化。', models: [{ harness: 'codex', model: { id: 'gpt-6.3-astra' }, effort: 'persistent' }] };

async function sessionEffort(page: Page, name: string) {
  await plainSession(page.getByRole('button', { name: '在 work 新建会话', exact: true }));
  const pane = page.locator('.conversation-pane[data-selected="true"]');
  const effort = pane.getByRole('button', { name: '选择 Effort', exact: true });
  const options = page.getByRole('listbox').getByRole('option');
  const pick = async (kind: string, option: string) => {
    await pane.getByRole('button', { name: kind, exact: true }).click();
    await page.getByRole('option', { name: option, exact: true }).click();
  };
  await pick('选择 Harness', 'Codex');
  await pick('选择模型', 'GPT-6.3 Astra');
  await effort.click();
  await expect(options).toHaveText(seven);
  expect(await page.getByRole('listbox').evaluate(list => [list, list.parentElement!].map(box => box.scrollHeight - box.clientHeight))).toEqual([0, 0]);
  await expect(options.last()).toBeInViewport({ ratio: 1 });
  await shot(page, name);
  await options.last().click();
  await expect(effort).toHaveText('Effort 持续');
  await pick('选择模型', 'GPT-6.1 Luna');
  await effort.click();
  await expect(options).toHaveText(['低', '中', '高']);
  await page.keyboard.press('Escape');
}

async function agentEffort(page: Page, name: string) {
  await page.addInitScript(() => sessionStorage.setItem('polyforge.reload-place', '{"page":"agents"}'));
  await page.reload();
  await page.getByRole('button', { name: /^夜里优化性能/ }).click();
  const agent = page.getByRole('region', { name: '智能体详情' });
  const effort = agent.getByRole('combobox', { name: 'Effort', exact: true }), model = agent.getByRole('combobox', { name: '模型', exact: true });
  const names = ['跟随主机设置', ...five, '极限', '持续'];
  await expect(effort.locator('option')).toHaveText(names);
  await expect(agent.getByText(persistentNote, { exact: true })).toBeVisible();
  await effort.selectOption('ultra');
  await expect(agent.getByText(ultraNote, { exact: true })).toBeVisible();
  await expect(agent.getByText(persistentNote, { exact: true })).toHaveCount(0);
  await shot(page, name);
  await model.selectOption({ label: 'GPT-6.1 Luna' });
  await expect(effort).toHaveValue('');
  await expect(effort.locator('option')).toHaveText(['跟随主机设置', '低', '中', '高']);
  await model.selectOption('');
  await expect(effort.locator('option')).toHaveText(names);
}

test('ultra and persistent are for a session and an agent, not for the defaults of the host', async ({ page }) => {
  await reset(page, { harnesses: installed, workspaces, agents: [nightly],
    settings: { cells: [], tiers: [{ id: 'default', name: 'default', candidates: ['codex:gpt-6.3-astra:max'], builtin: true }], canWriteTiers: true } });
  await hostSettings(page);
  await signIn(page);
  await sessionEffort(page, '电脑-会话七档');
  await agentEffort(page, '电脑-智能体极限');
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await pickSettings(page, 'Harness', 'Codex');
  await settingsTab(page, '默认值').click();
  await expect(section(page, '默认值').getByRole('combobox', { name: '思考', exact: true }).locator('option')).toHaveText(['沿用原生默认值', ...five]);
  await goToSettings(page, '此主机');
  await settingsTab(page, '默认模型').click();
  await settingsPage(page).getByRole('button', { name: '选择 Effort', exact: true }).first().click();
  await expect(page.getByRole('listbox').getByRole('option')).toHaveText(['默认', ...five]);
});

test.describe('on a phone', () => {
  test.use({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });

  async function openOnPhone(page: Page) {
    await signIn(page);
    await page.getByRole('button', { name: '会话导航', exact: true }).click();
    await page.getByRole('button', { name: '设置', exact: true }).click();
    await settingsNav(page).getByRole('button', { name: 'Harness', exact: true }).click();
    await settingsDialog(page).getByRole('navigation', { name: 'Harness 列表' }).getByRole('button', { name: 'Codex', exact: true }).click();
  }
  const fits = async (page: Page) => expect(await settingsPage(page).evaluate(element => element.scrollWidth - element.clientWidth)).toBe(0);

  test('the context limit of Codex can be set, and fits', async ({ page }) => {
    await reset(page, { harnesses: installed });
    const { defaults } = await hostSettings(page);
    await openOnPhone(page);
    const limit = section(page, '默认值').getByRole('combobox', { name: '新会话上下文上限', exact: true });
    await limit.selectOption('max');
    await expect.poll(() => defaults).toEqual([{ harness: 'codex', field: 'context', value: 'max' }]);
    await expect(limit).toHaveValue('max');
    await section(page, '默认值').getByText(contextNote, { exact: true }).scrollIntoViewIfNeeded();
    await fits(page);
    await shot(page, '手机-上下文上限');
  });

  test('ultra and persistent fit: every level at once, and no sideways scroll', async ({ page }) => {
    await reset(page, { harnesses: installed, workspaces, agents: [nightly] });
    await hostSettings(page);
    await signIn(page);
    const sideways = () => page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
    await page.getByRole('button', { name: '会话导航', exact: true }).click();
    await sessionEffort(page, '手机-会话七档');
    expect(await sideways()).toBe(0);
    await agentEffort(page, '手机-智能体极限');
    expect(await sideways()).toBe(0);
  });

  test('Codex before it is installed says what the installation brings', async ({ page }) => {
    await reset(page, { harnesses: { ...installed, codex: 'missing' } });
    await hostSettings(page);
    await openOnPhone(page);
    await expect(section(page, '安装状态')).toContainText('未检测到 Codex。');
    await expect(section(page, '安装状态').getByRole('button', { name: '初始化 Codex', exact: true })).toBeVisible();
    await expect(section(page, '授权状态（登录）')).toHaveText(/安装 Codex 后可登录$/);
    await fits(page);
    await shot(page, '手机-没装');
  });

  test('an installed Codex: how it signs in, its models, defaults and variables, and no MCP or gateway', async ({ page }) => {
    await reset(page, { harnesses: installed });
    await hostSettings(page);
    await openOnPhone(page);
    await expect(section(page, '安装状态')).toContainText('ChatGPT 或 API key 登录');
    await expect(settingsPage(page).getByRole('button', { name: /网关|添加连接/ })).toHaveCount(0);
    await expect(section(page, 'MCP')).toHaveCount(0);
    await shot(page, '手机-安装与登录');
    const models = section(page, '模型列表管理');
    await models.getByText(/^Codex 原生目录/).click();
    await expect(models.getByText('思考档位按会话选择', { exact: true })).toHaveCount(3);
    await models.getByText('GPT-6.1 Luna', { exact: true }).click();
    await expect(models.getByRole('list', { name: '目录报告的思考档位' }).getByRole('listitem')).toHaveText(['低', '中', '高']);
    await fits(page);
    await shot(page, '手机-模型');
    await expect(section(page, '默认值').getByRole('combobox', { name: '新会话默认模型', exact: true })).toHaveValue('gpt-6.1-sol');
    await expect(section(page, '默认值').getByRole('combobox', { name: '新会话默认思考档位', exact: true })).toBeVisible();
    const env = section(page, '环境变量');
    await expect(env).toContainText('Codex 暂不支持在主机环境变量中配置。');
    await env.scrollIntoViewIfNeeded();
    await fits(page);
    await shot(page, '手机-默认值和环境变量');
  });
});
