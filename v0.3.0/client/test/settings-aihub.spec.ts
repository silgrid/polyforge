// carries: v0.3.0/client/src/renderer/settings/SettingsAihub.tsx, v0.3.0/client/src/renderer/settings/aihub-client.ts, v0.3.0/client/src/renderer/settings/settings-aihub.css, v0.3.0/client/src/renderer/settings/SettingsPolyforge.tsx, v0.3.0/client/src/renderer/settings/SettingsProjects.tsx, v0.3.0/client/src/renderer/settings/SettingsWorkspaces.tsx, v0.3.0/client/src/renderer/WorkspaceAdd.tsx, v0.3.0/client/src/renderer/ScopePicker.tsx, v0.3.0/client/src/renderer/aihub-label.ts, v0.3.0/client/src/renderer/settings/projects-client.ts, v0.3.0/client/src/shared/bundle-update-reasons.ts, v0.3.0/client/src/shared/workspace-wire.ts
import { expect, test } from '@playwright/test';
import type { Page, TestInfo } from '@playwright/test';
import { scopeChoices } from './scope-picker.ts';

// 设置 → Polyforge with the host's built-in AIHub (polyforge#286 P1): the AIHub tab in each of its states, the empty
// state, start and stop (a stop asks first), the 项目 tab's group and the workspace binding. The fixture answers
// GET/POST /api/host/aihub and GET /api/settings as the station does (test/fixture.mjs createAihub).

const settings = (page: Page) => page.getByRole('dialog', { name: '设置', exact: true });
const list = (page: Page) => settings(page).getByRole('navigation', { name: 'AIHub 列表', exact: true });
const detail = (page: Page) => settings(page).getByRole('region', { name: 'AIHub 详情', exact: true });
const info = (page: Page) => detail(page).getByRole('definition');
const tab = (page: Page, name: 'AIHub' | '项目' | '工作空间') =>
  settings(page).getByRole('navigation', { name: 'Polyforge 配置' }).getByRole('button', { name, exact: true });
type Trace = { method: string; pathname: string; action?: string }[];

const admin = { userId: 'usr_owner', displayName: '张三', login: 'zhang' };
const cell = (id: string, extra: Record<string, unknown> = {}) => ({ id, name: id, state: 'serving', limit: 0, effectiveLimit: 8,
  stepTimeout: null, stallWindow: null, workspaces: [], ...extra });
const placeholder = cell('default', { state: 'degraded', identity: 'placeholder', server: 'http://localhost:8420/' });
const builtinCell = (state = 'serving') => cell('default', { state, identity: 'builtin', server: 'http://localhost:8420/' });
const publicCell = cell('public', { server: 'https://hub.example.test/' });
const running = { supported: true, identity: 'builtin', enabled: true, state: 'running', admin, dataPath: '/srv/polyforge/station/aihub/data',
  usage: { dataBytes: 3_670_016, snapshotBytes: 1_048_576, measuredAt: '2026-12-02T01:00:00Z' },
  snapshots: [{ name: '20261201T080000Z-0.3.0-dev.24-to-0.3.0-dev.25', createdAt: '2026-12-01T08:00:00Z', kind: 'upgrade',
    from: '0.3.0-dev.24', to: '0.3.0-dev.25' }] };

async function open(page: Page, options: Record<string, unknown>, which: 'AIHub' | '项目' | '工作空间' = 'AIHub') {
  expect((await page.request.post('/__fixture/reset', { data: options })).ok()).toBe(true);
  await page.goto('/');
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密码').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await settings(page).getByRole('navigation', { name: '设置分类' }).getByRole('button', { name: 'Polyforge', exact: true }).click();
  await tab(page, which).click();
}

async function actions(page: Page) {
  const trace: Trace = await (await page.request.get('/__fixture/trace')).json();
  return trace.filter(call => call.pathname === '/api/host/aihub' && call.method === 'POST').map(call => call.action);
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

test('no AIHub at all: the empty state starts the built-in one or opens the add form; the placeholder is never listed', async ({ page }, testInfo) => {
  await open(page, { settings: { cells: [placeholder], canAddCells: true, canWriteCells: true },
    aihub: { view: { supported: true, identity: 'placeholder', enabled: false, state: 'disabled' } } });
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

  await empty.getByRole('button', { name: '启动内置 AIHub', exact: true }).click();
  await expect(list(page).getByRole('button').first()).toContainText('内置 AIHub');
  await expect(list(page).getByRole('button').first()).toContainText('运行中');
  await expect(info(page).nth(1)).toHaveText('张三（zhang）');
  expect(await actions(page)).toEqual(['start']);
});

test('a host without the route (an older one) shows no built-in AIHub; the empty state only adds an external one', async ({ page }) => {
  await open(page, { settings: { cells: [placeholder], canAddCells: true, canWriteCells: true } });
  const empty = settings(page).getByRole('region', { name: '此主机还没有 AIHub', exact: true });
  await expect(empty.getByRole('button', { name: '添加外部 AIHub', exact: true })).toBeVisible();
  await expect(empty.getByRole('button', { name: '启动内置 AIHub', exact: true })).toHaveCount(0);
});

test('an image too old for the built-in AIHub (launcher-outdated) says to update the host image instead of offering a start', async ({ page }, testInfo) => {
  await open(page, { settings: { cells: [placeholder], canAddCells: true, canWriteCells: true },
    aihub: { view: { supported: false, identity: 'placeholder', enabled: false, state: 'disabled', reason: 'launcher-outdated' } } });
  const empty = settings(page).getByRole('region', { name: '此主机还没有 AIHub', exact: true });
  await expect(empty.getByRole('button', { name: '启动内置 AIHub', exact: true })).toHaveCount(0);
  await expect(empty.getByRole('note')).toHaveText(
    '主机镜像太旧，不支持内置 AIHub。请先更新主机镜像：Mac 本机安装新版 Polyforge 应用，Linux 主机用新的主机安装包运行 install-workstation.sh --upgrade。');
  await expect(empty.getByRole('button', { name: '添加外部 AIHub', exact: true })).toBeEnabled();
  await shoot(page, testInfo, 'launcher-outdated');
});

test('running: the built-in AIHub is first with its details; no token or remove, its limits stay editable', async ({ page }, testInfo) => {
  await open(page, { settings: { cells: [builtinCell(), publicCell], canAddCells: true, canWriteCells: true }, aihub: { view: running } });
  const rows = list(page).getByRole('button');
  await expect(rows).toHaveCount(2);
  await expect(rows.first()).toContainText('内置 AIHub仅主机内部 · localhost:8420');
  await expect(rows.first()).toContainText('运行中');
  await expect(rows.first()).toHaveAttribute('aria-pressed', 'true');
  await expect(rows.nth(1)).toContainText('public');
  await expect(detail(page).getByRole('heading', { name: '内置 AIHub', exact: true })).toBeVisible();
  const facts = detail(page).getByRole('definition');
  await expect(facts).toHaveText(['运行中', '张三（zhang）', '仅主机内部 · localhost:8420', '/srv/polyforge/station/aihub/data',
    '数据 3.5 MB · 快照 1.0 MB', /^\d{4}-\d\d-\d\d \d\d:\d\d · 升级前（0\.3\.0-dev\.24 → 0\.3\.0-dev\.25）$/]);
  const config = detail(page).getByRole('region', { name: 'AIHub 配置', exact: true });
  await expect(config.getByRole('textbox', { name: 'AIHub 并发上限', exact: true })).toBeVisible();
  await expect(config.getByLabel('AIHub Token')).toHaveCount(0);
  await expect(detail(page).getByRole('button', { name: '移除 AIHub' })).toHaveCount(0);
  await expect(detail(page).getByRole('button', { name: '停止', exact: true })).toBeEnabled();
  await shoot(page, testInfo, 'running');
  // Another AIHub's details are as before.
  await rows.nth(1).click();
  await expect(detail(page).getByRole('heading', { name: 'AIHub 详情' })).toBeVisible();
  await expect(detail(page).getByLabel('AIHub Token')).toBeVisible();
});

// 「工单执行」 says why pf keeps a Cell from running work items and how to open it (settings-service.ts
// executionDisabledReason); a reason the host has no code for reads 已禁用 alone.
const restartFix = '在主机终端执行 pf --profile team config set model.source shared-default，然后重启主机（Mac 本机：退出应用再打开；Linux：重启主机容器），这个 AIHub 就能执行工单。';
const executionCases: { reason?: string; disabled?: boolean; value: string; fix?: string }[] = [
  { reason: 'no-model-source', value: '已禁用：未声明模型凭据来源', fix: restartFix },
  { reason: 'model-source-unusable', value: '已禁用：声明的模型凭据来源不可用', fix: restartFix },
  { reason: 'no-workspace', value: '已禁用：没有映射工作空间',
    fix: '在侧栏工作空间的「⋯ → 配置项目」里选这个 AIHub 的项目，映射后即可执行工单，不用重启主机。' },
  { value: '已禁用' },
  { disabled: false, value: '正常' },
];
for (const { reason, disabled = true, value, fix } of executionCases) {
  test(`工单执行 「${value}」 ${fix ? 'with its fix' : 'alone'}`, async ({ page }, testInfo) => {
    await open(page, { settings: { cells: [builtinCell(), cell('team', { server: 'https://team.example.test/', executionDisabled: disabled,
      ...(reason && { executionDisabledReason: reason }) })], canAddCells: true, canWriteCells: true }, aihub: { view: running } });
    await list(page).getByRole('button').filter({ hasText: 'team' }).click();
    const facts = detail(page).locator('dl').first();
    await expect(facts.locator('dt', { hasText: '工单执行' }).locator('xpath=following-sibling::dd[1]')).toHaveText(value);
    const note = detail(page).getByRole('note').filter({ hasText: '执行工单' });
    if (fix) await expect(note).toHaveText(fix);
    else await expect(note).toHaveCount(0);
    if (reason === 'no-model-source') await shoot(page, testInfo, 'execution-disabled');
  });
}

// AHREV (owner D4): when a revert or a failed upgrade brought a snapshot back, the store it replaced went to quarantine
// (never deleted); the details say so in one line naming the newest one, and say nothing while quarantine is empty.
const quarantineCells = { cells: [builtinCell(), publicCell], canAddCells: true, canWriteCells: true };
const quarantineNote = (page: Page) => detail(page).getByRole('note').filter({ hasText: '隔离区' });

test('no line about quarantine while it is empty', async ({ page }, testInfo) => {
  await open(page, { settings: quarantineCells, aihub: { view: running } });
  await expect(detail(page).getByRole('heading', { name: '内置 AIHub', exact: true })).toBeVisible();
  await expect(detail(page).getByRole('definition').first()).toHaveText('运行中');
  await expect(quarantineNote(page)).toHaveCount(0);
  await shoot(page, testInfo, 'quarantine-none');
});

test('one line names the newest store quarantine holds; the hub is otherwise as before', async ({ page }, testInfo) => {
  const newest = '20261203T010203Z-before-20261202T000000Z-0.3.0-dev.25-to-0.3.0-dev.26';
  await open(page, { settings: quarantineCells, aihub: { view: { ...running, quarantine: [
    { name: '20261130T080000Z-0.3.0-dev.24-to-0.3.0-dev.25', createdAt: '2026-11-30T08:00:00Z' },
    { name: newest, createdAt: '2026-12-03T01:02:03Z' }, { name: 'by-hand' }] } } });
  await expect(quarantineNote(page)).toHaveText(`上次回退或升级失败时，已恢复升级前的快照；之后写入的工单、记忆移到了隔离区（${newest}），没有删除。`);
  await expect(quarantineNote(page)).toHaveCount(1);
  // A notice, not a failure: the hub still runs and its start/stop is as before.
  await expect(detail(page).getByRole('alert')).toHaveCount(0);
  await expect(detail(page).getByRole('button', { name: '停止', exact: true })).toBeEnabled();
  await shoot(page, testInfo, 'quarantine-one');
});

test('a stop asks first and says the data stays; a refusal names the work items; then it starts again', async ({ page }, testInfo) => {
  await open(page, { settings: { cells: [builtinCell(), publicCell], canAddCells: true, canWriteCells: true },
    aihub: { view: running, refuse: { stop: { code: 'aihub-busy', running: 1, pending: 2 } } } });
  const stop = detail(page).getByRole('button', { name: '停止', exact: true });
  await stop.click();
  const confirm = page.getByRole('dialog', { name: '停止内置 AIHub？' });
  await expect(confirm).toContainText('该 AIHub 的项目和工单暂不可用，数据保留。');
  await expect(confirm).toContainText('/srv/polyforge/station/aihub/data');
  await confirm.getByRole('button', { name: '取消' }).click();
  expect(await actions(page)).toEqual([]);

  await stop.click();
  await page.getByRole('dialog', { name: '停止内置 AIHub？' }).getByRole('button', { name: '停止', exact: true }).click();
  await expect(detail(page).getByRole('alert')).toContainText('内置 AIHub 还有 1 个运行中、2 个待办的工单，停止会打断它们。');
  expect(await actions(page)).toEqual(['stop']);

  await stop.click();
  await page.getByRole('dialog', { name: '停止内置 AIHub？' }).getByRole('button', { name: '停止', exact: true }).click();
  await expect(list(page).getByRole('button').first()).toContainText('已停止');
  await expect(detail(page).getByRole('definition').first()).toHaveText('已停止 · 数据保留');
  await expect(detail(page).getByText('已停止，数据保留。启动后恢复项目和工单。')).toBeVisible();
  await shoot(page, testInfo, 'stopped');
  await detail(page).getByRole('button', { name: '启动', exact: true }).click();
  await expect(list(page).getByRole('button').first()).toContainText('运行中');
  expect(await actions(page)).toEqual(['stop', 'stop', 'start']);
});

test('a slow start shows 启动中 and follows the hub until it runs', async ({ page }, testInfo) => {
  await open(page, { settings: { cells: [builtinCell('degraded'), publicCell], canAddCells: true, canWriteCells: true },
    aihub: { slow: true, view: { ...running, enabled: false, state: 'stopped' } } });
  await detail(page).getByRole('button', { name: '启动', exact: true }).click();
  await expect(list(page).getByRole('button').first()).toContainText('启动中');
  await expect(detail(page).getByRole('button', { name: '正在启动…' })).toBeDisabled();
  await shoot(page, testInfo, 'starting');
  expect((await page.request.post('/__fixture/aihub', { data: { settle: true } })).ok()).toBe(true);
  await expect(list(page).getByRole('button').first()).toContainText('运行中');
});

test('failed: the reason in the page\'s words and the hub log\'s last lines', async ({ page }, testInfo) => {
  await open(page, { settings: { cells: [builtinCell('degraded')], canAddCells: true, canWriteCells: true },
    aihub: { view: { ...running, state: 'failed', reason: 'aihub-schema-newer',
      log: ['2026/12/02 01:00:00 aihub: opening store', '2026/12/02 01:00:00 aihub-schema-newer: store has [v0.99.0]'] } } });
  await expect(list(page).getByRole('button').first()).toContainText('故障');
  await expect(detail(page).getByRole('alert')).toHaveText('内置 AIHub 的数据比当前程序新（来自更高版本），为保护数据拒绝启动。请更新主机后再启动。');
  await expect(detail(page).getByText('日志末尾（2 行）')).toBeVisible();
  await expect(detail(page).locator('.pf-aihub-log pre')).toContainText('aihub-schema-newer: store has [v0.99.0]');
  await expect(detail(page).getByRole('button', { name: '停止', exact: true })).toBeEnabled();
  await shoot(page, testInfo, 'failed');
});

test('not started yet beside another AIHub: the built-in row is first, 未启用, its admin made at the first start', async ({ page }, testInfo) => {
  await open(page, { settings: { cells: [placeholder, publicCell], canAddCells: true, canWriteCells: true },
    aihub: { view: { supported: true, identity: 'placeholder', enabled: false, state: 'disabled' } } });
  const rows = list(page).getByRole('button');
  await expect(rows).toHaveCount(2);
  await expect(rows.first()).toContainText('未启用');
  await expect(detail(page).getByRole('definition').nth(1)).toHaveText('首次启动时创建');
  await expect(detail(page).getByRole('button', { name: '启动', exact: true })).toBeEnabled();
  await shoot(page, testInfo, 'disabled');
});

test('a foreign default Cell stays as it was; the built-in row says why it cannot start', async ({ page }, testInfo) => {
  await open(page, { settings: { cells: [cell('default', { server: 'https://other.example.test/' })], canAddCells: true, canWriteCells: true },
    aihub: { view: { supported: true, identity: 'foreign', defaultServer: 'https://other.example.test/', enabled: false, state: 'disabled' } } });
  await expect(list(page).getByRole('button')).toHaveText([/^内置 AIHub/, /^default（默认 AIHub）/]);
  await expect(detail(page).getByRole('note')).toHaveText('默认连接已指向 https://other.example.test/，请先把它改成命名 AIHub，再启动内置 AIHub。');
  await expect(detail(page).getByRole('button', { name: '启动', exact: true })).toBeDisabled();
  await shoot(page, testInfo, 'foreign');
});

test('项目: the built-in AIHub\'s group comes first; stopped it offers 「启动」, running with no project 「新建项目」', async ({ page }, testInfo) => {
  const users = [{ id: 'usr_owner', name: '张三', type: 'human', admin: true }, { id: 'usr_me', name: '张三', type: 'human' }];
  await open(page, { aihub: { view: { ...running, enabled: false, state: 'stopped' } }, projects: { users, cells: [
    { profile: 'public', state: 'serving', server: 'https://hub.example.test', me: 'usr_me',
      projects: [{ name: 'polyforge', members: [['usr_me', 'maintainer']] }] },
    { profile: 'default', state: 'degraded', server: 'http://localhost:8420', me: 'usr_owner', builtin: true, projects: [] },
  ] } }, '项目');
  const nav = settings(page).getByRole('navigation', { name: '项目列表', exact: true });
  const groups = nav.getByRole('region');
  await expect(groups.first()).toHaveAccessibleName('内置 AIHub');
  const builtin = nav.getByRole('region', { name: '内置 AIHub', exact: true });
  await expect(builtin).toContainText('内置 AIHub 已停止，启动后可管理项目。');
  await expect(builtin.getByRole('button', { name: '新建项目' })).toHaveCount(0);
  await settings(page).screenshot({ path: testInfo.outputPath('aihub-projects-stopped.png') });
  await builtin.getByRole('button', { name: '启动', exact: true }).click();
  await expect(builtin.getByText('还没有项目')).toBeVisible();
  await expect(builtin.getByRole('button', { name: '新建项目' })).toBeEnabled();
  await expect(builtin.getByRole('heading')).toContainText('以 张三 身份');
  expect(await actions(page)).toEqual(['start']);
});

test('工作空间: the built-in AIHub is first and greyed with its reason while stopped; the placeholder is not offered', async ({ page }, testInfo) => {
  const spaces = (cells: unknown[]) => ({ cells, list: [{ path: '/fixture/work', name: 'work',
    bindings: [{ profile: 'default', projects: ['notes'] }] }] });
  await open(page, { aihub: { view: { ...running, enabled: false, state: 'stopped' } }, workspaces: spaces([
    { profile: 'public', state: 'serving', configHash: 'sha-p' },
    { profile: 'default', state: 'degraded', configHash: 'sha-d', builtin: 'stopped' },
  ]) }, '工作空间');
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
  const only = settings(page).getByRole('region', { name: '工作空间详情' }).locator('.pf-settings-binding');
  await expect(only).toHaveCount(1);
  await expect(only.first()).toHaveAccessibleName('AIHub public');
});

// D1 (owner 2026-12-02) and Q8 #10: a project of the built-in AIHub reads 「内置 AIHub·项目」, any other Cell's as before.
test('the built-in AIHub reads 「内置 AIHub」 wherever its projects are named: the delete plan, the data views\' scope and the add dialog', async ({ page }) => {
  await open(page, { aihub: { view: running }, workspaces: {
    cells: [{ profile: 'default', state: 'serving', configHash: 'sha-d', builtin: 'running' }, { profile: 'public', state: 'serving', configHash: 'sha-p' }],
    candidates: { default: [{ name: 'notes' }], public: [{ name: 'web' }] },
    list: [{ path: '/fixture/work', name: 'work', bindings: [{ profile: 'default', projects: ['notes'] }, { profile: 'public', projects: ['web'] }] }],
  } }, '工作空间');
  await settings(page).getByRole('region', { name: '工作空间详情' }).getByRole('button', { name: '删除…', exact: true }).click();
  const remove = page.getByRole('dialog', { name: '删除工作空间' });
  await expect(remove.getByRole('list', { name: '删除内容' }).getByRole('listitem').first()).toHaveText('解除映射：内置 AIHub·notes、AIHub public·web');
  await remove.getByRole('button', { name: '取消', exact: true }).click();
  await settings(page).getByRole('button', { name: '关闭设置', exact: true }).click();

  const rail = page.getByRole('complementary', { name: '会话导航' });
  await rail.getByRole('button', { name: '记忆', exact: true }).click();
  expect(Object.values(await scopeChoices(page))).toEqual([['内置 AIHub·notes', 'public.web']]);

  await rail.getByRole('button', { name: '添加工作空间', exact: true }).click();
  const add = page.getByRole('dialog', { name: '添加工作空间' });
  await add.getByRole('textbox', { name: '名称', exact: true }).fill('gamma');
  await add.getByRole('checkbox', { name: /^关联 AIHub 项目/ }).check();
  await expect(add.getByRole('group', { name: 'AIHub 项目' }).locator('label > span')).toHaveText(['内置 AIHub·notes', 'public.web']);
});

test('工作空间 names a stop under way as the AIHub tab does: 正在停止, not 已停止', async ({ page }) => {
  await open(page, { aihub: { view: { ...running, pending: 'stop' } }, workspaces: { cells: [
    { profile: 'default', state: 'serving', configHash: 'sha-d', builtin: 'running' }],
  list: [{ path: '/fixture/work', name: 'work', bindings: [{ profile: 'default', projects: ['notes'] }] }] } }, '工作空间');
  const builtin = settings(page).getByRole('region', { name: '工作空间详情' }).locator('.pf-settings-binding').first();
  await expect(builtin.locator('h3 .pf-settings-badge')).toHaveText('正在停止');
  await tab(page, 'AIHub').click();
  await expect(detail(page).locator('.pf-settings-badge').first()).toHaveText('正在停止');
});
