// carries: apps/desktop/src/renderer/host-update-http.ts, apps/desktop/src/renderer/host-version.ts, apps/desktop/src/renderer/NativeHostUpdateCard.tsx, apps/desktop/src/renderer/App.tsx, apps/desktop/src/renderer/SettingsView.tsx, apps/desktop/src/renderer/refresh-ask.tsx, apps/desktop/src/renderer/refresh-check.ts, apps/desktop/src/renderer/reload-place.ts
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { fakeMacApp } from './fake-bridges.ts';
import { at, candidate, fakeHostUpdate, followUpdate, interrupted, offer, openHostPage, progress, replaceableHost, restartHost, summary, unfold, updating } from './host-update-fixture.ts';
import { advanceClock, installFakeClock } from './page-requests.ts';
import { goToSettings, settingsDialog } from './settings-nav.ts';

const slow = { timeout: 20_000 };
const shots = process.env.HOST_UPDATE_CARD_SHOTS;
test.use({ viewport: { width: 1440, height: 900 } });

test('the page offers the new version, follows the update through the host\'s restart and refreshes once', async ({ page }) => {
  await installFakeClock(page);
  const host = await fakeHostUpdate(page, { candidate });
  await openHostPage(page);
  await followUpdate(page, host, unfold(page), () => page.getByRole('button', { name: '收起侧栏', exact: true }).click(), true);
});

test('an interrupted update shows when the page is opened, each time', async ({ page }) => {
  await fakeHostUpdate(page, { candidate, progress: interrupted() });
  await openHostPage(page);
  await expect(summary(page)).toHaveText('更新中断，请在电脑上续跑。', slow);
  if (shots) await page.screenshot({ path: `${shots}/interrupted-1440.png`, animations: 'disabled' });
  await page.reload();
  await expect(summary(page)).toHaveText('更新中断，请在电脑上续跑。', slow);
  await expect(offer(page)).toHaveCount(0);
});

for (const status of ['failed', 'rolled-back', 'committed'] as const) {
  test(`an update that ended ${status} before the page opened is not shown; the candidate is`, async ({ page }) => {
    await fakeHostUpdate(page, { candidate, progress: progress(status, status === 'failed' ? { reason: '主机包下载失败。' } : {}) });
    await openHostPage(page);
    await expect(offer(page)).toBeVisible(slow);
    await expect(updating(page)).toHaveCount(0);
  });
}

test('a host with nothing to update to shows no card', async ({ page }) => {
  const host = await fakeHostUpdate(page);
  await openHostPage(page);
  await expect.poll(() => host.calls, slow).toEqual(['GET /api/host/update', 'GET /api/host/update/candidate']);
  await expect(page.locator('.native-host-update-card')).toHaveCount(0);
});

test('a refused click and a failed download each say why, and the version can be updated to again', async ({ page }) => {
  await installFakeClock(page);
  const host = await fakeHostUpdate(page, { candidate, refusal: '主机上有别的操作在进行。' });
  await openHostPage(page);
  await offer(page).getByRole('button', { name: '更新', exact: true }).click(slow);
  await expect(offer(page).getByRole('status')).toHaveText('主机上有别的操作在进行。', slow);
  host.refusal = undefined;
  await offer(page).getByRole('button', { name: '更新', exact: true }).click();
  await expect(summary(page)).toHaveText('正在下载 45%', slow);
  if (shots) await page.screenshot({ path: `${shots}/downloading-1440.png`, animations: 'disabled' });
  host.progress = progress('failed', { reason: '主机包下载失败。' });
  await advanceClock(page, 2_100);
  await expect(summary(page)).toHaveText('主机包下载失败。', slow);
  await updating(page).getByRole('button', { name: '关闭', exact: true }).click();
  await expect(updating(page)).toHaveCount(0);
  await page.reload();
  await expect(offer(page)).toBeVisible(slow);
  if (shots) await page.screenshot({ path: `${shots}/offer-1440.png`, animations: 'disabled' });
});

test('a progress read without an answer runs out, and the page goes on to the update\'s end and refreshes once', async ({ page }) => {
  await installFakeClock(page, { abortTimeout: true });
  const host = await fakeHostUpdate(page, { candidate });
  await openHostPage(page);
  let loads = 0;
  let timedOut = false;
  let streams = 0;
  page.on('load', () => { loads++; });
  page.on('requestfailed', request => {
    if (new URL(request.url()).pathname === '/api/host/update') timedOut = true;
  });
  page.on('request', request => {
    if (new URL(request.url()).pathname === '/api/stream') streams++;
  });
  await offer(page).getByRole('button', { name: '更新', exact: true }).click(slow);
  await expect(summary(page)).toHaveText('正在下载 45%', slow);
  host.silent = true;
  const asked = host.calls.length;
  await advanceClock(page, 2_100);
  await expect.poll(() => host.calls.length, slow).toBe(asked + 1);
  host.silent = false;
  host.candidate = null;
  host.progress = progress('committed');
  const beforeStream = streams;
  await advanceClock(page, 31_000, { stepMs: 4_000 });
  expect(timedOut, 'the silent progress read timed out').toBe(true);
  await expect.poll(() => loads, slow).toBe(1);
  expect(streams, 'the event stream only reopened on the refresh').toBeLessThanOrEqual(beforeStream + 1);
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible(slow);
  await expect(page.locator('.native-host-update-card')).toHaveCount(0);
  expect(loads).toBe(1);
});

test('an update that goes back while the page follows it says so and does not refresh', async ({ page }) => {
  await installFakeClock(page);
  const host = await fakeHostUpdate(page, { candidate });
  await openHostPage(page);
  let loads = 0;
  page.on('load', () => { loads++; });
  await offer(page).getByRole('button', { name: '更新', exact: true }).click(slow);
  await expect(summary(page)).toHaveText('正在下载 45%', slow);
  host.progress = progress('rolled-back');
  await advanceClock(page, 2_100);
  await expect(summary(page)).toHaveText('更新未完成，已回到原版本。', slow);
  await updating(page).getByRole('button', { name: '关闭', exact: true }).click();
  await expect(page.locator('.native-host-update-card')).toHaveCount(0);
  expect(loads).toBe(0);
});

const macApp = (page: Page, local: boolean) => fakeMacApp(page, undefined, ({ rows }, local) => {
  const calls: string[] = [];
  Object.assign(window, { __updateCalls: calls });
  if (local) Object.assign(rows[0]!, { id: 'local', local });
  const none = async () => ({ ok: true });
  return { nativeRemote: { available: async () => true, action: none, check: none, onCheckProgress: () => () => {},
    update: async (action: string) => { calls.push(action); return { ok: true, prepared: null, progress: null }; } } };
}, local);

for (const [name, local] of [['a remote host\'s card asks the host', false], ['the Mac\'s own host is asked for its update too', true]] as const) {
  test(`in the Mac app ${name}`, async ({ page }) => {
    await macApp(page, local);
    const host = await fakeHostUpdate(page, { candidate });
    await openHostPage(page);
    await expect(summary(page)).toHaveText('新版本：0.3.0-rc.6', slow);
    if (shots && local) await page.screenshot({ path: `${shots}/mac-own-host-1440.png`, animations: 'disabled' });
    await offer(page).getByRole('button', { name: '更新', exact: true }).click();
    await expect(summary(page)).toHaveText('正在下载 45%', slow);
    expect(host.calls.filter(call => call.startsWith('POST'))).toEqual(['POST /api/host/update']);
    expect(await page.evaluate(() => (window as unknown as { __updateCalls: string[] }).__updateCalls)).toEqual([]);
  });
}

const blocked = (page: Page) => page.locator('.native-host-update-blocked');
const newer = '0.3.0-rc.6';

test('newer host refreshes once', async ({ page }) => {
  test.setTimeout(90_000);
  await installFakeClock(page);
  const update = await fakeHostUpdate(page), host = await replaceableHost(page);
  await openHostPage(page);
  const { loads } = host;
  await restartHost(page, () => { host.version = newer; }, true);
  await expect.poll(() => host.loads, slow).toBe(loads + 1);
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible(slow);
  const asked = update.calls.length;
  await restartHost(page, undefined, true);
  await expect.poll(() => update.calls.slice(asked), slow).toContain('GET /api/host/update/candidate');
  expect(host.loads).toBe(loads + 1);
});

test('newer host waits for the update: one that goes back does not refresh, the next that commits does', async ({ page }) => {
  test.setTimeout(90_000);
  await installFakeClock(page);
  const update = await fakeHostUpdate(page), host = await replaceableHost(page);
  await openHostPage(page);
  const { loads } = host;
  await restartHost(page, () => { host.version = newer; update.progress = at('verify'); }, true);
  await expect(summary(page)).toHaveText('正在确认新版本运行正常…', slow);
  expect(host.loads).toBe(loads);
  await restartHost(page, () => { host.version = '0.3.0-rc.5'; update.progress = progress('rolled-back'); }, true);
  await expect(summary(page)).toHaveText('更新未完成，已回到原版本。', slow);
  expect(host.loads).toBe(loads);

  const op = { id: 'op_next', kind: 'upgrade', to: '0.3.0-rc.7' } as const;
  await restartHost(page, () => { host.version = op.to; update.progress = { ...at('verify'), op }; }, true);
  await expect(summary(page)).toHaveText('正在确认新版本运行正常…', slow);
  expect(host.loads).toBe(loads);
  update.progress = progress('committed', { op });
  await page.clock.runFor(2_100).catch(() => undefined);
  await expect.poll(() => host.loads, slow).toBe(loads + 1);
});

test('newer host keeps an unsent message: 手动刷新 says what goes, 取消 keeps it, 仍要刷新 refreshes once', async ({ page }) => {
  test.setTimeout(90_000);
  await installFakeClock(page);
  await fakeHostUpdate(page);
  const host = await replaceableHost(page);
  await openHostPage(page);
  const saved = page.waitForResponse(res => new URL(res.url()).pathname === '/api/client-state' && res.request().method() === 'PATCH');
  await page.locator('#session-navigation').getByRole('button', { name: 'Pi 历史', exact: false }).click();
  await advanceClock(page, 600);
  await saved;
  const box = page.getByRole('textbox', { name: '消息', exact: true });
  await box.fill('没发出的一句');
  const { loads } = host;
  await restartHost(page, () => { host.version = newer; }, true);
  await expect(summary(page)).toHaveText('主机已更新。', slow);
  await expect(blocked(page)).toHaveText('以下内容影响刷新：会话输入，未刷新，请手动刷新。');
  const refresh = updating(page).getByRole('button', { name: '手动刷新', exact: true });
  await expect(refresh).toBeVisible();
  await expect(box).toHaveValue('没发出的一句');
  expect(host.loads).toBe(loads);

  const asked: string[] = [];
  page.on('dialog', dialog => { asked.push(dialog.type()); void dialog.accept(); });
  const ask = page.getByRole('dialog', { name: '刷新页面？', exact: true });
  await refresh.click();
  await expect(ask).toContainText('还没发出或保存，刷新后会丢：会话输入。');
  if (shots) await page.screenshot({ path: `${shots}/refresh-ask-1440.png`, animations: 'disabled' });
  await ask.getByRole('button', { name: '取消', exact: true }).click();
  await expect(ask).toHaveCount(0);
  await expect(box).toHaveValue('没发出的一句');
  expect(host.loads).toBe(loads);
  await refresh.click();
  await ask.getByRole('button', { name: '仍要刷新', exact: true }).click();
  await expect.poll(() => host.loads, slow).toBe(loads + 1);
  await expect(box).toHaveValue('', slow);
  await expect(page.locator('.native-host-update-card')).toHaveCount(0);

  await box.fill('又写了一句');
  await restartHost(page, () => { host.version = '0.3.0-rc.7'; }, true);
  await expect(blocked(page)).toBeVisible(slow);
  await box.fill('');
  await refresh.click();
  await expect.poll(() => host.loads, slow).toBe(loads + 2);
  expect(asked).toEqual([]);
});

test('newer host held once follows the next update and refreshes once', async ({ page }) => {
  test.setTimeout(90_000);
  await installFakeClock(page);
  const update = await fakeHostUpdate(page), host = await replaceableHost(page);
  await openHostPage(page);
  const saved = page.waitForResponse(res => new URL(res.url()).pathname === '/api/client-state' && res.request().method() === 'PATCH');
  await page.locator('#session-navigation').getByRole('button', { name: 'Pi 历史', exact: false }).click();
  await advanceClock(page, 600);
  await saved;
  const box = page.getByRole('textbox', { name: '消息', exact: true });
  await box.fill('没发出的一句');
  const { loads } = host;
  await restartHost(page, () => { host.version = newer; }, true);
  await expect(blocked(page)).toBeVisible(slow);
  await box.fill('');
  await restartHost(page, () => { host.version = '0.3.0-rc.7'; update.progress = at('verify'); }, true);
  await expect(summary(page)).toHaveText('正在确认新版本运行正常…', slow);
  await expect(blocked(page)).toHaveCount(0);
  expect(host.loads).toBe(loads);
  update.progress = progress('committed');
  await page.clock.runFor(2_100).catch(() => undefined);
  await expect.poll(() => host.loads, slow).toBe(loads + 1);
  await expect(box).toBeVisible(slow);
  await expect(page.locator('.native-host-update-card')).toHaveCount(0);
  expect(host.loads).toBe(loads + 1);
});

test('newer host keeps a new key', async ({ page }) => {
  test.setTimeout(90_000);
  await installFakeClock(page);
  await fakeHostUpdate(page);
  const host = await replaceableHost(page), server = 'https://hub.example.test';
  await openHostPage(page, { projects: { cells: [{ profile: 'team', state: 'serving', server, me: 'usr_root', projects: [] }] },
    settings: { cells: [{ id: 'team', name: 'team', state: 'serving', server, limit: 0, effectiveLimit: 8, workspaces: [] }] } });
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await goToSettings(page, '用户');
  const user = settingsDialog(page).getByRole('listitem', { name: '王五', exact: true });
  await user.getByRole('button', { name: '发密钥', exact: true }).click();
  await expect(user).toContainText('pf_fixture_secret_1');
  const { loads } = host;
  await restartHost(page, () => { host.version = newer; }, true);
  await expect(blocked(page)).toHaveText('以下内容影响刷新：设置，未刷新，请手动刷新。', slow);
  await expect(user).toContainText('pf_fixture_secret_1');
  expect(host.loads).toBe(loads);
});

for (const settings of [false, true]) {
  test(`newer host returns to the page shown${settings ? ', 设置 open over it' : ''}`, async ({ page }) => {
    test.setTimeout(90_000);
    await installFakeClock(page);
    await fakeHostUpdate(page);
    const host = await replaceableHost(page);
    await openHostPage(page);
    const work = page.getByRole('heading', { name: '工单', exact: true });
    await page.locator('#session-navigation').getByRole('button', { name: '工单入口' }).click();
    await expect(work).toBeVisible(slow);
    if (settings) {
      await page.getByRole('button', { name: '设置', exact: true }).click();
      await goToSettings(page, '终端');
    }
    const { loads } = host;
    await restartHost(page, () => { host.version = newer; }, true);
    await expect.poll(() => host.loads, slow).toBe(loads + 1);
    await expect(work).toBeVisible(slow);
    await expect(settingsDialog(page)).toHaveCount(settings ? 1 : 0);
  });
}
