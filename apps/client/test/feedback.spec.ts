// carries: apps/client/src/renderer/feedback/*, apps/client/src/renderer/settings/SettingsFeedback.tsx, apps/client/src/renderer/settings/nav.tsx, apps/client/src/renderer/ui/ErrorDetail.tsx, apps/client/src/renderer/SessionView.tsx, apps/client/src/renderer/App.tsx, apps/workstation/service/feedback.ts
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, readFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Server } from 'node:https';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import type { Browser, Page } from '@playwright/test';
import { goToSettings } from './settings-nav.ts';
import { createFeedbackRoute } from '../../workstation/service/feedback.ts';
import type { FeedbackOps } from '../../workstation/service/feedback.ts';
import { HttpError } from '../../workstation/service/http.ts';
import { PfRefusal } from '../../workstation/service/station-pf.ts';
import type { Pf } from '../../workstation/service/station-pf.ts';
import { stubScope } from '../../workstation/service/test/data-routes.ts';
// @ts-expect-error The existing workstation fixture is JavaScript.
import { createFixture, fixtureAssets } from './fixture.mjs';

// 反馈 against the real route (workstation/service/feedback.ts) over a scripted pf feedback: the dialog shows every item
// the draft carries, each untickable and removable, chat and code unticked; what leaves is what the user kept. The
// entries: 设置 › 帮助与反馈 (with 「我的反馈」), an error card's 「反馈这个问题」, the session page's 「反馈」, and a phone.
let server: Server;
let origin: string;

type Previewed = { wi: string; step: string; include: string[]; errorCode: string };
const world = {
  previews: [] as Previewed[],
  sent: [] as unknown[],
  reports: [] as { id: string; created_at: string; summary: string; state: string; work_item_slug?: string; fixed_in?: string }[],
  sendRefusal: undefined as PfRefusal | undefined,
  listRefusal: undefined as PfRefusal | undefined,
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
  async send(_cli, draft) {
    if (world.sendRefusal) throw world.sendRefusal;
    world.sent.push(draft);
    const id = `fb-${world.sent.length}`;
    world.reports.unshift({ id, created_at: '2026-12-08T11:00:00Z', summary: draft.summary, state: 'received', work_item_slug: 'polyforge#90' });
    return { id, state: 'sent', endpoint: 'https://intake.example.test', work_item_slug: 'polyforge#90', merged: false };
  },
  async list() {
    if (world.listRefusal) throw world.listRefusal;
    return { reports: world.reports, unreachable: [] };
  },
};

// The station's pf seen from the route: each call runs its body; a body's throw comes back as pf's refusal does.
const pf: Pf = {
  cell: (_op, _at, body) => body({} as never, {} as never),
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
  Object.assign(world, { previews: [], sent: [], sendRefusal: undefined, listRefusal: undefined,
    reports: [{ id: 'fb-0', created_at: '2026-12-01T09:00:00Z', summary: '会话卡住不动', state: 'fixed', work_item_slug: 'polyforge#80', fixed_in: 'v0.3.0-rc.3' }] });
  expect((await page.request.post(`${origin}/__fixture/reset`, { data: {} })).ok()).toBe(true);
});

test('设置 › 帮助与反馈: every item shows and can be unticked or removed; chat and code are left out until ticked; 我的反馈 follows', async ({ page }) => {
  test.setTimeout(60_000);
  await openHelp(page);
  const mine = settings(page).getByRole('list', { name: '我的反馈' });
  await expect(mine.getByRole('listitem')).toHaveCount(1);
  await expect(mine).toContainText('会话卡住不动');
  await expect(mine).toContainText('已在 v0.3.0-rc.3 修复');
  await settings(page).getByRole('button', { name: '反馈问题', exact: true }).click();

  const dialog = feedback(page);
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

  await dialog.getByRole('button', { name: '发送', exact: true }).click();
  await expect(dialog.getByRole('alert')).toHaveText('请写一句发生了什么。');
  expect(world.sent).toEqual([]);
  await dialog.getByLabel('发生了什么').fill('构建步骤一直失败');
  await dialog.getByLabel('期望是什么（可选）').fill('能通过');
  await dialog.getByRole('button', { name: '发送', exact: true }).click();
  await expect(dialog.getByRole('status')).toHaveText('已发送，维护者那边记为 polyforge#90。');
  expect(world.sent).toEqual([{ kind: 'bug', summary: '构建步骤一直失败', expected: '能通过', versions: {},
    items: [{ id: 'code', label: 'Code changes', content: 'diff --git a/x b/x', bytes: 18 }] }]);
  await dialog.getByRole('button', { name: '完成', exact: true }).click();
  await expect(dialog).toHaveCount(0);

  await settings(page).getByRole('button', { name: '刷新', exact: true }).click();
  await expect(mine.getByRole('listitem')).toHaveCount(2);
  await expect(mine.getByRole('listitem').first()).toContainText('构建步骤一直失败');
  await expect(mine.getByRole('listitem').first()).toContainText('已收到 · polyforge#90');
});

test('a secret-shaped item is refused with its place named; an error card offers 「反馈这个问题」 with its words and code', async ({ page }) => {
  test.setTimeout(60_000);
  world.listRefusal = new PfRefusal('feedback list', { code: 'DAEMON-410', detail: 'DAEMON-410 the station engine is not running', declined: true });
  await openHelp(page);
  const card = settings(page).locator('.desktop-error').filter({ hasText: '无法读取我的反馈。' });
  await expect(card).toBeVisible();
  await card.getByText('详情', { exact: true }).click();
  await card.getByRole('button', { name: '反馈这个问题', exact: true }).click();
  const dialog = feedback(page);
  await expect(dialog.locator('.feedback-item').first()).toBeVisible();
  expect(world.previews.at(-1)?.errorCode).toBe('DAEMON-410');
  await expect(item(page, '报错信息')).toContainText('DAEMON-410 the station engine is not running');

  world.sendRefusal = new PfRefusal('feedback send', { code: 'CORE-422',
    detail: 'context.error holds something shaped like a secret (github-token): remove or edit that item and send again — nothing was stored', declined: true });
  await dialog.getByLabel('发生了什么').fill('读不到');
  await dialog.getByRole('button', { name: '发送', exact: true }).click();
  await expect(dialog.getByRole('alert')).toContainText('有一项内容像是密钥或令牌，没有发送，也没有保存：context.error');
  // the dialog stays as it was: the item can be removed and the report sent again
  world.sendRefusal = undefined;
  await dialog.getByRole('button', { name: '删除 报错信息', exact: true }).click();
  await dialog.getByRole('button', { name: '发送', exact: true }).click();
  await expect(dialog.getByRole('status')).toContainText('已发送');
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
  await dialog.getByRole('button', { name: '发送', exact: true }).click();
  await expect(dialog.getByRole('status')).toContainText('已发送');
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
    await dialog.getByLabel('发生了什么').fill('手机上发');
    await dialog.getByRole('button', { name: '发送', exact: true }).click();
    await expect(dialog.getByRole('status')).toContainText('已发送');
  } finally {
    await context.close();
  }
});
