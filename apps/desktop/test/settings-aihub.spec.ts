// carries: apps/desktop/src/renderer/pages/ConfigSections.tsx, packages/ui/src/settings/config-editors.tsx, packages/ui/src/workspace/workspace-editor.tsx, packages/ui/src/settings/read/workstation-settings-client.ts, apps/desktop/src/renderer/settings/SettingsAihub.tsx, packages/ui/src/settings/settings/settings-aihub.css, apps/desktop/src/renderer/settings/SettingsPolyforge.tsx, packages/ui/src/kit/client-state.ts, packages/ui/src/settings/settings/SettingsProjects.tsx, apps/desktop/src/renderer/settings/SettingsWorkspaces.tsx, packages/ui/src/workspace/WorkspaceAdd.tsx, apps/desktop/src/renderer/pages/WorkspaceDialog.tsx, packages/ui/src/kit/ScopePicker.tsx, packages/ui/src/kit/aihub-label.ts, packages/ui/src/settings/settings/projects-client.ts, packages/contract/src/wire/client/workspace-wire.ts
import { expect, test } from '@playwright/test';
import type { Page, TestInfo } from '@playwright/test';
import { aihubRows, expectSettingsPage, goToSettings } from './settings-nav.ts';
import { scopeChoices } from './scope-picker.ts';

// 设置 → AIHub with the host's built-in AIHub: its row and details, the empty state, the 项目 tab's group and the
// workspace binding. The fixture answers GET /api/settings and the built-in AIHub's state in the workspace index and the
// projects read as the station does (test/fixture.mjs createAihub).

const settings = (page: Page) => page.getByRole('dialog', { name: '设置', exact: true });
const list = (page: Page) => settings(page).getByRole('navigation', { name: 'AIHub 列表', exact: true });
const detail = (page: Page) => settings(page).getByRole('region', { name: 'AIHub 详情', exact: true });
/** A row's value on the details (ui.tsx Row), by its label. */
const fact = (page: Page, label: string) => detail(page).locator('.pf-settings-row')
  .filter({ has: page.locator('.pf-settings-row-label', { hasText: new RegExp(`^${label}$`) }) }).locator('.pf-settings-row-control');
/** AIHub's 连接 (its 详情 tab) and 项目, and 工作空间: the page names of 设置 (settings-nav.ts). */
const tab = (name: 'AIHub' | '项目' | '工作空间') => name === 'AIHub' ? '连接' : name;

const cell = (id: string, extra: Record<string, unknown> = {}) => ({ id, name: id, state: 'serving', limit: 0, effectiveLimit: 8,
  workspaces: [], ...extra });
const placeholder = cell('default', { state: 'degraded', identity: 'placeholder', server: 'http://localhost:8420/' });
const builtinCell = (state = 'serving') => cell('default', { state, identity: 'builtin', server: 'http://localhost:8420/' });
const publicCell = cell('public', { server: 'https://hub.example.test/' });
const running = { state: 'running' };

async function open(page: Page, options: Record<string, unknown>, which: 'AIHub' | '项目' | '工作空间' = 'AIHub') {
  expect((await page.request.post('/__fixture/reset', { data: options })).ok()).toBe(true);
  await page.goto('/');
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密码').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await goToSettings(page, tab(which));
}

/** The settings dialog in the light and the dark theme (the page follows the system's until one is chosen). */
async function shoot(page: Page, testInfo: TestInfo, name: string) {
  for (const scheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    await settings(page).screenshot({ path: testInfo.outputPath(`aihub-${name}-${scheme}.png`) });
  }
  await page.emulateMedia({ colorScheme: 'light' });
}

test.use({ viewport: { width: 1280, height: 900 } });

test('a connection edits its heartbeat with the displayed section version and refreshes a conflict', async ({ page }) => {
  const writes: unknown[] = [];
  let cas = 'first';
  await page.route('**/api/settings', route => route.fulfill({ json: { cells: [publicCell], canWriteCells: true,
    config: { host: { value: {}, cas: 'host' }, workspace: {}, hub: { public: { cas,
      value: { server: 'https://hub.example.test/', heartbeat_every: cas === 'first' ? '30s' : '50s' } } } } } }));
  await page.route('**/api/settings/config', route => {
    writes.push(route.request().postDataJSON());
    cas = 'second';
    return route.fulfill({ status: 409, json: { error: '配置已更新' } });
  });
  await open(page, {});
  const heartbeat = settings(page).getByRole('textbox', { name: '心跳间隔' });
  await expect(heartbeat).toHaveValue('30s');
  await heartbeat.fill('45s');
  await heartbeat.press('Enter');
  await expect(heartbeat).toHaveValue('50s');
  await expect(page.locator('.desktop-toast').filter({ hasText: '配置已更新' })).toBeVisible();
  expect(writes).toEqual([{ kind: 'hub', id: 'public', cas: 'first', patch: { heartbeat_every: '45s' } }]);
});

test('project settings lock the pending field, use workspace CAS and show the saved revision', async ({ page }) => {
  const path = '/fixture/work';
  const writes: unknown[] = [];
  const hold = Promise.withResolvers<void>();
  let cas = 'workspace-a';
  await page.route('**/api/settings', route => route.fulfill({ json: { cells: [publicCell], canWriteCells: true,
    config: { host: { value: {}, cas: 'host' }, hub: {}, workspace: { [path]: { cas, value: { name: 'work',
      project: { web: { hub: 'public', butler: { auto_start: cas !== 'workspace-a' } } } } } } } } }));
  await page.route('**/api/settings/config', async route => {
    writes.push(route.request().postDataJSON());
    await hold.promise;
    cas = 'workspace-b';
    await route.fulfill({ json: { kind: 'project' } });
  });
  await open(page, { workspaces: { cells: [{ profile: 'public', state: 'serving', configHash: 'binding' }],
    list: [{ name: 'work', path, bindings: [{ profile: 'public', projects: ['web'] }] }] } }, '工作空间');
  await settings(page).getByRole('tab', { name: '项目绑定' }).click();
  const auto = settings(page).getByRole('checkbox', { name: '管家自动启动' });
  await expect(auto).not.toBeChecked();
  await auto.click();
  try { await expect(auto).toBeDisabled(); } finally { hold.resolve(); }
  await expect(auto).toBeChecked();
  const step = settings(page).getByRole('textbox', { name: '添加步骤设置' });
  await step.fill('build');
  await step.press('Enter');
  const models = settings(page).getByRole('textbox', { name: '步骤模型', exact: true });
  await models.fill('pi:test-model');
  await models.press('Enter');
  await expect.poll(() => writes).toEqual([
    { kind: 'project', name: 'web', path, cas: 'workspace-a', patch: { butler: { auto_start: true } } },
    { kind: 'project', name: 'web', path, cas: 'workspace-b', patch: { step: { build: { models: ['pi:test-model'] } } } },
  ]);
});

test('host fields only write in the writable host scope, without duplicating capacity controls', async ({ page }) => {
  const writes: unknown[] = [];
  let canWriteCapacity = false;
  await page.route('**/api/settings', route => route.fulfill({ json: {
    cells: [publicCell], canWriteCells: true, canWriteCapacity,
    capacity: { cpus: 8, memoryMiB: 4096, rows: ['max_jobs', 'max_tasks', 'heavy_slots', 'heavy_load_threshold']
      .map(key => ({ key, value: null, default: 2 })) },
    config: { host: { value: { command_path: ['/bin'] }, cas: 'host-a' }, hub: {}, workspace: {} },
  } }));
  await page.route('**/api/settings/config', async route => {
    writes.push(route.request().postDataJSON());
    await route.fulfill({ json: { kind: 'host' } });
  });
  await open(page, {});
  await goToSettings(page, '此主机');
  const field = settings(page).getByRole('textbox', { name: '命令路径', exact: true });
  await expect(field).toHaveValue('/bin');
  await expect(field).toBeDisabled();
  await expect(settings(page).getByLabel('工单并发上限', { exact: true })).toHaveCount(0);
  canWriteCapacity = true;
  await page.reload();
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await goToSettings(page, '此主机');
  await field.fill('/local/bin\n/bin');
  await field.press('Enter');
  await expect.poll(() => writes).toEqual([{ kind: 'host', cas: 'host-a', patch: { command_path: ['/local/bin', '/bin'] } }]);
});

test('no AIHub at all: the empty state opens the add form; the placeholder is never listed', async ({ page }, testInfo) => {
  await open(page, { settings: { cells: [placeholder], canAddCells: true, canWriteCells: true } });
  const empty = settings(page).getByRole('region', { name: '此主机还没有 AIHub', exact: true });
  await expect(empty.getByRole('heading', { name: '此主机还没有 AIHub' })).toBeVisible();
  await expect(settings(page).getByText('default · 降级')).toHaveCount(0);
  await expect(settings(page).getByText(/default（默认 AIHub）/)).toHaveCount(0);
  await shoot(page, testInfo, 'empty');

  // 「添加外部 AIHub」 opens the add form in place.
  await empty.getByRole('button', { name: '添加外部 AIHub', exact: true }).click();
  const form = settings(page).getByRole('group', { name: '添加 AIHub', exact: true });
  await expect(form.getByRole('textbox', { name: 'AIHub ID', exact: true })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(form).toHaveCount(0);
  await expect(empty.getByRole('button', { name: '启动内置 AIHub', exact: true })).toHaveCount(0);
});

test('running: the built-in AIHub is first with its details; no token or remove, its limits stay editable', async ({ page }, testInfo) => {
  await open(page, { settings: { cells: [builtinCell(), publicCell], canAddCells: true, canWriteCells: true }, aihub: { view: running } });
  const rows = aihubRows(page);
  await expect(rows).toHaveCount(2);
  await expect(rows.first()).toContainText('内置 AIHub仅主机内部 · localhost:8420');
  await expect(rows.first()).toHaveAttribute('aria-pressed', 'true');
  await expect(rows.nth(1)).toContainText('public');
  await expect(detail(page).getByRole('heading', { name: /^内置 AIHub/ })).toBeVisible();
  const facts = detail(page).getByRole('region', { name: /^概况/ }).locator('.pf-settings-row-control');
  await expect(facts).toHaveText(['仅主机内部 · localhost:8420']);
  // Its section names what it holds, the AIHub being the page's (UI-COPY A23); the list has no title of its own.
  const config = detail(page).getByRole('region', { name: /^运行参数/ });
  await expect(config.getByRole('textbox', { name: '并发上限', exact: true })).toBeVisible();
  await expect(settings(page).getByRole('heading', { name: 'AIHub 列表' })).toHaveCount(0);
  await expect(config.getByLabel('AIHub 密钥')).toHaveCount(0);
  await expect(detail(page).getByRole('button', { name: '移除 AIHub' })).toHaveCount(0);
  await expect(detail(page).getByRole('button', { name: '停止', exact: true })).toHaveCount(0);
  await shoot(page, testInfo, 'running');
  // Another AIHub's details are as before.
  await rows.nth(1).click();
  await expect(detail(page).getByRole('heading', { name: /^AIHub public/ })).toBeVisible();
  await expect(detail(page).getByLabel('AIHub 密钥')).toBeVisible();
});

// 「工单执行」 says why pf keeps a Cell from running work items and how to open it (settings-service.ts
// executionDisabledReason); a reason the host has no code for reads 已禁用 alone. No workspace mapped: 「去工作空间映射 ›」
// opens 工作空间 (S11). Every AIHub runs on the Settings › Harness credentials, so no credential source row shows.
const executionCases: { reason?: string; disabled?: boolean; value: string; fix?: string }[] = [
  { reason: 'engine-down', value: '已禁用：执行引擎未运行', fix: '按页顶原因修正后，执行引擎会自动恢复。' },
  { reason: 'no-workspace', value: '已禁用：没有映射工作空间' },
  { value: '已禁用' },
  { disabled: false, value: '正常' },
];
for (const { reason, disabled = true, value, fix } of executionCases) {
  test(`工单执行 「${value}」 ${fix ? 'with its fix' : 'alone'}`, async ({ page }, testInfo) => {
    await open(page, { settings: { cells: [builtinCell(), cell('team', { server: 'https://team.example.test/', executionDisabled: disabled,
      ...(reason && { executionDisabledReason: reason }) })], canAddCells: true, canWriteCells: true }, aihub: { view: running } });
    await aihubRows(page).filter({ hasText: 'team' }).click();
    await expect(fact(page, '工单执行')).toContainText(value);
    const row = detail(page).locator('.pf-settings-row').filter({ has: page.locator('.pf-settings-row-label', { hasText: '工单执行' }) });
    if (fix) await expect(row.locator('.pf-settings-help')).toHaveText(fix);
    else await expect(row.locator('.pf-settings-help')).toHaveCount(0);
    await expect(detail(page).getByText(/pf --profile/)).toHaveCount(0);
    await expect(detail(page).getByText(/模型凭据来源|重启主机/)).toHaveCount(0);
    if (reason === 'no-workspace') {
      await shoot(page, testInfo, 'execution-disabled');
      await row.getByRole('button', { name: '去工作空间映射 ›' }).click();
      await expect(settings(page).getByRole('heading', { name: '工作空间', exact: true })).toBeVisible();
      await expectSettingsPage(page, tab('工作空间'));
    } else await expect(detail(page).getByRole('button', { name: '去工作空间映射 ›' })).toHaveCount(0);
  });
}

test('a default Cell pointed at another AIHub is listed as it was, with no built-in row', async ({ page }, testInfo) => {
  await open(page, { settings: { cells: [cell('default', { server: 'https://other.example.test/' })], canAddCells: true, canWriteCells: true } });
  await expect(aihubRows(page)).toHaveText([/^default/]);
  await expect(settings(page).getByText(/默认 AIHub/)).toHaveCount(0);
  await shoot(page, testInfo, 'foreign');
});

test('项目: the built-in AIHub\'s group comes first; stopped, it says so and offers no 「新建项目」', async ({ page }, testInfo) => {
  const users = [{ id: 'usr_owner', name: '张三', type: 'human', admin: true }, { id: 'usr_me', name: '张三', type: 'human' }];
  await open(page, { settings: { cells: [builtinCell('degraded'), publicCell], canAddCells: true, canWriteCells: true },
    aihub: { view: { state: 'stopped' } }, projects: { users, cells: [
    { profile: 'public', state: 'serving', server: 'https://hub.example.test', me: 'usr_me',
      projects: [{ name: 'polyforge', members: [['usr_me', 'maintainer']] }] },
    { profile: 'default', state: 'degraded', server: 'http://localhost:8420', me: 'usr_owner', builtin: true, projects: [] },
  ] } }, '项目');
  // The AIHub list's first row is the built-in AIHub, picked: its 项目 tab is its group (dev.31 SETLAYOUT).
  await expect(aihubRows(page).first()).toContainText('内置 AIHub');
  await expect(aihubRows(page).first()).toHaveAttribute('aria-pressed', 'true');
  const builtin = settings(page).getByRole('region', { name: '内置 AIHub', exact: true });
  await expect(builtin).toContainText('内置 AIHub 已停止，启动后可管理项目。');
  await expect(builtin.getByRole('button', { name: '新建项目' })).toHaveCount(0);
  await expect(builtin.getByRole('button', { name: '启动内置 AIHub', exact: true })).toHaveCount(0);
  await settings(page).screenshot({ path: testInfo.outputPath('aihub-projects-stopped.png') });
});

test('工作空间: the built-in AIHub is first and greyed with its reason while stopped; the placeholder is not offered', async ({ page }, testInfo) => {
  const spaces = (cells: unknown[]) => ({ cells, list: [{ path: '/fixture/work', name: 'work',
    bindings: [{ profile: 'default', projects: ['notes'] }] }] });
  await open(page, { aihub: { view: { state: 'stopped' } }, workspaces: spaces([
    { profile: 'public', state: 'serving', configHash: 'sha-p' },
    { profile: 'default', state: 'degraded', configHash: 'sha-d', builtin: 'stopped' },
  ]) }, '工作空间');
  await settings(page).getByRole('region', { name: '工作空间详情' }).getByRole('tab', { name: '项目绑定', exact: true }).click();
  const sections = settings(page).getByRole('region', { name: '工作空间详情' }).locator('.pf-settings-binding');
  await expect(sections).toHaveCount(2);
  await expect(sections.first()).toHaveAccessibleName('内置 AIHub');
  await expect(sections.first()).toContainText('已停止');
  await expect(sections.first().getByRole('note')).toHaveText('内置 AIHub 已停止，启动后可选择它的项目。');
  await expect(sections.first().getByRole('checkbox', { name: 'notes' })).toBeDisabled();
  await expect(sections.first().getByRole('checkbox', { name: 'notes' })).toBeChecked();
  await expect(sections.nth(1)).toHaveAccessibleName('AIHub public');
  await settings(page).screenshot({ path: testInfo.outputPath('aihub-workspace-stopped.png') });
});

test('工作空间: pf\'s placeholder default is not offered for binding', async ({ page }) => {
  const spaces = (cells: unknown[]) => ({ cells, list: [{ path: '/fixture/work', name: 'work', bindings: [] }] });
  await open(page, { aihub: { view: { supported: true, identity: 'placeholder', enabled: false, state: 'disabled' } }, workspaces: spaces([
    { profile: 'default', state: 'degraded', configHash: 'sha-d', placeholder: true },
    { profile: 'public', state: 'serving', configHash: 'sha-p' },
  ]) }, '工作空间');
  await settings(page).getByRole('region', { name: '工作空间详情' }).getByRole('tab', { name: '项目绑定', exact: true }).click();
  const only = settings(page).getByRole('region', { name: '工作空间详情' }).locator('.pf-settings-binding');
  await expect(only).toHaveCount(1);
  await expect(only.first()).toHaveAccessibleName('AIHub public');
});

// D1 (owner 2026-12-02) and Q8 #10: a project of the built-in AIHub reads 「内置 AIHub·项目」, any other Cell's as before.
test('the built-in AIHub reads 「内置 AIHub」 wherever its projects are named: the data views\' scope', async ({ page }) => {
  await open(page, { aihub: { view: running }, workspaces: {
    cells: [{ profile: 'default', state: 'serving', configHash: 'sha-d', builtin: 'running' }, { profile: 'public', state: 'serving', configHash: 'sha-p' }],
    candidates: { default: [{ name: 'notes' }], public: [{ name: 'web' }] },
    list: [{ path: '/fixture/work', name: 'work', bindings: [{ profile: 'default', projects: ['notes'] }, { profile: 'public', projects: ['web'] }] }],
  } }, '工作空间');
  await settings(page).getByRole('button', { name: '关闭设置', exact: true }).click();

  const rail = page.getByRole('complementary', { name: '会话导航' });
  await rail.getByRole('button', { name: '记忆', exact: true }).click();
  expect(Object.values(await scopeChoices(page))).toEqual([['内置 AIHub·notes', 'public.web']]);
});

// 连接's AIHub details (dev.30): its name and state as the title, the config file a row (K26), removal in 危险操作 behind a
// confirm whose refusal stays in it (K17, CU8), and the mappings each with 「编辑 ›」 to its workspace.
test('a team AIHub\'s details: 配置文件 a row, 编辑 › to a mapping\'s workspace, and 移除 in 危险操作 behind a confirm that keeps its refusal', async ({ page }, testInfo) => {
  await open(page, { settings: { cells: [builtinCell(), cell('public', { server: 'https://hub.example.test/',
    configPath: '/home/pf/.config/polyforge/config.toml', workspaces: ['/fixture/work'] })], canAddCells: true, canWriteCells: true },
  aihub: { view: running }, workspaces: { cells: [{ profile: 'public', state: 'serving', configHash: 'sha-p' }],
    list: [{ path: '/fixture/work', name: 'work', bindings: [{ profile: 'public', projects: ['web'] }] }] } });
  await aihubRows(page).filter({ hasText: 'public' }).click();
  await expect(detail(page).getByRole('heading', { name: /^AIHub public/ })).toContainText('运行中');
  await expect(fact(page, '配置文件')).toHaveText('/home/pf/.config/polyforge/config.toml');
  await expect(detail(page).getByText('查看配置位置')).toHaveCount(0);
  await expect(detail(page).getByText(/运行 · .* 排队/)).toHaveCount(0);
  const danger = detail(page).getByRole('region', { name: '危险操作', exact: true });
  const remove = danger.getByRole('button', { name: '移除 AIHub', exact: true });
  await expect(remove).toHaveAttribute('data-kind', 'secondary');
  await expect(remove).toHaveAttribute('data-size', 'small');
  await shoot(page, testInfo, 'team-details');
  await remove.click();
  const confirm = page.getByRole('dialog', { name: '移除 AIHub public？' });
  await expect(confirm.getByRole('listitem')).toHaveText(['停止此 AIHub，删除地址、密钥和映射。', '本机历史保留。',
    '有工单或任务时会被拒绝，不做更改。']);
  await expect(confirm.locator('code')).toHaveCount(0);
  await expect(confirm.getByRole('button', { name: '移除', exact: true })).toHaveAttribute('data-kind', 'danger');
  // The fixture has no remove route: the host's refusal stays in the dialog, which stays open.
  await confirm.getByRole('button', { name: '移除', exact: true }).click();
  await expect(confirm.getByRole('alert')).not.toHaveText('');
  await confirm.getByRole('button', { name: '取消', exact: true }).click();
  await expect(confirm).toHaveCount(0);
  // 编辑 › opens the mapping's workspace on 工作空间.
  const mappings = detail(page).getByRole('region', { name: '工作空间映射', exact: true });
  await expect(mappings).toContainText('web');
  await mappings.getByRole('button', { name: '编辑 ›', exact: true }).click();
  await expectSettingsPage(page, tab('工作空间'));
  await expect(settings(page).getByRole('region', { name: '工作空间详情' }).getByRole('heading', { name: 'work', exact: true })).toBeVisible();
});
