// carries: apps/client/src/renderer/SessionView.tsx, apps/client/src/renderer/session-permissions.css
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { descriptions, permissionView, postedId } from './permission-views.ts';

const endpoint = (id = 'seed-pi') => `**/api/sessions/${id}/permissions`;
const permissions = (page: Page) => page.getByRole('button', { name: /^(会话权限，|权限未报告$)/ });
// Ongoing states sit above the composer; permission receipts are transient toasts (ui/toast) at the bottom right.
const notices = (page: Page) => page.locator('.session-notices');
const toast = (page: Page) => page.locator('.desktop-toast');
const picker = (page: Page) => page.getByRole('menu', { name: /会话权限$/ });

async function openSession(page: Page, title = 'Pi 历史') {
  const session = page.getByRole('complementary', { name: '会话导航' }).getByRole('button', { name: new RegExp(`^${title}`) });
  if (!(await session.isVisible())) {
    const navigation = page.getByRole('button', { name: '会话导航', exact: true });
    if (await navigation.isVisible()) await navigation.click();
  }
  await session.click();
}

async function connectFixture(page: Page) {
  await page.goto('/');
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密码').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
}

test.beforeEach(async ({ request }) => {
  expect((await request.post('/__fixture/reset')).ok()).toBe(true);
});

for (const size of [{ width: 1440, height: 980 }, { width: 390, height: 844 }]) {
  test(`the host's presets, worded by the host, can be requested when it can start them at ${size.width}×${size.height}`, async ({ page }, info) => {
    await page.setViewportSize(size);
    const unavailable = { 'read-only': '所选模型不支持只读隔离。' };
    let value = permissionView({ requested: 'ask', active: 'ask', unavailable });
    const changes: unknown[] = [];
    let release!: () => void;
    const letSaveFinish = new Promise<void>(resolve => { release = resolve; });
    await page.route(endpoint(), async route => {
      if (route.request().method() === 'GET') return route.fulfill({ json: value });
      expect(route.request().method()).toBe('POST');
      const body = route.request().postDataJSON();
      changes.push(postedId(body));
      if (postedId(body) === 'ask') return route.fulfill({ status: 409, json: { ...value, reason: '主机拒绝切换权限。' } });
      await letSaveFinish;
      value = permissionView({ requested: postedId(body), active: 'ask', unavailable, reason: '下次启动会话时生效。' });
      return route.fulfill({ json: value });
    });
    await connectFixture(page);
    await openSession(page);
    const chip = permissions(page);
    const menu = picker(page);
    const draft = page.getByRole('textbox', { name: '消息' });
    await draft.fill('请核对这个决策');
    await page.locator('.session-attachments input[type=file]').setInputFiles({
      name: 'image.png', mimeType: 'image/png',
      buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jTaUAAAAASUVORK5CYII=', 'base64'),
    });
    const pending = page.getByRole('list', { name: '待发送附件' });
    await expect(pending).toContainText('image.png');
    await expect(chip).toBeEnabled();
    await expect(chip).toHaveText('按需确认 · 软约束');
    await expect(chip).toHaveAccessibleName('会话权限，已请求 按需确认 · 软约束，当前生效 按需确认 · 软约束');
    await expect(notices(page)).not.toContainText('权限');
    expect(changes).toEqual([]);
    await page.screenshot({ path: info.outputPath(`composer-${size.width}x${size.height}.png`), animations: 'disabled' });
    await chip.click();
    await expect(menu).toContainText('（下次启动生效）');
    const item = (name: string) => menu.getByRole('menuitemradio', { name: new RegExp(`^${name}`) });
    await expect(menu.getByRole('menuitemradio')).toHaveCount(5);
    await expect(item('全部放行')).toHaveAccessibleName('全部放行');
    await expect(item('按需确认')).toHaveAttribute('aria-checked', 'true');
    await expect(item('按需确认')).toHaveAccessibleName('按需确认 · 软约束，当前生效');
    await expect(item('防误操作')).toContainText(descriptions.pi.guard);
    await expect(item('项目内隔离')).toHaveAccessibleName('项目内隔离 · 隔离');
    // A preset this host cannot start is listed with the host's reason and cannot be chosen.
    await expect(item('只读隔离')).toHaveAttribute('aria-disabled', 'true');
    await expect(item('只读隔离')).toContainText('本机不可用：所选模型不支持只读隔离。');
    await item('只读隔离').dispatchEvent('click');
    await expect(menu).toBeVisible();
    expect(changes).toEqual([]);
    // Every preset is reachable: the menu is as tall as the pane allows and scrolls beyond that.
    await item('只读隔离').scrollIntoViewIfNeeded();
    await expect(item('只读隔离')).toBeInViewport({ ratio: 1 });
    await page.screenshot({ path: info.outputPath(`permission-menu-${size.width}x${size.height}.png`), animations: 'disabled' });
    await chip.click();
    await expect(menu).toBeHidden();
    await chip.press('ArrowDown');
    await expect(item('按需确认')).toBeFocused();
    await item('按需确认').press('Escape');
    await expect(menu).toBeHidden();
    await expect(chip).toBeFocused();
    await chip.press('Space');
    await expect(item('按需确认')).toBeFocused();
    await item('按需确认').press('ArrowDown');
    await expect(item('防误操作')).toBeFocused();
    await item('防误操作').press('Enter');
    await expect(chip).toBeDisabled();
    await expect(chip).toHaveAttribute('title', '正在请求权限…');
    release();
    await expect(toast(page)).toHaveText('已请求「防误操作 · 软约束」：下次启动会话时生效。');
    await expect(toast(page)).toHaveAttribute('role', 'status');
    await expect(chip).toHaveAccessibleName('会话权限，已请求 防误操作 · 软约束，当前生效 按需确认 · 软约束');
    await expect(chip).toHaveAttribute('title', '会话权限，当前为防误操作 · 软约束；当前生效 按需确认 · 软约束；下次启动会话时生效。');
    await expect(draft).toHaveValue('请核对这个决策');
    await expect(pending).toContainText('image.png');
    await page.screenshot({ path: info.outputPath(`permission-receipt-${size.width}x${size.height}.png`), animations: 'disabled' });
    await chip.click();
    await expect(item('防误操作')).toHaveAttribute('aria-checked', 'true');
    await item('按需确认').click();
    await expect(toast(page)).toHaveAttribute('role', 'alert');
    await expect(toast(page)).toContainText('权限未更改：主机拒绝切换权限。');
    await expect(chip).toHaveAccessibleName('会话权限，已请求 防误操作 · 软约束，当前生效 按需确认 · 软约束');
    expect(changes).toEqual(['guard', 'ask']);
  });
}

test('running split pane locks permission writes and preserves its native approval', async ({ page, request }, info) => {
  await page.setViewportSize({ width: 1440, height: 980 });
  let active: 'ask' | 'workspace' = 'ask';
  let writes = 0;
  await page.route(endpoint(), route => {
    if (route.request().method() !== 'GET') writes++;
    return route.fulfill({ json: permissionView({ requested: 'workspace', active }) });
  });
  await page.route(endpoint('seed-claude'), route => route.fulfill({ json: permissionView({ harness: 'claude', requested: 'read-only',
    active: 'read-only', unavailable: { ask: 'x', guard: 'x', workspace: 'x' } }) }));
  await connectFixture(page);
  await openSession(page);
  const pi = page.locator('.conversation-pane[data-session="seed-pi"]');
  const piChip = pi.getByRole('button', { name: /^会话权限，/ });
  await expect(piChip).toBeEnabled();
  await pi.locator('summary[aria-label="窗格布局"]').click();
  await pi.getByRole('button', { name: '左右分屏', exact: true }).click();
  await openSession(page, 'Claude 历史');
  const claude = page.locator('.conversation-pane[data-session="seed-claude"]');
  await expect(claude.getByRole('button', { name: /当前生效 只读隔离/ })).toBeEnabled();
  await pi.getByRole('textbox', { name: '消息' }).fill('运行中的会话');
  active = 'workspace';
  await pi.getByRole('button', { name: '发送', exact: true }).click();
  await expect(piChip).toBeDisabled();
  await expect(piChip).toHaveAccessibleName(/当前生效 项目内隔离/);
  await expect(pi.getByRole('button', { name: '引导', exact: true })).toBeVisible();
  const followUp = pi.getByRole('button', { name: '排队', exact: true });
  await expect(followUp).toBeVisible();
  await pi.getByRole('textbox', { name: '消息' }).fill('下一轮处理');
  await followUp.click();
  // The page holds it for the turn's end, in the send queue.
  await expect(pi.getByRole('region', { name: '待发送', exact: true }).getByRole('listitem').filter({ hasText: '下一轮处理' }))
    .toHaveAttribute('data-state', 'held');
  await page.screenshot({ path: info.outputPath('permission-running-split-1440x980.png'), animations: 'disabled' });
  const dialog = { id: 'pi-permission-confirm', method: 'confirm', title: '确认操作？', message: '测试原生确认' };
  expect((await request.post('/__fixture/dialog', { data: { id: 'seed-pi', dialog } })).ok()).toBe(true);
  await expect(piChip).toBeDisabled();
  await expect(pi.getByText(dialog.title, { exact: true })).toBeVisible();
  const answers = async () => (await (await request.get('/__fixture/trace')).json()).filter((entry: { type?: string }) => entry.type === 'extension_ui_response');
  expect(await answers()).toHaveLength(0);
  await pi.getByRole('button', { name: '拒绝', exact: true }).click();
  await expect.poll(async () => (await answers()).length).toBe(1);
  expect((await answers())[0].answer).toEqual({ type: 'extension_ui_response', id: dialog.id, confirmed: false });
  expect((await request.post('/__fixture/release', { data: { id: 'seed-pi' } })).ok()).toBe(true);
  // The turn ended: the held message goes as the next one, and that turn runs too.
  await expect(pi.getByRole('article').filter({ hasText: '下一轮处理' })).toHaveCount(1);
  await expect(pi.getByRole('region', { name: '待发送', exact: true })).toHaveCount(0);
  await expect(piChip).toBeDisabled();
  expect((await request.post('/__fixture/release', { data: { id: 'seed-pi' } })).ok()).toBe(true);
  await expect(piChip).toBeEnabled();
  expect(writes).toBe(0);
});

test('resuming a paused session rereads the active point', async ({ page }) => {
  let resumed = false;
  const reads: boolean[] = [];
  await page.route(endpoint(), route => {
    expect(route.request().method()).toBe('GET');
    reads.push(resumed);
    return route.fulfill({ json: permissionView({ requested: 'ask', active: resumed ? 'ask' : null }) });
  });
  await page.route('**/api/agent/seed-pi', async route => {
    if (route.request().method() !== 'POST' || route.request().postDataJSON()?.type !== 'resume') return route.continue();
    resumed = true;
    return route.continue();
  });
  await connectFixture(page);
  await openSession(page);
  await expect(permissions(page)).toHaveAccessibleName(/当前生效 未报告/);
  const resume = page.getByRole('button', { name: '恢复', exact: true });
  await expect(resume).toHaveCount(0);
  await page.getByRole('textbox', { name: '消息' }).fill('先运行再停止');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await page.getByRole('button', { name: '停止', exact: true }).click();
  await expect(page.getByText('已暂停', { exact: true })).toBeVisible();
  // A read reaches this route a while after the page sent it: wait for the stop's own (opening, turn start, stop), or
  // it counts as one of the resume's.
  await expect.poll(() => reads.length).toBe(3);
  const before = reads.length;
  await resume.click();
  await expect(permissions(page)).toHaveAccessibleName(/当前生效 按需确认/);
  await expect(page.locator('.session-composer')).not.toHaveAttribute('data-running', 'true');
  expect(reads.slice(before)).toEqual([true]);
  expect(reads.slice(0, before).every(value => !value)).toBe(true);
});

test('resume waits to reread while a permission POST is in flight', async ({ page }) => {
  let release!: () => void;
  const letSaveFinish = new Promise<void>(resolve => { release = resolve; });
  const calls: string[] = [];
  let requested: 'ask' | 'workspace' = 'ask';
  await page.route(endpoint(), async route => {
    if (route.request().method() === 'POST') {
      calls.push('POST');
      await letSaveFinish;
      requested = postedId(route.request().postDataJSON()) as 'workspace';
      return route.fulfill({ json: permissionView({ requested, active: 'ask' }) });
    }
    calls.push('GET');
    return route.fulfill({ json: permissionView({ requested, active: requested }) });
  });
  await connectFixture(page);
  await openSession(page);
  await page.getByRole('textbox', { name: '消息' }).fill('先运行再停止');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await page.getByRole('button', { name: '停止', exact: true }).click();
  await expect(page.getByText('已暂停', { exact: true })).toBeVisible();
  await expect(permissions(page)).toBeEnabled();
  await permissions(page).click();
  await picker(page).getByRole('menuitemradio', { name: /^项目内隔离/ }).click();
  await expect.poll(() => calls.at(-1)).toBe('POST');
  const posted = calls.length;
  const resume = page.getByRole('button', { name: '恢复', exact: true });
  await resume.click();
  await expect(resume).toHaveCount(0);
  expect(calls.slice(posted)).toEqual([]);
  release();
  await expect(permissions(page)).toHaveAccessibleName(/当前生效 项目内隔离/);
  await expect(toast(page)).toContainText('已请求「项目内隔离 · 隔离」');
  expect(calls.slice(posted)).toEqual(['GET']);
});

// A requested point the host can no longer start says why; 全部放行 is always listed to go back to.
for (const { id, title, harness } of [
  { id: 'seed-pi', title: 'Pi 历史', harness: 'pi' },
  { id: 'seed-claude', title: 'Claude 历史', harness: 'claude' },
] as const) {
  test(`a requested point ${harness} can no longer start says why, and 全部放行 takes the session back to the native default`, async ({ page }) => {
    const refusal = '当前模型不支持只读隔离。';
    let value = permissionView({ harness, requested: 'read-only', unavailable: { 'read-only': refusal }, reason: `已请求的权限不可用：${refusal}` });
    const changes: unknown[] = [];
    await page.route(endpoint(id), route => {
      if (route.request().method() === 'POST') {
        changes.push(route.request().postDataJSON());
        value = permissionView({ harness, unavailable: { 'read-only': refusal } });
      }
      return route.fulfill({ json: value });
    });
    await connectFixture(page);
    await openSession(page, title);
    const chip = permissions(page);
    await expect(chip).toHaveText('只读隔离 · 隔离');
    await chip.click();
    await expect(picker(page)).toContainText(`已请求的权限不可用：${refusal}`);
    const back = picker(page).getByRole('menuitemradio', { name: '全部放行', exact: true });
    await expect(back).toContainText(descriptions[harness]['allow-all']);
    await back.click();
    await expect(toast(page)).toHaveText('已请求「全部放行」');
    await expect(chip).toHaveAccessibleName(/已请求 全部放行，/);
    expect(changes).toEqual([{ access: value.requested.access }]);
  });
}

// Each preset's line is the host's for the session's harness, word for word; the page writes none of its own.
for (const { id, title, harness } of [
  { id: 'seed-pi', title: 'Pi 历史', harness: 'pi' },
  { id: 'seed-claude', title: 'Claude 历史', harness: 'claude' },
] as const) {
  test(`each preset in ${harness}'s menu says what the host says that harness may do`, async ({ page }) => {
    await page.route(endpoint(id), route => route.fulfill({ json: permissionView({ harness, requested: 'ask', active: 'ask' }) }));
    await connectFixture(page);
    await openSession(page, title);
    await permissions(page).click();
    const item = (label: string) => picker(page).getByRole('menuitemradio', { name: new RegExp(`^${label}`) });
    for (const [preset, label] of [['allow-all', '全部放行'], ['ask', '按需确认'], ['guard', '防误操作'], ['workspace', '项目内隔离'],
      ['read-only', '只读隔离']] as const) {
      await expect(item(label)).toContainText(descriptions[harness][preset]);
      await expect(item(label)).toHaveAttribute('aria-description', descriptions[harness][preset]);
    }
  });
}

test('a point that is no preset shows as 自定义, checked above the presets', async ({ page }) => {
  await page.route(endpoint(), route => route.fulfill({ json: permissionView({ requested: 'custom', active: 'custom' }) }));
  await connectFixture(page);
  await openSession(page);
  const chip = permissions(page);
  await expect(chip).toHaveText('自定义 · 隔离');
  await chip.click();
  const custom = picker(page).getByRole('menuitemradio', { name: /^自定义/ });
  await expect(custom).toHaveAttribute('aria-checked', 'true');
  await expect(custom).toHaveAccessibleName('自定义 · 隔离，当前生效');
  await expect(custom).toContainText(descriptions.pi.custom);
  await expect(picker(page).getByRole('menuitemradio', { checked: true })).toHaveCount(1);
});

for (const result of ['missing route', 'HTML fallback', 'dev.30 shape'] as const) {
  test(`${result} leaves the permission placeholder in the composer`, async ({ page }, info) => {
    await page.setViewportSize({ width: 1440, height: 980 });
    await page.route(endpoint(), route => result === 'missing route'
      ? route.fulfill({ status: 404, json: { error: 'Not found' } })
      : result === 'dev.30 shape' ? route.fulfill({ json: { requested: 'confirm', active: 'confirm', available: ['confirm'] } })
        : route.fulfill({ contentType: 'text/html', body: '<html>Fixture index</html>' }));
    await connectFixture(page);
    const [reply] = await Promise.all([
      page.waitForResponse(response => response.url().endsWith('/api/sessions/seed-pi/permissions')),
      openSession(page),
    ]);
    expect(reply.status()).toBe(result === 'missing route' ? 404 : 200);
    await expect(permissions(page)).toBeDisabled();
    await expect(page.locator('.session-composer-bar').getByRole('button', { name: '权限未报告' })).toBeVisible();
    await expect(picker(page)).toHaveCount(0);
    await expect(notices(page)).not.toContainText('权限');
    await expect(page.getByRole('button', { name: '选择 Effort', exact: true })).toBeEnabled();
    if (result === 'missing route') {
      await page.screenshot({ path: info.outputPath('permission-unavailable-1440x980.png'), animations: 'disabled' });
    }
  });
}
