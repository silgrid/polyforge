// carries: packages/ui/src/host/feedback/*, packages/ui/src/kit/ui/ErrorDetail.tsx, packages/ui/src/session/SessionView.tsx, packages/ui/src/session/useSessionPane.tsx, packages/ui/src/session/Composer.tsx, packages/ui/src/session/SessionList.tsx, apps/desktop/src/renderer/App.tsx, apps/desktop/src/renderer/useDesktop.tsx, apps/desktop/src/renderer/pages/*, packages/host/src/feedback.ts
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, readFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Server } from 'node:https';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import type { Browser, Page } from '@playwright/test';
import { pickSettings, settingsTab } from './settings-nav.ts';
import { feedbackPages } from '../../station/src/faces/host.ts';
import { signedIn } from '../../station/test/faces/host-pages.ts';
import type { FeedbackOps } from '@polyforge/host/station';
import { HttpError, pfHttpError } from '../../station/src/http.ts';
import { PfRefusal } from '@polyforge/contract/host';
import { stubScope } from '../../station/test/data-routes.ts';
// @ts-expect-error The existing workstation fixture is JavaScript.
import { createFixture, fixtureAssets } from './fixture.mjs';

// 反馈 against the real route (packages/host/src/feedback.ts) over a scripted pf feedback: the dialog shows every item
// the draft carries, each untickable and removable, chat and code unticked, and says the issue is public; what goes into
// the GitHub link is what the user kept, and 「到 GitHub 提交」 opens it (github.com answered by the spec, nothing leaves).
// A rest too long for the link goes to the clipboard. 「我的反馈」 in the dialog links to the user's GitHub issues. The
// entries: 反馈问题 at the rail's foot, an error card's 「反馈这个问题」, the session page's 「反馈」 (which asks first and
// can have the session summarize its Polyforge problem into the dialog), a ticket page's 反馈, and a phone.
let server: Server;
let origin: string;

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

function json(response: ServerResponse, body: unknown, status = 200) {
  response.writeHead(status, { 'content-type': 'application/json' });
  response.end(JSON.stringify(body));
}

async function signIn(page: Page) {
  await page.goto(origin);
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密钥').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
}

const footButton = (page: Page) => page.locator('.shell-rail-footer').getByRole('button', { name: '反馈问题', exact: true });
const myIssues = 'https://github.com/silgrid/polyforge/issues?q=is%3Aissue+author%3A%40me';

const settings = (page: Page) => page.getByRole('dialog', { name: '设置', exact: true });
const feedback = (page: Page) => page.getByRole('dialog', { name: '反馈问题', exact: true });
const item = (page: Page, label: string) => feedback(page).locator('.feedback-item').filter({ hasText: label });
const sessionFeedback = (page: Page) => page.locator('.session-meta').getByRole('button', { name: '反馈', exact: true });
const sessionPopover = (page: Page) => page.locator('.session-popover:popover-open');
const sessionDialog = (page: Page) => feedback(page);

/** The fixed question 「总结」 sends into the session; it is the report's prompt, word for word. */
const reportPrompt = `请只根据这次对话里已有的内容，总结遇到的 Polyforge 本身的问题。Polyforge 是我正在用的这个工具：它的网页、手机和 Mac 应用、主机、会话界面、工作流、工单、pf 命令和自带技能。我会把你的回答填进反馈表，公开发布。

- 第一行用一句话写清是什么问题，不超过 40 个字。从第二行起写当时在做什么、看到了什么、报错原文。有几个问题就分开写，全文不超过 800 字。
- 照实写，只写对话里真的发生过的。不猜原因，不凑数。我自己项目的代码、测试和依赖的问题不算。
- 不写密钥、令牌、主机地址、姓名和邮箱，不写我项目的名字、代码和内容。
- 直接回这段文字，不要开场白。不要调用任何工具或技能，不要查代码，也不要替我提交反馈。
- 没有这样的问题，就只回这一句：没有发现 Polyforge 的问题`;

async function openSession(page: Page, archived = false) {
  await signIn(page);
  if (archived) await page.getByRole('button', { name: /^已归档/ }).click();
  await page.getByRole('button', { name: /Pi 历史/ }).first().click();
  await expect(page.getByText('Pi 历史回答')).toBeVisible();
}

async function freshSession(page: Page, reset: Record<string, unknown> = {}) {
  await page.context().clearCookies();
  expect((await page.request.post(`${origin}/__fixture/reset`, { data: reset })).ok()).toBe(true);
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

/** The prompts the fixture workstation received. */
async function promptsSent(page: Page) {
  const trace = await (await page.request.get(`${origin}/__fixture/trace`)).json() as { type?: string }[];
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
test.beforeAll(async ({}, info) => {
  const work = join(info.project.outputDir, `feedback-fixture-${info.workerIndex}`);
  mkdirSync(work, { recursive: true });
  const key = join(work, 'key.pem');
  const cert = join(work, 'cert.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert,
    '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1', '-days', '1'], { stdio: 'ignore' });
  server = createFixture({ assets: fixtureAssets(), tls: { key: readFileSync(key), cert: readFileSync(cert) } });
  const fallback = server.listeners('request')[0] as (request: IncomingMessage, response: ServerResponse) => void;
  server.removeListener('request', fallback);
  server.on('request', async (request, response) => {
    const url = new URL(request.url ?? '/', origin);
    // A settings read that fails, for an error card to report.
    if (url.pathname === '/api/settings/harness-instructions') return json(response, { error: 'DAEMON-410 the station engine is not running' }, 503);
    if (!url.pathname.startsWith('/api/feedback/')) return fallback.call(server, request, response);
    const verify = () => {
      if (!/(?:^|; )pi_web_session=fixture\.token(?:;|$)/.test(request.headers.cookie ?? '')) throw new HttpError(401, 'Fixture login required.');
    };
    try {
      verify();
      if (!await route(request, response, url, { token: 'fixture', verify, origin: new URL(origin) })) json(response, { error: 'Not found.' }, 404);
    } catch (error) {
      json(response, { error: error instanceof Error ? error.message : 'Fixture failed.', ...(error instanceof HttpError ? error.extra : {}) },
        error instanceof HttpError ? error.status : 500);
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing test server port');
  origin = `https://127.0.0.1:${address.port}`;
});

test.afterAll(async () => {
  if (!server) return;
  const closed = once(server, 'close');
  server.close();
  server.closeAllConnections();
  await closed;
});

test.beforeEach(async ({ page }) => {
  Object.assign(world, { previews: [], sent: [], rest: '', issueRefusal: undefined });
  await page.context().route('https://github.com/**', route => route.fulfill({ contentType: 'text/html', body: '<title>GitHub</title>' }));
  expect((await page.request.post(`${origin}/__fixture/reset`, { data: {} })).ok()).toBe(true);
});

/** Presses 「到 GitHub 提交」 and answers the GitHub page it opened. */
async function submitToGitHub(page: Page) {
  const popup = page.waitForEvent('popup');
  await feedback(page).getByRole('button', { name: '到 GitHub 提交', exact: true }).click();
  const opened = await popup;
  expect(opened.url().startsWith(`${issueNew}?`)).toBe(true);
  await opened.close();
}

test('反馈问题 at the rail\'s foot: every item shows and can be unticked or removed; code is left out until ticked; the kept ones open on GitHub', async ({ page }) => {
  test.setTimeout(60_000);
  // Without a host there is nothing to gather from.
  await page.goto(origin);
  await expect(footButton(page)).toBeDisabled();
  await signIn(page);
  await footButton(page).click();

  const dialog = feedback(page);
  await expect(dialog).toContainText('将公开发布到 GitHub');
  await expect(dialog.getByRole('link', { name: '我的反馈', exact: true })).toHaveAttribute('href', myIssues);
  await expect(dialog.getByLabel('发生了什么')).toHaveValue('');
  await expect(dialog.locator('input[type="file"]')).toHaveCount(0);
  await expect(dialog.locator('.feedback-item')).toHaveCount(2);
  await expect(item(page, '版本')).toContainText('pf: v0.3.0-rc.3');
  await expect(item(page, '系统与容器引擎')).toContainText('container engine: docker');
  // The rail's foot knows no session or work item: there is no conversation to offer; the code changes are unticked.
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
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin });
  world.rest = 'the rest of the report\n';
  await signIn(page);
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
  await signIn(page);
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
  // the dialog stays as it was: the item can be removed and the link made again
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
  // A press elsewhere closes it.
  await page.mouse.click(5, 5);
  await expect(sessionPopover(page)).toHaveCount(0);
  // Tabbing out of it closes it too.
  await button.click();
  popover = sessionPopover(page);
  await expect(popover).toBeVisible();
  for (let press = 0; press < 4 && await sessionPopover(page).count() > 0; press++) await page.keyboard.press('Tab');
  await expect(sessionPopover(page)).toHaveCount(0);
  // Esc closes it as well.
  await button.click();
  popover = sessionPopover(page);
  await expect(popover).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(sessionPopover(page)).toHaveCount(0);
  expect(await promptsSent(page)).toEqual([]);
  // 「自己写」 opens the empty dialog and still sends nothing.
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
  // The prompt sent is exactly the fixed text, with no draft or attachment.
  await expect.poll(async () => {
    const messages = await sessionMessages(page);
    const sent = messages.findLast(message => message.role === 'user');
    return sent ? rawText(sent) : '';
  }).toBe(reportPrompt);
  // An earlier reply of the turn is replaced by its last one.
  expect((await page.request.post(`${origin}/__fixture/emit`, { data: { id: 'seed-pi', event: { type: 'message_end',
    message: { role: 'assistant', content: [{ type: 'text', text: '先回一句' }] } } } })).ok()).toBe(true);
  expect((await page.request.post(`${origin}/__fixture/release`, { data: { id: 'seed-pi',
    reply: { role: 'assistant', content: [{ type: 'text', text: '总结正文' }] } } })).ok()).toBe(true);
  await expect(dialog.getByText('正在总结…', { exact: true })).toHaveCount(0);
  await expect(dialog.getByLabel('发生了什么')).toHaveValue('总结正文');
  await expect(composer).toHaveValue('没写完的草稿');
  await expect(pending).toContainText('note.txt');
  // Submitting reports the words that were filled in.
  await submitToGitHub(page);
  await expect(dialog.getByRole('status')).toContainText('已打开 GitHub');
  expect((world.sent.at(-1) as { summary: string }).summary).toBe('总结正文');
});

test('a summary overwrites no words, and none found leaves the box empty', async ({ page }) => {
  test.setTimeout(90_000);
  await openSession(page);
  // Words typed while waiting stay; the wait line goes once the answer comes.
  let dialog = await askSummary(page);
  await expect(dialog.getByText('正在总结…', { exact: true })).toBeVisible();
  await dialog.getByLabel('发生了什么').fill('我先写的问题');
  await expect(page.locator('.session-state')).toHaveText('运行中');
  expect((await page.request.post(`${origin}/__fixture/release`, { data: { id: 'seed-pi',
    reply: { role: 'assistant', content: [{ type: 'text', text: '自动总结' }] } } })).ok()).toBe(true);
  await expect(dialog.getByText('正在总结…', { exact: true })).toHaveCount(0);
  await expect(dialog.getByLabel('发生了什么')).toHaveValue('我先写的问题');
  await expect(page.locator('.session-state')).toHaveText('空闲');
  await dialog.getByRole('button', { name: '取消', exact: true }).click();
  await expect(sessionDialog(page)).toHaveCount(0);
  // 「没有发现 Polyforge 的问题」 with a full stop or without spaces means there is nothing to fill.
  for (const wording of ['没有发现 Polyforge 的问题。', '没有发现Polyforge的问题']) {
    dialog = await askSummary(page);
    await expect(dialog.getByText('正在总结…', { exact: true })).toBeVisible();
    await expect(page.locator('.session-state')).toHaveText('运行中');
    expect((await page.request.post(`${origin}/__fixture/release`, { data: { id: 'seed-pi',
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
  const emit = (event: unknown) => page.request.post(`${origin}/__fixture/emit`, { data: { id: 'seed-pi', event } });
  const reply = (text: string) => ({ role: 'assistant', content: [{ type: 'text', text }] });

  // 1. The host refuses the prompt; the failed box can still be written in and submitted.
  await freshSession(page, { reject: true });
  let dialog = await askSummary(page);
  await failed(dialog);
  await dialog.getByLabel('发生了什么').fill('自己写的问题');
  await submitToGitHub(page);
  await expect(dialog.getByRole('status')).toContainText('已打开 GitHub');
  expect((world.sent.at(-1) as { summary: string }).summary).toBe('自己写的问题');

  // 2. The turn is stopped after a partial reply.
  await freshSession(page);
  dialog = await askSummary(page);
  await running();
  expect((await emit({ type: 'message_end', message: reply('答到一半') })).ok()).toBe(true);
  expect((await page.request.post(`${origin}/api/agent/seed-pi`, { data: { type: 'abort' } })).ok()).toBe(true);
  await failed(dialog);
  await close(dialog);

  // 3. A reply, then a run error, then the turn ends.
  await freshSession(page);
  dialog = await askSummary(page);
  await running();
  expect((await emit({ type: 'message_end', message: reply('先回一句') })).ok()).toBe(true);
  expect((await emit({ type: 'prompt_error', errorMessage: '模型挂了' })).ok()).toBe(true);
  expect((await page.request.post(`${origin}/__fixture/release`, { data: { id: 'seed-pi', reply: reply('仍不算数') } })).ok()).toBe(true);
  await failed(dialog);
  await close(dialog);

  // 4. Nothing was said: only a thinking block, and the turn ends.
  await freshSession(page);
  dialog = await askSummary(page);
  await running();
  expect((await page.request.post(`${origin}/__fixture/release`, { data: { id: 'seed-pi',
    reply: { role: 'assistant', content: [{ type: 'thinking', thinking: '只有想法' }] } } })).ok()).toBe(true);
  await failed(dialog);
  await close(dialog);

  // 5. The connection drops midway and the host cannot catch up what was missed.
  await freshSession(page);
  dialog = await askSummary(page);
  await running();
  expect((await emit({ type: 'message_end', message: reply('答到一半') })).ok()).toBe(true);
  expect((await page.request.post(`${origin}/__fixture/drop`, { data: { id: 'seed-pi' } })).ok()).toBe(true);
  await failed(dialog);
  await close(dialog);
});

test('总结 says why it cannot be pressed; 自己写 still can, on a phone too', async ({ page, context }) => {
  test.setTimeout(120_000);
  // A running session cannot be asked to summarize.
  await freshSession(page);
  await page.getByRole('textbox', { name: '消息', exact: true }).fill('先做点事');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await expect(page.locator('.session-state')).toHaveText('运行中');
  await sessionFeedback(page).click();
  let popover = sessionPopover(page);
  await expect(popover.getByText('会话正在运行', { exact: true })).toBeVisible();
  await expect(popover.getByRole('button', { name: '总结', exact: true })).toBeDisabled();
  await expect(popover.getByRole('button', { name: '自己写', exact: true })).toBeEnabled();
  await popover.getByRole('button', { name: '自己写', exact: true }).click();
  await expect(sessionDialog(page)).toBeVisible();
  await sessionDialog(page).getByRole('button', { name: '取消', exact: true }).click();

  // An archived session cannot send messages.
  await freshSession(page, { archived: ['seed-pi'] });
  await sessionFeedback(page).click();
  popover = sessionPopover(page);
  await expect(popover.getByText('此会话不能发消息', { exact: true })).toBeVisible();
  await expect(popover.getByRole('button', { name: '总结', exact: true })).toBeDisabled();
  await expect(popover.getByRole('button', { name: '自己写', exact: true })).toBeEnabled();
  // At 360 px the popover stays on screen and both buttons are at least 44 px tall.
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

  // Disconnected: a failed page request marks the host down, and the confirm popover has its reason.
  await freshSession(page);
  await context.setOffline(true);
  await footButton(page).click();
  const offlineDialog = feedback(page);
  await expect(offlineDialog).toBeVisible();
  await offlineDialog.getByRole('button', { name: '取消', exact: true }).click();
  await sessionFeedback(page).click();
  popover = sessionPopover(page);
  await expect(popover.getByText('连接已断开', { exact: true })).toBeVisible();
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
    await signIn(page);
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
