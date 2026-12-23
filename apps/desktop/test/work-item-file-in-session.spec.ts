// carries: packages/ui/src/workitem/WorkItemsView.tsx, packages/ui/src/kit/session-opening.*, packages/ui/src/workitem/WorkDetails.tsx, apps/desktop/src/renderer/App.tsx, apps/desktop/src/renderer/useDesktop.tsx, apps/desktop/src/renderer/pages/*, packages/ui/src/kit/work-ref.ts, packages/ui/src/kit/SafeSessionMarkdown.tsx, packages/ui/src/workitem/WorkItemParts.tsx
// 建工单's 「在会话里建」: beside the form, a new session in the workspace of this host that maps the chosen AIHub·项目,
// its message box holding the opening words; none mapped says so and opens nothing, several are offered. A reply's
// `project#N` opens that work item on the work page.
import { expect, test } from '@playwright/test';
import type { Page, Request } from '@playwright/test';

const polyforge = [{ profile: 'default', projects: ['polyforge'] }];
const one = { list: [{ path: '/fixture/work', name: 'work', bindings: polyforge }] };
const two = { list: [{ path: '/fixture/work', name: 'work', bindings: polyforge }, { path: '/fixture/site', name: 'site', bindings: polyforge }] };
const opening = '我要在项目 polyforge（AIHub default）下建一张工单。请按 ticket-talk 技能聊清楚再建票；'
  + '建好后给出票号（polyforge#编号）。\n\n想做的事：';

test.use({ viewport: { width: 1440, height: 980 } });

const created = (page: Page) => page.waitForRequest(request => new URL(request.url()).pathname === '/api/agent/new');
const cwdOf = (request: Request) => (request.postDataJSON() as { cwd: string }).cwd;

async function signIn(page: Page) {
  await page.goto('/');
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密钥').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
}

/** The work page's 建工单 dialog, its project chosen (the workspace's one). */
async function openCreate(page: Page) {
  await page.getByRole('button', { name: '工单入口' }).click();
  await expect(page.getByRole('region', { name: '工单列表', exact: true }).getByRole('button', { name: /#10/ })).toBeVisible();
  await page.getByRole('button', { name: '建工单', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '建工单' });
  await expect(dialog.getByRole('combobox', { name: 'AIHub · 项目' })).toHaveValue(JSON.stringify(['default', 'polyforge']));
  return dialog;
}

const composer = (page: Page) => page.locator('[data-selected="true"] .session-composer textarea');

test('两个按钮：表单建照旧，「在会话里建」在绑定该项目的唯一工作空间开新会话，输入框带着开场话', async ({ page, request }, testInfo) => {
  test.setTimeout(60_000);
  expect((await request.post('/__fixture/reset', { data: { workspaces: one } })).ok()).toBe(true);
  await signIn(page);
  const dialog = await openCreate(page);
  // The form's own button needs a title and a goal; 「在会话里建」 only the project.
  await expect(dialog.getByRole('button', { name: '存为草稿', exact: true })).toBeDisabled();
  await expect(dialog.getByRole('button', { name: '在会话里建', exact: true })).toBeEnabled();
  await dialog.getByRole('textbox', { name: '标题' }).fill('导出按钮');
  await expect(dialog.getByRole('button', { name: '存为草稿', exact: true })).toBeDisabled();
  await page.screenshot({ path: testInfo.outputPath('client-create-two-buttons-1440x980.png') });
  const started = created(page);
  await dialog.getByRole('button', { name: '在会话里建', exact: true }).click();
  expect(cwdOf(await started)).toBe('/fixture/work');
  await expect(dialog).toBeHidden();
  // The session opens with the opening words, what the form held so far after them, the cursor at their end.
  await expect(composer(page)).toHaveValue(`${opening}导出按钮`);
  await expect(composer(page)).toBeFocused();
  expect(await composer(page).evaluate((box: HTMLTextAreaElement) => [box.selectionStart, box.value.length])).toEqual([`${opening}导出按钮`.length,
    `${opening}导出按钮`.length]);
  await page.screenshot({ path: testInfo.outputPath('client-file-in-session-opened-1440x980.png') });
});

test('该项目绑定了多个工作空间时让用户选，选定的工作空间开会话', async ({ page, request }) => {
  test.setTimeout(60_000);
  expect((await request.post('/__fixture/reset', { data: { workspaces: two } })).ok()).toBe(true);
  await signIn(page);
  const dialog = await openCreate(page);
  await dialog.getByRole('button', { name: '在会话里建', exact: true }).click();
  const choices = dialog.getByRole('group', { name: '选择在哪个工作空间开会话' });
  await expect(choices.getByRole('button')).toHaveText(['work', 'site']);
  const started = created(page);
  await choices.getByRole('button', { name: 'site', exact: true }).click();
  expect(cwdOf(await started)).toBe('/fixture/site');
  await expect(composer(page)).toHaveValue(opening);
});

test('该项目在这台主机上一个工作空间都没绑定时提示先去绑定，不新开会话', async ({ page, request }) => {
  test.setTimeout(60_000);
  expect((await request.post('/__fixture/reset', { data: { workspaces: one } })).ok()).toBe(true);
  await signIn(page);
  const dialog = await openCreate(page);
  // The binding went after the page read the workspaces: the click reads them again.
  await page.route('**/api/workspaces', async route => {
    const response = await route.fetch();
    const index = await response.json() as { workspaces: { bindings: unknown[] }[] };
    await route.fulfill({ response, json: { ...index, workspaces: index.workspaces.map(row => ({ ...row, bindings: [] })) } });
  });
  const sessions: string[] = [];
  page.on('request', request => { if (new URL(request.url()).pathname === '/api/agent/new') sessions.push(request.url()); });
  await dialog.getByRole('button', { name: '在会话里建', exact: true }).click();
  // (This fixture cannot read the workflows either: that is the dialog's other alert.)
  await expect(dialog.getByRole('alert').filter({ hasText: '项目 polyforge' })).toHaveText('项目 polyforge 还没有绑定到这台主机的工作空间，请先在「设置 › 工作空间」里绑定，再在会话里建。');
  await expect(dialog).toBeVisible();
  expect(sessions).toEqual([]);
});

for (const width of [1440, 390]) {
  test(`草稿详情的「在会话里聊」新开会话，输入框带着票号和标题（${width} 宽）`, async ({ page, request }) => {
    test.setTimeout(60_000);
    expect((await request.post('/__fixture/reset', { data: { workspaces: one } })).ok()).toBe(true);
    await page.route('**/api/polyforge/work-items/wi_fixture10?*', route => route.fulfill({ json: { item: { id: 'wi_fixture10', slug: 'polyforge#10',
      project: 'polyforge', profile: 'default', goal: '检查 polyforge 的发布说明', status: 'draft', displayStatus: 'draft', content: '先记下。' } } }));
    await signIn(page);
    await page.setViewportSize({ width, height: 844 });
    if (width === 390) await page.getByRole('button', { name: '会话导航', exact: true }).click();
    await page.getByRole('button', { name: '工单入口' }).click();
    await page.getByRole('region', { name: '工单列表', exact: true }).getByRole('button', { name: /#10/ }).click();
    const started = created(page);
    await page.getByRole('group', { name: '还没聊清楚' }).getByRole('button', { name: '在会话里聊' }).click();
    expect(cwdOf(await started)).toBe('/fixture/work');
    await expect(composer(page)).toHaveValue('请按 ticket-talk 技能和我聊工单 polyforge#10（AIHub default）：检查 polyforge 的发布说明\n'
      + '先读正文、评论和方案审查，再和我把它聊清楚。\n\n我想说的：');
  });
}

test('会话回复里的「项目#编号」可点，在工单页打开那张票；只写「#编号」的仍是文字', async ({ page, request }) => {
  test.setTimeout(60_000);
  expect((await request.post('/__fixture/reset', { data: { workspaces: one } })).ok()).toBe(true);
  await page.route(/\/api\/sessions\/seed-pi(?:\/context)?\?/, route => route.fulfill({ json: { sessionId: 'seed-pi', context: {
    messages: [{ role: 'user', content: '建票' }, { role: 'assistant', content: '已建好 polyforge#10，另见 #11。' }], entryIds: ['u', 'a'], hasMore: false,
  } } }));
  await signIn(page);
  await page.getByRole('complementary', { name: '会话导航' }).getByRole('button', { name: 'Pi 历史' }).click();
  const reply = page.getByRole('region', { name: '会话历史' }).locator('.session-markdown');
  await expect(reply.getByRole('button', { name: '#11' })).toHaveCount(0);
  await reply.getByRole('button', { name: 'polyforge#10', exact: true }).click();
  await expect(page.getByRole('region', { name: '工单详情', exact: true }).getByRole('heading', { name: /#10 检查 polyforge 的发布说明/ })).toBeVisible();
  await expect(page.getByRole('region', { name: '工单列表', exact: true }).getByRole('button', { name: /#10/ })).toHaveAttribute('aria-pressed', 'true');
});
