// carries: packages/ui/src/messaging/SystemNotices.tsx, packages/ui/src/messaging/system-notices.css, packages/contract/src/notices.ts, packages/ui/src/kit/menu.ts, packages/ui/src/kit/ReadFailure.tsx, packages/ui/src/workitem/WorkItemsView.tsx, packages/ui/src/workitem/find/index.ts, apps/desktop/src/renderer/App.tsx, apps/desktop/src/renderer/useDesktop.tsx, apps/desktop/src/renderer/pages/ShellIcon.tsx, apps/desktop/src/renderer/app-shell.css, apps/desktop/test/twin-world.ts
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { ago, backToList, bell, lost, popover, routeNotices, row, unreceived, unsent, waiting } from './system-notices-fixture.ts';
import { openTwins, showSession, workspaces } from './twin-world.ts';

test.use({ viewport: { width: 1440, height: 900 } });

const heading = (page: Page) => page.locator('.work-detail h2').first();
const badge = (page: Page) => bell(page).locator('.shell-tool-attention-count');
const old = waiting({ id: 'answer-lost:team:wi_o1:1', at: '2026-12-20T10:00:00Z', read: true, title: 'legacy#1 你的答复没送到',
  reason: '这张票已不在等待执行，你的答复：「用方案二」。', place: { profile: 'team', project: 'legacy', wi: 'wi_o1', slug: 'legacy#1' } });

test('the bell counts what is not read, its list says each reason whole, and only a click on one reads it', async ({ page }) => {
  const host = await routeNotices(page, [waiting(), unsent('site', 'msg_1'), unreceived('site'), old]);
  await openTwins(page);
  await expect(bell(page)).toHaveAccessibleName('系统通知，3 条没读');
  await expect(badge(page)).toHaveText('3');
  const tools = page.getByRole('group', { name: '工作区工具' }).getByRole('button');
  expect(await tools.evaluateAll(buttons => buttons.slice(-2).map(button => button.getAttribute('aria-label')))).toEqual(['系统通知，3 条没读', '主题：跟随系统']);
  await expect(popover(page)).toHaveCount(0);
  await expect(page.getByRole('button', { name: '团队消息', exact: true })).not.toHaveAccessibleDescription(/未读/);

  await bell(page).click();
  const rows = popover(page).getByRole('listitem');
  await expect(rows.locator('strong')).toHaveText(['shop#12 启动失败', '「登录页改版」信没送到', '别处的来信没送进「旧部署」', 'legacy#1 你的答复没送到']);
  await expect(rows.first()).toContainText('就绪超过 30 分钟还没开始执行：两个开工名额都占着，等 shop#7、shop#11 跑完。');
  expect(await rows.locator('strong, span').evaluateAll(parts => parts.filter(part => !part.matches('.shell-visually-hidden') && part.scrollWidth > part.clientWidth + 1).length)).toBe(0);
  await expect(rows.getByText('没读', { exact: true })).toHaveCount(3);
  const [box, at] = [(await popover(page).boundingBox())!, (await bell(page).boundingBox())!];
  expect(box.width).toBe(380);
  expect(box.x + box.width).toBeLessThanOrEqual(1440 - 8);
  expect(box.y).toBeGreaterThan(at.y + at.height);
  expect(host.marked).toEqual([]);

  await row(page, 'shop#12 启动失败').click();
  await expect(heading(page)).toHaveText('#12 试一种新的推荐排序');
  await expect(popover(page)).toHaveCount(0);
  expect(host.marked).toEqual(['ready-wait:lab:wi_l12:1']);
  await expect(bell(page)).toHaveAccessibleName('系统通知，2 条没读');
});

test('the second of two AIHubs whose tickets share project, number and id opens its own', async ({ page }) => {
  await routeNotices(page, [waiting({ id: 'team', title: 'shop#12 第一张', place: { profile: 'team', project: 'shop', wi: 'wi_12', slug: 'shop#12' } }),
    waiting({ id: 'lab', title: 'shop#12 第二张', place: { profile: 'lab', project: 'shop', wi: 'wi_12', slug: 'shop#12' } })]);
  await openTwins(page, { oneId: true });
  const hub = page.locator('.work-detail dl div').filter({ hasText: /^AIHub/ }).locator('dd');
  for (const [title, profile, goal] of [['shop#12 第一张', 'team', '#12 结算页加「稍后付款」'], ['shop#12 第二张', 'lab', '#12 试一种新的推荐排序']] as const) {
    await bell(page).click();
    await row(page, title).click();
    await expect(heading(page)).toHaveText(goal);
    await expect(hub).toHaveText(profile);
    await expect(page.locator('.work-row[aria-pressed="true"]')).toHaveCount(1);
    await expect(page.locator('.work-row[aria-pressed="true"]')).toContainText(goal.replace('#12 ', ''));
  }
});

test('a binding this page has not read yet: the ticket opens on the AIHub the notice names, not the other one\'s of the same id', async ({ page }) => {
  await routeNotices(page, [waiting({ place: { profile: 'lab', project: 'shop', wi: 'wi_12', slug: 'shop#12' } })]);
  let bound = false, stale = 0;
  await page.route(/\/api\/workspaces$/, async route => {
    const response = await route.fetch(), index = await response.json();
    if (!bound) stale++;
    return route.fulfill({ json: bound ? index : { ...index, workspaces: index.workspaces.filter(({ path }: { path: string }) => path !== '/fixture/site') } });
  });
  const reads = await openTwins(page, { oneId: true });
  const before = stale;
  await page.locator('#session-navigation').getByRole('button', { name: '工单入口', exact: true }).click();
  await expect.poll(() => stale).toBeGreaterThan(before);
  await expect(page.locator('.work-row')).toHaveCount(1);
  bound = true;
  await bell(page).click();
  await row(page, 'shop#12 启动失败').click();
  await expect(heading(page)).toHaveText('#12 试一种新的推荐排序');
  await expect(page.getByRole('main', { name: '工作', exact: true }).getByRole('group', { name: '数据范围' })).toContainText('实验');
  expect(reads).toEqual(['lab wi_12']);
});

test('from a workspace without a project the ticket of another opens there, read once', async ({ page }) => {
  await routeNotices(page, [waiting()]);
  const reads = await openTwins(page, { spaces: [{ path: '/fixture/elsewhere', name: '空的', bindings: [] }, ...workspaces] });
  await showSession(page, /^空的/, '随便问问');
  await bell(page).click();
  await row(page, 'shop#12 启动失败').click();
  await expect(heading(page)).toHaveText('#12 试一种新的推荐排序');
  await expect(popover(page)).toHaveCount(0);
  await expect(page.locator('.work-detail')).toContainText('试一种新的推荐排序');
  await expect(page.locator('.work-row')).toHaveCount(2);
  expect(reads).toEqual(['lab wi_l12']);
});

test('closed while its ticket was being read, a notice opens nothing, and the one pressed next opens its own', async ({ page }) => {
  await routeNotices(page, [waiting(), waiting({ id: 'blog', title: 'blog#3 启动失败', place: { profile: 'lab', project: 'blog', wi: 'wi_l3', slug: 'blog#3' } })]);
  await openTwins(page);
  const slow = Promise.withResolvers<void>();
  let asked = 0;
  await page.route(/\/api\/workspaces$/, async route => {
    if (asked++) return route.fallback();
    const index = await (await route.fetch()).json();
    await slow.promise;
    return route.fulfill({ json: { ...index, workspaces: index.workspaces.filter(({ path }: { path: string }) => path !== '/fixture/site') } });
  });
  await bell(page).click();
  await row(page, 'shop#12 启动失败').click();
  await expect.poll(() => asked).toBe(1);
  await page.keyboard.press('Escape');
  await bell(page).click();
  await row(page, 'blog#3 启动失败').click();
  await expect(heading(page)).toHaveText('#3 文章页显示阅读时长');
  slow.resolve();
  await page.waitForTimeout(500);
  await expect(heading(page)).toHaveText('#3 文章页显示阅读时长');
});

test('a number pressed before a notice, and read after it, does not take the place of the notice\'s ticket', async ({ page }) => {
  await routeNotices(page, [waiting({ id: 'blog', title: 'blog#3 启动失败', place: { profile: 'lab', project: 'blog', wi: 'wi_l3', slug: 'blog#3' } })]);
  await openTwins(page);
  const slow = Promise.withResolvers<void>();
  let asked = 0;
  await page.route(/\/api\/polyforge\/work-items\/shop%2312\?/, async route => { asked++; await slow.promise; await route.fallback(); });
  await showSession(page, /^商城/, 'Pi 历史');
  await page.locator('.conversation-pane:visible').getByRole('button', { name: 'shop#12', exact: true }).click();
  await expect.poll(() => asked).toBe(1);
  await bell(page).click();
  await row(page, 'blog#3 启动失败').click();
  await expect(heading(page)).toHaveText('#3 文章页显示阅读时长');
  slow.resolve();
  await page.waitForTimeout(500);
  await expect(heading(page)).toHaveText('#3 文章页显示阅读时长');
});

test('the notice of the ticket already open shows what the ticket says now, and a comment being written stays', async ({ page }) => {
  await routeNotices(page, [waiting()]);
  await openTwins(page);
  await bell(page).click();
  await row(page, 'shop#12 启动失败').click();
  await expect(heading(page)).toHaveText('#12 试一种新的推荐排序');
  await page.locator('.work-detail').getByRole('textbox', { name: '写一条评论' }).fill('写到一半');
  await page.route(/\/api\/polyforge\/work-items\/wi_l12\?/, route => route.fulfill({ json: { item: { id: 'wi_l12', slug: 'shop#12', project: 'shop', profile: 'lab',
    goal: '试一种新的推荐排序', status: 'ready', displayStatus: 'ready', updatedAt: ago(0), content: '正文改过了。' } } }));
  await bell(page).click();
  await row(page, 'shop#12 启动失败').click();
  await expect(popover(page)).toHaveCount(0);
  await expect(page.locator('.work-detail')).toContainText('正文改过了。');
  await expect(page.locator('.work-detail').getByRole('textbox', { name: '写一条评论' })).toHaveValue('写到一半');
});

test('a notice the host did not mark read stays unread, and a failed read shows over the list already there', async ({ page }) => {
  const host = await routeNotices(page, [waiting({ place: undefined }), old]);
  await openTwins(page);
  await bell(page).click();
  host.fails = '主机正在重启';
  await row(page, 'shop#12 启动失败').click();
  await expect(popover(page).getByRole('heading', { name: 'shop#12 启动失败' })).toBeVisible();
  await expect(bell(page)).toHaveAccessibleName('系统通知，1 条没读');
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await backToList(page).click();
  await expect(popover(page)).toContainText('无法读取系统通知。');
  await expect(popover(page)).toContainText('主机正在重启');
  await expect(popover(page).getByRole('listitem')).toHaveCount(2);
  host.fails = undefined;
  await popover(page).getByRole('button', { name: '重试', exact: true }).click();
  await expect(popover(page)).not.toContainText('无法读取系统通知。');
  await expect(popover(page).getByRole('listitem')).toHaveCount(2);
});

test('a ticket this host cannot open says why in the popover, and 回到列表 goes back', async ({ page }) => {
  const unnamed = '这条旧通知没有记下是哪个 AIHub，打不开这张票。';
  const elsewhere = waiting({ id: 'elsewhere', title: 'web#3 启动失败', place: undefined, why: unnamed });
  const gone = waiting({ id: 'gone', title: 'shop#99 启动失败', place: { profile: 'lab', project: 'shop', wi: 'wi_l99', slug: 'shop#99' } });
  const host = await routeNotices(page, [old, elsewhere, gone]);
  await openTwins(page);
  await bell(page).click();
  await row(page, 'legacy#1 你的答复没送到').click();
  await expect(popover(page).getByRole('heading', { name: 'legacy#1 你的答复没送到' })).toBeVisible();
  await expect(popover(page)).toContainText('这张票已不在等待执行，你的答复：「用方案二」。');
  await expect(popover(page)).toContainText('工单 legacy#1 在已停用的工作空间「旧后台」里。先到「设置 › 工作空间」启用它，再打开。');
  await expect(page.getByRole('main', { name: '工作', exact: true })).toHaveCount(0);
  await backToList(page).click();
  await expect(popover(page).getByRole('listitem')).toHaveCount(3);
  await row(page, 'shop#99 启动失败').click();
  await expect(popover(page)).toContainText('已添加的工作空间中没有工单 shop#99。');
  await backToList(page).click();
  await row(page, 'web#3 启动失败').click();
  await expect(popover(page).getByRole('heading', { name: 'web#3 启动失败' })).toBeVisible();
  await expect(popover(page)).toContainText('就绪超过 30 分钟还没开始执行');
  await expect(popover(page)).toContainText(unnamed);
  expect(host.marked).toEqual(['gone', 'elsewhere']);
});

test('a letter that did not get in shows whole, with who wrote it, and opens the session it was for', async ({ page }) => {
  await routeNotices(page, [unreceived('site'), unreceived('gone', { id: 'failure:msg_gone', title: '别处的来信没送进会话' })]);
  await openTwins(page);
  await bell(page).click();
  await row(page, '别处的来信没送进会话').click();
  await expect(popover(page)).toContainText('张三的「接口联调」写给「旧部署」');
  for (const line of lost.split('\n\n')) await expect(popover(page)).toContainText(line);
  const open = popover(page).getByRole('button', { name: '打开收信的会话', exact: true });
  await expect(open).toHaveCount(0);
  await backToList(page).click();
  await row(page, '别处的来信没送进「旧部署」').click();
  await open.click();
  await expect(page.locator('.conversation-pane[data-selected="true"]')).toHaveAttribute('data-session', 'site');
  await expect(popover(page)).toHaveCount(0);
});

test('Esc, a press outside and the bell itself close it; opened again it shows the list', async ({ page }) => {
  await routeNotices(page, [unreceived('gone')]);
  await openTwins(page);
  const closes = [() => page.keyboard.press('Escape'), () => page.mouse.click(700, 600), () => bell(page).click()];
  for (const close of closes) {
    await bell(page).click();
    await row(page, '别处的来信没送进「旧部署」').click();
    await expect(backToList(page)).toBeVisible();
    await close();
    await expect(popover(page)).toHaveCount(0);
  }
  await bell(page).click();
  await expect(popover(page).getByRole('listitem')).toHaveCount(1);
});

test('without a notice it says so; a failed read says why, and 重试 reads again', async ({ page }) => {
  const host = await routeNotices(page, []);
  await openTwins(page);
  await expect(bell(page)).toHaveAccessibleName('系统通知');
  await expect(badge(page)).toHaveCount(0);
  await bell(page).click();
  await expect(popover(page).getByText('没有通知', { exact: true })).toBeVisible();
  host.fails = '信箱读不出来。';
  await page.reload();
  await bell(page).click();
  await expect(popover(page)).toContainText('无法读取系统通知。');
  await expect(popover(page)).toContainText('信箱读不出来。');
  host.fails = undefined;
  host.notices = [waiting()];
  await popover(page).getByRole('button', { name: '重试', exact: true }).click();
  await expect(popover(page).getByRole('listitem')).toHaveCount(1);
});

test('more than 99 count as 99+; 15 seconds later the ones the host took back are gone', async ({ page }) => {
  await page.clock.install();
  const host = await routeNotices(page, Array.from({ length: 100 }, (_, n) => waiting({ id: `n${n}`, title: `shop#${n} 启动失败` })));
  await openTwins(page);
  await expect(badge(page)).toHaveText('99+');
  await bell(page).click();
  host.notices = [waiting()];
  await page.clock.fastForward(15_000);
  await expect(popover(page).getByRole('listitem')).toHaveCount(1);
  await expect(badge(page)).toHaveText('1');
});
