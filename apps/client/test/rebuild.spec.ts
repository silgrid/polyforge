// carries: apps/client/src/renderer/rebuild/*, apps/client/src/renderer/App.tsx
// The 「重建环境」 page in a browser against a scripted /api/host/rebuild (workstation/service/env-rebuild.ts): opened from a
// workspace's 「⋯ → 重建环境」 and, behind 添加工作空间's result, when the new workspace was bound to projects; the list
// grouped in the run's order with each entry's state, the old host's version and a setup's commands verbatim; only what
// would run can be ticked, an unticked entry is sent as `skip` with the plan the page showed; a run is read every second
// and ends with what did not work (failed entries, the health check's rows that need handling) and the log; a plan that
// changed meanwhile says so and lists again; a workspace that declares nothing says so. Desktop and phone width.
import { expect, test } from '@playwright/test';
import type { Page, Route } from '@playwright/test';
import { rebuildList } from './fixtures/rebuild-view.ts';

const rail = (page: Page) => page.getByRole('complementary', { name: '会话导航' });
const panel = (page: Page) => page.getByRole('main', { name: '重建环境' });
const group = (page: Page, name: string) => panel(page).getByRole('region', { name, exact: true });
const item = (page: Page, label: string) => panel(page).locator('.rebuild-item').filter({ has: page.getByRole('checkbox', { name: label, exact: true }) });

async function start(page: Page, list = [{ path: '/fixture/work', name: 'work', bindings: [] as unknown[] }]) {
  expect((await page.request.post('/__fixture/reset', { data: { workspaces: { hostRoot: '/srv/polyforge/workspace', list } } })).ok()).toBe(true);
  await page.goto('/');
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密码').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
}

async function openPanel(page: Page, workspace = 'work') {
  const menu = `${workspace} 工作空间菜单`;
  await rail(page).locator('.shell-directory-head').filter({ has: page.locator(`summary[aria-label="${menu}"]`) }).hover();
  await rail(page).locator(`summary[aria-label="${menu}"]`).click();
  await rail(page).getByRole('menu', { name: menu }).getByRole('menuitem', { name: '重建环境', exact: true }).click();
  await expect(panel(page).getByRole('heading', { name: '重建环境', level: 1 })).toBeVisible();
}

/** The route as a script: GETs answer `answers` in turn (the last one stays), POSTs are kept and answered by `post`. */
async function script(page: Page, answers: object[], post: (body: Record<string, unknown>) => { status?: number; json: object }) {
  const gets: string[] = [];
  const posts: Record<string, unknown>[] = [];
  await page.route('**/api/host/rebuild**', async (route: Route) => {
    const request = route.request();
    if (request.method() === 'POST') {
      const body = request.postDataJSON() as Record<string, unknown>;
      posts.push(body);
      const { status = 200, json } = post(body);
      return route.fulfill({ status, json });
    }
    gets.push(new URL(request.url()).search);
    return route.fulfill({ json: answers.length > 1 ? answers.shift()! : answers[0] });
  });
  return { gets, posts };
}

const job = (state: string, results: object[], extra: object = {}) => ({ id: 'j1', workspace: '/fixture/work', state,
  startedAt: '2026-12-06T09:00:00.000Z', elapsedMs: 1500, results, log: ['$ apt-get install zstd', 'E: Unable to locate package zstd'], cloned: [], ...extra });

test('「⋯ → 重建环境」 lists what the repositories declare; the ticked entries run with the plan shown, and the end lists what did not work', async ({ page }) => {
  await start(page);
  const list = rebuildList('/fixture/work');
  const results = [{ id: 'clone:docs', label: '克隆 docs', group: 'clone', state: 'done' },
    { id: 'package:zstd', label: 'zstd', group: 'packages', state: 'skipped', message: '没有勾选。' },
    { id: 'skill:team-skill', label: 'skill team-skill', group: 'skills', state: 'failed', message: '复制 skills/team-skill 失败：EACCES' }];
  const health = { id: 'h', state: 'done', startedAt: '2026-12-06T09:00:02.000Z', elapsedMs: 10, doctor: { ok: false, checks: [
    { name: 'host prerequisites', status: 'fail', detail: 'unmet: gcc', cell: 'default' }, { name: 'pf build', status: 'pass', detail: '0.3.0' }] } };
  // The list until 执行; then the run going, until the test lets it end.
  const answers: object[] = [list];
  const going = { ...list, job: job('running', results.map(row => ({ ...row, state: 'running' }))) };
  const { gets, posts } = await script(page, answers, () => {
    answers.splice(0, answers.length, going);
    return { json: going };
  });
  await openPanel(page);
  expect(gets[0]).toBe(`?workspace=${encodeURIComponent('/fixture/work')}`);
  // The groups in the run's order, each entry with its state.
  await expect(panel(page).getByRole('region')).toHaveCount(8);
  await expect(panel(page).locator('.rebuild-card > h2')).toHaveText(['项目仓库', '系统软件包', '准备命令', '容器镜像', 'Harness', 'Skill',
    '要手工完成的', '要自己登录或搬运的凭据']);
  await expect(item(page, 'jq').locator('.rebuild-state')).toHaveText('已有，跳过');
  await expect(item(page, 'jq').getByRole('checkbox')).toBeDisabled();
  await expect(item(page, 'zstd')).toContainText('旧主机：1.5.5');
  await expect(item(page, 'old-host:1').getByRole('checkbox')).toBeDisabled();
  await expect(item(page, 'old-host:1')).toContainText('需从旧主机搬');
  await expect(item(page, 'Compose 插件').locator('.rebuild-command')).toHaveText(
    '# 检查\ndocker compose version\n# 执行\ncurl -fL https://example.test/compose -o ~/.docker/cli-plugins/docker-compose');
  await expect(group(page, '要自己登录或搬运的凭据')).toContainText('github-ssh克隆和推送');
  await expect(panel(page)).toContainText('旧主机快照：导入包 abcdef01（2026-12-06 08:00）');
  expect(await panel(page).textContent()).not.toMatch(/工作站|客户端|宿主机|Cell/);
  // Five entries would run; unticking zstd leaves four, and zstd goes as `skip` with the plan the page showed.
  const runButton = panel(page).getByRole('button', { name: /^执行/ });
  await expect(runButton).toHaveText('执行（5 项）');
  await item(page, 'zstd').getByRole('checkbox').uncheck();
  await expect(runButton).toHaveText('执行（4 项）');
  await runButton.click();
  expect(posts).toEqual([{ action: 'run', workspace: '/fixture/work', plan: list.plan, skip: ['package:zstd'] }]);
  await expect(panel(page).getByRole('button', { name: '取消', exact: true })).toBeVisible();
  await expect(item(page, 'skill team-skill').locator('.rebuild-result')).toHaveText('进行中');
  answers.splice(0, answers.length, { ...list, job: job('failed', results, { health, cloned: ['docs'] }) });
  // Read again every second until it ends: the entries that failed, the health rows to handle, the clones' note, the log.
  const outcome = panel(page).getByRole('region', { name: '结果' });
  await expect(outcome.getByRole('heading')).toHaveText('有没成功的项', { timeout: 10_000 });
  await expect(outcome).toContainText('skill team-skill：复制 skills/team-skill 失败：EACCES');
  await expect(outcome.getByRole('list', { name: '健康检查需要处理的行' }).getByRole('listitem')).toHaveCount(1);
  await expect(outcome).toContainText('新克隆了 docs');
  await expect(item(page, 'skill team-skill').locator('.rebuild-result')).toHaveText('失败');
  await panel(page).getByText('日志', { exact: true }).click();
  await expect(panel(page).locator('.rebuild-log pre')).toContainText('E: Unable to locate package zstd');
});

test('a list that changed since it was shown is not run: the page says so and lists again; cancel stops a run', async ({ page }) => {
  await start(page);
  const list = rebuildList('/fixture/work');
  const changed = { ...list, plan: 'b'.repeat(64), items: list.items.slice(0, 3) };
  let refuse = true;
  const { posts } = await script(page, [list, changed, { ...changed, job: job('running', []) }, { ...changed, job: job('cancelled', []) }], body => {
    if (body.action === 'cancel') return { json: { job: job('cancelled', []) } };
    if (refuse) {
      refuse = false;
      return { status: 409, json: { error: '清单在你查看之后变了，请看一遍新的清单再执行。', code: 'plan-changed' } };
    }
    return { json: { ...changed, job: job('running', []) } };
  });
  await openPanel(page);
  await panel(page).getByRole('button', { name: /^执行/ }).click();
  await expect(panel(page).getByRole('alert')).toHaveText('清单在你查看之后变了，请看一遍新的清单再执行。');
  await expect(panel(page).locator('.rebuild-item')).toHaveCount(4);
  await panel(page).getByRole('button', { name: /^执行/ }).click();
  expect(posts.at(-1)).toEqual({ action: 'run', workspace: '/fixture/work', plan: changed.plan, skip: [] });
  await panel(page).getByRole('button', { name: '取消', exact: true }).click();
  await expect(panel(page).getByRole('region', { name: '结果' }).getByRole('heading')).toHaveText('重建已取消');
  expect(posts.at(-1)).toEqual({ action: 'cancel' });
});

test('a workspace whose repositories declare nothing says so, with nothing to run', async ({ page }) => {
  await start(page);
  await script(page, [{ workspace: '/fixture/work', plan: 'c'.repeat(64), repos: [], items: [], credentials: [] }], () => ({ json: {} }));
  await openPanel(page);
  await expect(panel(page).getByRole('status')).toHaveText('这个工作空间的仓库都没有声明环境（.polyforge/environment.json），没有要重建的。');
  await expect(panel(page).getByRole('button', { name: /^执行/ })).toBeDisabled();
});

test('添加工作空间 with projects bound: 重建环境 opens on the new workspace behind the dialog\'s own result', async ({ page }) => {
  expect((await page.request.post('/__fixture/reset', { data: { workspaces: { hostRoot: '/srv/polyforge/workspace', list: [],
    cells: [{ profile: 'default', state: 'serving', configHash: 'sha-1' }], candidates: { default: [{ name: 'polyforge' }] }, known: ['polyforge'] } } })).ok()).toBe(true);
  const { gets } = await script(page, [{ workspace: '/fixture/linked', plan: 'd'.repeat(64), repos: [], items: [
    { id: 'clone:polyforge', group: 'clone', label: '克隆 polyforge', state: 'missing', repos: ['polyforge'], command: 'git clone x .repo/polyforge' }],
  credentials: [] }], () => ({ json: {} }));
  await page.goto('/');
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密码').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
  await rail(page).getByRole('button', { name: '添加工作空间', exact: true }).click();
  const add = page.getByRole('dialog', { name: '添加工作空间' });
  await add.getByRole('textbox', { name: '名称', exact: true }).fill('linked');
  await add.getByRole('checkbox', { name: /^关联 AIHub · 项目/ }).check();
  await add.getByRole('checkbox', { name: /^default\.polyforge/ }).check();
  await add.getByRole('button', { name: '添加', exact: true }).click();
  await expect(add.getByRole('status').first()).toHaveText('已添加工作空间 linked。');
  await add.getByRole('button', { name: '完成', exact: true }).click();
  await expect(item(page, '克隆 polyforge')).toBeVisible();
  expect(gets[0]).toBe(`?workspace=${encodeURIComponent('/fixture/linked')}`);
});

test.describe('phone width', () => {
  test.use({ viewport: { width: 390, height: 844 } });
  test('the list fits the screen', async ({ page }) => {
    await start(page);
    await script(page, [rebuildList('/fixture/work')], () => ({ json: {} }));
    await page.getByRole('button', { name: '会话导航', exact: true }).click();
    await openPanel(page);
    await expect(item(page, 'Compose 插件')).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  });
});
