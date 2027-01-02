// carries: packages/ui/src/host/feedback/*, packages/ui/src/kit/ui/ErrorDetail.tsx, packages/ui/src/session/SessionView.tsx, packages/ui/src/session/useSessionPane.tsx, packages/ui/src/session/useThreadScroll.ts, packages/ui/src/session/live/*, packages/ui/src/session/composer-state.ts, packages/ui/src/session/reading-position.ts, packages/ui/src/session/session-panel-props.ts, packages/ui/src/session/Composer.tsx, packages/ui/src/session/SessionList.tsx, apps/desktop/src/renderer/App.tsx, apps/desktop/src/renderer/useDesktop.tsx, apps/desktop/src/renderer/pages/*, packages/host/src/feedback/service.ts
import { expect, test } from '@playwright/test';
import type { Browser, Page, Route } from '@playwright/test';
import { json, signIn, tlsFixture } from './page-fixture.ts';
import { pickSettings, settingsTab } from './settings-nav.ts';
import { feedbackPages } from '../../station/src/faces/host.ts';
import { signedIn } from '../../station/test/faces/accounts-page.ts';
import type { FeedbackOps } from '@polyforge/host/host';
import { pfHttpError } from '../../station/src/http.ts';
import { PfRefusal } from '@polyforge/contract/host';
import { stubScope } from '../../station/test/data-routes.ts';

type Previewed = { wi: string; step: string; include: string[]; errorCode: string };
const issueNew = 'https://github.com/silgrid/polyforge/issues/new';
const world = {
  previews: [] as Previewed[],
  sent: [] as unknown[],
  rest: '',
  issueRefusal: undefined as PfRefusal | undefined,
};

const ops: FeedbackOps = {
  async preview(_at, input) {
    world.previews.push({ wi: input.wi, step: input.step, include: input.include, errorCode: input.errorCode });
    const items = [{ id: 'system', label: 'System', content: 'os: linux 6.8 x64\ncontainer engine: docker', bytes: 40, keep: true }];
    if (input.wi) items.push({ id: 'work-item', label: `Work item ${input.wi}`, content: `work item: ${input.wi}\n  step build: failed_gate`, bytes: 40, keep: true });
    if (input.include.includes('code')) items.push({ id: 'code', label: 'Code changes', content: 'diff --git a/x b/x', bytes: 18, keep: true });
    return { kind: 'bug', summary: '', expected: '', versions: { pf: 'v0.3.0-rc.3', station: 'v0.3.0-rc.3' }, items,
      ...(input.errorCode && { error_code: input.errorCode }) };
  },
  async issue(draft) {
    if (world.issueRefusal) throw pfHttpError(world.issueRefusal, '无法生成 GitHub 链接。', { extra: { detail: world.issueRefusal.detail } });
    world.sent.push(draft);
    return { title: draft.summary, url: `${issueNew}?title=${encodeURIComponent(draft.summary)}&body=${encodeURIComponent('body')}`, rest: world.rest };
  },
};

const { scope } = stubScope([{ workspace: '/fixture/work', profile: 'default', project: 'Polyforge' }]);
const route = signedIn(feedbackPages('/fixture', scope, ops));
const host = tlsFixture(async (request, response, { url, origin, verify }) => {
  if (url.pathname === '/api/settings/harness-instructions') return json(response, { error: 'DAEMON-410 the station engine is not running' }, 503);
  if (!url.pathname.startsWith('/api/feedback/')) return false;
  verify();
  if (!await route(request, response, url, { token: 'fixture', verify, origin: new URL(origin) })) json(response, { error: 'Not found.' }, 404);
});

const footButton = (page: Page) => page.locator('.shell-rail-footer').getByRole('button', { name: '反馈问题', exact: true });
const myIssues = 'https://github.com/silgrid/polyforge/issues?q=is%3Aissue+author%3A%40me';

const settings = (page: Page) => page.getByRole('dialog', { name: '设置', exact: true });
const feedback = (page: Page) => page.getByRole('dialog', { name: '反馈问题', exact: true });
const item = (page: Page, label: string) => feedback(page).locator('.feedback-item').filter({ hasText: label });
const sessionFeedback = (page: Page) => page.locator('.session-meta').getByRole('button', { name: '反馈', exact: true });
const sessionPopover = (page: Page) => page.locator('.session-popover:popover-open');
const sessionDialog = (page: Page) => feedback(page);

const reportPrompt = `请只根据这次对话里已有的内容，总结遇到的 Polyforge 本身的问题。Polyforge 是我正在用的这个工具：它的网页、手机和 Mac 应用、主机、会话界面、工作流、工单、pf 命令和自带技能。我会把你的回答填进反馈表，公开发布。

- 第一行用一句话写清是什么问题，不超过 40 个字。从第二行起写当时在做什么、看到了什么、报错原文。有几个问题就分开写，全文不超过 800 字。
- 照实写，只写对话里真的发生过的。不猜原因，不凑数。我自己项目的代码、测试和依赖的问题不算。
- 不写密钥、令牌、主机地址、姓名和邮箱，不写我项目的名字、代码和内容。
- 直接回这段文字，不要开场白。不要调用任何工具或技能，不要查代码，也不要替我提交反馈。
- 没有这样的问题，就只回这一句：没有发现 Polyforge 的问题`;

async function openSession(page: Page, archived = false) {
  await signIn(page, { origin: host.origin, ready: false });
  if (archived) await page.getByRole('button', { name: /^已归档/ }).click();
  await page.getByRole('button', { name: /Pi 历史/ }).first().click();
  await expect(page.getByText('Pi 历史回答')).toBeVisible();
}

async function freshSession(page: Page, reset: Record<string, unknown> = {}) {
  await page.context().clearCookies();
  expect((await page.request.post(`${host.origin}/__fixture/reset`, { data: reset })).ok()).toBe(true);
  await openSession(page, Array.isArray(reset.archived) && reset.archived.includes('seed-pi'));
}

async function askSummary(page: Page) {
  await sessionFeedback(page).click();
  const popover = sessionPopover(page);
  await expect(popover).toBeVisible();
  await popover.getByRole('button', { name: '总结', exact: true }).click();
  await expect(sessionPopover(page)).toHaveCount(0);
  const dialog = sessionDialog(page);
  await expect(dialog).toBeVisible();
  return dialog;
}

async function promptsSent(page: Page) {
  const trace = await (await page.request.get(`${host.origin}/__fixture/trace`)).json() as { type?: string }[];
  return trace.filter(entry => entry.type === 'prompt');
}

type RawMessage = { role: string; content: string | { type?: string; text?: string }[] };
const rawText = (message: RawMessage) => typeof message.content === 'string' ? message.content
  : message.content.filter(block => block.type === 'text').map(block => block.text ?? '').join('');

async function sessionMessages(page: Page) {
  const body = await page.evaluate(async () => (await fetch('/api/sessions/seed-pi/context')).json()) as {
    context: { messages: RawMessage[] } };
  return body.context.messages;
}

test.use({ viewport: { width: 1280, height: 860 }, ignoreHTTPSErrors: true });
test.beforeEach(async ({ page }) => {
  Object.assign(world, { previews: [], sent: [], rest: '', issueRefusal: undefined });
  await page.context().route('https://github.com/**', route => route.fulfill({ contentType: 'text/html', body: '<title>GitHub</title>' }));
  expect((await page.request.post(`${host.origin}/__fixture/reset`, { data: {} })).ok()).toBe(true);
});

async function submitToGitHub(page: Page) {
  const popup = page.waitForEvent('popup');
  await feedback(page).getByRole('button', { name: '到 GitHub 提交', exact: true }).click();
  const opened = await popup;
  expect(opened.url().startsWith(`${issueNew}?`)).toBe(true);
  await opened.close();
}

test('反馈问题 at the rail\'s foot: every item shows and can be unticked or removed; code is left out until ticked; the kept ones open on GitHub', async ({ page }) => {
  test.setTimeout(60_000);
  await page.goto(host.origin);
  await expect(footButton(page)).toBeDisabled();
  await signIn(page, host);
  await footButton(page).click();

  const dialog = feedback(page);
  await expect(dialog).toContainText('将公开发布到 GitHub');
  await expect(dialog.getByRole('link', { name: '我的反馈', exact: true })).toHaveAttribute('href', myIssues);
  await expect(dialog.getByLabel('发生了什么')).toHaveValue('');
  await expect(dialog.locator('input[type="file"]')).toHaveCount(0);
  await expect(dialog.locator('.feedback-item')).toHaveCount(2);
  await expect(item(page, '版本')).toContainText('pf: v0.3.0-rc.3');
  await expect(item(page, '系统与容器引擎')).toContainText('container engine: docker');
  await expect(dialog.getByRole('checkbox', { name: '附上聊天内容' })).toHaveCount(0);
  await expect(dialog.getByRole('checkbox', { name: '附上代码改动' })).not.toBeChecked();
  expect(world.previews.at(-1)?.include).toEqual([]);

  await dialog.getByRole('checkbox', { name: '附上代码改动' }).check();
  await expect(item(page, '代码改动')).toBeVisible();
  expect(world.previews.at(-1)?.include).toEqual(['code']);
  await item(page, '版本').getByRole('checkbox').uncheck();
  await dialog.getByRole('button', { name: '删除 系统与容器引擎', exact: true }).click();
  await expect(item(page, '系统与容器引擎')).toHaveCount(0);

  await dialog.getByRole('button', { name: '到 GitHub 提交', exact: true }).click();
  await expect(dialog.getByRole('alert')).toHaveText('请写一句发生了什么。');
  expect(world.sent).toEqual([]);
  await dialog.getByLabel('发生了什么').fill('构建步骤一直失败');
  await dialog.getByLabel('期望是什么（可选）').fill('能通过');
  await submitToGitHub(page);
  await expect(dialog.getByRole('status')).toHaveText('已打开 GitHub 的新建 issue 页面。请在那里检查内容后提交，提交后将公开发布到 GitHub。');
  await expect(dialog.getByRole('link', { name: '没有打开？点这里到 GitHub 提交', exact: true })).toHaveAttribute('href', new RegExp(`^${issueNew}\\?`));
  expect(world.sent).toEqual([{ kind: 'bug', summary: '构建步骤一直失败', expected: '能通过', versions: {},
    items: [{ id: 'code', label: 'Code changes', content: 'diff --git a/x b/x', bytes: 18 }] }]);
  await dialog.getByRole('button', { name: '完成', exact: true }).click();
  await expect(dialog).toHaveCount(0);
});

test('a body too long for the link: the rest goes to the clipboard and the dialog says to paste it', async ({ page }) => {
  test.setTimeout(60_000);
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin: host.origin });
  world.rest = 'the rest of the report\n';
  await signIn(page, host);
  await footButton(page).click();
  const dialog = feedback(page);
  await expect(item(page, '系统与容器引擎')).toBeVisible();
  await dialog.getByLabel('发生了什么').fill('很长的报告');
  await submitToGitHub(page);
  await expect(dialog).toContainText('其余内容已复制到剪贴板，请粘贴到 issue 正文末尾。');
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('the rest of the report\n');
});

test('a secret-shaped item is refused with its place named; an error card offers 「反馈这个问题」 with its words and code', async ({ page }) => {
  test.setTimeout(60_000);
  await signIn(page, host);
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await pickSettings(page, 'Harness', 'Pi');
  await settingsTab(page, 'AGENTS.md').click();
  const card = settings(page).locator('.desktop-error').filter({ hasText: '无法读取 AGENTS.md。' });
  await expect(card).toBeVisible();
  await card.getByText('详情', { exact: true }).click();
  await card.getByRole('button', { name: '反馈这个问题', exact: true }).click();
  const dialog = feedback(page);
  await expect(dialog.locator('.feedback-item').first()).toBeVisible();
  expect(world.previews.at(-1)?.errorCode).toBe('DAEMON-410');
  await expect(item(page, '报错信息')).toContainText('DAEMON-410 the station engine is not running');

  world.issueRefusal = new PfRefusal('feedback issue', { code: 'CORE-422',
    detail: 'items.error holds something shaped like a secret (github-token): remove or edit that item and try again', declined: true });
  await dialog.getByLabel('发生了什么').fill('读不到');
  await dialog.getByRole('button', { name: '到 GitHub 提交', exact: true }).click();
  await expect(dialog.getByRole('alert')).toContainText('有一项内容像是密钥或令牌，没有生成链接：items.error');
  world.issueRefusal = undefined;
  await dialog.getByRole('button', { name: '删除 报错信息', exact: true }).click();
  await submitToGitHub(page);
  await expect(dialog.getByRole('status')).toContainText('已打开 GitHub');
  expect((world.sent[0] as { items: { id: string }[] }).items.map(entry => entry.id)).toEqual(['system']);
});

test('the session page\'s 「反馈」 asks first, and sends nothing until 总结 is pressed', async ({ page }) => {
  test.setTimeout(60_000);
  await openSession(page);
  const button = sessionFeedback(page);
  await button.click();
  let popover = sessionPopover(page);
  await expect(popover).toContainText('让会话总结 Polyforge 问题？');
  await expect(popover.getByRole('button')).toHaveText(['总结', '自己写']);
  await expect(sessionDialog(page)).toHaveCount(0);
  await page.mouse.click(5, 5);
  await expect(sessionPopover(page)).toHaveCount(0);
  await button.click();
  popover = sessionPopover(page);
  await expect(popover).toBeVisible();
  for (let press = 0; press < 4 && await sessionPopover(page).count() > 0; press++) await page.keyboard.press('Tab');
  await expect(sessionPopover(page)).toHaveCount(0);
  await button.click();
  popover = sessionPopover(page);
  await expect(popover).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(sessionPopover(page)).toHaveCount(0);
  expect(await promptsSent(page)).toEqual([]);
  await button.click();
  await sessionPopover(page).getByRole('button', { name: '自己写', exact: true }).click();
  const dialog = sessionDialog(page);
  await expect(dialog).toBeVisible();
  await expect(dialog.getByLabel('发生了什么')).toHaveValue('');
  await expect(dialog.getByText('正在总结…', { exact: true })).toHaveCount(0);
  expect(await promptsSent(page)).toEqual([]);
});

test('总结 sends the fixed question beside the draft and fills the dialog with the turn\'s last reply', async ({ page }) => {
  test.setTimeout(60_000);
  await page.route(/\/api\/sessions\/seed-pi\/uploads\?/, route => {
    const name = new URL(route.request().url()).searchParams.get('name') ?? 'note.txt';
    return route.fulfill({ json: { path: `.polyforge-attachments/00000000-0000-4000-8000-000000000031-${name}` } });
  });
  await openSession(page);
  const composer = page.getByRole('textbox', { name: '消息', exact: true });
  await composer.fill('没写完的草稿');
  await page.locator('.session-attachments input[type=file]').setInputFiles({ name: 'note.txt', mimeType: 'text/plain', buffer: Buffer.from('附件原文') });
  const pending = page.getByRole('list', { name: '待发送附件' });
  await expect(pending).toContainText('note.txt');

  const dialog = await askSummary(page);
  await expect(dialog.getByText('正在总结…', { exact: true })).toBeVisible();
  await expect(dialog.getByRole('checkbox', { name: '附上聊天内容' })).toHaveCount(0);
  await expect(composer).toHaveValue('没写完的草稿');
  await expect(pending).toContainText('note.txt');
  await expect.poll(async () => {
    const messages = await sessionMessages(page);
    const sent = messages.findLast(message => message.role === 'user');
    return sent ? rawText(sent) : '';
  }).toBe(reportPrompt);
  expect((await page.request.post(`${host.origin}/__fixture/emit`, { data: { id: 'seed-pi', event: { type: 'message_end',
    message: { role: 'assistant', content: [{ type: 'text', text: '先回一句' }] } } } })).ok()).toBe(true);
  expect((await page.request.post(`${host.origin}/__fixture/release`, { data: { id: 'seed-pi',
    reply: { role: 'assistant', content: [{ type: 'text', text: '总结正文' }] } } })).ok()).toBe(true);
  await expect(dialog.getByText('正在总结…', { exact: true })).toHaveCount(0);
  await expect(dialog.getByLabel('发生了什么')).toHaveValue('总结正文');
  await expect(composer).toHaveValue('没写完的草稿');
  await expect(pending).toContainText('note.txt');
  await submitToGitHub(page);
  await expect(dialog.getByRole('status')).toContainText('已打开 GitHub');
  expect((world.sent.at(-1) as { summary: string }).summary).toBe('总结正文');
});

test('a summary overwrites no words, and none found leaves the box empty', async ({ page }) => {
  test.setTimeout(90_000);
  await openSession(page);
  let dialog = await askSummary(page);
  await expect(dialog.getByText('正在总结…', { exact: true })).toBeVisible();
  await dialog.getByLabel('发生了什么').fill('我先写的问题');
  await expect(page.locator('.session-state')).toHaveText('运行中');
  expect((await page.request.post(`${host.origin}/__fixture/release`, { data: { id: 'seed-pi',
    reply: { role: 'assistant', content: [{ type: 'text', text: '自动总结' }] } } })).ok()).toBe(true);
  await expect(dialog.getByText('正在总结…', { exact: true })).toHaveCount(0);
  await expect(dialog.getByLabel('发生了什么')).toHaveValue('我先写的问题');
  await expect(page.locator('.session-state')).toHaveText('空闲');
  await dialog.getByRole('button', { name: '取消', exact: true }).click();
  await expect(sessionDialog(page)).toHaveCount(0);
  for (const wording of ['没有发现 Polyforge 的问题。', '没有发现Polyforge的问题']) {
    dialog = await askSummary(page);
    await expect(dialog.getByText('正在总结…', { exact: true })).toBeVisible();
    await expect(page.locator('.session-state')).toHaveText('运行中');
    expect((await page.request.post(`${host.origin}/__fixture/release`, { data: { id: 'seed-pi',
      reply: { role: 'assistant', content: [{ type: 'text', text: wording }] } } })).ok()).toBe(true);
    await expect(dialog.getByText('没有找到问题，可以自己写', { exact: true })).toBeVisible();
    await expect(dialog.getByLabel('发生了什么')).toHaveValue('');
    await expect(dialog.getByText('正在总结…', { exact: true })).toHaveCount(0);
    await expect(page.locator('.session-state')).toHaveText('空闲');
    await dialog.getByRole('button', { name: '取消', exact: true }).click();
    await expect(sessionDialog(page)).toHaveCount(0);
  }
});

test('a summary that does not come leaves the box to the user', async ({ page }) => {
  test.setTimeout(120_000);
  const failed = async (dialog: ReturnType<typeof sessionDialog>) => {
    await expect(dialog.getByText('没有总结出来，可以自己写', { exact: true })).toBeVisible();
    await expect(dialog.getByLabel('发生了什么')).toHaveValue('');
    await expect(dialog.getByText('正在总结…', { exact: true })).toHaveCount(0);
  };
  const close = async (dialog: ReturnType<typeof sessionDialog>) => {
    await dialog.getByRole('button', { name: '取消', exact: true }).click();
    await expect(sessionDialog(page)).toHaveCount(0);
  };
  const running = async () => {
    await expect(page.locator('.session-state')).toHaveText('运行中');
  };
  const emit = (event: unknown) => page.request.post(`${host.origin}/__fixture/emit`, { data: { id: 'seed-pi', event } });
  const reply = (text: string) => ({ role: 'assistant', content: [{ type: 'text', text }] });

  await freshSession(page, { reject: true });
  let dialog = await askSummary(page);
  await failed(dialog);
  await dialog.getByLabel('发生了什么').fill('自己写的问题');
  await submitToGitHub(page);
  await expect(dialog.getByRole('status')).toContainText('已打开 GitHub');
  expect((world.sent.at(-1) as { summary: string }).summary).toBe('自己写的问题');

  await freshSession(page);
  dialog = await askSummary(page);
  await running();
  expect((await emit({ type: 'message_end', message: reply('答到一半') })).ok()).toBe(true);
  expect((await page.request.post(`${host.origin}/api/agent/seed-pi`, { data: { type: 'abort' } })).ok()).toBe(true);
  await failed(dialog);
  await close(dialog);

  await freshSession(page);
  dialog = await askSummary(page);
  await running();
  expect((await emit({ type: 'message_end', message: reply('先回一句') })).ok()).toBe(true);
  expect((await emit({ type: 'prompt_error', errorMessage: '模型挂了' })).ok()).toBe(true);
  expect((await page.request.post(`${host.origin}/__fixture/release`, { data: { id: 'seed-pi', reply: reply('仍不算数') } })).ok()).toBe(true);
  await failed(dialog);
  await close(dialog);

  await freshSession(page);
  dialog = await askSummary(page);
  await running();
  expect((await page.request.post(`${host.origin}/__fixture/release`, { data: { id: 'seed-pi',
    reply: { role: 'assistant', content: [{ type: 'thinking', thinking: '只有想法' }] } } })).ok()).toBe(true);
  await failed(dialog);
  await close(dialog);

  await freshSession(page);
  dialog = await askSummary(page);
  await running();
  expect((await emit({ type: 'message_end', message: reply('答到一半') })).ok()).toBe(true);
  expect((await page.request.post(`${host.origin}/__fixture/drop`, { data: { id: 'seed-pi' } })).ok()).toBe(true);
  await failed(dialog);
  await close(dialog);
});

test('总结 says why it cannot be pressed; 自己写 still can, on a phone too', async ({ page, context }) => {
  test.setTimeout(120_000);
  await freshSession(page);
  await page.getByRole('textbox', { name: '消息', exact: true }).fill('先做点事');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await expect(page.locator('.session-state')).toHaveText('运行中');
  await sessionFeedback(page).click();
  let popover = sessionPopover(page);
  await expect(popover.getByText('这一轮还在运行：等它结束或先停止，再总结。', { exact: true })).toBeVisible();
  await expect(popover.getByRole('button', { name: '总结', exact: true })).toBeDisabled();
  await expect(popover.getByRole('button', { name: '自己写', exact: true })).toBeEnabled();
  await popover.getByRole('button', { name: '自己写', exact: true }).click();
  await expect(sessionDialog(page)).toBeVisible();
  await sessionDialog(page).getByRole('button', { name: '取消', exact: true }).click();

  await freshSession(page, { archived: ['seed-pi'] });
  await sessionFeedback(page).click();
  popover = sessionPopover(page);
  await expect(popover.getByText('此会话不能发消息', { exact: true })).toBeVisible();
  await expect(popover.getByRole('button', { name: '总结', exact: true })).toBeDisabled();
  await expect(popover.getByRole('button', { name: '自己写', exact: true })).toBeEnabled();
  await page.setViewportSize({ width: 360, height: 800 });
  await expect(popover).toBeVisible();
  const box = (await popover.boundingBox())!;
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(360);
  for (const name of ['总结', '自己写']) {
    const height = (await popover.getByRole('button', { name, exact: true }).boundingBox())!.height;
    expect(height).toBeGreaterThanOrEqual(44);
  }
  await popover.getByRole('button', { name: '自己写', exact: true }).click();
  await expect(sessionDialog(page)).toBeVisible();
  await sessionDialog(page).getByRole('button', { name: '取消', exact: true }).click();
  await page.setViewportSize({ width: 1280, height: 860 });

  await freshSession(page);
  await context.setOffline(true);
  await footButton(page).click();
  const offlineDialog = feedback(page);
  await expect(offlineDialog).toBeVisible();
  await offlineDialog.getByRole('button', { name: '取消', exact: true }).click();
  await sessionFeedback(page).click();
  popover = sessionPopover(page);
  await expect(popover.getByText('连接断了，连上后再试。', { exact: true })).toBeVisible();
  await expect(popover.getByRole('button', { name: '总结', exact: true })).toBeDisabled();
  await expect(popover.getByRole('button', { name: '自己写', exact: true })).toBeEnabled();
  await popover.getByRole('button', { name: '自己写', exact: true }).click();
  await expect(sessionDialog(page)).toBeVisible();
  await context.setOffline(false);
});

async function phonePage(browser: Browser) {
  const context = await browser.newContext({ viewport: { width: 360, height: 800 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true,
    ignoreHTTPSErrors: true, userAgent: 'Mozilla/5.0 (Linux; Android 15; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Mobile Safari/537.36' });
  return { context, page: await context.newPage() };
}

test('a phone has 反馈问题 at its drawer\'s foot and the same dialog, within 360 px', async ({ browser }) => {
  test.setTimeout(60_000);
  const { context, page } = await phonePage(browser);
  try {
    await signIn(page, host);
    await page.getByRole('button', { name: '会话导航', exact: true }).click();
    await footButton(page).click();
    const dialog = feedback(page);
    await expect(item(page, '系统与容器引擎')).toBeVisible();
    const fit = await dialog.evaluate(element => ({ right: element.getBoundingClientRect().right, scroll: element.scrollWidth - element.clientWidth }));
    expect(fit.right).toBeLessThanOrEqual(360);
    expect(fit.scroll).toBe(0);
    await expect(dialog).toContainText('将公开发布到 GitHub');
    await expect(dialog.getByRole('link', { name: '我的反馈', exact: true })).toHaveAttribute('href', myIssues);
    await dialog.getByLabel('发生了什么').fill('手机上发');
    await context.route('https://github.com/**', route => route.fulfill({ contentType: 'text/html', body: '<title>GitHub</title>' }));
    await submitToGitHub(page);
    await expect(dialog.getByRole('status')).toContainText('已打开 GitHub');
  } finally {
    await context.close();
  }
});

test('总结 clicked when an outage starts behind the page fails cleanly without queuing or resending on reconnect', async ({ page }) => {
  test.setTimeout(60_000);
  await openSession(page);
  await sessionFeedback(page).click();
  const popover = sessionPopover(page);
  const summarize = popover.getByRole('button', { name: '总结', exact: true });
  await expect(summarize).toBeEnabled();
  try {
    expect((await page.request.post(`${host.origin}/__fixture/outage`, { data: { offline: true } })).ok()).toBe(true);
    await summarize.click();
    const dialog = sessionDialog(page);
    await expect(dialog.getByText('没有总结出来，可以自己写', { exact: true })).toBeVisible();
    await dialog.getByRole('button', { name: '取消', exact: true }).click();
    await expect(dialog).toHaveCount(0);
    await expect(page.getByRole('region', { name: '待发送', exact: true })).toHaveCount(0);
    expect(await page.evaluate(() => localStorage.getItem('polyforge.sendQueue.v2'))).toBeNull();
  } finally {
    expect((await page.request.post(`${host.origin}/__fixture/outage`, { data: { offline: false } })).ok()).toBe(true);
  }
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await expect(page.locator('.connection-bar')).toHaveCount(0, { timeout: 10_000 });
  await page.waitForTimeout(300);
  expect(await promptsSent(page)).toEqual([]);
});

test('总结 abandoned by a fresh watch stream clears the queue immediately and does not requeue when the old request fails', async ({ page }) => {
  test.setTimeout(60_000);
  await openSession(page);
  await sessionFeedback(page).click();
  const popover = sessionPopover(page);
  const summarize = popover.getByRole('button', { name: '总结', exact: true });
  await expect(summarize).toBeEnabled();
  let watches = 0;
  page.on('request', req => {
    if (req.method() === 'POST' && /\/api\/stream\/[\w-]+\/watch$/.test(req.url()) && req.postDataJSON()?.session === 'seed-pi') {
      watches += 1;
    }
  });
  let held: Route | undefined;
  let promptRequests = 0;
  await page.route(/\/api\/agent\/seed-pi$/, route => {
    if (route.request().method() === 'POST' && route.request().postDataJSON()?.type === 'prompt') {
      promptRequests += 1;
      if (!held) {
        held = route;
        return;
      }
    }
    return route.fallback();
  });
  await summarize.click();
  const dialog = sessionDialog(page);
  await expect(dialog).toBeVisible();
  await expect.poll(() => held).toBeDefined();
  expect(watches).toBe(1);
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await expect.poll(() => watches).toBeGreaterThanOrEqual(2);
  await expect(dialog.getByText('没有总结出来，可以自己写', { exact: true })).toBeVisible();
  expect(await page.evaluate(() => localStorage.getItem('polyforge.sendQueue.v2'))).toBeNull();
  await expect(page.getByRole('region', { name: '待发送', exact: true })).toHaveCount(0);
  await held!.abort('connectionreset');
  await dialog.getByRole('button', { name: '取消', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await expect(page.locator('.connection-bar')).toHaveCount(0, { timeout: 10_000 });
  await page.waitForTimeout(300);
  expect(await page.evaluate(() => localStorage.getItem('polyforge.sendQueue.v2'))).toBeNull();
  await expect(page.getByRole('region', { name: '待发送', exact: true })).toHaveCount(0);
  expect(promptRequests).toBe(1);
  expect(await promptsSent(page)).toEqual([]);
});
