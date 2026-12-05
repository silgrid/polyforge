// carries: apps/client/src/renderer/SessionView.tsx, apps/client/src/renderer/session-permissions.css
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';

const endpoint = (id = 'seed-pi') => `**/api/sessions/${id}/permissions`;
const permissions = (page: Page) => page.getByRole('button', { name: /^(会话权限，|权限档未报告$)/ });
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
  test(`only reported profiles can be requested at ${size.width}×${size.height}`, async ({ page }, info) => {
    await page.setViewportSize(size);
    const available = ['confirm', 'workspace', 'workspace', 'unknown'];
    let value = { requested: 'confirm', active: 'confirm', available };
    const changes: unknown[] = [];
    let release!: () => void;
    const letSaveFinish = new Promise<void>(resolve => { release = resolve; });
    await page.route(endpoint(), async route => {
      if (route.request().method() === 'GET') return route.fulfill({ json: value });
      expect(route.request().method()).toBe('POST');
      const body = route.request().postDataJSON();
      changes.push(body);
      if (body.profile === 'confirm') {
        return route.fulfill({ status: 409, json: { ...value, reason: '主机拒绝切换档位。' } });
      }
      await letSaveFinish;
      value = { ...value, requested: body.profile };
      return route.fulfill({ json: { ...value, reason: '将在后续运行中生效。' } });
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
    await expect(chip).toHaveAccessibleName('会话权限，已请求 按需确认，当前生效 按需确认');
    await expect(page.getByRole('group', { name: '权限档状态' })).toHaveCount(0);
    await expect(notices(page)).not.toContainText('权限档');
    expect(changes).toEqual([]);
    await page.screenshot({ path: info.outputPath(`composer-${size.width}x${size.height}.png`), animations: 'disabled' });
    await chip.click();
    const confirm = menu.getByRole('menuitemradio', { name: /按需确认/ });
    const workspace = menu.getByRole('menuitemradio', { name: '项目内授权' });
    await expect(confirm).toHaveAttribute('aria-checked', 'true');
    await expect(confirm).toHaveAccessibleName('按需确认，当前生效');
    await expect(confirm).toContainText('只能访问项目文件，修改需逐项确认；不能运行命令或联网。');
    await expect(workspace).toContainText('只能访问项目文件，可直接修改；不能运行命令或联网。');
    await expect(menu.getByRole('menuitemradio')).toHaveCount(2);
    await expect(workspace).toBeInViewport({ ratio: 1 });
    await page.screenshot({ path: info.outputPath(`permission-menu-${size.width}x${size.height}.png`), animations: 'disabled' });
    await chip.click();
    await expect(menu).toBeHidden();
    await chip.press('ArrowDown');
    await expect(confirm).toBeFocused();
    await confirm.press('Escape');
    await expect(menu).toBeHidden();
    await expect(chip).toBeFocused();
    expect(changes).toEqual([]);
    await chip.press('Space');
    await expect(confirm).toBeFocused();
    await confirm.press('ArrowDown');
    await expect(workspace).toBeFocused();
    await workspace.press('Enter');
    await expect(chip).toBeDisabled();
    await expect(chip).toHaveAccessibleName(/已请求 按需确认/);
    await expect(chip).toHaveAttribute('title', '正在请求权限档…');
    await expect(notices(page)).not.toContainText('权限档');
    release();
    await expect(toast(page)).toHaveText('已请求「项目内授权」：将在后续运行中生效。');
    await expect(toast(page)).toHaveAttribute('role', 'status');
    await expect(notices(page)).not.toContainText('权限档');
    await expect(chip).toHaveAccessibleName('会话权限，已请求 项目内授权，当前生效 按需确认');
    await expect(chip).toHaveAttribute('title', '会话权限，当前为项目内授权；当前生效 按需确认；将在后续运行中生效。');
    await expect(draft).toHaveValue('请核对这个决策');
    await expect(pending).toContainText('image.png');
    await page.screenshot({ path: info.outputPath(`permission-receipt-${size.width}x${size.height}.png`), animations: 'disabled' });
    await chip.click();
    await expect(workspace).toHaveAttribute('aria-checked', 'true');
    await confirm.click();
    await expect(toast(page)).toHaveAttribute('role', 'alert');
    await expect(toast(page)).toContainText('权限档未更改：主机拒绝切换档位。');
    await expect(chip).toHaveAccessibleName('会话权限，已请求 项目内授权，当前生效 按需确认');
    expect(changes).toEqual([{ profile: 'workspace' }, { profile: 'confirm' }]);
  });
}

test('running split pane locks permission writes and preserves its native approval', async ({ page, request }, info) => {
  await page.setViewportSize({ width: 1440, height: 980 });
  let active = 'confirm';
  let writes = 0;
  await page.route(endpoint(), route => {
    if (route.request().method() !== 'GET') writes++;
    return route.fulfill({ json: { requested: 'workspace', active, available: ['workspace', 'confirm'] } });
  });
  await page.route(endpoint('seed-claude'), route => route.fulfill({ json: { active: 'read-only', available: [] } }));
  await connectFixture(page);
  await openSession(page);
  const pi = page.locator('.conversation-pane[data-session="seed-pi"]');
  const piChip = pi.getByRole('button', { name: /^会话权限，/ });
  await expect(piChip).toBeEnabled();
  await pi.locator('summary[aria-label="窗格布局"]').click();
  await pi.getByRole('button', { name: '左右分屏', exact: true }).click();
  await openSession(page, 'Claude 历史');
  const claude = page.locator('.conversation-pane[data-session="seed-claude"]');
  await expect(claude.getByRole('button', { name: /当前生效 只读/ })).toBeDisabled();
  await expect(claude.getByRole('button', { name: /当前生效 只读/ })).toHaveAccessibleName(/已请求 未报告/);
  await pi.getByRole('textbox', { name: '消息' }).fill('运行中的会话');
  active = 'workspace';
  await pi.getByRole('button', { name: '发送', exact: true }).click();
  await expect(piChip).toBeDisabled();
  await expect(piChip).toHaveAccessibleName(/当前生效 项目内授权/);
  await expect(pi.getByRole('button', { name: '引导', exact: true })).toBeVisible();
  const followUp = pi.getByRole('button', { name: '后续消息', exact: true });
  await expect(followUp).toBeVisible();
  await pi.getByRole('textbox', { name: '消息' }).fill('下一轮处理');
  await followUp.click();
  await expect(toast(page)).toHaveText('已接收后续消息');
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
  await expect(piChip).toBeEnabled();
  expect(writes).toBe(0);
});

test('resuming a paused session rereads the active profile', async ({ page }) => {
  let resumed = false;
  const reads: boolean[] = [];
  await page.route(endpoint(), route => {
    expect(route.request().method()).toBe('GET');
    reads.push(resumed);
    return route.fulfill({ json: { requested: 'confirm', ...(resumed ? { active: 'confirm' } : {}), available: ['confirm'] } });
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
  const available = ['confirm', 'workspace'];
  const calls: string[] = [];
  let requested = 'confirm';
  await page.route(endpoint(), async route => {
    if (route.request().method() === 'POST') {
      calls.push('POST');
      await letSaveFinish;
      requested = route.request().postDataJSON().profile;
      return route.fulfill({ json: { requested, active: 'confirm', available } });
    }
    calls.push('GET');
    return route.fulfill({ json: { requested, active: requested, available } });
  });
  await connectFixture(page);
  await openSession(page);
  await page.getByRole('textbox', { name: '消息' }).fill('先运行再停止');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await page.getByRole('button', { name: '停止', exact: true }).click();
  await expect(page.getByText('已暂停', { exact: true })).toBeVisible();
  await expect(permissions(page)).toBeEnabled();
  await permissions(page).click();
  await picker(page).getByRole('menuitemradio', { name: '项目内授权' }).click();
  await expect.poll(() => calls.at(-1)).toBe('POST');
  const posted = calls.length;
  const resume = page.getByRole('button', { name: '恢复', exact: true });
  await resume.click();
  await expect(resume).toHaveCount(0);
  expect(calls.slice(posted)).toEqual([]);
  release();
  await expect(permissions(page)).toHaveAccessibleName(/当前生效 项目内授权/);
  await expect(toast(page)).toContainText('已请求「项目内授权」');
  expect(calls.slice(posted)).toEqual(['GET']);
});

// Without a profile both harnesses run natively with full permissions: terminal commands run unconfirmed and skills load.
for (const { id, title, name } of [
  { id: 'seed-pi', title: 'Pi 历史', name: 'Pi' },
  { id: 'seed-claude', title: 'Claude 历史', name: 'Claude' },
]) {
  test(`a requested profile the workstation no longer offers can be cleared back to ${name}'s native default, which runs commands`, async ({ page }) => {
    let value: { requested?: string; active?: string; available: string[]; reason?: string } =
      { requested: 'read-only', available: ['confirm'], reason: '当前模型不支持只读。' };
    const changes: unknown[] = [];
    await page.route(endpoint(id), route => {
      if (route.request().method() === 'POST') {
        changes.push(route.request().postDataJSON());
        value = { available: ['confirm'] };
      }
      return route.fulfill({ json: value });
    });
    await connectFixture(page);
    await openSession(page, title);
    const chip = permissions(page);
    await expect(chip).toHaveText('只读');
    await chip.click();
    await expect(picker(page)).toContainText('当前模型不支持只读。');
    const restore = picker(page).getByRole('menuitem', { name: '恢复原生默认权限', exact: true });
    await expect(restore).toContainText('「只读」不可用。');
    await expect(restore).toContainText(`下次启动按 ${name} 原生默认：可直接运行命令并加载技能。`);
    await restore.click();
    await expect(toast(page)).toHaveText('下次启动使用原生默认权限');
    await expect(chip).toHaveAccessibleName(/已请求 未报告/);
    expect(changes).toEqual([{ profile: null }]);
  });
}

// Each profile's line is true for its harness. Pi: the project's file tools only, 按需确认 asking before each write. Claude:
// 按需确认 is Claude Code's native default mode (adapters/claude.ts `--permission-mode default`), which runs commands and goes
// online once asked; its restricted profiles have only the workspace file tools and ask before every call
// (adapters/claude.ts approveRequest).
for (const { id, title, name, described } of [
  { id: 'seed-pi', title: 'Pi 历史', name: 'Pi', described: {
    按需确认: '只能访问项目文件，修改需逐项确认；不能运行命令或联网。',
    项目内授权: '只能访问项目文件，可直接修改；不能运行命令或联网。',
    只读: '只能读取项目文件；不能修改、运行命令或联网。',
  } },
  { id: 'seed-claude', title: 'Claude 历史', name: 'Claude', described: {
    按需确认: '可运行命令和联网；改文件、运行命令或联网前先问你（按 Claude 原生规则）。',
    项目内授权: '只能访问项目文件，每次读写前先问你；不能运行命令或联网。',
    只读: '只能读取项目文件，每次读取前先问你；不能修改、运行命令或联网。',
  } },
]) {
  test(`each profile in ${name}'s menu says what that harness may do`, async ({ page }) => {
    await page.route(endpoint(id), route => route.fulfill({
      json: { requested: 'confirm', active: 'confirm', available: ['confirm', 'workspace', 'read-only'] },
    }));
    await connectFixture(page);
    await openSession(page, title);
    await permissions(page).click();
    const item = (label: string) => picker(page).getByRole('menuitemradio', { name: new RegExp(`^${label}`) });
    for (const [label, text] of Object.entries(described)) {
      await expect(item(label)).toContainText(text);
      await expect(item(label)).toHaveAttribute('aria-description', text);
    }
  });
}

for (const result of ['missing route', 'HTML fallback'] as const) {
  test(`${result} leaves the permission placeholder in the composer`, async ({ page }, info) => {
    await page.setViewportSize({ width: 1440, height: 980 });
    await page.route(endpoint(), route => result === 'missing route'
      ? route.fulfill({ status: 404, json: { error: 'Not found' } })
      : route.fulfill({ contentType: 'text/html', body: '<html>Fixture index</html>' }));
    await connectFixture(page);
    const [reply] = await Promise.all([
      page.waitForResponse(response => response.url().endsWith('/api/sessions/seed-pi/permissions')),
      openSession(page),
    ]);
    expect(reply.status()).toBe(result === 'missing route' ? 404 : 200);
    await expect(permissions(page)).toBeDisabled();
    await expect(page.locator('.session-composer-bar').getByRole('button', { name: '权限档未报告' })).toBeVisible();
    await expect(picker(page)).toHaveCount(0);
    await expect(notices(page)).not.toContainText('权限档');
    await expect(page.getByRole('button', { name: '选择 Effort', exact: true })).toBeEnabled();
    if (result === 'missing route') {
      await page.screenshot({ path: info.outputPath('permission-unavailable-1440x980.png'), animations: 'disabled' });
    }
  });
}
