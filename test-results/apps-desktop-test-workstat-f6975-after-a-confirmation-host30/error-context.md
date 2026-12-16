# Instructions

- Following Playwright test failed.
- Explain why, be concise, respect Playwright best practices.
- Provide a snippet of code with the fix, if possible.

# Test info

- Name: apps/desktop/test/workstation-switch.spec.ts >> 此主机 edits the shown host in place; the host menu's 「管理…」 shows another host there, which it edits, opens or removes after a confirmation @host30
- Location: apps/desktop/test/workstation-switch.spec.ts:210:1

# Error details

```
TypeError: apiRequestContext.post: Invalid URL
```

# Test source

```ts
  1   | // carries: apps/desktop/src/renderer/WorkstationMenu.tsx, apps/desktop/src/renderer/client-workstations.ts, apps/desktop/src/renderer/settings/WorkstationDialog.tsx, apps/desktop/src/renderer/settings/SettingsWorkstations.tsx, apps/desktop/src/renderer/workstations.css, apps/desktop/src/shared/workstation-install.ts, packages/ui/src/kit/workstation-copy.ts
  2   | import { expect, test } from '@playwright/test';
  3   | import type { Page } from '@playwright/test';
  4   | import { expectSettingsPage, goToSettings, hostTab, settingsList } from './settings-nav.ts';
  5   | 
  6   | // The Mac app's host bridge (window.polyforgeClient.workstations), faked in the page: each call is recorded, and a test
  7   | // sets the next results through window.__fakeResults.
  8   | type Row = { id: string; local: boolean; name: string; origin: string; current: boolean; status: string; offlineReason?: 'unreachable' | 'cert-mismatch' | 'incompatible' | 'auth-expired' };
  9   | type Fake = { rows: Row[] };
  10  | type Call = [string, ...unknown[]];
  11  | 
  12  | const localRow = (current = true): Row => ({ id: 'local', local: true, name: '本机', origin: 'http://127.0.0.1:30143', current, status: 'online' });
  13  | const office: Row = { id: 'r-0123456789abcdef', local: false, name: '办公室 Linux', origin: 'https://office.example.com:8443', current: false, status: 'online' };
  14  | const lab: Row = { id: 'r-fedcba9876543210', local: false, name: '实验室', origin: 'http://lab.example.com:30141', current: false, status: 'offline' };
  15  | const generatedKey = 'Qm9ndXMta2V5LWZvci10aGUtc3BlYy0wMTIzNDU2Nzg5';
  16  | 
  17  | const menu = (page: Page) => page.locator('.shell-station-menu');
  18  | const summary = (page: Page) => menu(page).locator('summary');
  19  | const options = (page: Page) => page.getByRole('group', { name: '主机', exact: true });
  20  | const addDialog = (page: Page) => page.getByRole('dialog', { name: '添加远程主机' });
  21  | const settings = (page: Page) => page.getByRole('dialog', { name: '设置', exact: true });
  22  | const toastBox = (page: Page) => page.locator('.desktop-toast');
  23  | const calls = (page: Page) => page.evaluate(() => (window as unknown as { __fakeCalls: Call[] }).__fakeCalls);
  24  | const named = async (page: Page, name: string) => (await calls(page)).filter(call => call[0] === name).map(call => call.slice(1));
  25  | const setResults = (page: Page, results: Record<string, unknown>) =>
  26  |   page.evaluate(next => { (window as unknown as { __fakeResults: unknown }).__fakeResults = next; }, results);
  27  | 
  28  | async function fakeApp(page: Page, fake: Fake) {
  29  |   await page.addInitScript(({ rows, key }) => {
  30  |     const win = window as unknown as Record<string, unknown>;
  31  |     const calls: unknown[][] = [];
  32  |     const listeners = new Set<(rows: unknown) => void>();
  33  |     let shown = rows;
  34  |     win.__fakeCalls = calls;
  35  |     win.__fakeResults = {};
  36  |     const result = (name: string, fallback: unknown) => (win.__fakeResults as Record<string, unknown>)[name] ?? fallback;
  37  |     const record = (name: string, ...args: unknown[]) => { calls.push([name, ...args]); };
  38  |     // The add dialog's 测试 and 添加 carry an `attempt` (abandoned when it closes): recorded on its own, the input without it.
  39  |     const withAttempt = (name: string, input: unknown) => {
  40  |       const { attempt, ...rest } = (input ?? {}) as { attempt?: unknown };
  41  |       record(name, rest);
  42  |       if (attempt !== undefined) record(`${name}-attempt`, attempt);
  43  |     };
  44  |     win.__setRows = (next: typeof rows) => { shown = next; for (const listener of listeners) listener(shown); };
  45  |     win.polyforgeClient = { setThemeSource() {}, workstations: {
  46  |       list: async () => { record('list'); return shown; },
  47  |       refresh: async () => { record('refresh'); return shown; },
  48  |       onChange: (listener: (rows: unknown) => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
  49  |       generateKey: async () => { record('generateKey'); return key; },
  50  |       test: async (input: unknown) => { withAttempt('test', input); return result('test', { ok: true }); },
  51  |       add: async (draft: unknown) => { withAttempt('add', draft); return result('add', { ok: true, id: 'r-1111111111111111' }); },
  52  |       open: async (id: string) => { record('open', id); return (result('open', {}) as Record<string, unknown>)[id] ?? { ok: true }; },
  53  |       update: async (...args: unknown[]) => { record('update', ...args); return result('update', { ok: true }); },
  54  |       remove: async (id: string) => {
  55  |         record('remove', id);
  56  |         shown = shown.filter(row => row.id !== id);
  57  |         for (const listener of listeners) listener(shown);
  58  |         return { ok: true };
  59  |       },
  60  |       // Like the main process: sign the page's host in with the saved key, answer, then reload.
  61  |       signInAgain: async () => {
  62  |         record('signInAgain');
  63  |         const refused = result('signInAgain', undefined);
  64  |         if (refused) return refused;
  65  |         await fetch('/api/web-auth', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"password":"fixture-secret"}' });
  66  |         setTimeout(() => location.reload(), 100);
  67  |         return { ok: true };
  68  |       },
  69  |     } };
  70  |   }, { rows: fake.rows, key: generatedKey });
  71  | }
  72  | 
  73  | /** The page's host login already in the context, as the Mac app leaves it before it shows a host. */
  74  | async function openSignedIn(page: Page, fake?: Fake) {
> 75  |   expect((await page.request.post('/__fixture/reset', { data: {} })).ok()).toBe(true);
      |                              ^ TypeError: apiRequestContext.post: Invalid URL
  76  |   if (fake) await fakeApp(page, fake);
  77  |   expect((await page.request.post('/api/web-auth', { data: { password: 'fixture-secret' } })).ok()).toBe(true);
  78  |   await page.goto('/');
  79  |   await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
  80  | }
  81  | 
  82  | async function openHostSettings(page: Page, name = '此主机') {
  83  |   await page.getByRole('button', { name: '设置', exact: true }).click();
  84  |   await goToSettings(page, name);
  85  | }
  86  | 
  87  | /** 「管理…」 (⋯) at the end of a host's row in the top bar's menu: 设置 shows that host. */
  88  | async function manageHost(page: Page, name: string) {
  89  |   if (await settings(page).count()) await settings(page).getByRole('button', { name: '关闭设置', exact: true }).click();
  90  |   await summary(page).click();
  91  |   await options(page).getByRole('button', { name: `管理 ${name}…`, exact: true }).click();
  92  |   await expect(settings(page)).toBeVisible();
  93  | }
  94  | 
  95  | test.use({ viewport: { width: 1280, height: 860 } });
  96  | 
  97  | test('the host menu lists the hosts, opens one, says when it is offline and asks in place for a refused key @host30', async ({ page }, info) => {
  98  |   await openSignedIn(page, { rows: [localRow(), office, lab] });
  99  |   await expect(summary(page)).toHaveAccessibleName('切换主机，当前为 本机');
  100 |   await summary(page).click();
  101 |   // Each row ends in 「管理…」 (⋯): that host's page in 设置.
  102 |   await expect(options(page).getByRole('button')).toHaveText([/^本机这台设备/, '', /^办公室 Linuxhttps:\/\/office\.example\.com:8443$/, '',
  103 |     /^实验室http:\/\/lab\.example\.com:30141离线$/, '', '添加远程主机']);
  104 |   await expect(options(page).getByRole('button', { name: /^管理 / })).toHaveText(['', '', '']);
  105 |   await expect(options(page).getByRole('button', { name: '管理 实验室…', exact: true })).toHaveAttribute('title', '管理…');
  106 |   await expect(options(page).getByRole('button', { name: /^本机/ })).toHaveAttribute('aria-current', 'true');
  107 |   await expect.poll(() => named(page, 'refresh')).toHaveLength(1);
  108 |   await page.screenshot({ path: info.outputPath('host-menu-light.png') });
  109 |   await page.emulateMedia({ colorScheme: 'dark' });
  110 |   await page.screenshot({ path: info.outputPath('host-menu-dark.png') });
  111 |   await page.emulateMedia({ colorScheme: 'light' });
  112 |   // Esc closes it and leaves focus on the summary; the keyboard reopens it and picks a host.
  113 |   await page.keyboard.press('Escape');
  114 |   await expect(options(page)).toBeHidden();
  115 |   await expect(summary(page)).toBeFocused();
  116 |   await page.keyboard.press('Enter');
  117 |   // 本机's row, its 「管理…」, then 办公室 Linux's row.
  118 |   await page.keyboard.press('Tab');
  119 |   await page.keyboard.press('Tab');
  120 |   await page.keyboard.press('Tab');
  121 |   await expect(options(page).getByRole('button', { name: /^办公室 Linux/ })).toBeFocused();
  122 |   await page.keyboard.press('Enter');
  123 |   await expect.poll(() => named(page, 'open')).toEqual([[office.id]]);
  124 |   await expect(options(page)).toBeHidden();
  125 | 
  126 |   // An offline host is tried anyway (its state may be old); the failure is a toast.
  127 |   await setResults(page, { open: { [lab.id]: { ok: false, code: 'unreachable', message: '实验室 当前离线。' } } });
  128 |   await summary(page).click();
  129 |   await options(page).getByRole('button', { name: /^实验室/ }).click();
  130 |   await expect(toastBox(page)).toHaveText('实验室 当前离线。');
  131 |   await expect(summary(page)).toBeFocused();
  132 |   await expect(settings(page)).toHaveCount(0);
  133 | 
  134 |   // A refused key opens that host's page in 设置 › 主机 › 此主机 (there is no page of saved hosts) with the caret in
  135 |   // its key field, which keeps the saved key until replaced; 「返回此主机」 above it.
  136 |   await setResults(page, { open: { [office.id]: { ok: false, code: 'key-rejected', field: 'key', message: '办公室 Linux 拒绝了密钥，请更新密钥。' } } });
  137 |   await summary(page).click();
  138 |   await options(page).getByRole('button', { name: /^办公室 Linux/ }).click();
  139 |   await expect(toastBox(page)).toHaveText('办公室 Linux 拒绝了密钥，请更新密钥。');
  140 |   await expectSettingsPage(page, '此主机');
  141 |   const detail = settings(page).getByRole('region', { name: '办公室 Linux' });
  142 |   await expect(detail.getByRole('button', { name: '返回此主机', exact: true })).toBeVisible();
  143 |   const key = detail.getByLabel('密钥', { exact: true });
  144 |   await expect(key).toBeFocused();
  145 |   await expect(key).toHaveValue('');
  146 |   await expect(key).toHaveAttribute('placeholder', '已配置');
  147 |   await expect(detail.getByLabel('名称', { exact: true })).toHaveValue('办公室 Linux');
  148 |   await expect(detail.getByLabel('地址', { exact: true })).toHaveValue(office.origin);
  149 |   // Enter saves the new key and opens nothing; 「打开主机」 opens the host.
  150 |   await key.fill('a-new-key');
  151 |   await key.press('Enter');
  152 |   await expect(detail.getByRole('status', { name: '已保存' })).toBeVisible();
  153 |   await expect(key).toHaveValue('');
  154 |   expect(await named(page, 'update')).toEqual([[office.id, { key: 'a-new-key' }]]);
  155 |   expect(await named(page, 'open')).toEqual([[office.id], [lab.id], [office.id]]);
  156 |   await setResults(page, {});
  157 |   await detail.getByRole('button', { name: '打开主机' }).click();
  158 |   await expect.poll(() => named(page, 'open')).toHaveLength(4);
  159 |   await settings(page).getByRole('button', { name: '关闭设置', exact: true }).click();
  160 |   await expect(summary(page)).toBeFocused();
  161 | });
  162 | 
  163 | test("an offline row with a reason says why instead of its address, the row's port and the preview port with it @host30", async ({ page }) => {
  164 |   await openSignedIn(page, { rows: [localRow(), { ...lab, offlineReason: 'unreachable' }] });
  165 |   await summary(page).click();
  166 |   await expect(options(page).getByRole('button', { name: /^实验室/ }))
  167 |     .toHaveText(/^实验室连不上主机；请检查网络，并在防火墙放行 30141 与 30142（预览端口）。离线$/);
  168 | });
  169 | 
  170 | test('「添加远程主机」 takes the name, address and typed key, and shows a refusal under its field', async ({ page }, info) => {
  171 |   await openSignedIn(page, { rows: [localRow(), office] });
  172 |   await summary(page).click();
  173 |   await options(page).getByRole('button', { name: '添加远程主机' }).click();
  174 |   const add = addDialog(page);
  175 |   await expect(add.getByLabel('对外端口')).toHaveCount(0);
```