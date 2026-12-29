// carries: packages/ui/src/files/FileExplorer.tsx, packages/ui/src/files/FileView.tsx, packages/ui/src/files/file-edit.ts, packages/ui/src/files/file-explorer.css, packages/ui/src/kit/client-state.ts, apps/desktop/src/renderer/App.tsx, apps/desktop/src/renderer/useDesktop.tsx
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { directory, file, listing, preview, routeFiles } from './file-explorer-fixture.ts';
// @ts-expect-error The existing workstation fixture is JavaScript.
import { placeId } from './fixture.mjs';
import { signIn } from './page-fixture.ts';

const osp = '/w/osp-ws', pf = '/w/polyforge', gmi = '/w/gmi-ws';
const cwd = `${pf}/capsules/823/run48`;
const gone = '这个文件所在的目录已经不在这台主机上。';
const shots = process.env.PF_ROOTS_SHOTS;
type Tree = Record<string, (string | [string])[]>;

const directories = (): Record<string, Tree> => ({
  [placeId(osp)]: { '': [['docs'], ['scratch'], ['www'], 'AGENTS.md', 'README.md'], docs: ['docs/README.md', 'docs/plan.md'] },
  [placeId(pf)]: { '': [['capsules'], ['docs'], ['www'], 'README.md'], capsules: [['capsules/822'], ['capsules/823']],
    'capsules/823': [['capsules/823/run48']], 'capsules/823/run48': [['capsules/823/run48/packages'], 'capsules/823/run48/README.md', 'capsules/823/run48/package.json'] },
  [placeId(gmi)]: { '': [['docs'], ['tools'], 'README.md'], docs: ['docs/README.md'], tools: ['tools/shared.toml'] },
  [placeId('/w/outer')]: { '': [['inner'], 'top.md'] },
  [placeId('/w/outer/inner')]: { '': ['deep.md'] },
  talk: { '': ['notes.md'] },
  'talk-2': { '': ['notes.md'] },
});
const guide = '# 发布前检查\n\n每次发布前，按顺序过一遍。\n\n- [x] 整套门禁通过\n- [x] 升级说明写好\n- [ ] 手机上看一眼\n\n## 回退\n\n发布失败时，切回上一版：\n\n```sh\npf host rollback\n```\n';

const explorer = (page: Page) => page.getByRole('complementary', { name: '文件', exact: true });
const rows = (page: Page) => explorer(page).locator('.file-explorer-row');
const row = (page: Page, path: string) => explorer(page).locator(`.file-explorer-row[title="${path}"]`);
const tab = (page: Page, name: string) => explorer(page).getByRole('tab', { name, exact: true });
const draft = (page: Page) => page.locator('.session-composer textarea');
const editor = (page: Page, name: string) => explorer(page).getByRole('textbox', { name: `编辑 ${name}`, exact: true });
const button = (page: Page, name: string) => explorer(page).getByRole('button', { name, exact: true });
const filesTool = (page: Page) => page.getByRole('group', { name: '工作区工具' }).getByRole('button', { name: '文件', exact: true });

async function openSession(page: Page, name: string, group?: string) {
  const rail = page.getByRole('complementary', { name: '会话导航' });
  const menu = page.getByRole('button', { name: '会话导航', exact: true });
  if (await menu.isVisible()) await menu.click();
  const workspace = rail.getByRole('button', { name: new RegExp(`^${group} 未配置项目`) });
  if (group && await workspace.getAttribute('aria-expanded') !== 'true') await workspace.click();
  await rail.getByRole('button', { name: new RegExp(`^${name}`) }).click();
}

const sessions = [{ id: 'one', name: '写发布说明', cwd: osp }, { id: 'two', name: '改文件浏览器', cwd }, { id: 'talk', name: '随便聊聊', cwd: '/fixture' }];
const spaces = [[osp, 'osp-ws'], [gmi, 'gmi-ws'], [pf, 'polyforge']];

async function start(page: Page, { clientState = {}, workspaces = spaces, rows = sessions } = {}) {
  const trees = directories();
  const requests = await routeFiles(page, async ({ id, endpoint, path }) => {
    const tree = trees[id];
    if (!tree || path === null) return;
    if (endpoint === 'files') return tree[path] && listing(path, tree[path].map(item => Array.isArray(item) ? directory(item[0]) : file(item)));
    if (endpoint === 'file-preview') {
      const { json } = preview(path, path === 'docs/README.md' ? guide : `${path}\n`);
      return { json: { ...json, version: 'a'.repeat(64), writable: true } };
    }
  });
  expect((await page.request.post('/__fixture/reset', { data: { clientState,
    workspaces: { list: workspaces.map(([path, name]) => ({ path, name, bindings: [] })) },
    sessions: rows, empty: true } })).ok()).toBe(true);
  await signIn(page);
  return { requests, trees };
}

async function catchSaves(page: Page) {
  const saved: string[] = [];
  await page.route(/\/api\/sessions\/[^/?]+\/file-text\?/, route => {
    const url = new URL(route.request().url());
    saved.push(`${url.pathname.split('/')[3]} ${url.searchParams.get('path')} ${route.request().postData()}`);
    return route.fulfill({ json: { path: url.searchParams.get('path'), version: 'b'.repeat(64) } });
  });
  return saved;
}

async function shot(page: Page, name: string) {
  if (!shots) return;
  await page.mouse.move(200, 850);
  await page.screenshot({ path: `${shots}/${name}.png`, animations: 'disabled' });
}

test.use({ viewport: { width: 1440, height: 900 } });

test('without a session every workspace is listed, and read only once unfolded', async ({ page }) => {
  const { requests } = await start(page);
  await filesTool(page).click();
  await expect(rows(page)).toHaveText(['osp-ws', 'gmi-ws', 'polyforge']);
  expect(requests).toEqual([]);
  await row(page, gmi).click();
  await row(page, `${gmi}/README.md`).click();
  await expect(explorer(page).locator('.file-view-path')).toHaveText('gmi-ws/README.md');
  await expect(explorer(page).locator('.file-view-path')).toHaveAttribute('title', `${gmi}/README.md`);
  await expect(button(page, '下载')).toBeVisible();
  await expect(button(page, '插入草稿')).toHaveCount(0);
  expect([...new Set(requests.map(request => request.id))]).toEqual([placeId(gmi)]);
});

test('the session\'s workspace comes first, unfolded down to its directory; the open files stay over a switch and twins are told apart', async ({ page }) => {
  await start(page, { clientState: { rightSidebarWidth: 660, fileTreeWidth: 230 } });
  await openSession(page, '写发布说明', 'osp-ws');
  await filesTool(page).click();
  await expect(rows(page).first()).toHaveText('osp-ws');
  await expect(row(page, osp)).toHaveAttribute('aria-expanded', 'true');
  await expect(row(page, osp)).toHaveAttribute('aria-description', '当前会话的目录');
  await expect(row(page, gmi)).toHaveAttribute('aria-expanded', 'false');
  await expect(row(page, pf)).toHaveAttribute('aria-expanded', 'false');
  await row(page, `${osp}/docs`).click();
  await row(page, `${osp}/docs/README.md`).click();
  await button(page, '插入草稿').click();
  await expect(draft(page)).toHaveValue('@docs/README.md ');
  await row(page, gmi).click();
  await row(page, `${gmi}/docs`).click();
  await row(page, `${gmi}/docs/README.md`).click();
  await expect(tab(page, 'README.md · osp-ws')).toBeVisible();
  await expect(tab(page, 'README.md · gmi-ws')).toHaveAttribute('aria-selected', 'true');
  await button(page, '插入草稿').click();
  await expect(draft(page)).toHaveValue(`@docs/README.md @${gmi}/docs/README.md `);
  await tab(page, 'README.md · osp-ws').click();
  await shot(page, 'desktop');

  await openSession(page, '改文件浏览器', 'polyforge');
  await expect(rows(page).first()).toHaveText('polyforge');
  await expect(row(page, cwd)).toHaveAttribute('aria-expanded', 'true');
  await expect(row(page, cwd)).toHaveAttribute('aria-description', '当前会话的目录');
  await expect(row(page, osp)).toHaveAttribute('aria-expanded', 'false');
  await expect(row(page, gmi)).toHaveAttribute('aria-expanded', 'true');
  await expect(explorer(page).getByRole('tab')).toHaveCount(2);
  await shot(page, 'desktop-capsule');
  await row(page, `${pf}/capsules`).click();
  await expect(row(page, cwd)).toHaveCount(0);

  await openSession(page, '随便聊聊');
  await expect(rows(page).first()).toHaveText('会话目录');
  await expect(row(page, '/fixture/notes.md')).toBeVisible();
  await expect(explorer(page).getByRole('tab')).toHaveCount(2);
  await shot(page, 'desktop-talk');

  await openSession(page, '改文件浏览器', 'polyforge');
  await expect(row(page, cwd)).toHaveAttribute('aria-expanded', 'true');
});

test('an unsaved edit stays in its tab over a session switch, saves to its own workspace, and outlives the workspace', async ({ page, baseURL }) => {
  await start(page);
  const saved = await catchSaves(page);
  const shared = `${gmi}/tools/shared.toml`;
  await openSession(page, '写发布说明', 'osp-ws');
  await filesTool(page).click();
  await row(page, gmi).click();
  await row(page, `${gmi}/tools`).click();
  await row(page, shared).click();
  await editor(page, 'shared.toml').fill('b\n');
  await openSession(page, '改文件浏览器', 'polyforge');
  await expect(page.locator('.desktop-toast')).toHaveCount(0);
  await expect(editor(page, 'shared.toml')).toHaveValue('b\n');
  await button(page, '保存').click();
  await expect.poll(() => saved).toEqual([`${placeId(gmi)} tools/shared.toml b\n`]);
  await row(page, `${gmi}/README.md`).click();
  await expect(tab(page, 'README.md')).toHaveAttribute('aria-selected', 'true');

  await expect.poll(async () => {
    const { state } = await (await page.request.get('/api/client-state')).json();
    return [state.fileTrees, state.fileTabs];
  }).toEqual([[gmi, `${gmi}/tools`], { paths: [shared, `${gmi}/README.md`], active: `${gmi}/README.md` }]);
  await page.reload();
  await expect(row(page, `${gmi}/README.md`)).toHaveAttribute('aria-current', 'true');
  await tab(page, 'shared.toml').click();
  await expect(row(page, shared)).toHaveAttribute('aria-current', 'true');

  await editor(page, 'shared.toml').fill('c\n');
  expect((await page.request.post('/api/workspaces/deregister', { headers: { origin: new URL(baseURL!).origin }, data: { path: gmi } })).ok()).toBe(true);
  await button(page, '刷新文件').click();
  await expect(row(page, gmi)).toHaveCount(0);
  const panel = explorer(page).locator('.file-explorer-panel');
  await expect(panel.getByRole('alert')).toHaveText(gone);
  await expect(editor(page, 'shared.toml')).toHaveValue('c\n');
  await expect(button(page, '下载')).toHaveCount(0);
  await button(page, '保存').click();
  await expect(panel.getByRole('alert')).toHaveText([gone, gone]);
  await expect(editor(page, 'shared.toml')).toHaveValue('c\n');
  expect(saved).toHaveLength(1);
  await tab(page, 'README.md').click();
  await expect(panel.getByRole('alert')).toHaveText(gone);
  await expect(panel.locator('.file-view-body')).toHaveText(gone);
  await expect(editor(page, 'README.md')).toHaveCount(0);
});

test('a workspace inside another is listed twice, but its files are one, belong to it, and its root cannot be renamed or deleted', async ({ page }) => {
  const { trees } = await start(page, { workspaces: [['/w/outer', 'outer'], ['/w/outer/inner', 'inner']], rows: [] });
  const made: string[] = [];
  await page.route(/\/api\/sessions\/[^/?]+\/file-entry/, route => {
    const { name } = route.request().postDataJSON() as { name: string };
    made.push(new URL(route.request().url()).pathname.split('/')[3]);
    trees[placeId('/w/outer/inner')][''].push(name);
    return route.fulfill({ status: 201, json: { path: name, kind: 'file' } });
  });
  await filesTool(page).click();
  await expect(rows(page)).toHaveText(['outer', 'inner']);
  const [outer, inner] = [0, 1].map(index => explorer(page).locator('.file-explorer-tree > ul > li').nth(index).locator('.file-explorer-row'));
  await row(page, '/w/outer').click();
  await expect(outer).toHaveText(['outer', 'inner', 'top.md']);
  await outer.nth(1).click();
  await expect(outer).toHaveText(['outer', 'inner', 'deep.md', 'top.md']);
  await expect(inner).toHaveText(['inner', 'deep.md']);
  await outer.nth(2).click();
  await expect(explorer(page).locator('.file-view-path')).toHaveText('inner/deep.md');
  await expect(explorer(page).getByRole('tab', { name: 'deep.md' })).toHaveCount(1);
  for (const root of [inner.first(), outer.nth(1)]) {
    await root.click({ button: 'right' });
    await expect(page.getByRole('menuitem')).toHaveText(['新建文件', '新建文件夹', '复制路径', '在终端打开']);
    await page.keyboard.press('Escape');
  }
  await outer.nth(1).click({ button: 'right' });
  await page.getByRole('menuitem', { name: '新建文件', exact: true }).click();
  const name = explorer(page).getByRole('textbox', { name: '新文件的名称' });
  await expect(name).toHaveCount(1);
  await name.fill('new.md');
  await name.press('Enter');
  await expect(inner.filter({ hasText: 'new.md' })).toBeFocused();
  expect(made).toEqual([placeId('/w/outer/inner')]);
});

test('an edit in a deleted chat\'s directory saves through another chat in the same directory', async ({ page }) => {
  await start(page, { rows: [sessions[2], { id: 'talk-2', name: '接着聊', cwd: '/fixture' }] });
  const saved = await catchSaves(page);
  await openSession(page, '随便聊聊');
  await filesTool(page).click();
  await row(page, '/fixture/notes.md').click();
  await expect(explorer(page).locator('.file-view-path')).toHaveText('会话目录/notes.md');
  await button(page, '源码').click();
  await editor(page, 'notes.md').fill('改过\n');
  expect((await page.request.post('/api/sessions/talk/delete', { data: {} })).ok()).toBe(true);
  await expect(page.getByRole('complementary', { name: '会话导航' }).getByRole('button', { name: /^随便聊聊/ })).toHaveCount(0, { timeout: 20_000 });
  await openSession(page, '接着聊');
  await expect(editor(page, 'notes.md')).toHaveValue('改过\n');
  await button(page, '保存').click();
  await expect.poll(() => saved).toEqual(['talk-2 notes.md 改过\n']);
});

test('only the current session\'s own directory is called 「会话目录」; another chat\'s file shows its whole path', async ({ page }) => {
  const { trees } = await start(page, { rows: [...sessions, { id: 'old', name: '旧的对话', cwd: '/fixture/old' }] });
  trees.talk[''] = [['old'], 'n.txt'];
  trees.old = { '': ['n.txt'] };
  const shown = explorer(page).locator('.file-view-path');
  await openSession(page, '随便聊聊');
  await filesTool(page).click();
  await row(page, '/fixture/n.txt').click();
  await expect(shown).toHaveText('会话目录/n.txt');
  await row(page, '/fixture/old').click();
  await row(page, '/fixture/old/n.txt').click();
  await expect(shown).toHaveText('/fixture/old/n.txt');
  await tab(page, 'n.txt · fixture').click();
  await openSession(page, '写发布说明', 'osp-ws');
  await expect(shown).toHaveText('/fixture/n.txt');
});

test('the place of the tree says why the workspaces cannot be listed, and that there are none', async ({ page }) => {
  await page.route('**/api/workspaces', route => route.fulfill({ status: 503, json: { error: '读不到工作空间的登记。' } }));
  await start(page, { workspaces: [], rows: [] });
  await filesTool(page).click();
  const tree = explorer(page).getByRole('navigation', { name: '项目文件树' });
  await expect(tree).toContainText('读不到工作空间的登记。');
  await page.unroute('**/api/workspaces');
  await button(page, '刷新文件').click();
  await expect(tree).toHaveText('这台主机还没有工作空间。');
});

test.describe('phone', () => {
  test.use({ viewport: { width: 411, height: 860 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
  test('a phone lists the same workspaces, names the open file\'s one, and scrolls to the session\'s directory', async ({ page, context }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    const { trees } = await start(page);
    await openSession(page, '写发布说明', 'osp-ws');
    await filesTool(page).click();
    await expect(explorer(page).getByRole('heading', { name: '文件', level: 2, exact: true })).toBeVisible();
    await expect(row(page, `${osp}/docs`)).toBeVisible();
    await expect(row(page, gmi)).toHaveAttribute('aria-expanded', 'false');
    await row(page, `${osp}/docs`).click();
    await expect(row(page, `${osp}/docs/plan.md`)).toBeVisible();
    await shot(page, 'phone');
    await row(page, `${osp}/docs/README.md`).click();
    await expect(explorer(page).getByText('osp-ws/docs/README.md', { exact: true })).toBeVisible();
    await shot(page, 'phone-file');
    await button(page, '返回文件列表').click();
    await openSession(page, '改文件浏览器', 'polyforge');
    await expect(row(page, cwd)).toHaveAttribute('aria-expanded', 'true');
    await expect(row(page, cwd)).toBeInViewport();
    await shot(page, 'phone-capsule');
    await openSession(page, '写发布说明', 'osp-ws');
    trees[placeId(pf)].capsules.unshift(...Array.from({ length: 40 }, (_, index): [string] => [`capsules/${700 + index}`]));
    await openSession(page, '改文件浏览器', 'polyforge');
    await expect(row(page, `${pf}/capsules/700`)).toHaveCount(1);
    await expect(row(page, cwd)).toBeInViewport();
    await expect(row(page, `${pf}/capsules/700`)).not.toBeInViewport();
    await row(page, `${cwd}/package.json`).click();
    await explorer(page).locator('summary[aria-label="更多操作"]').click();
    await explorer(page).getByRole('menuitem', { name: '复制路径', exact: true }).click();
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(`${cwd}/package.json`);
  });
});
