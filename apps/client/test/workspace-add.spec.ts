// carries: apps/client/src/renderer/WorkspaceAdd.tsx, apps/client/src/renderer/workspace-add.css, apps/client/src/shared/workspace-wire.ts, apps/client/src/renderer/App.tsx
import { expect, test } from '@playwright/test';
import type { Page, Request } from '@playwright/test';

const rail = (page: Page) => page.getByRole('complementary', { name: '会话导航' });
const dialog = (page: Page) => page.getByRole('dialog', { name: '添加工作空间' });
const mode = (page: Page, name: '新建文件夹' | '选择已有文件夹') => dialog(page).getByRole('button', { name, exact: true });
const nameField = (page: Page) => dialog(page).getByRole('textbox', { name: '名称', exact: true });
const folders = (page: Page) => dialog(page).getByRole('radiogroup', { name: '已有文件夹' });
const addButton = (page: Page) => dialog(page).getByRole('button', { name: '添加', exact: true });
const location = (page: Page) => dialog(page).locator('.workspace-add-location');
const linkBox = (page: Page) => dialog(page).getByRole('checkbox', { name: /^关联 AIHub · 项目/ });
const posted = (page: Page) => page.waitForRequest(request => new URL(request.url()).pathname === '/api/workspaces' && request.method() === 'POST');

async function signIn(page: Page) {
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密码').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
}

async function reset(page: Page, workspaces: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) {
  expect((await page.request.post('/__fixture/reset', { data: { ...extra, workspaces: {
    directories: ['/fixture/alpha', '/fixture/beta', '/fixture/beta/inner', '/fixture/readonly', '/fixture/team', '/fixture/.cache'],
    list: [{ path: '/fixture/work', name: 'work', bindings: [] }, { path: '/fixture/team/app', name: 'app', bindings: [] }],
    ...workspaces,
  } } })).ok()).toBe(true);
}

async function openAdd(page: Page, workspaces: Record<string, unknown> = {}) {
  await reset(page, workspaces);
  await page.goto('/');
  await signIn(page);
  await rail(page).getByRole('button', { name: '添加工作空间', exact: true }).click();
  await expect(dialog(page)).toBeVisible();
}

test.use({ viewport: { width: 1280, height: 900 } });

test('a new folder: the name is checked as it is typed, the host location follows it, and the result lists pf init', async ({ page }) => {
  const legacy: Request[] = [];
  page.on('request', request => { if (new URL(request.url()).pathname.startsWith('/api/workspaces/directories')) legacy.push(request); });
  await openAdd(page, { hostRoot: '/srv/polyforge/workspace', initFailures: 1 });
  await expect(mode(page, '新建文件夹')).toHaveAttribute('aria-pressed', 'true');
  await expect(mode(page, '选择已有文件夹')).toHaveAttribute('aria-pressed', 'false');
  await expect(nameField(page)).toBeFocused();
  await expect(addButton(page)).toBeDisabled();
  await expect(location(page)).toHaveText('主机位置：/srv/polyforge/workspace/');
  // Outside the Mac app's own workstation there is no Finder.
  await expect(dialog(page).getByRole('button', { name: '在访达中显示' })).toHaveCount(0);

  // Names compare without case (APFS), against the listed folders and the registered workspaces.
  for (const [typed, problem] of [['Alpha', '已有同名文件夹。'], ['WORK', '已有同名文件夹。'], ['.cache', '名称不能以 . 开头。'],
    ['a/b', '名称不能包含斜杠、反斜杠、引号或控制字符。'], ['say "hi"', '名称不能包含斜杠、反斜杠、引号或控制字符。'],
    ['x'.repeat(65), '名称最多 64 个字符。']]) {
    await nameField(page).fill(typed);
    await expect(dialog(page).getByRole('alert')).toHaveText(problem);
    await expect(addButton(page)).toBeDisabled();
  }
  await nameField(page).fill('  新项目 ');
  await expect(dialog(page).getByRole('alert')).toHaveCount(0);
  await expect(location(page)).toHaveText('主机位置：/srv/polyforge/workspace/新项目');
  const sent = posted(page);
  await nameField(page).press('Enter');
  expect((await sent).postDataJSON()).toEqual({ name: '新项目', create: true, bindings: [] });

  await expect(dialog(page).getByRole('status').first()).toHaveText('已添加工作空间 新项目。 部分初始化失败，可重试。');
  await expect(location(page)).toHaveText('主机位置：/srv/polyforge/workspace/新项目');
  const results = dialog(page).getByRole('list', { name: '初始化结果' });
  await expect(results).toContainText('pf: init: open /fixture/x/AGENTS.md: permission denied');
  // The registration stays while its init failed: the sidebar lists it.
  await expect(rail(page).getByTitle('/fixture/新项目', { exact: true })).toBeVisible();
  const retried = page.waitForRequest(request => new URL(request.url()).pathname === '/api/workspaces/init');
  await results.getByRole('button', { name: '重试初始化', exact: true }).click();
  expect((await retried).postDataJSON()).toEqual({ path: '/fixture/新项目', profile: null });
  await expect(results).toHaveText(['无 AIHub已初始化；配置项目后会补写记忆策略。']);
  await dialog(page).getByRole('button', { name: '完成', exact: true }).click();
  await expect(dialog(page)).toHaveCount(0);
  expect(legacy).toHaveLength(0);
});

test('an existing folder: first-level folders only, read-only ones and ones holding a workspace grey with the reason', async ({ page }) => {
  await openAdd(page);
  await mode(page, '选择已有文件夹').click();
  await expect(mode(page, '选择已有文件夹')).toHaveAttribute('aria-pressed', 'true');
  // No dot folder, no registered one, nothing below the first level.
  await expect(folders(page).locator('label')).toHaveText(['alpha', 'beta', 'readonly主机无写权限', 'team内含工作空间或已映射目录']);
  await expect(folders(page).getByRole('radio', { name: /^readonly/ })).toBeDisabled();
  await expect(folders(page).getByRole('radio', { name: /^team/ })).toBeDisabled();
  await expect(nameField(page)).toHaveAttribute('readonly', '');
  await expect(nameField(page)).toHaveValue('');
  await expect(addButton(page)).toBeDisabled();
  // Without a host path (the Mac app's own workstation, or an older image) the location is the workstation's root.
  await expect(location(page)).toHaveText('主机位置：/fixture/');
  await folders(page).getByRole('radio', { name: 'beta', exact: true }).check();
  await expect(nameField(page)).toHaveValue('beta');
  await expect(location(page)).toHaveText('主机位置：/fixture/beta');
  const sent = posted(page);
  await addButton(page).click();
  expect((await sent).postDataJSON()).toEqual({ name: 'beta', create: false, bindings: [] });
  await expect(dialog(page).getByRole('status').first()).toHaveText('已添加工作空间 beta。');
  await dialog(page).getByRole('button', { name: '完成', exact: true }).click();
  await expect(rail(page).getByTitle('/fixture/beta', { exact: true })).toBeVisible();

  // An added folder leaves the list; a refusal keeps the dialog open with the workstation's own text.
  await rail(page).getByRole('button', { name: '添加工作空间', exact: true }).click();
  await mode(page, '选择已有文件夹').click();
  await expect(folders(page).locator('label')).toHaveText(['alpha', 'readonly主机无写权限', 'team内含工作空间或已映射目录']);
  await page.route('**/api/workspaces', route => route.request().method() === 'POST'
    ? route.fulfill({ status: 409, json: { error: '已有一项工作空间操作正在进行。' } }) : route.fallback());
  await folders(page).getByRole('radio', { name: 'alpha', exact: true }).check();
  await addButton(page).click();
  await expect(dialog(page).getByRole('alert')).toHaveText('已有一项工作空间操作正在进行。');
  await expect(addButton(page)).toBeEnabled();
  await dialog(page).getByRole('button', { name: '取消', exact: true }).click();
  await expect(dialog(page)).toHaveCount(0);
});

/**
 * Holds the page's next `method` request to `pathname` at the browser until `release`; with `refusal` it then answers 409
 * with that text, else it goes on to the fixture.
 */
async function holdNext(page: Page, method: string, pathname: string, refusal?: string) {
  const gate = Promise.withResolvers<void>();
  const seen = Promise.withResolvers<void>();
  let used = false;
  await page.route(url => url.pathname === pathname, async route => {
    if (used || route.request().method() !== method) return route.fallback();
    used = true;
    seen.resolve();
    await gate.promise;
    await (refusal ? route.fulfill({ status: 409, json: { error: refusal } }) : route.fallback());
  });
  return { seen: seen.promise, release: () => gate.resolve() };
}

test('添加工作空间 closes on 取消, × or Esc while it adds or retries pf init (owner 12-03): the write goes on, a toast says how it ended, and the group open in the sidebar stays open', async ({ page }) => {
  await reset(page, { initFailures: 2 });
  await page.goto('/');
  await signIn(page);
  const work = rail(page).getByTitle('/fixture/work', { exact: true });
  if (await work.getAttribute('aria-expanded') !== 'true') await work.click();
  await expect(work).toHaveAttribute('aria-expanded', 'true');
  const cancel = dialog(page).getByRole('button', { name: '取消', exact: true });
  const adding = dialog(page).getByRole('button', { name: '正在添加…', exact: true });
  const toastBox = page.locator('.desktop-toast');

  // 取消 while the add runs: the dialog closes at once; the add finishes, its pf init failing, and says so.
  await rail(page).getByRole('button', { name: '添加工作空间', exact: true }).click();
  await nameField(page).fill('新项目');
  let held = await holdNext(page, 'POST', '/api/workspaces');
  await addButton(page).click();
  await held.seen;
  await expect(adding).toBeDisabled();
  await expect(cancel).toBeEnabled();
  await cancel.click();
  await expect(dialog(page)).toHaveCount(0);
  held.release();
  await expect(toastBox).toHaveText('已添加工作空间 新项目，部分初始化失败，可在「设置 › 工作空间」重新初始化');
  const added = rail(page).getByTitle('/fixture/新项目', { exact: true });
  await expect(added).toBeVisible();
  // Listed, but the group open before stays open: the closed dialog moves nothing.
  await expect(added).toHaveAttribute('aria-expanded', 'false');
  await expect(work).toHaveAttribute('aria-expanded', 'true');

  // × while the add runs: the host's refusal comes as a toast, nothing is listed.
  await rail(page).getByRole('button', { name: '添加工作空间', exact: true }).click();
  await mode(page, '选择已有文件夹').click();
  await folders(page).getByRole('radio', { name: 'alpha', exact: true }).check();
  held = await holdNext(page, 'POST', '/api/workspaces', '已有一项工作空间操作正在进行。');
  await addButton(page).click();
  await held.seen;
  await expect(adding).toBeDisabled();
  await expect(cancel).toBeEnabled();
  await dialog(page).getByRole('button', { name: '关闭', exact: true }).click();
  await expect(dialog(page)).toHaveCount(0);
  held.release();
  await expect(toastBox).toHaveText('添加工作空间 alpha 出错：已有一项工作空间操作正在进行。');
  await expect(rail(page).getByTitle('/fixture/alpha', { exact: true })).toHaveCount(0);

  // Esc while 重试初始化 runs on the result page: the retry finishes and says how.
  await rail(page).getByRole('button', { name: '添加工作空间', exact: true }).click();
  await mode(page, '选择已有文件夹').click();
  await folders(page).getByRole('radio', { name: 'beta', exact: true }).check();
  await addButton(page).click();
  await expect(dialog(page).getByRole('status').first()).toHaveText('已添加工作空间 beta。 部分初始化失败，可重试。');
  held = await holdNext(page, 'POST', '/api/workspaces/init');
  await dialog(page).getByRole('button', { name: '重试初始化', exact: true }).click();
  await held.seen;
  await expect(dialog(page).getByRole('button', { name: '正在重试…', exact: true })).toBeDisabled();
  await page.keyboard.press('Escape');
  await expect(dialog(page)).toHaveCount(0);
  held.release();
  await expect(toastBox).toHaveText('工作空间 beta：已初始化；配置项目后会补写记忆策略。');
});

test('linking AIHub projects: AIHub.项目 choices from each writable AIHub, a hint where none is listed, and what could not be linked', async ({ page }) => {
  await openAdd(page, {
    cells: [{ profile: 'default', state: 'serving', configHash: 'sha-1' }, { profile: 'manual', state: 'degraded', configHash: 'sha-2' },
      { profile: 'broken', state: 'invalid', configHash: null }, { profile: 'locked', state: 'serving', configHash: null, unreadable: true },
      { profile: 'team', state: 'serving', configHash: 'sha-3' }],
    candidates: { default: [{ name: 'polyforge', description: '主仓库' }, { name: 'sandbox' }, { name: 'ghost' }],
      manual: { reason: 'unavailable' }, team: [{ name: 'docs' }] },
    known: ['polyforge', 'sandbox', 'docs'],
    bindingFailures: ['team'],
  });
  await nameField(page).fill('linked');
  await expect(dialog(page).getByRole('group', { name: 'AIHub · 项目' })).toHaveCount(0);
  await linkBox(page).check();
  const picker = dialog(page).getByRole('group', { name: 'AIHub · 项目' });
  // Only serving or degraded AIHubs whose config the workstation can read; names read AIHub.项目.
  await expect(picker.getByRole('checkbox')).toHaveCount(4);
  await expect(picker.locator('label')).toHaveText(['default.polyforge主仓库', 'default.sandbox', 'default.ghost', 'team.docs']);
  await expect(picker).toContainText('AIHub manual 未提供项目列表，添加后可在「设置 › 工作空间」里填写。');
  await expect(picker).not.toContainText('locked');
  await expect(picker).not.toContainText('broken');

  // A project the AIHub cannot read: nothing is made or registered, and the dialog says which.
  await picker.getByRole('checkbox', { name: 'default.ghost', exact: true }).check();
  await addButton(page).click();
  await expect(dialog(page).getByRole('alert')).toHaveText('无法通过 AIHub default 读取项目 ghost。\n未做任何更改。');
  await expect(rail(page).getByTitle('/fixture/linked', { exact: true })).toHaveCount(0);

  await picker.getByRole('checkbox', { name: 'default.ghost', exact: true }).uncheck();
  await picker.getByRole('checkbox', { name: /^default\.polyforge/ }).check();
  await picker.getByRole('checkbox', { name: 'team.docs', exact: true }).check();
  const sent = posted(page);
  await addButton(page).click();
  expect((await sent).postDataJSON()).toEqual({ name: 'linked', create: true, bindings: [
    { profile: 'default', projects: ['polyforge'] }, { profile: 'team', projects: ['docs'] }] });
  // pf refused team's mapping: the workspace is added all the same, and the result says what is left to do.
  await expect(dialog(page).getByRole('status').first()).toHaveText('已添加工作空间 linked。');
  const unlinked = dialog(page).getByRole('region', { name: '未关联的项目' });
  await expect(unlinked).toContainText('以下 AIHub 的项目未能关联，原因见各行；处理后可在「设置 › 工作空间」重新绑定：');
  await expect(unlinked.getByRole('alert')).toContainText('AIHub team 未关联。');
  await unlinked.getByText('详情').click();
  await expect(unlinked).toContainText('CORE-400: config team: [workspace."/fixture/linked"] refused by fixture');
  await expect(dialog(page).getByRole('list', { name: '初始化结果' })).toHaveText(['AIHub default已初始化，并写入默认记忆策略。']);
  await dialog(page).getByRole('button', { name: '完成', exact: true }).click();
  await expect(rail(page).getByTitle('/fixture/linked', { exact: true })).toContainText('default·polyforge');
});

test('a project with a long description keeps its name on one line, wide enough to read, the rest of both in a tooltip', async ({ page }) => {
  // owner, dev.22: a long description squeezed the name into one character a line.
  const description = '这是一个说明特别长的项目，用来确认项目名不会被说明文字挤成竖排，说明本身在一行里省略，完整内容放在悬停提示里。'.repeat(3);
  await openAdd(page, {
    cells: [{ profile: 'default', state: 'serving', configHash: 'sha-1' }],
    candidates: { default: [{ name: 'polyforge-platform', description }, { name: 'sandbox' }] },
    known: ['polyforge-platform', 'sandbox'],
  });
  await nameField(page).fill('long-description');
  await linkBox(page).check();
  const option = dialog(page).getByRole('group', { name: 'AIHub · 项目' }).locator('label').first();
  const name = option.locator('span', { hasText: 'default.polyforge-platform' });
  const shape = await name.evaluate(node => {
    const style = getComputedStyle(node);
    const line = parseFloat(style.lineHeight) || parseFloat(style.fontSize) * 1.5;
    const box = node.getBoundingClientRect();
    return { height: box.height, width: box.width, line };
  });
  expect(shape.height).toBeLessThanOrEqual(shape.line * 1.2);
  expect(shape.width).toBeGreaterThan(100);
  await expect(name).toHaveAttribute('title', 'default.polyforge-platform');
  const note = option.locator('small');
  await expect(note).toHaveAttribute('title', description);
  // The description stays on one line too, cut with an ellipsis.
  expect(await note.evaluate(node => ({ wraps: node.getBoundingClientRect().height > parseFloat(getComputedStyle(node).lineHeight) * 1.6,
    cut: node.scrollWidth > node.clientWidth }))).toEqual({ wraps: false, cut: true });
});

test('an uninitialized first-level directory opens the dialog on it; a deeper one offers no add', async ({ page }) => {
  await reset(page, { directories: ['/fixture/scratch', '/fixture/scratch/tmp', '/fixture/alpha'] }, { sessions: [
    { id: 'loose-1', name: '临时会话', cwd: '/fixture/scratch' },
    { id: 'loose-2', name: '更深的会话', cwd: '/fixture/scratch/tmp' },
  ] });
  await page.goto('/');
  await signIn(page);
  const loose = rail(page).getByRole('region', { name: '未初始化目录', exact: true });
  await expect(loose.getByRole('button', { name: '将 /fixture/scratch/tmp 添加为工作空间', exact: true })).toHaveCount(0);
  await loose.getByRole('button', { name: '将 /fixture/scratch 添加为工作空间', exact: true }).click();
  await expect(mode(page, '选择已有文件夹')).toHaveAttribute('aria-pressed', 'true');
  await expect(folders(page).getByRole('radio', { name: 'scratch', exact: true })).toBeChecked();
  await expect(nameField(page)).toHaveValue('scratch');
  const sent = posted(page);
  await addButton(page).click();
  expect((await sent).postDataJSON()).toEqual({ name: 'scratch', create: false, bindings: [] });
  await dialog(page).getByRole('button', { name: '完成', exact: true }).click();
  // Both sessions now belong to the workspace: nothing is left uninitialized.
  await expect(loose).toHaveCount(0);
});

test('on the Mac app\'s own workstation 「在访达中显示」 shows the folder and says when Finder cannot', async ({ page }) => {
  await page.addInitScript(() => {
    const state = window as unknown as { revealed: (string | null)[]; revealAnswer: boolean };
    state.revealed = [];
    state.revealAnswer = true;
    Object.assign(window, { polyforgeLocalWorkstation: {
      revealWorkspace: async (name: string | null) => { state.revealed.push(name); return state.revealAnswer; },
    } });
  });
  await openAdd(page);
  const reveal = dialog(page).getByRole('button', { name: '在访达中显示', exact: true });
  // A new folder does not exist yet: Finder opens the workspace directory itself.
  await nameField(page).fill('fresh');
  await reveal.click();
  await mode(page, '选择已有文件夹').click();
  await folders(page).getByRole('radio', { name: 'alpha', exact: true }).check();
  await reveal.click();
  await expect.poll(() => page.evaluate(() => (window as unknown as { revealed: unknown[] }).revealed)).toEqual([null, 'alpha']);
  await page.evaluate(() => { (window as unknown as { revealAnswer: boolean }).revealAnswer = false; });
  await reveal.click();
  await expect(page.getByText('访达里暂时看不到这个文件夹，请确认本机正在运行。')).toBeVisible();
});

test('the dialog in light and dark', async ({ page }, testInfo) => {
  for (const colorScheme of ['light', 'dark'] as const) {
    // Each pass signs in afresh.
    await page.context().clearCookies();
    await page.emulateMedia({ colorScheme });
    await openAdd(page, { hostRoot: '/home/owner/polyforge/workspace',
      cells: [{ profile: 'default', state: 'serving', configHash: 'sha-1' }, { profile: 'manual', state: 'degraded', configHash: 'sha-2' }],
      candidates: { default: [{ name: 'polyforge', description: '主仓库' }, { name: 'sandbox' }], manual: { reason: 'unavailable' } } });
    await expect(page.locator('html')).toHaveAttribute('data-theme', colorScheme);
    await mode(page, '选择已有文件夹').click();
    await folders(page).getByRole('radio', { name: 'alpha', exact: true }).check();
    await linkBox(page).check();
    await dialog(page).getByRole('checkbox', { name: /^default\.polyforge/ }).check();
    await expect(dialog(page).getByRole('group', { name: 'AIHub · 项目' })).toContainText('AIHub manual 未提供项目列表');
    await dialog(page).screenshot({ path: testInfo.outputPath(`workspace-add-${colorScheme}.png`) });
  }
});

// XDLG3: the dialog's reads stop when it closes. The folders and the project lists (each may wait up to 65 s for its
// AIHub) are held at the browser; Esc closes the dialog and the browser drops them.
test('closing the dialog stops its reads: the folders and each AIHub\'s project list are dropped, not left to time out', async ({ page }) => {
  await reset(page, { cells: [{ profile: 'default', state: 'serving', configHash: 'sha-1' }] });
  await page.goto('/');
  await signIn(page);
  const dropped = (path: string) => page.waitForEvent('requestfailed', request => request.method() === 'GET'
    && new URL(request.url()).pathname === path && request.failure()?.errorText === 'net::ERR_ABORTED');
  // The project list never answers.
  await page.route(url => url.pathname === '/api/workspaces/projects', () => new Promise<void>(() => {}));
  await rail(page).getByRole('button', { name: '添加工作空间', exact: true }).click();
  await nameField(page).fill('gamma');
  await linkBox(page).check();
  await expect(dialog(page).getByRole('group', { name: 'AIHub · 项目' })).toContainText('正在读取');
  const projects = dropped('/api/workspaces/projects');
  await page.keyboard.press('Escape');
  await expect(dialog(page)).toHaveCount(0);
  await projects;

  // The folders never answer: closing with × drops that read too.
  await page.unroute(url => url.pathname === '/api/workspaces/projects');
  await page.route(url => url.pathname === '/api/workspaces/folders', () => new Promise<void>(() => {}));
  const folderRead = dropped('/api/workspaces/folders');
  await rail(page).getByRole('button', { name: '添加工作空间', exact: true }).click();
  await mode(page, '选择已有文件夹').click();
  await expect(folders(page).getByRole('status')).toHaveText('正在读取文件夹…');
  await dialog(page).getByRole('button', { name: '关闭', exact: true }).click();
  await expect(dialog(page)).toHaveCount(0);
  await folderRead;
});

// S12: 设置 › 工作空间 adds one too, with the same dialog over 设置; once it closes, 设置 shows the new workspace.
test('「＋ 添加工作空间」 at the end of 设置\'s list opens the dialog over 设置, which then shows the new workspace', async ({ page }) => {
  await reset(page);
  await page.goto('/');
  await signIn(page);
  await rail(page).getByRole('button', { name: '设置', exact: true }).click();
  const settings = page.getByRole('dialog', { name: '设置', exact: true });
  await settings.getByRole('navigation', { name: '设置分类' }).getByRole('button', { name: '工作空间', exact: true }).click();
  const list = settings.getByRole('navigation', { name: '工作空间列表' });
  await list.getByRole('button', { name: '添加工作空间', exact: true }).click();
  await expect(dialog(page)).toBeVisible();
  await expect(settings).toBeVisible();
  await nameField(page).fill('gamma');
  await addButton(page).click();
  await expect(dialog(page).getByRole('status')).toContainText('已添加工作空间 gamma');
  await dialog(page).getByRole('button', { name: '完成', exact: true }).click();
  await expect(dialog(page)).toHaveCount(0);
  await expect(settings.getByRole('region', { name: '工作空间详情' }).getByRole('heading', { name: 'gamma', exact: true })).toBeVisible();
  await expect(list.getByRole('button', { name: /^gamma/ })).toHaveAttribute('aria-pressed', 'true');
});
