// carries: apps/desktop/src/renderer/WorkstationMenu.tsx, apps/desktop/src/renderer/client-workstations.ts, apps/desktop/src/renderer/settings/WorkstationDialog.tsx, apps/desktop/src/renderer/settings/SettingsWorkstations.tsx, apps/desktop/src/renderer/workstations.css, apps/desktop/src/shared/workstation-install.ts, packages/ui/src/kit/workstation-copy.ts
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { expectSettingsPage, goToSettings, settingsGroup, settingsPage, settingsTabs } from './settings-nav.ts';

// The Mac app's host bridge (window.polyforgeClient.workstations), faked in the page: each call is recorded, and a test
// sets the next results through window.__fakeResults.
type Row = { id: string; local: boolean; name: string; origin: string; current: boolean; status: string; localPhase?: 'absent' | 'unfinished' | 'stopped' | 'running'; offlineReason?: 'unreachable' | 'cert-mismatch' | 'incompatible' | 'auth-expired' };
type Fake = { rows: Row[] };
type Call = [string, ...unknown[]];

const localRow = (current = true): Row => ({ id: 'local', local: true, name: '本机', origin: 'http://127.0.0.1:30143', current, status: 'online' });
const office: Row = { id: 'r-0123456789abcdef', local: false, name: '办公室 Linux', origin: 'https://office.example.com:8443', current: false, status: 'online' };
const lab: Row = { id: 'r-fedcba9876543210', local: false, name: '实验室', origin: 'http://lab.example.com:30141', current: false, status: 'offline' };
const generatedKey = 'Qm9ndXMta2V5LWZvci10aGUtc3BlYy0wMTIzNDU2Nzg5';

const menu = (page: Page) => page.locator('.shell-station-menu');
const summary = (page: Page) => menu(page).locator('summary');
const options = (page: Page) => page.getByRole('group', { name: '主机', exact: true });
const addDialog = (page: Page) => page.getByRole('dialog', { name: '添加远程主机' });
const settings = (page: Page) => page.getByRole('dialog', { name: '设置', exact: true });
const toastBox = (page: Page) => page.locator('.desktop-toast');
const calls = (page: Page) => page.evaluate(() => (window as unknown as { __fakeCalls: Call[] }).__fakeCalls);
const named = async (page: Page, name: string) => (await calls(page)).filter(call => call[0] === name).map(call => call.slice(1));
const setResults = (page: Page, results: Record<string, unknown>) =>
  page.evaluate(next => { (window as unknown as { __fakeResults: unknown }).__fakeResults = next; }, results);

async function fakeApp(page: Page, fake: Fake) {
  await page.addInitScript(({ rows, key }) => {
    const win = window as unknown as Record<string, unknown>;
    const calls: unknown[][] = [];
    const listeners = new Set<(rows: unknown) => void>();
    let shown = rows;
    win.__fakeCalls = calls;
    win.__fakeResults = {};
    const result = (name: string, fallback: unknown) => (win.__fakeResults as Record<string, unknown>)[name] ?? fallback;
    const record = (name: string, ...args: unknown[]) => { calls.push([name, ...args]); };
    // The add dialog's 测试 and 添加 carry an `attempt` (abandoned when it closes): recorded on its own, the input without it.
    const withAttempt = (name: string, input: unknown) => {
      const { attempt, ...rest } = (input ?? {}) as { attempt?: unknown };
      record(name, rest);
      if (attempt !== undefined) record(`${name}-attempt`, attempt);
    };
    win.__setRows = (next: typeof rows) => { shown = next; for (const listener of listeners) listener(shown); };
    win.polyforgeClient = { setThemeSource() {}, workstations: {
      list: async () => { record('list'); return shown; },
      refresh: async () => { record('refresh'); return shown; },
      onChange: (listener: (rows: unknown) => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
      generateKey: async () => { record('generateKey'); return key; },
      test: async (input: unknown) => { withAttempt('test', input); return result('test', { ok: true }); },
      add: async (draft: unknown) => { withAttempt('add', draft); return result('add', { ok: true, id: 'r-1111111111111111' }); },
      open: async (id: string) => { record('open', id); return (result('open', {}) as Record<string, unknown>)[id] ?? { ok: true }; },
      localAction: async (action: string) => { record('localAction', action); return result('localAction', { ok: true }); },
      update: async (...args: unknown[]) => { record('update', ...args); return result('update', { ok: true }); },
      remove: async (id: string) => {
        record('remove', id);
        shown = shown.filter(row => row.id !== id);
        for (const listener of listeners) listener(shown);
        return { ok: true };
      },
      // Like the main process: sign the page's host in with the saved key, answer, then reload.
      signInAgain: async () => {
        record('signInAgain');
        const refused = result('signInAgain', undefined);
        if (refused) return refused;
        await fetch('/api/web-auth', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"password":"fixture-secret"}' });
        setTimeout(() => location.reload(), 100);
        return { ok: true };
      },
    } };
  }, { rows: fake.rows, key: generatedKey });
}

/** The page's host login already in the context, as the Mac app leaves it before it shows a host. */
async function openSignedIn(page: Page, fake?: Fake) {
  expect((await page.request.post('/__fixture/reset', { data: {} })).ok()).toBe(true);
  if (fake) await fakeApp(page, fake);
  expect((await page.request.post('/api/web-auth', { data: { password: 'fixture-secret' } })).ok()).toBe(true);
  await page.goto('/');
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
}

async function openHostSettings(page: Page, name = '此主机') {
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await goToSettings(page, name);
}

/** 「管理…」 (⋯) at the end of a host's row in the top bar's menu: 设置 shows that host. */
async function manageHost(page: Page, name: string) {
  if (await settings(page).count()) await settings(page).getByRole('button', { name: '关闭设置', exact: true }).click();
  await summary(page).click();
  await options(page).getByRole('button', { name: `管理 ${name}…`, exact: true }).click();
  await expect(settings(page)).toBeVisible();
}

test.use({ viewport: { width: 1280, height: 860 } });

test('the host menu lists the hosts, opens one, says when it is offline and asks in place for a refused key @host30', async ({ page }, info) => {
  await openSignedIn(page, { rows: [localRow(), office, lab] });
  await expect(summary(page)).toHaveAccessibleName('切换主机，当前为 本机');
  await summary(page).click();
  // Each row ends in 「管理…」 (⋯): that host's page in 设置.
  await expect(options(page).getByRole('button')).toHaveText([/^本机这台设备/, '', /^办公室 Linuxhttps:\/\/office\.example\.com:8443$/, '',
    /^实验室http:\/\/lab\.example\.com:30141离线$/, '', '添加远程主机']);
  await expect(options(page).getByRole('button', { name: /^管理 / })).toHaveText(['', '', '']);
  await expect(options(page).getByRole('button', { name: '管理 实验室…', exact: true })).toHaveAttribute('title', '管理…');
  await expect(options(page).getByRole('button', { name: /^本机/ })).toHaveAttribute('aria-current', 'true');
  await expect.poll(() => named(page, 'refresh')).toHaveLength(1);
  await page.screenshot({ path: info.outputPath('host-menu-light.png') });
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.screenshot({ path: info.outputPath('host-menu-dark.png') });
  await page.emulateMedia({ colorScheme: 'light' });
  // Esc closes it and leaves focus on the summary; the keyboard reopens it and picks a host.
  await page.keyboard.press('Escape');
  await expect(options(page)).toBeHidden();
  await expect(summary(page)).toBeFocused();
  await page.keyboard.press('Enter');
  // 本机's row, its 「管理…」, then 办公室 Linux's row.
  await page.keyboard.press('Tab');
  await page.keyboard.press('Tab');
  await page.keyboard.press('Tab');
  await expect(options(page).getByRole('button', { name: /^办公室 Linux/ })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect.poll(() => named(page, 'open')).toEqual([[office.id]]);
  await expect(options(page)).toBeHidden();

  // An offline host is tried anyway (its state may be old); the failure is a toast.
  await setResults(page, { open: { [lab.id]: { ok: false, code: 'unreachable', message: '实验室 当前离线。' } } });
  await summary(page).click();
  await options(page).getByRole('button', { name: /^实验室/ }).click();
  await expect(toastBox(page)).toHaveText('实验室 当前离线。');
  await expect(summary(page)).toBeFocused();
  await expect(settings(page)).toHaveCount(0);

  // A refused key opens that host's page in 设置 › 主机 › 此主机 (there is no page of saved hosts) with the caret in
  // its key field, which keeps the saved key until replaced.
  await setResults(page, { open: { [office.id]: { ok: false, code: 'key-rejected', field: 'key', message: '办公室 Linux 拒绝了密钥，请更新密钥。' } } });
  await summary(page).click();
  await options(page).getByRole('button', { name: /^办公室 Linux/ }).click();
  await expect(toastBox(page)).toHaveText('办公室 Linux 拒绝了密钥，请更新密钥。');
  await expectSettingsPage(page, '此主机');
  const detail = settingsPage(page);
  await expect(detail.getByRole('heading', { name: /^办公室 Linux/, level: 2 })).toBeVisible();
  const key = detail.getByLabel('主机密钥', { exact: true });
  await expect(key).toBeFocused();
  await expect(key).toHaveValue('');
  await expect(key).toHaveAttribute('placeholder', '已配置');
  await expect(detail.getByLabel('名称', { exact: true })).toHaveValue('办公室 Linux');
  await expect(detail.getByLabel('地址', { exact: true })).toHaveValue(office.origin);
  // Enter saves the new key and opens nothing; 「打开主机」 opens the host.
  await key.fill('a-new-key');
  await key.press('Enter');
  await expect(detail.getByRole('status', { name: '已保存' })).toBeVisible();
  await expect(key).toHaveValue('');
  expect(await named(page, 'update')).toEqual([[office.id, { key: 'a-new-key' }]]);
  expect(await named(page, 'open')).toEqual([[office.id], [lab.id], [office.id]]);
  await setResults(page, {});
  await detail.getByRole('button', { name: '打开主机' }).click();
  await expect.poll(() => named(page, 'open')).toHaveLength(4);
  await settings(page).getByRole('button', { name: '关闭设置', exact: true }).click();
  await expect(summary(page)).toBeFocused();
});

for (const [localPhase, mark, button, action] of [['absent', '未安装', '安装', 'install'],
  ['unfinished', '安装没有完成', '重新安装', 'install'], ['stopped', '未启动', '启动', 'start']] as const) {
  test(`this Mac's host ${localPhase}: the menu and its page say ${mark}, and the page offers 「${button}」 instead of 「打开主机」 @host30`, async ({ page }, info) => {
    const local: Row = { ...localRow(false), status: 'offline', localPhase };
    const remote = { ...office, current: true };
    await openSignedIn(page, { rows: [local, remote] });
    await summary(page).click();
    const row = options(page).getByRole('button', { name: /^本机/ });
    await expect(row).toHaveText(`本机这台设备${mark}`);
    await page.screenshot({ path: info.outputPath(`local-${localPhase}-menu.png`) });
    // The row opens the host's page, not the host: no failure toast.
    await row.click();
    const detail = settingsPage(page);
    await expect(detail.getByRole('heading', { name: /^本机/, level: 2 })).toHaveText(`本机${mark}`);
    await expect(detail.getByRole('heading', { name: /^本机/ }).getByText(mark, { exact: true })).not.toHaveAttribute('data-tone', /./);
    expect(await named(page, 'open')).toEqual([]);
    await expect(toastBox(page)).toHaveCount(0);
    await expect(detail.getByRole('button', { name: '打开主机' })).toHaveCount(0);
    await page.screenshot({ path: info.outputPath(`local-${localPhase}-page.png`) });
    await detail.getByRole('button', { name: button, exact: true }).click();
    await expect.poll(() => named(page, 'localAction')).toEqual([[action]]);
    // Back on this page once the host runs: the pushed list turns the button into 「打开主机」, which opens it.
    await page.evaluate(rows => (window as unknown as { __setRows(rows: unknown): void }).__setRows(rows),
      [{ ...local, status: 'online', localPhase: 'running' }, remote]);
    await expect(detail.getByRole('heading', { name: /^本机/, level: 2 })).toHaveText('本机在线');
    await expect(detail.getByRole('button', { name: button, exact: true })).toHaveCount(0);
    await detail.getByRole('button', { name: '打开主机' }).click();
    await expect.poll(() => named(page, 'open')).toEqual([['local']]);
  });
}

test("this Mac's half-installed host: 「重新安装」 in the menu installs, and only its row has one @host30", async ({ page }) => {
  await openSignedIn(page, { rows: [{ ...localRow(false), status: 'offline', localPhase: 'unfinished' }, { ...office, current: true }] });
  await summary(page).click();
  await options(page).getByRole('button', { name: '重新安装', exact: true }).click();
  await expect.poll(() => named(page, 'localAction'), { timeout: 20_000 }).toEqual([['install']]);
  await expect(options(page)).toBeHidden();
  expect(await named(page, 'open')).toEqual([]);
});

test("this Mac's host running: its row has no mark and opens it, and its page offers 「打开主机」 @host30", async ({ page }, info) => {
  await openSignedIn(page, { rows: [{ ...localRow(false), localPhase: 'running' }, { ...office, current: true }] });
  await summary(page).click();
  const row = options(page).getByRole('button', { name: /^本机/ });
  await expect(row).toHaveText('本机这台设备');
  await page.screenshot({ path: info.outputPath('local-running-menu.png') });
  await row.click();
  await expect.poll(() => named(page, 'open')).toEqual([['local']]);
  await manageHost(page, '本机');
  const detail = settingsPage(page);
  await expect(detail.getByRole('heading', { name: /^本机/, level: 2 })).toHaveText('本机在线');
  await expect(detail.getByRole('button', { name: '打开主机' })).toBeVisible();
  await expect(detail.getByRole('button', { name: /^(安装|启动)$/ })).toHaveCount(0);
  await page.screenshot({ path: info.outputPath('local-running-page.png') });
});

test('the row of a host being opened turns a spinner at once, in the open menu, until the open fails @host30', async ({ page }, info) => {
  await openSignedIn(page, { rows: [localRow(), office, lab] });
  await page.evaluate(() => {
    const win = window as unknown as { polyforgeClient: { workstations: Record<string, unknown> }; __answerOpen(result: unknown): void };
    win.polyforgeClient.workstations.open = () => new Promise(resolve => { win.__answerOpen = resolve; });
  });
  await summary(page).click();
  const row = options(page).getByRole('button', { name: /^实验室/ });
  const spinner = options(page).locator('.desktop-button-spinner');
  await row.click();
  await expect(row.locator('.desktop-button-spinner')).toBeVisible();
  await expect(spinner).toHaveCount(1);
  expect(await spinner.evaluate(node => getComputedStyle(node).animationName)).toBe('desktop-button-spin');
  await expect(row).toHaveText('实验室http://lab.example.com:30141');
  await expect(options(page).getByRole('button', { name: /^办公室 Linux/ })).toHaveAttribute('aria-disabled', 'true');
  // 「正在打开」 is for a screen reader only.
  const status = options(page).getByRole('status');
  await expect(status).toHaveText('正在打开 实验室…');
  expect((await status.boundingBox())!.width).toBeLessThanOrEqual(1);
  await page.screenshot({ path: info.outputPath('host-opening-menu.png') });
  await page.evaluate(() => (window as unknown as { __answerOpen(result: unknown): void })
    .__answerOpen({ ok: false, code: 'unreachable', message: '实验室 当前离线。' }));
  await expect(toastBox(page)).toHaveText('实验室 当前离线。');
  await summary(page).click();
  await expect(row).toHaveText('实验室http://lab.example.com:30141离线');
  await expect(spinner).toHaveCount(0);
});

test("an offline row with a reason says why instead of its address, the row's port and the preview port with it @host30", async ({ page }) => {
  await openSignedIn(page, { rows: [localRow(), { ...lab, offlineReason: 'unreachable' }] });
  await summary(page).click();
  await expect(options(page).getByRole('button', { name: /^实验室/ }))
    .toHaveText(/^实验室连不上主机；请检查网络，并在防火墙放行 30141 与 30142（预览端口）。离线$/);
});

test('「添加远程主机」 takes the name, address and typed key, and shows a refusal under its field', async ({ page }, info) => {
  await openSignedIn(page, { rows: [localRow(), office] });
  await summary(page).click();
  await options(page).getByRole('button', { name: '添加远程主机' }).click();
  const add = addDialog(page);
  // This app has no native install: the form alone, without tabs.
  await expect(add.getByRole('tablist')).toHaveCount(0);
  await expect(add.getByLabel('主机名称')).toBeFocused();
  const key = add.getByLabel('主机密钥', { exact: true });
  await expect(key).toHaveValue('');
  await expect(key).not.toHaveAttribute('readonly', '');
  await expect(add.getByText('忘记后需要在主机上更新。')).toBeVisible();
  await add.getByRole('button', { name: '添加并打开' }).click();
  await expect(add.getByRole('alert')).toHaveText(['请输入一个远程主机名称（不超过 60 字，不含控制字符）。', '请输入完整的 HTTP 或 HTTPS 地址。', '请输入主机密钥。']);
  expect(await named(page, 'add')).toEqual([]);
  await add.getByLabel('主机名称').fill('团队主机');
  await add.getByLabel('主机地址').fill('https://team.example.com');
  await key.fill('existing-key');
  await page.screenshot({ path: info.outputPath('host-add-connect-light.png') });
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.screenshot({ path: info.outputPath('host-add-connect-dark.png') });
  await page.emulateMedia({ colorScheme: 'light' });
  await setResults(page, { add: { ok: false, code: 'key-rejected', field: 'key', message: 'team.example.com 拒绝了密钥，请更新密钥。' } });
  await add.getByRole('button', { name: '添加并打开' }).click();
  await expect(add.getByRole('alert')).toHaveText('team.example.com 拒绝了密钥，请更新密钥。');
  await expect(key).toHaveAttribute('aria-invalid', 'true');
  await setResults(page, {});
  await add.getByRole('button', { name: '添加并打开' }).click();
  await expect(add).toHaveCount(0);
  expect((await named(page, 'add')).at(-1)).toEqual([{ name: '团队主机', origin: 'https://team.example.com', key: 'existing-key' }]);
});

test('a saved host answering as another host says 地址不符 in the host menu, as its own page does @host30', async ({ page }) => {
  await openSignedIn(page, { rows: [localRow(), { ...office, status: 'host-mismatch' }] });
  await summary(page).click();
  await expect(options(page).getByRole('button', { name: /^办公室 Linux/ }))
    .toHaveText(/^办公室 Linux地址与主机安装时的地址不一致（主机名或端口不同）；请编辑地址或重新钉证书。地址不符$/);
  await page.keyboard.press('Escape');
  await manageHost(page, '办公室 Linux');
  await expect(settingsPage(page).getByRole('heading', { name: /^办公室 Linux/ }))
    .toHaveText('办公室 Linux地址不符');
});

test('此主机 edits the shown host in place; the host menu\'s 「管理…」 shows another host there, which it edits, opens or removes after a confirmation @host30', async ({ page, context }, info) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const shown = { ...office, current: true };
  await openSignedIn(page, { rows: [localRow(false), shown, lab] });
  await expect(summary(page)).toHaveAccessibleName('切换主机，当前为 办公室 Linux');
  await openHostSettings(page);
  const dialog = settings(page);
  await expect(dialog.locator('.pf-settings-page:not([hidden]) .pf-settings-page-head h2')).toHaveText(/^办公室 Linux/);
  // One card: the shown host's record, then its version.
  const current = dialog.getByRole('region', { name: '连接', exact: true });
  await expect(current.getByLabel('名称', { exact: true })).toHaveValue('办公室 Linux');
  await expect(current.getByLabel('地址', { exact: true })).toHaveValue(office.origin);
  await expect(current.getByLabel('主机密钥', { exact: true })).toHaveAttribute('placeholder', '已配置');
  await expect(settingsTabs(page)).toHaveText(['概况', '运行', '默认模型', '高级']);
  await expect(current.locator('.pf-set-row-label')).toHaveText(['名称', '地址', '主机密钥', '版本']);
  await expect(dialog.getByRole('button', { name: /修改|编辑/ })).toHaveCount(0);
  // 此主机 lists no other host: each is reached from its row of the host menu (「管理…」).
  await expect(dialog.getByText('实验室')).toHaveCount(0);
  await page.screenshot({ path: info.outputPath('settings-host-current-light.png') });
  // 「管理…」 on the shown host's row is 此主机 itself.
  await manageHost(page, '办公室 Linux');
  await expectSettingsPage(page, '此主机');
  await expect(dialog.getByRole('region', { name: '连接', exact: true }).getByLabel('名称', { exact: true })).toHaveValue('办公室 Linux');
  await manageHost(page, '实验室');
  await expectSettingsPage(page, '此主机');
  const detail = settingsPage(page);
  await page.screenshot({ path: info.outputPath('settings-host-other-light.png') });
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.screenshot({ path: info.outputPath('settings-host-other-dark.png') });
  await page.emulateMedia({ colorScheme: 'light' });
  await expect(detail.getByRole('heading', { name: /^实验室/ })).toHaveText('实验室离线');
  await expect(detail.getByRole('button', { name: /修改|编辑/ })).toHaveCount(0);
  await detail.getByRole('button', { name: '打开主机' }).click();
  await expect.poll(() => named(page, 'open')).toEqual([[lab.id]]);

  // The name: a taken one is refused in red and saves nothing; Esc puts the saved name back; Enter saves.
  const name = detail.getByLabel('名称', { exact: true });
  await expect(name).toHaveValue('实验室');
  await name.fill('办公室 Linux');
  await name.press('Enter');
  await expect(detail.getByRole('alert')).toHaveText('这个主机名称已存在。');
  await expect(name).toHaveAttribute('aria-invalid', 'true');
  await name.press('Escape');
  await expect(name).toHaveValue('实验室');
  await expect(detail.getByRole('alert')).toHaveCount(0);
  await name.fill('实验室 B');
  await name.press('Enter');
  await expect.poll(() => named(page, 'update')).toEqual([[lab.id, { name: '实验室 B' }]]);
  await expect(name).toHaveValue('实验室 B');

  // The address and key are one group: plain HTTP is warned about, a taken address is refused, × or focus leaving drops the change.
  const link = detail.getByRole('group', { name: '地址与主机密钥' });
  const address = link.getByLabel('地址', { exact: true });
  const key = link.getByLabel('主机密钥', { exact: true });
  await expect(address).toHaveValue('http://lab.example.com:30141');
  await expect(link.getByText('HTTP 会明文传输主机密钥，只适合内网或 VPN。')).toBeVisible();
  await address.fill('https://office.example.com:8443');
  await address.press('Enter');
  await expect(link.getByRole('alert')).toHaveText('已添加这个连接地址。');
  await page.screenshot({ path: info.outputPath('settings-host-detail-light.png') });
  await link.getByRole('button', { name: '撤销修改' }).click();
  await expect(address).toHaveValue('http://lab.example.com:30141');
  await expect(link.getByRole('alert')).toHaveCount(0);
  await address.fill('https://lab2.example.com');
  await detail.getByRole('heading', { name: /^实验室/ }).click();
  await expect(address).toHaveValue('http://lab.example.com:30141');
  // Moving between the group's fields keeps the change; Enter saves both, opening nothing.
  await address.fill('https://Lab.example.com');
  await key.focus();
  await key.fill('lab-key');
  await expect(address).toHaveValue('https://Lab.example.com');
  await expect(link.getByText('HTTP 会明文传输主机密钥，只适合内网或 VPN。')).toHaveCount(0);
  await key.press('Enter');
  await expect.poll(async () => (await named(page, 'update')).at(-1)).toEqual([lab.id, { origin: 'https://lab.example.com', key: 'lab-key' }]);
  await expect(key).toHaveValue('');
  await expect(link.getByRole('status', { name: '已保存' })).toBeVisible();
  expect(await named(page, 'open')).toEqual([[lab.id]]);
  expect(await named(page, 'signInAgain')).toEqual([]);
  // What the app refuses shows under the field it names, else at the group's end; the change stays to retry or undo.
  await setResults(page, { update: { ok: false, code: 'key-rejected', field: 'key', message: '实验室 拒绝了密钥，请更新密钥。' } });
  await key.fill('wrong-key');
  await key.press('Enter');
  // `has` is matched inside each row, so it starts from the page.
  await expect(link.locator('.pf-set-row').filter({ has: page.getByLabel('主机密钥', { exact: true }) }).getByRole('alert'))
    .toHaveText('实验室 拒绝了密钥，请更新密钥。');
  await expect(link.getByRole('alert')).toHaveCount(1);
  await expect(key).toHaveAttribute('aria-invalid', 'true');
  await expect(address).not.toHaveAttribute('aria-invalid', 'true');
  await expect(key).toHaveValue('wrong-key');
  // Shots once the fields' colour transitions (the refusal's, the theme's) have ended.
  const settled = () => page.evaluate(async () => {
    await Promise.all(document.getAnimations().filter(animation => animation instanceof CSSTransition).map(animation => animation.finished));
  });
  await settled();
  await page.screenshot({ path: info.outputPath('settings-host-key-refused-light.png') });
  await page.emulateMedia({ colorScheme: 'dark' });
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await settled();
  await page.screenshot({ path: info.outputPath('settings-host-key-refused-dark.png') });
  await page.emulateMedia({ colorScheme: 'light' });
  await setResults(page, { update: { ok: false, code: 'unreachable', message: '无法连接 实验室。' } });
  await key.press('Enter');
  await expect(link.locator('.pf-inline-group-foot').getByRole('alert')).toHaveText('无法连接 实验室。');
  await expect(key).not.toHaveAttribute('aria-invalid', 'true');
  await key.press('Escape');
  await expect(key).toHaveValue('');
  await setResults(page, {});
  // 「从这台 Mac 移除」 sits alone in the page's 危险操作, a small secondary button, and asks first (K3).
  const danger = detail.getByRole('region', { name: '危险操作' });
  await expect(danger.getByRole('button', { name: '从这台 Mac 移除', exact: true })).toHaveAttribute('data-kind', 'secondary');
  await danger.getByRole('button', { name: '从这台 Mac 移除', exact: true }).click();
  const confirm = page.getByRole('dialog', { name: '从这台 Mac 移除「实验室」？' });
  await expect(confirm).toContainText('只删这台 Mac 上的地址和主机密钥。');
  await expect(confirm.getByRole('button', { name: '移除', exact: true })).toHaveAttribute('data-kind', 'danger');
  await confirm.getByRole('button', { name: '移除', exact: true }).click();
  await expect(toastBox(page)).toHaveText('已移除 实验室。');
  expect(await named(page, 'remove')).toEqual([[lab.id]]);
  // Removed, the page is 此主机 again.
  await expect(detail.getByRole('heading', { name: /^实验室/, level: 2 })).toHaveCount(0);
  await expectSettingsPage(page, '此主机');
  // A new key for the shown host at the same address signs it in again; a refusal shows at the group.
  const currentKey = current.getByLabel('主机密钥', { exact: true });
  await currentKey.fill('rotated');
  await setResults(page, { signInAgain: { ok: false, code: 'unreachable', message: '办公室 Linux 当前离线。' } });
  await currentKey.press('Enter');
  await expect(current.getByRole('group', { name: '地址与主机密钥' }).getByRole('alert')).toHaveText('办公室 Linux 当前离线。');
  expect((await named(page, 'update')).at(-1)).toEqual([office.id, { key: 'rotated' }]);
  expect(await named(page, 'signInAgain')).toEqual([[]]);
});

test('a lost login signs in again through the Mac app, and a refused key asks for it without a password dialog', async ({ page }) => {
  expect((await page.request.post('/__fixture/reset', { data: {} })).ok()).toBe(true);
  await fakeApp(page, { rows: [localRow()] });
  // No login in the context: the page asks the app at once, which signs in and reloads it.
  await page.goto('/');
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
  const trace = await (await page.request.get('/__fixture/trace')).json() as { method: string; pathname: string }[];
  expect(trace.filter(call => call.pathname === '/api/web-auth' && call.method === 'POST')).toHaveLength(1);
  await expect(page.getByRole('dialog', { name: '主机设置' })).toHaveCount(0);

  // A remote host whose saved key is refused: a toast, and Settings → 主机 with the caret in the key field.
  const remote = await page.context().newPage();
  await page.context().clearCookies();
  await fakeApp(remote, { rows: [localRow(false), { ...office, current: true }] });
  await remote.addInitScript(() => {
    (window as unknown as { __fakeResults: unknown }).__fakeResults = {
      signInAgain: { ok: false, code: 'key-rejected', field: 'key', message: '办公室 Linux 拒绝了密钥，请更新密钥。' },
    };
  });
  await remote.goto('/');
  await expect(toastBox(remote)).toHaveText('办公室 Linux 拒绝了密钥，请更新密钥。');
  const currentKey = settings(remote).getByRole('region', { name: '连接', exact: true }).getByLabel('主机密钥', { exact: true });
  await expect(currentKey).toBeFocused();
  await settings(remote).getByRole('button', { name: '关闭设置', exact: true }).click();
  // The center button signs in through the app too; nothing asks for a password.
  const again = remote.getByRole('main').getByRole('button', { name: '重新登录', exact: true });
  await again.click();
  await expect(currentKey).toBeFocused();
  expect(await named(remote, 'signInAgain')).toHaveLength(2);
  await expect(remote.getByRole('dialog', { name: '主机设置' })).toHaveCount(0);
});

test('without the bridge a browser keeps its own host and password sign-in @host30', async ({ page }) => {
  expect((await page.request.post('/__fixture/reset', { data: {} })).ok()).toBe(true);
  await page.goto('/');
  await page.getByRole('main').getByRole('button', { name: '设置主机', exact: true }).click();
  await expect(page.getByRole('dialog', { name: '主机设置' }).getByLabel('主机密钥')).toBeFocused();
  await page.getByLabel('主机密钥').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
  const host = new URL(page.url()).host;
  await expect(summary(page)).toHaveAccessibleName(`切换主机，当前为 ${host}`);
  await summary(page).click();
  await expect(options(page).getByRole('button')).toHaveText([`${host}${new URL(page.url()).origin}`]);
  await page.keyboard.press('Escape');
  await openHostSettings(page);
  // 主机's list has no saved hosts without the app's host bridge.
  await expect(settingsGroup(page, '主机').getByRole('button', { name: '此主机', exact: true })).toBeVisible();
  await expect(settingsGroup(page, '主机').getByRole('button', { name: '这台 Mac 保存的主机', exact: true })).toHaveCount(0);
  await expect(settings(page).getByRole('button', { name: '添加远程主机' })).toHaveCount(0);
  await expect(settings(page).getByRole('button', { name: '退出此浏览器' })).toBeVisible();
  await expect(settings(page).getByText('更新 Polyforge Mac 应用后可添加和切换远程主机。')).toHaveCount(0);
  // A browser saves no host record (the host's own page and its login cookie): nothing to remove, 「退出此浏览器」 instead.
  await expect(settings(page).getByRole('button', { name: /移除/ })).toHaveCount(0);
});

test('the Mac app menu\'s 「设置…」 (⌘,) opens 设置 on the page shown last @host30', async ({ page }) => {
  // The bridge member of a Mac app with the menu item: the page's listeners, and the item chosen.
  await page.addInitScript(() => {
    const listeners = new Set<() => void>();
    Object.assign(window, {
      polyforgeClient: {
        setThemeSource() {},
        onSettingsRequest(listener: () => void) {
          listeners.add(listener);
          return () => { listeners.delete(listener); };
        },
      },
      settingsListeners: () => listeners.size,
      chooseSettings: () => { for (const listener of listeners) listener(); },
    });
  });
  await openSignedIn(page);
  // One listener per page: the app enables nothing else for it.
  await expect.poll(() => page.evaluate(() => (window as unknown as { settingsListeners(): number }).settingsListeners())).toBe(1);
  await expect(settings(page)).toHaveCount(0);
  await page.evaluate(() => (window as unknown as { chooseSettings(): void }).chooseSettings());
  await expect(settings(page)).toBeVisible();
  // On the page shown last (S17): 对外访问, then closed and chosen again.
  await goToSettings(page, '对外访问');
  await settings(page).getByRole('button', { name: '关闭设置', exact: true }).click();
  await expect(settings(page)).toHaveCount(0);
  await page.evaluate(() => (window as unknown as { chooseSettings(): void }).chooseSettings());
  await expectSettingsPage(page, '对外访问');
});

// A saved host named by its tailnet address: the button and every row show its first label, the rows' address without
// the tailnet suffix, as on a phone.
test('a host saved under a tailnet name shows its short name in the button and the list, never the tailnet suffix', async ({ page }) => {
  const tailnetHost: Row = { id: 'r-1234123412341234', local: false, name: 'devbox.tail0000.ts.net',
    origin: 'https://devbox.tail0000.ts.net:8443', current: false, status: 'online' };
  await openSignedIn(page, { rows: [localRow(), tailnetHost] });
  await summary(page).click();
  await expect(options(page).getByRole('button', { name: /^devbox/ })).toHaveText('devboxhttps://devbox:8443');
  await expect(options(page).getByRole('button', { name: '管理 devbox…', exact: true })).toBeVisible();
  await expect(page.getByText(/\.ts\.net/)).toHaveCount(0);
});

test('a narrow window keeps the menu on screen and the protocol beside the address, down to 320px', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openSignedIn(page, { rows: [localRow(), office, lab] });
  await summary(page).click();
  const box = (await options(page).boundingBox())!;
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(390);
  await options(page).getByRole('button', { name: '添加远程主机' }).click();
  const add = addDialog(page);
  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 844 });
    const [scheme, address] = await Promise.all([add.getByRole('combobox', { name: '连接协议', exact: true }).boundingBox(),
      add.getByLabel('主机地址').boundingBox()]);
    expect(scheme!.x + scheme!.width).toBeLessThanOrEqual(address!.x + 1);
    expect(Math.abs(scheme!.y - address!.y)).toBeLessThan(1);
    expect(address!.width).toBeGreaterThanOrEqual(140);
    expect(address!.x + address!.width).toBeLessThanOrEqual(width);
  }
  // The dialog body never scrolls sideways.
  expect(await add.locator('.desktop-dialog-body').evaluate(body => body.scrollWidth <= body.clientWidth)).toBe(true);
});

test('a new key for the shown host signs it in again as the page\'s one sign-in: meanwhile the menu switches to no other host', async ({ page }) => {
  await openSignedIn(page, { rows: [localRow(false), { ...office, current: true }, lab] });
  // The app takes its time to sign in again.
  await page.evaluate(() => {
    const win = window as unknown as { polyforgeClient: { workstations: Record<string, unknown> }; __fakeCalls: unknown[][] };
    win.polyforgeClient.workstations.signInAgain = () => {
      win.__fakeCalls.push(['signInAgain']);
      return new Promise(() => {});
    };
  });
  await openHostSettings(page);
  const key = settings(page).getByRole('region', { name: '连接', exact: true }).getByLabel('主机密钥', { exact: true });
  await key.fill('rotated');
  await key.press('Enter');
  await expect.poll(() => named(page, 'signInAgain')).toEqual([[]]);
  expect((await named(page, 'update')).at(-1)).toEqual([office.id, { key: 'rotated' }]);
  await settings(page).getByRole('button', { name: '关闭设置', exact: true }).click();
  await summary(page).click();
  const other = options(page).getByRole('button', { name: /^实验室/ });
  await expect(other).toHaveAttribute('aria-disabled', 'true');
  await other.click({ force: true });
  await expect(options(page).getByRole('button', { name: '添加远程主机' })).toBeDisabled();
  expect(await named(page, 'open')).toEqual([]);
});

test('a page kept with 「留下」 after its host signed in again switches hosts as before', async ({ page }) => {
  await openSignedIn(page, { rows: [localRow(false), { ...office, current: true }, lab] });
  // Signed in, but the reload that follows was stopped.
  await setResults(page, { signInAgain: { ok: true } });
  await openHostSettings(page);
  const key = settings(page).getByRole('region', { name: '连接', exact: true }).getByLabel('主机密钥', { exact: true });
  await key.fill('rotated');
  await key.press('Enter');
  await expect.poll(() => named(page, 'signInAgain')).toEqual([[]]);
  await settings(page).getByRole('button', { name: '关闭设置', exact: true }).click();
  await summary(page).click();
  await options(page).getByRole('button', { name: /^实验室/ }).click();
  await expect.poll(() => named(page, 'open')).toEqual([[lab.id]]);
});
