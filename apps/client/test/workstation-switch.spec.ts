// carries: apps/client/src/renderer/WorkstationMenu.tsx, apps/client/src/renderer/client-workstations.ts, apps/client/src/renderer/settings/WorkstationDialog.tsx, apps/client/src/renderer/settings/SettingsWorkstations.tsx, apps/client/src/renderer/workstations.css, apps/client/src/shared/workstation-install.ts, apps/client/src/shared/workstation-copy.ts
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { expectSettingsPage, goToSettings, hostTab, settingsList } from './settings-nav.ts';

// The Mac app's host bridge (window.polyforgeClient.workstations) and its local-only export bridge, faked in the page:
// each call is recorded, and a test sets the next results through window.__fakeResults.
type Row = { id: string; local: boolean; name: string; origin: string; current: boolean; status: string; install?: Record<string, unknown> };
type Fake = {
  rows: Row[]; installer?: { url: string; version: string } | null; exporting?: boolean; oldApp?: boolean;
  /** A Mac app with the host list but before removeCurrent (dev.25 and older). */
  noRemoveCurrent?: boolean;
};
type Call = [string, ...unknown[]];

const localRow = (current = true): Row => ({ id: 'local', local: true, name: '本机', origin: 'http://127.0.0.1:30143', current, status: 'online' });
const office: Row = { id: 'r-0123456789abcdef', local: false, name: '办公室 Linux', origin: 'https://office.example.com:8443', current: false, status: 'online' };
const lab: Row = { id: 'r-fedcba9876543210', local: false, name: '实验室', origin: 'http://lab.example.com:30141', current: false, status: 'offline' };
// The app's installer from the channel's signed manifest (main/installer-source.ts): the command checks its sha256.
const installer = { url: 'https://dl.example.com/channels/dev/installer/polyforge-host-installer-v0.3.0-dev.19.tar.gz', version: 'v0.3.0-dev.19',
  sha256: 'ab'.repeat(32), size: 15000 };
const download = `curl -fsSL --proto '=https' -o polyforge-host-installer.tar.gz '${installer.url}' && ` +
  `printf '%s  %s\\n' ${installer.sha256} polyforge-host-installer.tar.gz | sha256sum -c --quiet && ` +
  'tar -xzf polyforge-host-installer.tar.gz && cd polyforge-host-installer';
const generatedKey = 'Qm9ndXMta2V5LWZvci10aGUtc3BlYy0wMTIzNDU2Nzg5';
const backup = '/Users/me/Documents/polyforge-backup-20261201T080000Z.tar.gz';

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
  await page.addInitScript(({ rows, installer, key, exporting, oldApp, noRemoveCurrent }) => {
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
    win.polyforgeClient = oldApp ? { setThemeSource() {} } : { setThemeSource() {}, workstations: {
      list: async () => { record('list'); return shown; },
      refresh: async () => { record('refresh'); return shown; },
      onChange: (listener: (rows: unknown) => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
      generateKey: async () => { record('generateKey'); return key; },
      test: async (input: unknown) => { withAttempt('test', input); return result('test', { ok: true }); },
      add: async (draft: unknown) => { withAttempt('add', draft); return result('add', { ok: true, id: 'r-1111111111111111' }); },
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
      // Answers __fakeResults.removeCurrent at once; without one it waits for __finishRemoveCurrent (the switch to 本机).
      ...(!noRemoveCurrent && { removeCurrent: (id: string) => {
        record('removeCurrent', id);
        const answer = result('removeCurrent', undefined);
        return answer ? Promise.resolve(answer) : new Promise(resolve => { win.__finishRemoveCurrent = resolve; });
      } }),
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
  }, { rows: fake.rows, installer: fake.installer ?? null, key: generatedKey, exporting: Boolean(fake.exporting), oldApp: Boolean(fake.oldApp),
    noRemoveCurrent: Boolean(fake.noRemoveCurrent) });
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

/** 「管理…」 (⋯) at the end of a host's row in the top bar's menu (owner 12-06, polyforge#314): 设置 shows that host. */
async function manageHost(page: Page, name: string) {
  if (await settings(page).count()) await settings(page).getByRole('button', { name: '关闭设置', exact: true }).click();
  await summary(page).click();
  await options(page).getByRole('button', { name: `管理 ${name}…`, exact: true }).click();
  await expect(settings(page)).toBeVisible();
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
  await hostTab(page, '资源与安装').click();
  const params = settings(page).getByRole('region', { name: '安装参数' });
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

test('the host menu lists the hosts, opens one, says when it is offline and asks in place for a refused key @host30', async ({ page }, info) => {
  await openSignedIn(page, { rows: [localRow(), office, lab], installer });
  await expect(summary(page)).toHaveAccessibleName('切换主机，当前为 本机');
  await summary(page).click();
  // Each row ends in 「管理…」 (⋯, owner 12-06): that host's page in 设置.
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

  // A refused key opens that host's page in 设置 › 主机 › 此主机 (owner 12-06: no page of saved hosts) with the caret in
  // its key field, which keeps the saved key until replaced; 「返回此主机」 above it.
  await setResults(page, { open: { [office.id]: { ok: false, code: 'key-rejected', field: 'key', message: '办公室 Linux 拒绝了密钥，请更新密钥。' } } });
  await summary(page).click();
  await options(page).getByRole('button', { name: /^办公室 Linux/ }).click();
  await expect(toastBox(page)).toHaveText('办公室 Linux 拒绝了密钥，请更新密钥。');
  await expectSettingsPage(page, '此主机');
  const detail = settings(page).getByRole('region', { name: '办公室 Linux' });
  await expect(detail.getByRole('button', { name: '返回此主机', exact: true })).toBeVisible();
  const key = detail.getByLabel('密钥', { exact: true });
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
  // The directories follow the name (another name, another host on the server): blank until one is typed.
  await expect(add.getByLabel('数据目录')).toHaveValue('');
  await expect(add.getByLabel('数据目录')).toHaveAttribute('placeholder', '~/polyforge/<名称>/data');
  await expect(add.getByLabel('对外端口')).toHaveValue('8443');
  // Untouched, the form shows no error; the command waits for an address.
  await expect(add.getByRole('alert')).toHaveCount(0);
  await expect(add.getByText('填好以上各项后显示安装命令。')).toBeVisible();

  // The address is the host only; protocol and port have their own fields, so the address cannot disagree with the port.
  const address = add.getByLabel('主机地址');
  const port = add.getByLabel('对外端口');
  await add.getByLabel('主机名称').fill('新办公室');
  await expect(add.getByLabel('数据目录')).toHaveValue('~/polyforge/新办公室/data');
  await expect(add.getByLabel('工作空间目录')).toHaveValue('~/polyforge/新办公室/workspace');
  await address.fill('Office2.Example.com');
  await address.blur();
  await expect(add.getByRole('alert')).toHaveCount(0);
  await expect(add.getByText('访问地址：https://office2.example.com:8443')).toBeVisible();
  // A port typed into the address moves to its field on blur.
  await address.fill('office2.example.com:9443');
  await address.blur();
  await expect(address).toHaveValue('office2.example.com');
  await expect(port).toHaveValue('9443');
  await expect(add.getByRole('status').filter({ hasText: '已把端口 9443 移到「对外端口」。' })).toBeVisible();
  await port.fill('8443');
  await expect(add.getByRole('alert')).toHaveCount(0);
  const command = add.getByLabel('安装命令');
  await expect(command).toHaveText(`${download} && printf '%s\\n' '${generatedKey}' | ` +
    `./install-workstation.sh --scheme https --host 'office2.example.com' --port 8443 --data-dir "$HOME"'/polyforge/新办公室/data' ` +
    `--workspace-dir "$HOME"'/polyforge/新办公室/workspace' --key-stdin`);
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

  // A pasted full address sets the protocol and the port on blur; plain HTTP only on a loopback host (dev.31: a host
  // published on another address is HTTPS only), with a warning.
  const protocol = add.getByRole('combobox', { name: '协议', exact: true });
  await address.fill('http://office2.example.com:8080');
  await address.blur();
  await expect(protocol).toHaveValue('http');
  await expect(address).toHaveValue('office2.example.com');
  await expect(port).toHaveValue('8080');
  await expect(add.getByText('HTTP 会明文传输密钥，只适合内网或 VPN。')).toBeVisible();
  await expect(add.getByRole('alert')).toHaveText('远程主机只能用 HTTPS；HTTP 只用于 localhost、127.0.0.0/8 或 ::1。');
  await expect(command).toHaveCount(0);
  await address.fill('localhost');
  await expect(add.getByRole('alert')).toHaveCount(0);
  await expect(command).toContainText("--scheme http --host 'localhost' --port 8080 --data-dir '/srv/other/data' --workspace-dir '/srv/repos'");
  await protocol.selectOption('https');
  await address.fill('office2.example.com');
  await expect(add.getByRole('alert')).toHaveCount(0);
  await expect(command).toContainText("--scheme https --host 'office2.example.com' --port 8080 --data-dir '/srv/other/data' --workspace-dir '/srv/repos'");
  // A path, an address already added and this Mac's own address are refused.
  for (const [typed, problem] of [['office2.example.com:8080/app', '主机地址须为根地址，不含路径、参数或凭据。'],
    ['https://office.example.com:8443', '已添加这个连接地址。'], ['http://127.0.0.1:30143', '这是本机的地址。']]) {
    await address.fill(typed);
    await expect(add.getByRole('alert')).toHaveText(problem);
  }
  await address.fill('https://office2.example.com:8080');

  // 「测试」 saves nothing and says what the host answered.
  await add.getByRole('button', { name: '测试', exact: true }).click();
  await expect(add.getByRole('status').filter({ hasText: '测试通过' })).toHaveText('测试通过：主机可访问，密钥有效。');
  expect(await named(page, 'test')).toEqual([[{ origin: 'https://office2.example.com:8080', key: generatedKey }]]);
  await setResults(page, { test: { ok: false, code: 'unreachable', message: '新办公室 当前离线。' } });
  await add.getByRole('button', { name: '测试', exact: true }).click();
  await expect(add.getByRole('alert')).toHaveText('新办公室 当前离线。');
  await setResults(page, {});

  await add.getByRole('button', { name: '添加并打开' }).click();
  await expect(add).toHaveCount(0);
  expect(await named(page, 'add')).toEqual([[{ name: '新办公室', origin: 'https://office2.example.com:8080', key: generatedKey,
    install: { scheme: 'https', host: 'office2.example.com', port: 8080, dataDir: '/srv/other/data', workspaceDir: '/srv/repos' } }]]);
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

test('a saved host answering as another host says 地址不符 in the host menu, as its own page does @host30', async ({ page }) => {
  await openSignedIn(page, { rows: [localRow(), { ...office, status: 'host-mismatch' }], installer });
  await summary(page).click();
  await expect(options(page).getByRole('button', { name: /^办公室 Linux/ })).toHaveText(/^办公室 Linuxhttps:\/\/office\.example\.com:8443地址不符$/);
  await page.keyboard.press('Escape');
  await manageHost(page, '办公室 Linux');
  await expect(settings(page).getByRole('region', { name: '办公室 Linux' }).getByRole('heading', { name: /^办公室 Linux/ }))
    .toHaveText('办公室 Linux地址不符');
});

test('此主机 edits the shown host in place; the host menu\'s 「管理…」 shows another host there, which it edits, opens or removes after a confirmation @host30', async ({ page, context }, info) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const shown = { ...office, current: true, install: { scheme: 'https', host: 'office.example.com', port: 8443,
    dataDir: '/srv/polyforge/data', workspaceDir: '/srv/polyforge/workspace' } };
  await openSignedIn(page, { rows: [localRow(false), shown, lab], installer });
  await expect(summary(page)).toHaveAccessibleName('切换主机，当前为 办公室 Linux');
  await openHostSettings(page);
  const dialog = settings(page);
  await expect(dialog.locator('.pf-settings-page:not([hidden]) .pf-settings-page-head h2')).toHaveText(/^此主机/);
  // The shown host's record is this Mac's (本设备); its two layers are the host's (此主机).
  const current = dialog.getByRole('region', { name: '连接', exact: true });
  await expect(current).toContainText('本设备');
  await expect(current.getByLabel('名称', { exact: true })).toHaveValue('办公室 Linux');
  await expect(current.getByLabel('地址', { exact: true })).toHaveValue(office.origin);
  await expect(current.getByLabel('密钥', { exact: true })).toHaveAttribute('placeholder', '已配置');
  // Its tabs (dev.31): 连接 first, then 资源与安装 with the two layers and the install; a remote host keeps no 数据 here.
  await expect(dialog.getByRole('tablist', { name: '主机页签', exact: true }).getByRole('tab')).toHaveText(['连接', '资源与安装']);
  await hostTab(page, '资源与安装').click();
  await expect(dialog.getByRole('region', { name: '版本', exact: true }).locator('.pf-settings-row-label')).toHaveText(['镜像版本', 'Bundle 版本', '更新频道', 'Harness']);
  await expect(dialog.getByRole('button', { name: /修改|编辑/ })).toHaveCount(0);
  // 此主机 lists no other host: each is reached from its row of the host menu (「管理…」).
  await expect(dialog.getByText('实验室')).toHaveCount(0);
  await page.screenshot({ path: info.outputPath('settings-host-current-light.png') });
  // A host from 「新建 Docker 主机」 keeps its install directories (on the server, Q13) and its install command, which asks for the key.
  const params = dialog.getByRole('region', { name: '安装参数' });
  await expect(params.locator('.pf-settings-row-label')).toHaveText(['数据目录（服务器上）', '工作空间目录（服务器上）', '安装命令']);
  await expect(params.locator('code')).toHaveText(['/srv/polyforge/data', '/srv/polyforge/workspace']);
  await params.getByRole('button', { name: '复制重装命令' }).click();
  await expect(params.getByRole('status')).toHaveText('已复制重装命令。');
  const copied = await page.evaluate(() => navigator.clipboard.readText());
  expect(copied).toContain("IFS= read -rsp 'Polyforge key: ' pf_key");
  expect(copied).toContain("--scheme https --host 'office.example.com' --port 8443 --data-dir '/srv/polyforge/data'");
  // Not this Mac's own host: no export.
  await expect(dialog.getByRole('button', { name: '导出数据' })).toHaveCount(0);
  // 「管理…」 on the shown host's row is 此主机 itself.
  await manageHost(page, '办公室 Linux');
  await expectSettingsPage(page, '此主机');
  await expect(dialog.getByRole('region', { name: '连接', exact: true }).getByLabel('名称', { exact: true })).toHaveValue('办公室 Linux');
  await expect(dialog.getByRole('button', { name: '返回此主机' })).toHaveCount(0);
  await manageHost(page, '实验室');
  await expectSettingsPage(page, '此主机');
  const detail = dialog.getByRole('region', { name: '实验室' });
  await page.screenshot({ path: info.outputPath('settings-host-other-light.png') });
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.screenshot({ path: info.outputPath('settings-host-other-dark.png') });
  await page.emulateMedia({ colorScheme: 'light' });
  await expect(detail.getByRole('heading', { name: /^实验室/ })).toBeFocused();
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
  const link = detail.getByRole('group', { name: '地址与密钥' });
  const address = link.getByLabel('地址', { exact: true });
  const key = link.getByLabel('密钥', { exact: true });
  await expect(address).toHaveValue('http://lab.example.com:30141');
  await expect(link.getByText('HTTP 会明文传输密钥，只适合内网或 VPN。')).toBeVisible();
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
  await expect(link.getByText('HTTP 会明文传输密钥，只适合内网或 VPN。')).toHaveCount(0);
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
  await expect(link.locator('.pf-inline-row').filter({ has: page.getByLabel('密钥', { exact: true }) }).getByRole('alert'))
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
  await expect(confirm).toContainText('只删这台 Mac 上的地址和密钥。');
  await expect(confirm.getByRole('button', { name: '移除', exact: true })).toHaveAttribute('data-kind', 'danger');
  await confirm.getByRole('button', { name: '移除', exact: true }).click();
  await expect(toastBox(page)).toHaveText('已移除 实验室。');
  expect(await named(page, 'remove')).toEqual([[lab.id]]);
  // Removed, the page is 此主机 again.
  await expect(dialog.getByRole('region', { name: '实验室' })).toHaveCount(0);
  await expectSettingsPage(page, '此主机');
  // A new key for the shown host at the same address signs it in again; a refusal shows at the group.
  const currentKey = current.getByLabel('密钥', { exact: true });
  await currentKey.fill('rotated');
  await setResults(page, { signInAgain: { ok: false, code: 'unreachable', message: '办公室 Linux 当前离线。' } });
  await currentKey.press('Enter');
  await expect(current.getByRole('group', { name: '地址与密钥' }).getByRole('alert')).toHaveText('办公室 Linux 当前离线。');
  expect((await named(page, 'update')).at(-1)).toEqual([office.id, { key: 'rotated' }]);
  expect(await named(page, 'signInAgain')).toEqual([[]]);
});

test('「导出数据」 on this Mac\'s own host: progress from the app, the file in a toast with Finder, nothing on cancel, the reason on failure @host30', async ({ page }, info) => {
  await openSignedIn(page, { rows: [localRow(), office], installer, exporting: true });
  await openHostSettings(page);
  // This Mac's own host: its third tab, 数据.
  await hostTab(page, '数据').click();
  const current = settings(page).getByRole('region', { name: '数据', exact: true });
  const exportButton = current.getByRole('button', { name: '导出数据' });
  // Beside it, that the host pauses meanwhile (BH24).
  await expect(current.getByText('导出期间本机暂停；备份含凭据，请妥善保管。')).toBeVisible();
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

  // A remote host whose saved key is refused: a toast, and Settings → 主机 with the caret in the key field.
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
  const currentKey = settings(remote).getByRole('region', { name: '连接', exact: true }).getByLabel('密钥', { exact: true });
  await expect(currentKey).toBeFocused();
  await settings(remote).getByRole('button', { name: '关闭设置', exact: true }).click();
  // The center button signs in through the app too; nothing asks for a password.
  const again = remote.getByRole('main').getByRole('button', { name: '重新登录', exact: true });
  await again.click();
  await expect(currentKey).toBeFocused();
  expect(await named(remote, 'signInAgain')).toHaveLength(2);
  await expect(remote.getByLabel('主机密码')).toHaveCount(0);
});

test('without the bridge a browser keeps its own host and password sign-in; an older Mac app says to update @host30', async ({ page, context }) => {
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
  // 主机's list has no saved hosts without the app's host bridge.
  await expect(settingsList(page, '主机').getByRole('button', { name: '此主机', exact: true })).toBeVisible();
  await expect(settingsList(page, '主机').getByRole('button', { name: '这台 Mac 保存的主机', exact: true })).toHaveCount(0);
  await expect(settings(page).getByRole('button', { name: '添加远程主机' })).toHaveCount(0);
  await expect(settings(page).getByRole('button', { name: '退出此浏览器' })).toBeVisible();
  await expect(settings(page).getByText('更新 Polyforge Mac 应用后可添加和切换远程主机。')).toHaveCount(0);
  // A browser saves no host record (the host's own page and its login cookie): nothing to remove, 「退出此浏览器」 instead.
  await expect(settings(page).getByRole('button', { name: /移除/ })).toHaveCount(0);

  const older = await context.newPage();
  await fakeApp(older, { rows: [], oldApp: true });
  await older.goto('/');
  await expect(older.getByRole('heading', { name: '选择会话' })).toBeVisible();
  await older.locator('.shell-station-menu summary').click();
  await expect(options(older).getByRole('button', { name: '添加远程主机' })).toHaveCount(0);
  await older.keyboard.press('Escape');
  await openHostSettings(older);
  await expect(settings(older).getByText('更新 Polyforge Mac 应用后可添加和切换远程主机。')).toBeVisible();
  await expect(settingsList(older, '主机').getByRole('button', { name: '此主机', exact: true })).toBeVisible();
  await expect(settingsList(older, '主机').getByRole('button', { name: '这台 Mac 保存的主机', exact: true })).toHaveCount(0);
  await expect(settings(older).getByRole('button', { name: /退出登录|退出此浏览器/ })).toHaveCount(0);
});

test('the shown remote host is removed from 此主机\'s 危险操作: a confirmation, the switch to 本机 first, a failure stays in the dialog @host30', async ({ page }, info) => {
  const shown = { ...office, current: true, status: 'offline' };
  await openSignedIn(page, { rows: [localRow(false), shown, lab], installer });
  await openHostSettings(page);
  const dialog = settings(page);
  const danger = dialog.getByRole('region', { name: '危险操作', exact: true });
  const remove = danger.getByRole('button', { name: '从这台 Mac 移除', exact: true });
  // An offline host too: removing touches nothing on the server. The entry is a small secondary button (K4).
  await expect(remove).toBeVisible();
  await expect(remove).toHaveAttribute('data-kind', 'secondary');
  await expect(remove).toHaveAttribute('data-size', 'small');
  await expect(danger).toContainText('只删这台 Mac 上的地址和密钥，服务器上的主机不动。');
  // It is on 连接 alone: 资源与安装 shows no removal (dev.31 SETLAYOUT).
  await hostTab(page, '资源与安装').click();
  await expect(dialog.getByRole('region', { name: '版本', exact: true })).toBeVisible();
  await expect(dialog.getByRole('button', { name: '从这台 Mac 移除', exact: true })).toHaveCount(0);
  await hostTab(page, '连接').click();
  await remove.click();
  const confirm = page.getByRole('dialog', { name: '从这台 Mac 移除「办公室 Linux」？' });
  await expect(confirm).toContainText('只删这台 Mac 上的地址和密钥，服务器数据不动。');
  await expect(confirm).toContainText('会先切到本机再删，以后可重新添加。');
  await page.screenshot({ path: info.outputPath('settings-host-remove-confirm-light.png') });
  await confirm.getByRole('button', { name: '取消' }).click();
  await expect(confirm).toHaveCount(0);
  expect(await named(page, 'removeCurrent')).toEqual([]);
  await expect(remove).toBeFocused();

  // Confirmed: the app switches to 本机 first; meanwhile the dialog waits (CU8) and the row says so.
  await remove.click();
  await confirm.getByRole('button', { name: '移除', exact: true }).click();
  await expect.poll(() => named(page, 'removeCurrent')).toEqual([[office.id]]);
  await expect(confirm.getByRole('button', { name: '正在移除…', exact: true })).toBeDisabled();
  await expect(danger).toContainText('正在切换到本机…');
  await page.screenshot({ path: info.outputPath('settings-host-remove-switching-light.png') });
  // The switch failed: nothing was deleted, the reason shows in the dialog and 「移除」 works again.
  const failure = '没能切换到本机，「办公室 Linux」没有移除：本机界面加载失败。';
  await page.evaluate(message => (window as unknown as { __finishRemoveCurrent: (value: unknown) => void })
    .__finishRemoveCurrent({ ok: false, code: 'load-failed', message }), failure);
  await expect(confirm.getByRole('alert')).toHaveText(failure);
  await expect(confirm.getByRole('button', { name: '移除', exact: true })).toBeEnabled();
  await page.screenshot({ path: info.outputPath('settings-host-remove-failed-light.png') });
  // Again, and it works: the app shows 本机 and closes this page (here the page stays: the dialog goes).
  await setResults(page, { removeCurrent: { ok: true } });
  await confirm.getByRole('button', { name: '移除', exact: true }).click();
  await expect.poll(() => named(page, 'removeCurrent')).toEqual([[office.id], [office.id]]);
  await expect(confirm).toHaveCount(0);
  // The other hosts are removed from their own page (remove, the host menu's 「管理…」), never through removeCurrent.
  expect(await named(page, 'remove')).toEqual([]);
});

test('「从这台 Mac 移除」 is only on a shown remote host\'s 此主机: never on 本机, nor without 本机 to switch to, nor in an older Mac app @host30', async ({ page, context }) => {
  await openSignedIn(page, { rows: [localRow(), office], installer });
  await openHostSettings(page);
  // 本机: no removal on 连接 (where a remote host has it), nor on its other tabs.
  await expect(settings(page).getByRole('region', { name: '连接', exact: true })).toBeVisible();
  await expect(settings(page).getByRole('button', { name: /移除/ })).toHaveCount(0);
  for (const tab of ['资源与安装', '数据'] as const) {
    await hostTab(page, tab).click();
    await expect(settings(page).getByRole('button', { name: /移除/ })).toHaveCount(0);
  }

  // A Mac without its own host (no 本机 row): the window has nowhere to go first.
  const noLocal = await context.newPage();
  await openSignedIn(noLocal, { rows: [{ ...office, current: true }, lab], installer });
  await openHostSettings(noLocal);
  const noLocalCard = settings(noLocal).getByRole('region', { name: '连接', exact: true });
  await expect(noLocalCard.getByLabel('名称', { exact: true })).toHaveValue('办公室 Linux');
  await expect(settings(noLocal).getByRole('button', { name: /移除/ })).toHaveCount(0);

  // A Mac app before removeCurrent: still the other hosts' removal on their own pages, nothing on the shown one.
  const older = await context.newPage();
  await openSignedIn(older, { rows: [localRow(false), { ...office, current: true }, lab], installer, noRemoveCurrent: true });
  await openHostSettings(older);
  const olderCard = settings(older).getByRole('region', { name: '连接', exact: true });
  await expect(olderCard.getByLabel('名称', { exact: true })).toHaveValue('办公室 Linux');
  await expect(settings(older).getByRole('button', { name: /移除/ })).toHaveCount(0);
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
  await openSignedIn(page, { rows: [localRow(), tailnetHost], installer });
  await summary(page).click();
  await expect(options(page).getByRole('button', { name: /^devbox/ })).toHaveText('devboxhttps://devbox:8443');
  await expect(options(page).getByRole('button', { name: '管理 devbox…', exact: true })).toBeVisible();
  await expect(page.getByText(/\.ts\.net/)).toHaveCount(0);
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
  const [scheme, address, port] = await Promise.all([add.getByRole('combobox', { name: '协议', exact: true }).boundingBox(),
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

test('a new key for the shown host signs it in again as the page\'s one sign-in: meanwhile the menu switches to no other host', async ({ page }) => {
  await openSignedIn(page, { rows: [localRow(false), { ...office, current: true }, lab], installer });
  // The app takes its time to sign in again.
  await page.evaluate(() => {
    const win = window as unknown as { polyforgeClient: { workstations: Record<string, unknown> }; __fakeCalls: unknown[][] };
    win.polyforgeClient.workstations.signInAgain = () => {
      win.__fakeCalls.push(['signInAgain']);
      return new Promise(() => {});
    };
  });
  await openHostSettings(page);
  const key = settings(page).getByRole('region', { name: '连接', exact: true }).getByLabel('密钥', { exact: true });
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
