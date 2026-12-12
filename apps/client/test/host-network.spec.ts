// carries: apps/client/src/renderer/settings/SettingsWorkstations.tsx, apps/client/src/renderer/client-workstations.ts, apps/client/src/shared/workstation-copy.ts
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { goToSettings, hostTab } from './settings-nav.ts';
import { WORKSTATION_COPY } from '../src/shared/workstation-copy.ts';

// Settings → 主机's 网络 block of a remote host, against a fake host list in the page (polyforgeClient.workstations).
// Every call is recorded; a test queues the next results through window.__fakeResults (an array is used up one call
// at a time).
type Row = { id: string; local: boolean; name: string; origin: string; current: boolean; status: string; proxy?: string; ca?: { fingerprint: string } };
type Call = [string, ...unknown[]];

const { settings: settingsCopy } = WORKSTATION_COPY;
const office: Row = { id: 'r-0123456789abcdef', local: false, name: '办公室 Linux', origin: 'https://office.example.com:8443', current: false, status: 'online' };
const lab: Row = { id: 'r-fedcba9876543210', local: false, name: '实验室', origin: 'http://lab.example.com:30141', current: false, status: 'online' };

const settings = (page: Page) => page.getByRole('dialog', { name: '设置', exact: true });
const calls = (page: Page) => page.evaluate(() => (window as unknown as { __fakeCalls: Call[] }).__fakeCalls);
const named = async (page: Page, name: string) => (await calls(page)).filter(call => call[0] === name).map(call => call.slice(1));
const setResults = (page: Page, results: Record<string, unknown>) =>
  page.evaluate(next => { Object.assign((window as unknown as { __fakeResults: object }).__fakeResults, next); }, results);

async function openSignedIn(page: Page, rows: Row[]) {
  expect((await page.request.post('/__fixture/reset', { data: {} })).ok()).toBe(true);
  await page.addInitScript(list => {
    const win = window as unknown as Record<string, unknown>;
    const recorded: unknown[][] = [];
    const results: Record<string, unknown> = {};
    win.__fakeCalls = recorded;
    win.__fakeResults = results;
    const record = (name: string, ...args: unknown[]) => { recorded.push([name, ...args]); };
    const next = (name: string, fallback: unknown) => {
      const value = results[name];
      if (Array.isArray(value)) return value.length ? value.shift() : fallback;
      return value ?? fallback;
    };
    win.polyforgeClient = {
      setThemeSource() {},
      workstations: {
        list: async () => list,
        refresh: async () => list,
        onChange: () => () => {},
        generateKey: async () => 'k',
        test: async () => ({ ok: true }),
        add: async () => ({ ok: true, id: 'r-1111111111111111' }),
        abort: async () => {},
        open: async (id: string) => { record('open', id); return { ok: true }; },
        update: async (id: string, change: unknown) => { record('update', id, change); return next('update', { ok: true }); },
        remove: async () => ({ ok: true }),
        signInAgain: async () => { record('signInAgain'); return { ok: true }; },
      },
    };
  }, rows);
  expect((await page.request.post('/api/web-auth', { data: { password: 'fixture-secret' } })).ok()).toBe(true);
  await page.goto('/');
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
}

async function manageHost(page: Page, name: string) {
  const dialog = settings(page);
  if (await dialog.count()) await dialog.getByRole('button', { name: '关闭设置', exact: true }).click();
  await page.locator('.shell-station-menu summary').click();
  await page.getByRole('group', { name: '主机', exact: true }).getByRole('button', { name: `管理 ${name}…`, exact: true }).click();
  await expect(dialog).toBeVisible();
}

async function openHostSettings(page: Page) {
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await goToSettings(page, '此主机');
}

test.use({ viewport: { width: 1280, height: 1000 } });

test('Settings → 主机: a remote host\'s 网络, 直连 applied at once; an HTTPS host\'s CA trusted by its page only @host30', async ({ page }, info) => {
  const fingerprint = Array.from({ length: 32 }, (_, index) => (index * 7 + 16).toString(16).toUpperCase().padStart(2, '0')).join(':');
  const shown = { ...office, current: true, proxy: 'system', ca: { fingerprint } };
  await openSignedIn(page, [shown, { ...lab, proxy: 'direct' }]);
  await openHostSettings(page);
  const network = settings(page).getByRole('region', { name: settingsCopy.network, exact: true });
  const direct = network.getByRole('switch', { name: settingsCopy.proxy });
  await expect(direct).not.toBeChecked();
  await expect(network.getByText(settingsCopy.proxyHint)).toBeVisible();
  await expect(network.getByText(settingsCopy.caTrusted(fingerprint))).toBeVisible();
  expect(settingsCopy.caTrusted(fingerprint)).toContain(`SHA-256 ${fingerprint.slice(0, 23)}…`);
  await info.attach('host-network', { body: await network.screenshot(), contentType: 'image/png' });
  // 直连 on: one update with the mode alone, no sign-in; refused, the switch goes back with the reason.
  await setResults(page, { update: [{ ok: false, code: 'invalid', field: 'origin', message: WORKSTATION_COPY.err.network }] });
  await direct.click();
  await expect(network.getByText(WORKSTATION_COPY.err.network)).toBeVisible();
  await expect(direct).not.toBeChecked();
  await direct.click();
  await expect(direct).toBeChecked();
  expect(await named(page, 'update')).toEqual([[office.id, { proxy: 'direct' }], [office.id, { proxy: 'direct' }]]);
  expect(await named(page, 'signInAgain')).toEqual([]);
  // Another host, over HTTP and direct: the switch on, no certificate.
  await manageHost(page, '实验室');
  const labNetwork = settings(page).getByRole('region', { name: '实验室' }).getByRole('region', { name: settingsCopy.network, exact: true });
  await expect(labNetwork.getByRole('switch', { name: settingsCopy.proxy })).toBeChecked();
  await expect(labNetwork.getByText(settingsCopy.certificate)).toHaveCount(0);
});

test('HTTPS certificate label stays on one line at desktop and 390px', async ({ page }, info) => {
  test.setTimeout(60_000);
  const fingerprint = 'AA:'.repeat(31) + 'AA';
  await openSignedIn(page, [{ ...office, current: true, proxy: 'system', ca: { fingerprint } }]);
  await openHostSettings(page);
  const network = settings(page).getByRole('region', { name: settingsCopy.network, exact: true });
  const label = network.getByText(settingsCopy.certificate, { exact: true });
  const layouts = [];
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 900 });
    await network.screenshot({ path: info.outputPath(`https-${width}.png`) });
    layouts.push(await label.evaluate(element => {
      const range = document.createRange();
      range.selectNodeContents(element);
      return new Set([...range.getClientRects()].map(rect => rect.y)).size;
    }));
  }
  expect(layouts).toEqual([1, 1]);
});

test('Settings → 主机: an HTTPS host without a saved CA says the system must trust it; a Mac app without the proxy field shows no 网络 @host30', async ({ page }) => {
  await openSignedIn(page, [{ ...office, current: true, proxy: 'system' }]);
  await openHostSettings(page);
  const network = settings(page).getByRole('region', { name: settingsCopy.network, exact: true });
  await expect(network.getByText(settingsCopy.caMissing)).toBeVisible();
  await page.goto('about:blank');
  await openSignedIn(page, [{ ...office, current: true }]);
  await openHostSettings(page);
  // 网络 would be on 连接, the tab shown first.
  await expect(settings(page).getByRole('region', { name: '连接', exact: true })).toBeVisible();
  await expect(settings(page).getByRole('region', { name: settingsCopy.network, exact: true })).toHaveCount(0);
  await hostTab(page, '资源与安装').click();
  await expect(settings(page).getByRole('region', { name: '版本', exact: true })).toBeVisible();
});
