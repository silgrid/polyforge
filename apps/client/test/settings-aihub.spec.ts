// carries: apps/client/src/renderer/settings/SettingsAihub.tsx, apps/client/src/renderer/settings/aihub-client.ts, apps/client/src/renderer/settings/settings-aihub.css, apps/client/src/renderer/settings/SettingsPolyforge.tsx, apps/client/src/renderer/client-state.ts, apps/client/src/renderer/settings/SettingsProjects.tsx, apps/client/src/renderer/settings/SettingsWorkspaces.tsx, apps/client/src/renderer/WorkspaceAdd.tsx, apps/client/src/renderer/ScopePicker.tsx, apps/client/src/renderer/aihub-label.ts, apps/client/src/renderer/settings/projects-client.ts, apps/client/src/shared/bundle-update-reasons.ts, apps/client/src/shared/workspace-wire.ts
import { expect, test } from '@playwright/test';
import type { Page, TestInfo } from '@playwright/test';
import { aihubRows, expectSettingsPage, goToSettings } from './settings-nav.ts';
import { scopeChoices } from './scope-picker.ts';

// 设置 → Polyforge with the host's built-in AIHub (polyforge#286 P1): the AIHub tab in each of its states, the empty
// state, start and stop (a stop asks first), the 项目 tab's group and the workspace binding. The fixture answers
// GET/POST /api/host/aihub and GET /api/settings as the station does (test/fixture.mjs createAihub).

const settings = (page: Page) => page.getByRole('dialog', { name: '设置', exact: true });
const list = (page: Page) => settings(page).getByRole('navigation', { name: 'AIHub 列表', exact: true });
const detail = (page: Page) => settings(page).getByRole('region', { name: 'AIHub 详情', exact: true });
/** A row's value on the details (ui.tsx Row), by its label. */
const fact = (page: Page, label: string) => detail(page).locator('.pf-settings-row')
  .filter({ has: page.locator('.pf-settings-row-label', { hasText: new RegExp(`^${label}$`) }) }).locator('.pf-settings-row-control');
/** AIHub's 连接 (its 详情 tab) and 项目, and 工作空间: the page names of 设置 (settings-nav.ts). */
const tab = (name: 'AIHub' | '项目' | '工作空间') => name === 'AIHub' ? '连接' : name;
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
  await goToSettings(page, tab(which));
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
  await expect(aihubRows(page).first()).toContainText('内置 AIHub');
  await expect(aihubRows(page).first()).toContainText('运行中');
  await expect(fact(page, '管理员')).toHaveText('张三（zhang）');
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
  // One line; how to get a newer image folds under 「了解更多」 (inventory D9).
  await expect(empty.getByRole('note')).toContainText('主机镜像过旧，不支持内置 AIHub，请先更新主机。');
  await expect(empty.getByRole('note').getByText('install-workstation.sh --upgrade')).toBeHidden();
  await empty.getByRole('note').getByText('了解更多').click();
  await expect(empty.getByRole('note').getByText('install-workstation.sh --upgrade')).toBeVisible();
  await expect(empty.getByRole('button', { name: '添加外部 AIHub', exact: true })).toBeEnabled();
  await shoot(page, testInfo, 'launcher-outdated');
});

test('running: the built-in AIHub is first with its details; no token or remove, its limits stay editable', async ({ page }, testInfo) => {
  await open(page, { settings: { cells: [builtinCell(), publicCell], canAddCells: true, canWriteCells: true }, aihub: { view: running } });
  const rows = aihubRows(page);
  await expect(rows).toHaveCount(2);
  await expect(rows.first()).toContainText('内置 AIHub仅主机内部 · localhost:8420');
  await expect(rows.first()).toContainText('运行中');
  await expect(rows.first()).toHaveAttribute('aria-pressed', 'true');
  await expect(rows.nth(1)).toContainText('public');
  await expect(detail(page).getByRole('heading', { name: /^内置 AIHub/ })).toContainText('运行中');
  const facts = detail(page).getByRole('region', { name: /^概况/ }).locator('.pf-settings-row-control');
  await expect(facts).toHaveText(['张三（zhang）', '仅主机内部 · localhost:8420', '/srv/polyforge/station/aihub/data',
    '数据 3.5 MB · 快照 1 MB', /^(\d{4}-)?\d\d-\d\d \d\d:\d\d · 升级前（0\.3\.0-dev\.24 → 0\.3\.0-dev\.25）$/]);
  // Its section names what it holds, the AIHub being the page's (UI-COPY A23); the list has no title of its own.
  const config = detail(page).getByRole('region', { name: /^运行参数/ });
  await expect(config.getByRole('textbox', { name: '并发上限', exact: true })).toBeVisible();
  await expect(settings(page).getByRole('heading', { name: 'AIHub 列表' })).toHaveCount(0);
  await expect(config.getByLabel('AIHub 密钥')).toHaveCount(0);
  await expect(detail(page).getByRole('button', { name: '移除 AIHub' })).toHaveCount(0);
  await expect(detail(page).getByRole('button', { name: '停止', exact: true })).toBeEnabled();
  await shoot(page, testInfo, 'running');
  // Another AIHub's details are as before.
  await rows.nth(1).click();
  await expect(detail(page).getByRole('heading', { name: /^AIHub public/ })).toBeVisible();
  await expect(detail(page).getByLabel('AIHub 密钥')).toBeVisible();
});

// 「工单执行」 says why pf keeps a Cell from running work items and how to open it (settings-service.ts
// executionDisabledReason); a reason the host has no code for reads 已禁用 alone. No workspace mapped: 「去工作空间映射 ›」
// opens 工作空间 (S11); no model source: the row under 「运行参数」 sets it (Q12).
const modelFix = '在下方「模型凭据来源」里选择，改后需重启主机。';
const executionCases: { reason?: string; disabled?: boolean; value: string; fix?: string }[] = [
  { reason: 'no-model-source', value: '已禁用：未声明模型凭据来源', fix: modelFix },
  { reason: 'model-source-unusable', value: '已禁用：声明的模型凭据来源不可用', fix: modelFix },
  { reason: 'engine-down', value: '已禁用：执行引擎未运行', fix: '按页顶原因修正后，执行引擎会自动恢复。' },
  { reason: 'no-workspace', value: '已禁用：没有映射工作空间' },
  { value: '已禁用' },
  { disabled: false, value: '正常' },
];
for (const { reason, disabled = true, value, fix } of executionCases) {
  test(`工单执行 「${value}」 ${fix ? 'with its fix' : 'alone'}`, async ({ page }, testInfo) => {
    await open(page, { settings: { cells: [builtinCell(), cell('team', { server: 'https://team.example.test/', executionDisabled: disabled,
      modelSource: null, ...(reason && { executionDisabledReason: reason }) })], canAddCells: true, canWriteCells: true }, aihub: { view: running } });
    await aihubRows(page).filter({ hasText: 'team' }).click();
    await expect(fact(page, '工单执行')).toContainText(value);
    const row = detail(page).locator('.pf-settings-row').filter({ has: page.locator('.pf-settings-row-label', { hasText: '工单执行' }) });
    if (fix) await expect(row.locator('.pf-settings-help')).toHaveText(fix);
    else await expect(row.locator('.pf-settings-help')).toHaveCount(0);
    await expect(detail(page).getByText(/pf --profile/)).toHaveCount(0);
    if (reason === 'no-model-source') {
      await expect(detail(page).getByRole('combobox', { name: '模型凭据来源' })).toHaveValue('');
      await shoot(page, testInfo, 'execution-disabled');
    }
    if (reason === 'no-workspace') {
      await row.getByRole('button', { name: '去工作空间映射 ›' }).click();
      await expect(settings(page).getByRole('heading', { name: '工作空间', exact: true })).toBeVisible();
      await expectSettingsPage(page, tab('工作空间'));
    } else await expect(detail(page).getByRole('button', { name: '去工作空间映射 ›' })).toHaveCount(0);
  });
}

test('「模型凭据来源」 writes the AIHub\'s model source against the value read and says a restart applies it', async ({ page }) => {
  await open(page, { settings: { cells: [builtinCell(), cell('team', { server: 'https://team.example.test/', executionDisabled: true,
    executionDisabledReason: 'no-model-source', modelSource: null })], canAddCells: true, canWriteCells: true }, aihub: { view: running } });
  const writes: unknown[] = [];
  await page.route('**/api/settings/config', async route => {
    const body = route.request().postDataJSON();
    writes.push(body);
    await route.fulfill({ json: { kind: 'cell-model-source', id: body.id, source: body.source } });
  });
  await aihubRows(page).filter({ hasText: 'team' }).click();
  const source = detail(page).getByRole('combobox', { name: '模型凭据来源' });
  await expect(source).toHaveValue('');
  await expect(detail(page).getByText('改后需重启主机才生效。')).toBeVisible();
  await source.selectOption({ label: '与默认连接共用' });
  await expect(detail(page).locator('.pf-settings-row').filter({ hasText: '模型凭据来源' }).getByRole('status', { name: '已保存' })).toBeVisible();
  expect(writes).toEqual([{ kind: 'cell-model-source', id: 'team', source: 'shared-default', expected: null }]);
  await expect(source).toHaveValue('shared-default');
});

test('工单执行 without a model source on a host that does not report it: the restart note, the command under 「了解更多」', async ({ page }) => {
  await open(page, { settings: { cells: [builtinCell(), cell('team', { server: 'https://team.example.test/', executionDisabled: true,
    executionDisabledReason: 'no-model-source' })], canAddCells: true, canWriteCells: true }, aihub: { view: running } });
  await aihubRows(page).filter({ hasText: 'team' }).click();
  const row = detail(page).locator('.pf-settings-row').filter({ has: page.locator('.pf-settings-row-label', { hasText: '工单执行' }) });
  await expect(row.locator('.pf-settings-help')).toHaveText('改模型凭据来源后需重启主机。');
  await expect(detail(page).getByRole('combobox', { name: '模型凭据来源' })).toHaveCount(0);
  const command = detail(page).getByText('pf --profile team config set model.source shared-default');
  await expect(command).toBeHidden();
  await detail(page).getByText('了解更多').click();
  await expect(command).toBeVisible();
});

// AHREV (owner D4): when a revert or a failed upgrade brought a snapshot back, the store it replaced went to quarantine
// (never deleted); the details say so in one line naming the newest one, and say nothing while quarantine is empty.
const quarantineCells = { cells: [builtinCell(), publicCell], canAddCells: true, canWriteCells: true };
const quarantineNote = (page: Page) => detail(page).locator('.pf-aihub-quarantine-text');

test('no line about quarantine while it is empty', async ({ page }, testInfo) => {
  await open(page, { settings: quarantineCells, aihub: { view: running } });
  await expect(detail(page).getByRole('heading', { name: /^内置 AIHub/ })).toContainText('运行中');
  await expect(fact(page, '最近快照')).toBeVisible();
  await expect(quarantineNote(page)).toHaveCount(0);
  await shoot(page, testInfo, 'quarantine-none');
});

test('one line names the newest store quarantine holds; the hub is otherwise as before', async ({ page }, testInfo) => {
  const newest = '20261203T010203Z-before-20261202T000000Z-0.3.0-dev.25-to-0.3.0-dev.26';
  await open(page, { settings: quarantineCells, aihub: { view: { ...running, quarantine: [
    { name: '20261130T080000Z-0.3.0-dev.24-to-0.3.0-dev.25', createdAt: '2026-11-30T08:00:00Z' },
    { name: newest, createdAt: '2026-12-03T01:02:03Z' }, { name: 'by-hand' }] } } });
  // One sentence for every way a snapshot came back (owner W:523): a revert, a failed upgrade, a restore by hand.
  await expect(quarantineNote(page)).toHaveText(`恢复快照后（回退、升级失败或手动恢复），较新的工单、记忆已移到隔离区（${newest}），未删除。`);
  for (const way of ['回退', '升级失败', '手动恢复']) await expect(quarantineNote(page)).toContainText(way);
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
  await expect(confirm.getByRole('listitem')).toHaveText(['项目和工单暂不可用，数据保留。', '绑定它的工作空间暂时读不到项目。', '有工单在跑时会被拒绝，不做更改。']);
  // A stop pauses the hub's work: its confirm key is red (K5).
  await expect(confirm.getByRole('button', { name: '停止', exact: true })).toHaveAttribute('data-kind', 'danger');
  await confirm.getByRole('button', { name: '取消' }).click();
  expect(await actions(page)).toEqual([]);

  // A refusal stays in the dialog (CU8); it closes on 取消.
  await stop.click();
  await confirm.getByRole('button', { name: '停止', exact: true }).click();
  await expect(confirm.getByRole('alert')).toContainText('内置 AIHub 还有 1 个运行中、2 个待办的工单，停止会打断它们。');
  expect(await actions(page)).toEqual(['stop']);
  await confirm.getByRole('button', { name: '取消' }).click();
  await expect(confirm).toHaveCount(0);

  await stop.click();
  await confirm.getByRole('button', { name: '停止', exact: true }).click();
  await expect(confirm).toHaveCount(0);
  await expect(aihubRows(page).first()).toContainText('已停止');
  await expect(detail(page).getByRole('heading', { name: /^内置 AIHub/ })).toContainText('已停止');
  await expect(detail(page).getByText('已停止，数据保留；启动后恢复项目和工单。')).toBeVisible();
  await shoot(page, testInfo, 'stopped');
  await detail(page).getByRole('button', { name: '启动', exact: true }).click();
  await expect(aihubRows(page).first()).toContainText('运行中');
  expect(await actions(page)).toEqual(['stop', 'stop', 'start']);
});

test('a slow start shows 启动中 and follows the hub until it runs', async ({ page }, testInfo) => {
  await open(page, { settings: { cells: [builtinCell('degraded'), publicCell], canAddCells: true, canWriteCells: true },
    aihub: { slow: true, view: { ...running, enabled: false, state: 'stopped' } } });
  await detail(page).getByRole('button', { name: '启动', exact: true }).click();
  await expect(aihubRows(page).first()).toContainText('启动中');
  await expect(detail(page).getByRole('button', { name: '正在启动…' })).toBeDisabled();
  await shoot(page, testInfo, 'starting');
  expect((await page.request.post('/__fixture/aihub', { data: { settle: true } })).ok()).toBe(true);
  await expect(aihubRows(page).first()).toContainText('运行中');
});

test('failed: the reason in the page\'s words and the hub log\'s last lines', async ({ page }, testInfo) => {
  await open(page, { settings: { cells: [builtinCell('degraded')], canAddCells: true, canWriteCells: true },
    aihub: { view: { ...running, state: 'failed', reason: 'aihub-schema-newer',
      log: ['2026/12/02 01:00:00 aihub: opening store', '2026/12/02 01:00:00 aihub-schema-newer: store has [v0.99.0]'] } } });
  await expect(aihubRows(page).first()).toContainText('故障');
  await expect(detail(page).getByRole('alert')).toHaveText('内置 AIHub 的数据比当前程序新（来自更高版本），为保护数据拒绝启动。请更新主机后再启动。');
  await expect(detail(page).getByText('日志末尾（2 行）')).toBeVisible();
  await expect(detail(page).locator('.pf-aihub-log pre')).toContainText('aihub-schema-newer: store has [v0.99.0]');
  await expect(detail(page).getByRole('button', { name: '停止', exact: true })).toBeEnabled();
  await shoot(page, testInfo, 'failed');
});

test('not started yet beside another AIHub: the built-in row is first, 未启用, its admin made at the first start', async ({ page }, testInfo) => {
  await open(page, { settings: { cells: [placeholder, publicCell], canAddCells: true, canWriteCells: true },
    aihub: { view: { supported: true, identity: 'placeholder', enabled: false, state: 'disabled' } } });
  const rows = aihubRows(page);
  await expect(rows).toHaveCount(2);
  await expect(rows.first()).toContainText('未启用');
  await expect(fact(page, '管理员')).toHaveText('首次启动时创建');
  await expect(detail(page).getByRole('button', { name: '启动', exact: true })).toBeEnabled();
  await shoot(page, testInfo, 'disabled');
});

test('a foreign default Cell stays as it was; the built-in row says why it cannot start', async ({ page }, testInfo) => {
  await open(page, { settings: { cells: [cell('default', { server: 'https://other.example.test/' })], canAddCells: true, canWriteCells: true },
    aihub: { view: { supported: true, identity: 'foreign', defaultServer: 'https://other.example.test/', enabled: false, state: 'disabled' } } });
  await expect(aihubRows(page)).toHaveText([/^内置 AIHub/, /^default/]);
  await expect(settings(page).getByText(/默认 AIHub/)).toHaveCount(0);
  await expect(detail(page).getByRole('note')).toHaveText('默认连接指向 https://other.example.test/，改成命名 AIHub 后才能启动。');
  await expect(detail(page).getByRole('button', { name: '启动', exact: true })).toBeDisabled();
  await shoot(page, testInfo, 'foreign');
});

test('项目: the built-in AIHub\'s group comes first; stopped it offers 「启动内置 AIHub」, running with no project 「新建项目」', async ({ page }, testInfo) => {
  const users = [{ id: 'usr_owner', name: '张三', type: 'human', admin: true }, { id: 'usr_me', name: '张三', type: 'human' }];
  await open(page, { aihub: { view: { ...running, enabled: false, state: 'stopped' } }, projects: { users, cells: [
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
  await settings(page).screenshot({ path: testInfo.outputPath('aihub-projects-stopped.png') });
  await builtin.getByRole('button', { name: '启动内置 AIHub', exact: true }).click();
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
test('the built-in AIHub reads 「内置 AIHub」 wherever its projects are named: the delete plan, the data views\' scope and the add dialog', async ({ page }) => {
  await open(page, { aihub: { view: running }, workspaces: {
    cells: [{ profile: 'default', state: 'serving', configHash: 'sha-d', builtin: 'running' }, { profile: 'public', state: 'serving', configHash: 'sha-p' }],
    candidates: { default: [{ name: 'notes' }], public: [{ name: 'web' }] },
    list: [{ path: '/fixture/work', name: 'work', bindings: [{ profile: 'default', projects: ['notes'] }, { profile: 'public', projects: ['web'] }] }],
  } }, '工作空间');
  await settings(page).getByRole('region', { name: '工作空间详情' }).getByRole('tab', { name: '维护', exact: true }).click();
  await settings(page).getByRole('region', { name: '工作空间详情' }).getByRole('button', { name: '删除工作空间', exact: true }).click();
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
  await add.getByRole('checkbox', { name: /^关联 AIHub · 项目/ }).check();
  await expect(add.getByRole('group', { name: 'AIHub · 项目' }).locator('label > span')).toHaveText(['内置 AIHub·notes', 'public.web']);
});

test('工作空间 names a stop under way as the AIHub tab does: 正在停止, not 已停止', async ({ page }) => {
  await open(page, { aihub: { view: { ...running, pending: 'stop' } }, workspaces: { cells: [
    { profile: 'default', state: 'serving', configHash: 'sha-d', builtin: 'running' }],
  list: [{ path: '/fixture/work', name: 'work', bindings: [{ profile: 'default', projects: ['notes'] }] }] } }, '工作空间');
  const builtin = settings(page).getByRole('region', { name: '工作空间详情' }).locator('.pf-settings-binding').first();
  await expect(builtin.locator('.pf-settings-badge')).toHaveText('正在停止');
  await goToSettings(page, tab('AIHub'));
  await expect(detail(page).getByRole('heading', { name: /^内置 AIHub/ }).locator('.pf-settings-badge')).toHaveText('正在停止');
});

// 连接's AIHub details (dev.30): its name and state as the title, the config file a row (K26), removal in 危险操作 behind a
// confirm whose refusal stays in it (K17, CU8), and the mappings each with 「编辑 ›」 to its workspace.
test('a team AIHub\'s details: 配置文件 a row, 编辑 › to a mapping\'s workspace, and 移除 in 危险操作 behind a confirm that keeps its refusal', async ({ page }, testInfo) => {
  await open(page, { settings: { cells: [builtinCell(), cell('public', { server: 'https://hub.example.test/',
    configPath: '/home/pf/.config/polyforge/cli-public.toml', workspaces: ['/fixture/work'] })], canAddCells: true, canWriteCells: true },
  aihub: { view: running }, workspaces: { cells: [{ profile: 'public', state: 'serving', configHash: 'sha-p' }],
    list: [{ path: '/fixture/work', name: 'work', bindings: [{ profile: 'public', projects: ['web'] }] }] } });
  await aihubRows(page).filter({ hasText: 'public' }).click();
  await expect(detail(page).getByRole('heading', { name: /^AIHub public/ })).toContainText('运行中');
  await expect(fact(page, '配置文件')).toHaveText('/home/pf/.config/polyforge/cli-public.toml');
  await expect(detail(page).getByText('查看配置位置')).toHaveCount(0);
  await expect(detail(page).getByText(/运行 · .* 排队/)).toHaveCount(0);
  const danger = detail(page).getByRole('region', { name: '危险操作', exact: true });
  const remove = danger.getByRole('button', { name: '移除 AIHub', exact: true });
  await expect(remove).toHaveAttribute('data-kind', 'secondary');
  await expect(remove).toHaveAttribute('data-size', 'small');
  await shoot(page, testInfo, 'team-details');
  await remove.click();
  const confirm = page.getByRole('dialog', { name: '移除 AIHub public？' });
  await expect(confirm.getByRole('listitem')).toHaveText(['停止此 AIHub，删除地址、密钥和映射。', '本机历史保留，可在终端彻底清除。',
    '有工单或任务时会被拒绝，不做更改。']);
  await expect(confirm.getByText('pf cell cleanup public --confirm public')).toBeHidden();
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

// ---- polyforge#286 dev.31 (OD-AR D-1–D-7): 「危险操作」 — restore from a snapshot, delete, purge; 「知道了」 and the way back
// from a damaged store. ----

const older = { name: '20261130T080000Z-enable-0.3.0-dev.24', createdAt: '2026-11-30T08:00:00Z', kind: 'enable', to: '0.3.0-dev.24' };
const danger = (page: Page) => detail(page).getByRole('region', { name: /^危险操作/ });
const posts = async (page: Page) => (await (await page.request.get('/__fixture/trace')).json() as (Trace[number] & { snapshot?: string; names?: string[] })[])
  .filter(call => call.pathname === '/api/host/aihub' && call.method === 'POST');
/** The host's name a dialog asks to type, from its own label (the page names the host it is connected to). */
async function hostName(dialog: ReturnType<Page['getByRole']>) {
  const label = await dialog.getByText(/^输入主机名「.+」以确认$/).textContent();
  return /「(.+)」/.exec(label ?? '')![1];
}

test('restore from a snapshot: a choice of snapshots, the newest picked; the store it replaced is marked seen', async ({ page }, testInfo) => {
  await open(page, { settings: quarantineCells, aihub: { view: { ...running, snapshots: [older, ...running.snapshots] } } });
  await expect(danger(page).getByRole('button')).toHaveText(['从快照恢复…', '删除数据…']);
  await danger(page).scrollIntoViewIfNeeded();
  await shoot(page, testInfo, 'danger-zone');
  await danger(page).getByRole('button', { name: '从快照恢复…' }).click();
  const dialog = page.getByRole('dialog', { name: '从快照恢复内置 AIHub？' });
  await expect(dialog.getByRole('listitem')).toHaveText(['当前数据挪进隔离区，不删除。', '快照之后写入的工单、记忆不在恢复后的数据里。',
    '有工单在跑时会被拒绝，不做更改。']);
  const choices = dialog.getByRole('radio');
  await expect(choices).toHaveCount(2);
  await expect(choices.first()).toBeChecked();
  // D-3: no name to type for a restore (its data can come back from quarantine).
  await expect(dialog.getByRole('textbox')).toHaveCount(0);
  await choices.nth(1).check();
  await shoot(page, testInfo, 'restore-dialog');
  await dialog.getByRole('button', { name: '恢复', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByText(`已从快照恢复；原数据在隔离区（20261205T010203Z-before-${older.name}）。`)).toBeVisible();
  expect((await posts(page)).map(call => [call.action, call.snapshot])).toEqual([['restore', older.name]]);
  // Its own restore's aside is seen at once: no quarantine line for it, only the purge row.
  await expect(quarantineNote(page)).toHaveCount(0);
  await expect(danger(page).getByRole('button', { name: '清空隔离区…' })).toBeVisible();
});

test('delete: the red key works only once the host\'s name is typed; the snapshots go too, the hub stays as it was', async ({ page }, testInfo) => {
  await open(page, { settings: quarantineCells, aihub: { view: running } });
  await danger(page).getByRole('button', { name: '删除数据…' }).click();
  const dialog = page.getByRole('dialog', { name: '删除内置 AIHub 的数据？' });
  await expect(dialog.getByRole('listitem')).toHaveText(['项目、工单、记忆和快照全部移出。', '原数据先挪进隔离区，清理前可找回。',
    '管理员不变；之后是一个空的 AIHub。']);
  const remove = dialog.getByRole('button', { name: '删除', exact: true });
  await expect(remove).toBeDisabled();
  await expect(remove).toHaveAttribute('data-kind', 'danger');
  const name = await hostName(dialog);
  await dialog.getByRole('textbox').fill(`${name}x`);
  await expect(remove).toBeDisabled();
  await dialog.getByRole('textbox').fill(name);
  await expect(remove).toBeEnabled();
  await shoot(page, testInfo, 'delete-dialog');
  await remove.click();
  await expect(page.getByText('已删除内置 AIHub 的数据；原数据在隔离区（20261205T010204Z-deleted）。')).toBeVisible();
  expect((await posts(page)).map(call => call.action)).toEqual(['delete']);
  await expect(fact(page, '最近快照')).toHaveText('暂无');
  await expect(quarantineNote(page)).toHaveCount(0);
  await expect(danger(page).getByRole('button')).toHaveText(['删除数据…', '清空隔离区…']);
});

test('a quarantine entry the owner did not make: 「知道了」 hides it for good; 清理 sends the entries listed when it opened', async ({ page }, testInfo) => {
  const names = ['20261130T080000Z-0.3.0-dev.24-to-0.3.0-dev.25', '20261203T010203Z-before-20261202T000000Z-0.3.0-dev.25-to-0.3.0-dev.26'];
  await open(page, { settings: quarantineCells, aihub: { view: { ...running, quarantine: [
    { name: names[0], createdAt: '2026-11-30T08:00:00Z' }, { name: names[1], createdAt: '2026-12-03T01:02:03Z' }],
    usage: { ...running.usage, quarantineBytes: 2_097_152 } } } });
  await expect(fact(page, '占用')).toHaveText('数据 3.5 MB · 快照 1 MB · 隔离区 2 MB');
  await expect(quarantineNote(page)).toContainText(names[1]);
  await shoot(page, testInfo, 'quarantine-actions');
  await detail(page).getByRole('note').getByRole('button', { name: '知道了' }).click();
  await expect(quarantineNote(page)).toHaveCount(0);
  // Kept by the host (client-state.json): a reload shows it seen still.
  await expect.poll(async () => (await (await page.request.get('/api/client-state')).json()).state.aihubQuarantineSeen).toBe(names[1]);
  await page.reload();
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await goToSettings(page, tab('AIHub'));
  await expect(fact(page, '最近快照')).toBeVisible();
  await expect(quarantineNote(page)).toHaveCount(0);

  await danger(page).getByRole('button', { name: '清空隔离区…' }).click();
  const dialog = page.getByRole('dialog', { name: '清空隔离区？' });
  await expect(dialog.getByRole('listitem')).toHaveText(['永久删除 2 份旧数据，约释放 2 MB。', '删除后无法找回。']);
  const purge = dialog.getByRole('button', { name: '永久删除', exact: true });
  await expect(purge).toBeDisabled();
  await dialog.getByRole('textbox').fill(await hostName(dialog));
  await purge.click();
  await expect(page.getByText('已清空隔离区（2 份）。')).toBeVisible();
  expect((await posts(page)).map(call => [call.action, call.names])).toEqual([['purge', names]]);
  await expect(danger(page).getByRole('button', { name: '清空隔离区…' })).toHaveCount(0);
});

const damaged = { ...running, state: 'failed', reason: 'aihub-integrity-failed', log: ['pf aihub check: aihub-integrity-failed'] };

test('a store the check found damaged: 从快照恢复… is offered where it says so', async ({ page }, testInfo) => {
  await open(page, { settings: quarantineCells, aihub: { view: damaged } });
  const summary = detail(page).getByRole('region', { name: /^概况/ });
  await expect(summary.getByText(/上次没有正常停止，或数据库未通过完整性检查/)).toBeVisible();
  await expect(summary.getByRole('button', { name: '从快照恢复…' })).toBeVisible();
  await shoot(page, testInfo, 'integrity-failed');
  await summary.getByRole('button', { name: '从快照恢复…' }).click();
  await expect(page.getByRole('dialog', { name: '从快照恢复内置 AIHub？' })).toBeVisible();
  await page.keyboard.press('Escape');
});

test('a damaged store without a snapshot: 删除数据… is offered, and the host\'s documentation for a rescue', async ({ page }) => {
  await open(page, { settings: quarantineCells, aihub: { view: { ...damaged, snapshots: [] } } });
  const bare = detail(page).getByRole('region', { name: /^概况/ });
  await expect(bare.getByRole('button', { name: '从快照恢复…' })).toHaveCount(0);
  await expect(bare.getByRole('button', { name: '删除数据…' })).toBeVisible();
  await expect(bare.getByText('没有快照可用；要先抢救数据，请按主机文档手工处理。')).toBeVisible();
  await expect(danger(page).getByRole('button')).toHaveText(['删除数据…']);
});

test('the check after an unclean stop shows while it runs', async ({ page }) => {
  await open(page, { settings: quarantineCells, aihub: { view: { ...running, state: 'starting', checking: true } } });
  await expect(detail(page).getByRole('status').filter({ hasText: '上次没有正常停止，正在检查数据库。' })).toBeVisible();
  await expect(detail(page).getByRole('heading', { name: /^内置 AIHub/ })).toContainText('启动中');
});

test('a check that outran its bound is a note, not a failure', async ({ page }) => {
  await open(page, { settings: quarantineCells, aihub: { view: { ...running, notice: 'aihub-check-timeout' } } });
  await expect(detail(page).getByRole('note').filter({ hasText: '数据库检查超过 10 分钟未完成，已照常启动' })).toBeVisible();
  await expect(detail(page).getByRole('alert')).toHaveCount(0);
});

// Review J3: a restore or delete that outlived its request (202) — the host keeps its aside for the next reads, and the
// page marks it seen: the owner's own action raises no quarantine line.
test('the aside of an own restore that answered late is marked seen: no quarantine line for it', async ({ page }) => {
  const aside = '20261205T010203Z-before-20261201T080000Z-0.3.0-dev.24-to-0.3.0-dev.25';
  await open(page, { settings: quarantineCells, aihub: { view: { ...running, quarantine: [{ name: aside, createdAt: '2026-12-05T01:02:03Z' }], aside } } });
  await expect(fact(page, '最近快照')).toBeVisible();
  await expect.poll(async () => (await (await page.request.get('/api/client-state')).json()).state.aihubQuarantineSeen).toBe(aside);
  await expect(quarantineNote(page)).toHaveCount(0);
});
