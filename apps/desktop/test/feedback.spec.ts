// carries: apps/desktop/src/renderer/feedback/*, apps/desktop/src/renderer/settings/SettingsFeedback.tsx, apps/desktop/src/renderer/settings/nav.tsx, packages/ui/src/kit/ui/ErrorDetail.tsx, packages/ui/src/session/SessionView.tsx, packages/ui/src/session/useSessionPane.tsx, packages/ui/src/session/Composer.tsx, packages/ui/src/session/SessionList.tsx, apps/desktop/src/renderer/App.tsx, apps/desktop/src/renderer/useDesktop.tsx, apps/desktop/src/renderer/pages/*, packages/host/src/feedback.ts
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, readFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Server } from 'node:https';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import type { Browser, Page } from '@playwright/test';
import { goToSettings } from './settings-nav.ts';
import { createFeedbackRoute } from '../../../packages/host/index.ts';
import type { FeedbackOps } from '../../../packages/host/index.ts';
import { HttpError } from '../../station/src/http.ts';
import { PfRefusal } from '../../station/src/station-pf.ts';
import type { Pf } from '../../station/src/station-pf.ts';
import { stubScope } from '../../station/test/data-routes.ts';
// @ts-expect-error The existing workstation fixture is JavaScript.
import { createFixture, fixtureAssets } from './fixture.mjs';

// 反馈 against the real route (packages/host/src/feedback.ts) over a scripted pf feedback: the dialog shows every item
// the draft carries, each untickable and removable, chat and code unticked, and says the issue is public; what goes into
// the GitHub link is what the user kept, and 「到 GitHub 提交」 opens it (github.com answered by the spec, nothing leaves).
// A rest too long for the link goes to the clipboard. The entries: 设置 › 帮助与反馈 (with 「我的反馈」 linking to the
// user's GitHub issues), an error card's 「反馈这个问题」, the session page's 「反馈」, and a phone.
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
  async preview(_ctx, _cli, input) {
    world.previews.push({ wi: input.wi, step: input.step, include: input.include, errorCode: input.errorCode });
    const items = [{ id: 'system', label: 'System', content: 'os: linux 6.8 x64\ncontainer engine: docker', bytes: 40, keep: true }];
    if (input.wi) items.push({ id: 'work-item', label: `Work item ${input.wi}`, content: `work item: ${input.wi}\n  step build: failed_gate`, bytes: 40, keep: true });
    if (input.include.includes('code')) items.push({ id: 'code', label: 'Code changes', content: 'diff --git a/x b/x', bytes: 18, keep: true });
    return { kind: 'bug', summary: '', expected: '', versions: { pf: 'v0.3.0-rc.3', station: 'v0.3.0-rc.3' }, items,
      ...(input.errorCode && { error_code: input.errorCode }) };
  },
  async issue(_cli, draft) {
    if (world.issueRefusal) throw world.issueRefusal;
    world.sent.push(draft);
    return { title: draft.summary, url: `${issueNew}?title=${encodeURIComponent(draft.summary)}&body=${encodeURIComponent('body')}`, rest: world.rest };
  },
};

// The station's pf seen from the route: each call runs its body; a body's throw comes back as pf's refusal does.
const pf: Pf = {
  hub: (_op, _at, body) => body({} as never, {} as never),
  local: (_op, _at, body) => body({} as never),
  engineDown: () => undefined,
};
const { scope } = stubScope([{ workspace: '/fixture/work', profile: 'default', project: 'Polyforge' }]);
const route = createFeedbackRoute({ pf, cwd: '/fixture', scope, ops });

function json(response: ServerResponse, body: unknown, status = 200) {
  response.writeHead(status, { 'content-type': 'application/json' });
  response.end(JSON.stringify(body));
}

async function signIn(page: Page) {
  await page.goto(origin);
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密码').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
}

async function openHelp(page: Page) {
  await signIn(page);
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await goToSettings(page, '帮助与反馈');
}

const settings = (page: Page) => page.getByRole('dialog', { name: '设置', exact: true });
const feedback = (page: Page) => page.getByRole('dialog', { name: '反馈问题', exact: true });
const item = (page: Page, label: string) => feedback(page).locator('.feedback-item').filter({ hasText: label });

test.use({ viewport: { width: 1280, height: 860 }, ignoreHTTPSErrors: true });
test.beforeAll(async ({}, info) => {
  const work = join(info.project.outputDir, 'feedback-fixture');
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

test('设置 › 帮助与反馈: every item shows and can be unticked or removed; chat and code are left out until ticked; the kept ones open on GitHub', async ({ page }) => {
  test.setTimeout(60_000);
  await openHelp(page);
  await expect(settings(page).getByRole('link', { name: '在 GitHub 查看我的 issue', exact: true }))
    .toHaveAttribute('href', 'https://github.com/silgrid/polyforge/issues?q=is%3Aissue+author%3A%40me');
  await settings(page).getByRole('button', { name: '反馈问题', exact: true }).click();

  const dialog = feedback(page);
  await expect(dialog).toContainText('将公开发布到 GitHub');
  await expect(dialog.locator('input[type="file"]')).toHaveCount(0);
  await expect(dialog.locator('.feedback-item')).toHaveCount(2);
  await expect(item(page, '版本')).toContainText('pf: v0.3.0-rc.3');
  await expect(item(page, '系统与容器引擎')).toContainText('container engine: docker');
  // Settings knows no session or work item: there is no conversation to offer; the code changes are unticked.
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
  await openHelp(page);
  await settings(page).getByRole('button', { name: '反馈问题', exact: true }).click();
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
  await settings(page).getByRole('navigation', { name: '设置分类' }).getByRole('button', { name: 'Harness', exact: true }).click();
  await settings(page).getByRole('navigation', { name: 'Harness 列表' }).getByRole('button', { name: 'Pi', exact: true }).click();
  await settings(page).getByRole('region', { name: 'Harness 详情', exact: true }).getByRole('tab', { name: 'AGENTS.md', exact: true }).click();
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

test('the session page\'s 「反馈」 offers its conversation unticked; ticked, the conversation goes along', async ({ page }) => {
  test.setTimeout(60_000);
  await signIn(page);
  await page.getByRole('button', { name: /Pi 历史/ }).first().click();
  await expect(page.getByText('Pi 历史回答')).toBeVisible();
  await page.getByRole('button', { name: '反馈', exact: true }).click();
  const dialog = feedback(page);
  const chat = dialog.getByRole('checkbox', { name: '附上聊天内容' });
  await expect(chat).not.toBeChecked();
  await expect(dialog.locator('.feedback-item')).toHaveCount(2);
  await expect(item(page, '聊天内容')).toHaveCount(0);
  await chat.check();
  await expect(item(page, '聊天内容')).toContainText('assistant: Pi 历史回答');
  expect(world.previews.at(-1)?.include).toEqual([]);
  await dialog.getByLabel('发生了什么').fill('回复重复');
  await submitToGitHub(page);
  await expect(dialog.getByRole('status')).toContainText('已打开 GitHub');
  expect((world.sent[0] as { items: { id: string; content: string }[] }).items.find(entry => entry.id === 'chat')?.content).toContain('user: 历史提问');
});

async function phonePage(browser: Browser) {
  const context = await browser.newContext({ viewport: { width: 360, height: 800 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true,
    ignoreHTTPSErrors: true, userAgent: 'Mozilla/5.0 (Linux; Android 15; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Mobile Safari/537.36' });
  return { context, page: await context.newPage() };
}

test('a phone has 帮助与反馈 and the same dialog, within 360 px', async ({ browser }) => {
  test.setTimeout(60_000);
  const { context, page } = await phonePage(browser);
  try {
    await signIn(page);
    await page.getByRole('button', { name: '会话导航', exact: true }).click();
    await page.getByRole('button', { name: '设置', exact: true }).click();
    await settings(page).getByRole('button', { name: /^帮助与反馈/ }).click();
    await settings(page).getByRole('button', { name: '反馈问题', exact: true }).click();
    const dialog = feedback(page);
    await expect(item(page, '系统与容器引擎')).toBeVisible();
    const fit = await dialog.evaluate(element => ({ right: element.getBoundingClientRect().right, scroll: element.scrollWidth - element.clientWidth }));
    expect(fit.right).toBeLessThanOrEqual(360);
    expect(fit.scroll).toBe(0);
    await expect(dialog).toContainText('将公开发布到 GitHub');
    await dialog.getByLabel('发生了什么').fill('手机上发');
    await context.route('https://github.com/**', route => route.fulfill({ contentType: 'text/html', body: '<title>GitHub</title>' }));
    await submitToGitHub(page);
    await expect(dialog.getByRole('status')).toContainText('已打开 GitHub');
  } finally {
    await context.close();
  }
});
