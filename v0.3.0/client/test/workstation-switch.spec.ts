// carries: v0.3.0/client/src/renderer/WorkstationMenu.tsx, v0.3.0/client/src/renderer/client-workstations.ts, v0.3.0/client/src/renderer/settings/WorkstationDialog.tsx, v0.3.0/client/src/renderer/settings/SettingsWorkstations.tsx, v0.3.0/client/src/renderer/workstations.css, v0.3.0/client/src/shared/workstation-install.ts, v0.3.0/client/src/shared/workstation-copy.ts
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';

// The Mac app's host bridge (window.polyforgeClient.workstations) and its local-only export bridge, faked in the page:
// each call is recorded, and a test sets the next results through window.__fakeResults.
type Row = { id: string; local: boolean; name: string; origin: string; current: boolean; status: string; install?: Record<string, unknown> };
type Fake = { rows: Row[]; installer?: { url: string; version: string } | null; exporting?: boolean; oldApp?: boolean };
type Call = [string, ...unknown[]];

const localRow = (current = true): Row => ({ id: 'local', local: true, name: '本机', origin: 'http://127.0.0.1:30143', current, status: 'online' });
const office: Row = { id: 'r-0123456789abcdef', local: false, name: '办公室 Linux', origin: 'https://office.example.com:8443', current: false, status: 'online' };
const lab: Row = { id: 'r-fedcba9876543210', local: false, name: '实验室', origin: 'http://lab.example.com:30141', current: false, status: 'offline' };
const installer = { url: 'https://dev.example.com/bundle/dev2/polyforge-host-installer.tar.gz', version: 'v0.3.0-dev.19' };
const generatedKey = 'Qm9ndXMta2V5LWZvci10aGUtc3BlYy0wMTIzNDU2Nzg5';
const backup = '/Users/me/Documents/polyforge-backup-20261201T080000Z.tar.gz';

const menu = (page: Page) => page.locator('.shell-station-menu');
const summary = (page: Page) => menu(page).locator('summary');
const options = (page: Page) => page.getByRole('group', { name: '主机', exact: true });
const addDialog = (page: Page) => page.getByRole('dialog', { name: '添加远程主机' });
const editDialog = (page: Page) => page.getByRole('dialog', { name: '填写主机地址' });
const settings = (page: Page) => page.getByRole('dialog', { name: '设置', exact: true });
const toastBox = (page: Page) => page.locator('.desktop-toast');
const calls = (page: Page) => page.evaluate(() => (window as unknown as { __fakeCalls: Call[] }).__fakeCalls);
const named = async (page: Page, name: string) => (await calls(page)).filter(call => call[0] === name).map(call => call.slice(1));
const setResults = (page: Page, results: Record<string, unknown>) =>
  page.evaluate(next => { (window as unknown as { __fakeResults: unknown }).__fakeResults = next; }, results);

async function fakeApp(page: Page, fake: Fake) {
  await page.addInitScript(({ rows, installer, key, exporting, oldApp }) => {
    const win = window as unknown as Record<string, unknown>;
    const calls: unknown[][] = [];
    const listeners = new Set<(rows: unknown) => void>();
    let shown = rows;
    win.__fakeCalls = calls;
    win.__fakeResults = {};
    const result = (name: string, fallback: unknown) => (win.__fakeResults as Record<string, unknown>)[name] ?? fallback;
    const record = (name: string, ...args: unknown[]) => { calls.push([name, ...args]); };
    win.__setRows = (next: typeof rows) => { shown = next; for (const listener of listeners) listener(shown); };
    win.polyforgeClient = oldApp ? { setThemeSource() {} } : { setThemeSource() {}, workstations: {
      list: async () => { record('list'); return shown; },
      refresh: async () => { record('refresh'); return shown; },
      onChange: (listener: (rows: unknown) => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
      generateKey: async () => { record('generateKey'); return key; },
      test: async (input: unknown) => { record('test', input); return result('test', { ok: true }); },
      add: async (draft: unknown) => { record('add', draft); return result('add', { ok: true, id: 'r-1111111111111111' }); },
      open: async (id: string) => { record('open', id); return (result('open', {}) as Record<string, unknown>)[id] ?? { ok: true }; },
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
      installerSource: async () => installer,
    } };
    if (!exporting) return;
    let progress: ((phase: string) => void) | undefined;
    let finish: ((result: unknown) => void) | undefined;
    win.__exportPhase = (phase: string) => progress?.(phase);
    win.__finishExport = (outcome: unknown) => finish?.(outcome);
    win.polyforgeLocalWorkstation = {
      update: async () => {},
      exportData: () => { record('exportData'); return new Promise(resolve => { finish = resolve; }); },
      onExportProgress: (listener: (phase: string) => void) => { progress = listener; return () => { progress = undefined; }; },
      revealExport: async (file: string) => { record('revealExport', file); return result('revealExport', true); },
    };
  }, { rows: fake.rows, installer: fake.installer ?? null, key: generatedKey, exporting: Boolean(fake.exporting), oldApp: Boolean(fake.oldApp) });
}

/** The page's host login already in the context, as the Mac app leaves it before it shows a host. */
async function openSignedIn(page: Page, fake?: Fake) {
  expect((await page.request.post('/__fixture/reset', { data: {} })).ok()).toBe(true);
  if (fake) await fakeApp(page, fake);
  expect((await page.request.post('/api/web-auth', { data: { password: 'fixture-secret' } })).ok()).toBe(true);
  await page.goto('/');
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
}

async function openHostSettings(page: Page) {
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await settings(page).getByRole('navigation', { name: '常规分类' }).getByRole('button', { name: '主机', exact: true }).click();
}

/**
 * The page as a browser shows it over plain HTTP on another address than loopback (no secure context): no
 * crypto.randomUUID, no navigator.clipboard, isSecureContext false. What document.execCommand('copy') copies is kept
 * in window.__copied.
 */
async function insecureContext(page: Page) {
  await page.addInitScript(() => {
    delete (Crypto.prototype as { randomUUID?: unknown }).randomUUID;
    delete (Navigator.prototype as { clipboard?: unknown }).clipboard;
    Object.defineProperty(window, 'isSecureContext', { value: false });
    const copied: string[] = [];
    (window as unknown as { __copied: string[] }).__copied = copied;
    const exec = Document.prototype.execCommand;
    Document.prototype.execCommand = function (this: Document, command: string, ...rest: [boolean?, string?]) {
      const area = document.activeElement;
      if (command === 'copy' && area instanceof HTMLTextAreaElement) copied.push(area.value.slice(area.selectionStart, area.selectionEnd));
      return exec.call(this, command, ...rest);
    };
  });
}
const copiedTexts = (page: Page) => page.evaluate(() => (window as unknown as { __copied: string[] }).__copied);

test.use({ viewport: { width: 1280, height: 860 } });

test('outside a secure context (a host page over plain HTTP elsewhere than loopback) both install commands still copy', async ({ page }) => {
  await insecureContext(page);
  const shown = { ...office, current: true, install: { scheme: 'https', host: 'office.example.com', port: 8443,
    dataDir: '/srv/polyforge/data', workspaceDir: '/srv/polyforge/workspace' } };
  await openSignedIn(page, { rows: [localRow(false), shown, lab], installer });
  expect(await page.evaluate(() => 'clipboard' in navigator)).toBe(false);
  await openHostSettings(page);
  const params = settings(page).getByRole('region', { name: '当前主机' }).getByRole('group', { name: '安装参数' });
  await params.getByRole('button', { name: '复制重装命令' }).click();
  await expect(params.getByRole('status')).toHaveText('已复制重装命令。');
  expect((await copiedTexts(page)).at(-1)).toContain("IFS= read -rsp 'Polyforge key: ' pf_key");
  await settings(page).getByRole('button', { name: '关闭设置', exact: true }).click();
  await summary(page).click();
  await options(page).getByRole('button', { name: '添加远程主机' }).click();
  const add = addDialog(page);
  await add.getByLabel('主机名称').fill('新办公室');
  await add.getByLabel('主机地址').fill('office2.example.com:8443');
  await add.getByRole('button', { name: '复制安装命令', exact: true }).click();
  await expect(add.getByRole('status').filter({ hasText: '已复制安装命令。' })).toBeVisible();
  expect((await copiedTexts(page)).at(-1)).toContain("./install-workstation.sh --scheme https --host 'office2.example.com' --port 8443");
  expect(await copiedTexts(page)).toHaveLength(2);
});

test('the host menu lists the hosts, opens one, says when it is offline and asks again for a refused key', async ({ page }, info) => {
  await openSignedIn(page, { rows: [localRow(), office, lab], installer });
  await expect(summary(page)).toHaveAccessibleName('切换主机，当前为 本机');
  await summary(page).click();
  await expect(options(page).getByRole('button')).toHaveText([/^本机这台设备/, /^办公室 Linuxhttps:\/\/office\.example\.com:8443$/,
    /^实验室http:\/\/lab\.example\.com:30141离线$/, '添加远程主机']);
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
  await expect(editDialog(page)).toHaveCount(0);

  // A refused key opens 「填写主机地址」 with the saved name and address, the key field focused and empty.
  await setResults(page, { open: { [office.id]: { ok: false, code: 'key-rejected', field: 'key', message: '办公室 Linux 拒绝了密钥，请更新密钥。' } } });
  await summary(page).click();
  await options(page).getByRole('button', { name: /^办公室 Linux/ }).click();
  await expect(toastBox(page)).toHaveText('办公室 Linux 拒绝了密钥，请更新密钥。');
  const edit = editDialog(page);
  await expect(edit.getByLabel('主机名称')).toHaveValue('办公室 Linux');
  await expect(edit.getByRole('combobox', { name: '连接协议' })).toHaveValue('https');
  await expect(edit.getByLabel('主机地址')).toHaveValue('office.example.com:8443');
  await expect(edit.getByLabel('密钥', { exact: true })).toBeFocused();
  await expect(edit.getByText('留空则沿用已保存的密钥。')).toBeVisible();
  await expect(edit.getByRole('group', { name: '连接方式' })).toHaveCount(0);
  await expect(edit.getByLabel('对外端口')).toHaveCount(0);
  await edit.getByLabel('密钥', { exact: true }).fill('a-new-key');
  await edit.getByRole('button', { name: '保存并打开' }).click();
  await expect(edit).toHaveCount(0);
  expect(await named(page, 'update')).toEqual([[office.id, { name: '办公室 Linux', origin: office.origin, key: 'a-new-key' }, { open: true }]]);
  await expect(summary(page)).toBeFocused();
});

test('「新建 Docker 主机」 builds the install command from the form and adds the host with its install parameters', async ({ page }, info) => {
  const logs: string[] = [];
  page.on('console', message => logs.push(message.text()));
  await openSignedIn(page, { rows: [localRow(), office], installer });
  await summary(page).click();
  await options(page).getByRole('button', { name: '添加远程主机' }).click();
  const add = addDialog(page);
  await expect(add.getByRole('group', { name: '连接方式' }).getByRole('button')).toHaveText(['新建 Docker 主机', '连接已有主机']);
  await expect(add.getByRole('button', { name: '新建 Docker 主机' })).toHaveAttribute('aria-pressed', 'true');
  await expect(add.getByLabel('主机名称')).toBeFocused();
  // The key comes from the app, shows only here and only inside the command; the field is read-only.
  const key = add.getByLabel('密钥', { exact: true });
  await expect(key).toHaveValue(generatedKey);
  await expect(key).toHaveAttribute('readonly', '');
  await expect(key).toHaveAttribute('type', 'password');
  await expect(add.getByLabel('数据目录')).toHaveValue('~/polyforge/data');
  await expect(add.getByLabel('工作空间目录')).toHaveValue('~/polyforge/workspace');
  await expect(add.getByLabel('对外端口')).toHaveValue('8443');
  // Untouched, the form shows no error; the command waits for an address.
  await expect(add.getByRole('alert')).toHaveCount(0);
  await expect(add.getByText('填好以上各项后显示安装命令。')).toBeVisible();

  const address = add.getByLabel('主机地址');
  await add.getByLabel('主机名称').fill('新办公室');
  await address.fill('Office2.Example.com');
  await address.blur();
  await expect(add.getByRole('alert')).toHaveText('主机地址的端口应为 8443。HTTPS 的默认端口 443 可省略。');
  await address.fill('office2.example.com:8443');
  await expect(add.getByRole('alert')).toHaveCount(0);
  const command = add.getByLabel('安装命令');
  await expect(command).toHaveText(`curl -fsSL '${installer.url}' | tar -xz && cd polyforge-host-installer && printf '%s\\n' '${generatedKey}' | ` +
    `./install-workstation.sh --scheme https --host 'office2.example.com' --port 8443 --data-dir "$HOME"'/polyforge/data' ` +
    `--workspace-dir "$HOME"'/polyforge/workspace' --version 'v0.3.0-dev.19' --key-stdin`);
  await page.screenshot({ path: info.outputPath('host-add-install-light.png') });
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.screenshot({ path: info.outputPath('host-add-install-dark.png') });
  await page.emulateMedia({ colorScheme: 'light' });

  // The workspace directory follows the data directory until it is edited.
  await add.getByLabel('数据目录').fill('/srv/pf/data');
  await expect(add.getByLabel('工作空间目录')).toHaveValue('/srv/pf/workspace');
  await expect(command).toContainText("--data-dir '/srv/pf/data' --workspace-dir '/srv/pf/workspace'");
  await add.getByLabel('工作空间目录').fill('/srv/repos');
  await add.getByLabel('数据目录').fill('/srv/other/data');
  await expect(add.getByLabel('工作空间目录')).toHaveValue('/srv/repos');
  await add.getByLabel('工作空间目录').fill('/srv/other/data/ws');
  await add.getByLabel('工作空间目录').blur();
  await expect(add.getByRole('alert')).toHaveText('工作空间目录不能与数据目录相同，也不能互相包含。');
  await expect(command).toHaveCount(0);
  await add.getByLabel('工作空间目录').fill('/srv/repos');

  // A pasted full address sets the protocol; plain HTTP is allowed anywhere, with a warning.
  await address.fill('http://office2.example.com:8080');
  await expect(add.getByRole('combobox', { name: '连接协议' })).toHaveValue('http');
  await expect(address).toHaveValue('office2.example.com:8080');
  await expect(add.getByText('HTTP 会明文传输密钥，只适合内网或 VPN。')).toBeVisible();
  await expect(add.getByRole('alert')).toHaveText('主机地址的端口应为 8443。HTTP 的默认端口 80 可省略。');
  await add.getByLabel('对外端口').fill('8080');
  await expect(command).toContainText("--scheme http --host 'office2.example.com' --port 8080 --data-dir '/srv/other/data' --workspace-dir '/srv/repos'");
  // A path, an address already added and this Mac's own address are refused.
  for (const [typed, problem] of [['office2.example.com:8080/app', '主机地址须为根地址，不含路径、参数或凭据。'],
    ['https://office.example.com:8443', '已添加这个连接地址。'], ['http://127.0.0.1:30143', '这是本机的地址。']]) {
    await address.fill(typed);
    await expect(add.getByRole('alert')).toHaveText(problem);
  }
  await address.fill('http://office2.example.com:8080');

  // 「测试」 saves nothing and says what the host answered.
  await add.getByRole('button', { name: '测试', exact: true }).click();
  await expect(add.getByRole('status').filter({ hasText: '测试通过' })).toHaveText('测试通过：主机可访问，密钥有效。');
  expect(await named(page, 'test')).toEqual([[{ origin: 'http://office2.example.com:8080', key: generatedKey }]]);
  await setResults(page, { test: { ok: false, code: 'unreachable', message: '新办公室 当前离线。' } });
  await add.getByRole('button', { name: '测试', exact: true }).click();
  await expect(add.getByRole('alert')).toHaveText('新办公室 当前离线。');
  await setResults(page, {});

  await add.getByRole('button', { name: '添加并打开' }).click();
  await expect(add).toHaveCount(0);
  expect(await named(page, 'add')).toEqual([[{ name: '新办公室', origin: 'http://office2.example.com:8080', key: generatedKey,
    install: { scheme: 'http', host: 'office2.example.com', port: 8080, dataDir: '/srv/other/data', workspaceDir: '/srv/repos' } }]]);
  // The page keeps no key: not in its storage, the host's saved UI state or the console.
  const stored = await page.evaluate(() => JSON.stringify([Object.entries(localStorage), Object.entries(sessionStorage)]));
  expect(stored).not.toContain(generatedKey);
  expect(await (await page.request.get('/api/client-state')).text()).not.toContain(generatedKey);
  expect(logs.join('\n')).not.toContain(generatedKey);
});

test('「连接已有主机」 hides the port and the install box, takes the typed key, and shows a refusal under its field', async ({ page }, info) => {
  await openSignedIn(page, { rows: [localRow(), office], installer });
  await summary(page).click();
  await options(page).getByRole('button', { name: '添加远程主机' }).click();
  const add = addDialog(page);
  await add.getByRole('button', { name: '连接已有主机' }).click();
  await expect(add.getByRole('button', { name: '连接已有主机' })).toHaveAttribute('aria-pressed', 'true');
  await expect(add.getByLabel('对外端口')).toHaveCount(0);
  await expect(add.getByRole('region', { name: '在远程机器上安装' })).toHaveCount(0);
  const key = add.getByLabel('密钥', { exact: true });
  await expect(key).toHaveValue('');
  await expect(key).not.toHaveAttribute('readonly', '');
  await expect(add.getByText('请输入该主机当前的密钥。忘记后需要在主机上更新。')).toBeVisible();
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

test('without an installer source the dialog only connects to an existing host', async ({ page }) => {
  await openSignedIn(page, { rows: [localRow()], installer: null });
  await summary(page).click();
  await options(page).getByRole('button', { name: '添加远程主机' }).click();
  await expect(addDialog(page).getByRole('group', { name: '连接方式' })).toHaveCount(0);
  await expect(addDialog(page).getByLabel('对外端口')).toHaveCount(0);
  await expect(addDialog(page).getByLabel('密钥', { exact: true })).toHaveValue('');
  await addDialog(page).getByRole('button', { name: '取消' }).click();
  await expect(summary(page)).toBeFocused();
});

test('Settings → 主机 lists every host; another host opens, changes or goes after a confirmation', async ({ page, context }, info) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const shown = { ...office, current: true, install: { scheme: 'https', host: 'office.example.com', port: 8443,
    dataDir: '/srv/polyforge/data', workspaceDir: '/srv/polyforge/workspace' } };
  await openSignedIn(page, { rows: [localRow(false), shown, lab], installer });
  await expect(summary(page)).toHaveAccessibleName('切换主机，当前为 办公室 Linux');
  await openHostSettings(page);
  const dialog = settings(page);
  await expect(dialog.getByRole('heading', { name: '主机', exact: true })).toBeVisible();
  const current = dialog.getByRole('region', { name: '当前主机' });
  await expect(current.getByRole('definition').first()).toHaveText('办公室 Linux');
  // A host from 「新建 Docker 主机」 keeps its install directories and its install command, which asks for the key.
  const params = current.getByRole('group', { name: '安装参数' });
  await expect(params.getByRole('definition')).toHaveText(['/srv/polyforge/data', '/srv/polyforge/workspace']);
  await params.getByRole('button', { name: '复制重装命令' }).click();
  await expect(params.getByRole('status')).toHaveText('已复制重装命令。');
  const copied = await page.evaluate(() => navigator.clipboard.readText());
  expect(copied).toContain("IFS= read -rsp 'Polyforge key: ' pf_key");
  expect(copied).toContain("--scheme https --host 'office.example.com' --port 8443 --data-dir '/srv/polyforge/data'");
  // Not this Mac's own host: no export.
  await expect(dialog.getByRole('button', { name: '导出数据' })).toHaveCount(0);
  const all = dialog.getByRole('region', { name: '所有主机' });
  await expect(all.getByRole('button')).toHaveText([/^本机这台设备在线$/, /^办公室 Linuxhttps:\/\/office\.example\.com:8443当前$/,
    /^实验室http:\/\/lab\.example\.com:30141离线$/]);
  await expect.poll(() => named(page, 'refresh')).toHaveLength(1);
  await all.scrollIntoViewIfNeeded();
  await page.screenshot({ path: info.outputPath('settings-hosts-light.png') });
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.screenshot({ path: info.outputPath('settings-hosts-dark.png') });
  await page.emulateMedia({ colorScheme: 'light' });

  await all.getByRole('button', { name: /^实验室/ }).click();
  const detail = dialog.getByRole('region', { name: '实验室' });
  await expect(detail.getByRole('heading', { name: '实验室' })).toBeFocused();
  await expect(detail.getByRole('definition')).toHaveText(['http://lab.example.com:30141', '离线']);
  await detail.getByRole('button', { name: '打开主机' }).click();
  await expect.poll(() => named(page, 'open')).toEqual([[lab.id]]);
  await detail.getByRole('button', { name: '修改地址或密钥' }).click();
  await expect(editDialog(page).getByLabel('主机名称')).toHaveValue('实验室');
  await expect(editDialog(page).getByRole('combobox', { name: '连接协议' })).toHaveValue('http');
  await editDialog(page).getByRole('button', { name: '取消' }).click();
  await detail.getByRole('button', { name: '移除' }).click();
  const confirm = page.getByRole('dialog', { name: '移除「实验室」？' });
  await expect(confirm).toContainText('只从这台 Mac 移除它的地址和密钥，不会停止或删除远程主机上的数据。');
  await confirm.getByRole('button', { name: '移除' }).click();
  await expect(toastBox(page)).toHaveText('已移除 实验室。');
  expect(await named(page, 'remove')).toEqual([[lab.id]]);
  await expect(all.getByRole('button')).toHaveText([/^本机/, /^办公室 Linux/]);
  // 「修改地址或密钥」 on the shown host signs it in again once a new key is saved.
  await current.getByRole('button', { name: '修改地址或密钥' }).click();
  await editDialog(page).getByLabel('密钥', { exact: true }).fill('rotated');
  await setResults(page, { signInAgain: { ok: false, code: 'unreachable', message: '办公室 Linux 当前离线。' } });
  await editDialog(page).getByRole('button', { name: '保存并打开' }).click();
  await expect(editDialog(page).getByRole('alert')).toHaveText('办公室 Linux 当前离线。');
  expect(await named(page, 'update')).toEqual([[office.id, { name: '办公室 Linux', origin: office.origin, key: 'rotated' }]]);
  expect(await named(page, 'signInAgain')).toEqual([[]]);
});

test('「导出数据」 on this Mac\'s own host: progress from the app, the file in a toast with Finder, nothing on cancel, the reason on failure', async ({ page }, info) => {
  await openSignedIn(page, { rows: [localRow(), office], installer, exporting: true });
  await openHostSettings(page);
  const current = settings(page).getByRole('region', { name: '当前主机' });
  const exportButton = current.getByRole('button', { name: '导出数据' });
  await expect(current.getByText('备份含登录凭据和密钥，请妥善保管。')).toBeVisible();
  const finish = (result: unknown) => page.evaluate(outcome => (window as unknown as { __finishExport: (value: unknown) => void }).__finishExport(outcome), result);
  const phase = (step: string) => page.evaluate(value => (window as unknown as { __exportPhase: (value: string) => void }).__exportPhase(value), step);

  await exportButton.click();
  await expect(exportButton).toBeDisabled();
  await expect(current.getByRole('status')).toHaveText('正在检查…');
  await phase('pausing');
  await expect(current.getByRole('status')).toHaveText('正在暂停本机…');
  await phase('copying');
  await expect(current.getByRole('status')).toHaveText('正在导出数据…');
  await page.screenshot({ path: info.outputPath('settings-export-light.png') });
  await phase('resuming');
  await expect(current.getByRole('status')).toHaveText('正在恢复本机…');
  await finish({ ok: true, file: backup, bytes: 1_572_864 });
  const done = `已导出到 ${backup}（1.5 MB）`;
  await expect(toastBox(page)).toHaveText(done);
  await expect(exportButton).toBeEnabled();
  await expect(current.getByRole('status')).toHaveCount(0);
  // The settings dialog is modal, so 「在访达中显示」 sits beside the path on the page, not in the toast.
  await expect(current.getByText(done)).toBeVisible();
  await current.getByRole('button', { name: '在访达中显示' }).click();
  expect(await named(page, 'revealExport')).toEqual([[backup]]);
  await page.screenshot({ path: info.outputPath('settings-export-done-light.png') });
  await setResults(page, { revealExport: false });
  await current.getByRole('button', { name: '在访达中显示' }).click();
  await expect(toastBox(page)).toHaveText('无法在访达中显示备份文件，它可能已被移动或删除。');

  // A cancelled folder choice says nothing.
  await exportButton.click();
  await finish({ ok: false, canceled: true });
  await expect(exportButton).toBeEnabled();
  await expect(current.getByRole('alert')).toHaveCount(0);
  await expect(current.getByText(done)).toHaveCount(0);

  // A failure says why, in the app's own words.
  await exportButton.click();
  await finish({ ok: false, message: '无法在所选文件夹中写入备份。' });
  await expect(current.getByRole('alert')).toHaveText('无法在所选文件夹中写入备份。');
  expect(await named(page, 'exportData')).toHaveLength(3);
});

test('a lost login signs in again through the Mac app, and a refused key asks for it without a password dialog', async ({ page }) => {
  expect((await page.request.post('/__fixture/reset', { data: {} })).ok()).toBe(true);
  await fakeApp(page, { rows: [localRow()], installer });
  // No login in the context: the page asks the app at once, which signs in and reloads it.
  await page.goto('/');
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
  const trace = await (await page.request.get('/__fixture/trace')).json() as { method: string; pathname: string }[];
  expect(trace.filter(call => call.pathname === '/api/web-auth' && call.method === 'POST')).toHaveLength(1);
  await expect(page.getByLabel('主机密码')).toHaveCount(0);

  // A remote host whose saved key is refused: a toast and 「填写主机地址」, focus on the key.
  const remote = await page.context().newPage();
  await page.context().clearCookies();
  await fakeApp(remote, { rows: [localRow(false), { ...office, current: true }], installer });
  await remote.addInitScript(() => {
    (window as unknown as { __fakeResults: unknown }).__fakeResults = {
      signInAgain: { ok: false, code: 'key-rejected', field: 'key', message: '办公室 Linux 拒绝了密钥，请更新密钥。' },
    };
  });
  await remote.goto('/');
  await expect(toastBox(remote)).toHaveText('办公室 Linux 拒绝了密钥，请更新密钥。');
  await expect(editDialog(remote).getByLabel('密钥', { exact: true })).toBeFocused();
  await editDialog(remote).getByRole('button', { name: '取消' }).click();
  // The center button signs in through the app too; nothing asks for a password.
  const again = remote.getByRole('main').getByRole('button', { name: '重新登录', exact: true });
  await again.click();
  await expect(editDialog(remote)).toBeVisible();
  expect(await named(remote, 'signInAgain')).toHaveLength(2);
  await expect(remote.getByLabel('主机密码')).toHaveCount(0);
});

test('without the bridge a browser keeps its own host and password sign-in; an older Mac app says to update', async ({ page, context }) => {
  expect((await page.request.post('/__fixture/reset', { data: {} })).ok()).toBe(true);
  await page.goto('/');
  await page.getByRole('main').getByRole('button', { name: '设置主机', exact: true }).click();
  await expect(page.getByRole('dialog', { name: '主机设置' }).getByLabel('主机密码')).toBeFocused();
  await page.getByLabel('主机密码').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
  const host = new URL(page.url()).host;
  await expect(summary(page)).toHaveAccessibleName(`切换主机，当前为 ${host}`);
  await summary(page).click();
  await expect(options(page).getByRole('button')).toHaveText([`${host}${new URL(page.url()).origin}`]);
  await page.keyboard.press('Escape');
  await openHostSettings(page);
  await expect(settings(page).getByRole('region', { name: '所有主机' })).toHaveCount(0);
  await expect(settings(page).getByRole('button', { name: '添加远程主机' })).toHaveCount(0);
  await expect(settings(page).getByRole('button', { name: '退出登录' })).toBeVisible();
  await expect(settings(page).getByText('更新 Polyforge Mac 应用后可添加和切换远程主机。')).toHaveCount(0);

  const older = await context.newPage();
  await fakeApp(older, { rows: [], oldApp: true });
  await older.goto('/');
  await expect(older.getByRole('heading', { name: '选择会话' })).toBeVisible();
  await older.locator('.shell-station-menu summary').click();
  await expect(options(older).getByRole('button', { name: '添加远程主机' })).toHaveCount(0);
  await older.keyboard.press('Escape');
  await openHostSettings(older);
  await expect(settings(older).getByText('更新 Polyforge Mac 应用后可添加和切换远程主机。')).toBeVisible();
  await expect(settings(older).getByRole('region', { name: '所有主机' })).toHaveCount(0);
  await expect(settings(older).getByRole('button', { name: '退出登录' })).toHaveCount(0);
});

test('a narrow window keeps the menu on screen and the address beside its port, under it below 350px', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openSignedIn(page, { rows: [localRow(), office, lab], installer });
  await summary(page).click();
  const box = (await options(page).boundingBox())!;
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(390);
  await options(page).getByRole('button', { name: '添加远程主机' }).click();
  const add = addDialog(page);
  const [scheme, address, port] = await Promise.all([add.getByRole('combobox', { name: '连接协议' }).boundingBox(),
    add.getByLabel('主机地址').boundingBox(), add.getByLabel('对外端口').boundingBox()]);
  expect(scheme!.x + scheme!.width).toBeLessThanOrEqual(address!.x + 1);
  expect(address!.x + address!.width).toBeLessThanOrEqual(port!.x);
  expect(Math.abs(address!.y - port!.y)).toBeLessThan(1);
  expect(port!.x + port!.width).toBeLessThanOrEqual(390);
  await page.setViewportSize({ width: 320, height: 844 });
  const [narrowAddress, narrowPort] = await Promise.all([add.getByLabel('主机地址').boundingBox(), add.getByLabel('对外端口').boundingBox()]);
  expect(narrowAddress!.width).toBeGreaterThanOrEqual(140);
  expect(narrowAddress!.y + narrowAddress!.height).toBeLessThan(narrowPort!.y);
  // The dialog body never scrolls sideways.
  expect(await add.locator('.desktop-dialog-body').evaluate(body => body.scrollWidth <= body.clientWidth)).toBe(true);
});
