// carries: packages/ui/src/messaging/TeamMessages.tsx, packages/ui/src/messaging/team-messages.css, apps/desktop/src/renderer/App.tsx, apps/desktop/src/renderer/useDesktop.tsx, apps/desktop/src/renderer/pages/*, packages/ui/src/kit/client-state.ts, packages/ui/src/kit/markdown-list-continuation.ts
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, readFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Server } from 'node:https';
import { join, resolve } from 'node:path';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { goToSettings } from './settings-nav.ts';
// @ts-expect-error The existing workstation fixture is JavaScript.
import { createFixture, fixtureAssets } from './fixture.mjs';
import { pickScope, scopeButton, scopeChoices } from './scope-picker.ts';
import { viteHarness } from './vite-harness.ts';
import { fontSize, screens } from './screens.ts';

const endpoint = '/api/team-messages';
const groupsEndpoint = '/api/team-groups';
const zhouId = 'team/zhou #1';
const owner = 'target-me';
// The App's sessions run in /fixture/work: that workspace maps two Cells. A test may add `other`, which maps public too.
const home = '/fixture/work';
const other = '/fixture/other';
const workspaceIndex = { root: '/workspace', hostRoot: null, unregistered: [], cells: [], workspaces: [
  { path: home, name: 'fixture', bindings: [{ profile: 'public', projects: ['polyforge', 'web', 'sandbox'] }, { profile: 'lab', projects: ['lab'] }] },
] };
const scope = (profile = 'public') => `?${new URLSearchParams({ profile })}`;
const fixedDate = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' }).format(new Date());
const at = (time: string) => `${fixedDate}T${time}:00+08:00`;
type Message = { id: string; text: string; createdAt: string; mine: boolean; aboutWi?: string; replyTo?: string; sender?: string; senderName?: string };
const message = (id: string, text: string, time: string, mine = false, aboutWi?: string): Message => ({
  id, text, createdAt: at(time), mine, aboutWi,
});
const original = '我整理了首期验收项，先核对 Linux Web、远端连接和工单问答。';
const multiline = '你看一下「消息」放进统一侧栏后，手机上能不能顺手完成回复？\n\n  保留原文末尾空格  ';
const contacts = [{ id: 'target-zhou', name: '周遥' }, { id: 'target-chen', name: '陈嘉' }, { id: 'target-he', name: '何澄' }];
type Preview = { text: string; createdAt: string; mine: boolean };
type Conversation = { id: string; kind: 'direct' | 'group'; peer?: string; name: string; unread: number; last?: Preview;
  members?: string[]; memberNames?: Record<string, string>; createdBy?: string };
const conversations: Conversation[] = [
  { id: zhouId, kind: 'direct', peer: contacts[0].id, name: contacts[0].name, unread: 2, last: { text: '收到，谢谢。', createdAt: at('09:42'), mine: true } },
  { id: 'team-chen', kind: 'direct', peer: contacts[1].id, name: contacts[1].name, unread: 0,
    last: { text: '连接与模型设置的回归已经跑完。', createdAt: at('09:40'), mine: false } },
  // A group someone else created: the owner may write in it but not delete it.
  { id: 'team-review', kind: 'group', name: '首期评审组', unread: 1, createdBy: contacts[0].id,
    members: [owner, contacts[0].id, contacts[1].id], memberNames: { [owner]: '我', [contacts[0].id]: '周遥', [contacts[1].id]: '陈嘉' } },
];
const projects = [{ name: 'polyforge', members: [contacts[0].id, contacts[1].id] }, { name: 'web', members: [contacts[2].id] },
  { name: 'sandbox', members: [] }];
const histories = new Map<string, Message[]>([
  [zhouId, [message('zhou-1', original, '09:38', false, 'polyforge#286'), message('zhou-2', multiline, '09:41', false, 'polyforge#286'),
    message('zhou-3', '收到，谢谢。', '09:42', true)]],
  ['team-chen', [message('chen-1', '连接与模型设置的回归已经跑完。', '09:40')]],
  ['team-review', [{ ...message('review-1', '步骤能力档的审查已通过。', '09:35'), sender: contacts[0].id, senderName: '周遥' }]],
]);

function json(response: ServerResponse, body: unknown, status = 200, headers = {}) {
  response.writeHead(status, { 'content-type': 'application/json', ...headers });
  response.end(JSON.stringify(body));
}

let server: Server | undefined;
let origin: string;
let index: typeof conversations;
let threads: typeof histories;
let calls: { method?: string; path: string; search: string; cookie: boolean; auth?: string; input?: unknown }[];
let groupMode: 'ok' | 'delete-fails-once';
let mode: 'success' | 'unknown' | 'lost' | 'rejected';
let unavailable: string | undefined;
let failDetail: string | undefined;
let detailGates: Map<string, Promise<void>>;
let postGate: Promise<void> | undefined;
/** Each group create or delete waits for the next gate (in order) before the host answers. */
let groupGates: Promise<void>[];
type LocalAgent = { address: string; role: string; channel: string; name: string; mailed: boolean; workspace: string; harness: string; state: string };
type LocalMail = { id: string; from: string; to: string; text: string; at: string; read: boolean; status?: string; source?: string; notice?: boolean;
  workItem?: string; ref?: { wi: string }; dispatch?: { step: string }; slug?: string; reason?: string };
let localAgents: LocalAgent[];
let localMail: LocalMail[];
/** What the team inbox asked: the local mail beside it belongs to no Cell. */
const teamCalls = () => calls.filter(call => !call.path.startsWith('/api/local-'));
const localAddressA = 'agent:aaaaaaaa-1111-4111-8111-111111111111@localhost';
const localAddressB = 'agent:bbbbbbbb-2222-4222-8222-222222222222@localhost';
const localAgent = (address: string, name: string, extra: Partial<LocalAgent> = {}): LocalAgent =>
  ({ address, role: 'session', channel: 'default', name, mailed: false, workspace: home, harness: 'pi', state: 'idle', ...extra });
/** A ticket that did not start, as the host writes the reminder; an old one has neither `slug` nor `reason`. */
const waitReminder = (n: number, extra: Partial<LocalMail> = {}): LocalMail => ({ id: `ready-wait:public:wi_wait${n}:${at('08:29')}`,
  from: 'session:butler', to: 'user:owner@localhost', text: `polyforge#${n} 提交后一直没开跑：主机没有空位`, at: at('08:29'), read: false,
  status: 'delivered', source: 'system', notice: true, ref: { wi: `wi_wait${n}` }, slug: `polyforge#${n}`, reason: '主机没有空位', ...extra });
/** What no text on screen may hold: an address, a session's or a message's number, a work item's internal ID. */
const internals = /@localhost|agent:|session:|ready-wait|failure:|wi_|[0-9a-f]{8}-/;
const localTab = (page: Page) => panel(page).getByRole('tab', { name: '本机', exact: true });
const localList = (page: Page) => panel(page).getByRole('region', { name: '本机列表', exact: true });
const localThread = (page: Page) => panel(page).getByRole('region', { name: '本机消息', exact: true });
const localSessions = (page: Page) => localList(page).getByRole('region', { name: '会话', exact: true }).getByRole('button');
const acks = () => calls.filter(call => call.path === '/api/inbox/ack').map(call => (call.input as { id: string }).id);

const toggle = (page: Page) => page.getByRole('button', { name: '团队消息', exact: true });
const panel = (page: Page) => page.getByRole('complementary', { name: '团队消息', exact: true });
const thread = (page: Page) => panel(page).getByRole('region', { name: '消息对话', exact: true });
const row = (page: Page, name: string) => panel(page).getByRole('button', { name, exact: true });
const reply = (page: Page, name: string) => thread(page).getByRole('textbox', { name: `给 ${name} 的消息`, exact: true });
const quote = (page: Page, text: string) => thread(page).getByRole('listitem').filter({ hasText: text })
  .getByRole('button', { name: '引用到会话草稿', exact: true });
const composer = (page: Page, id: string) => page.locator(`.conversation-pane[data-session="${id}"]`)
  .getByRole('textbox', { name: '消息', exact: true });
const selectedPane = (page: Page) => page.locator('.conversation-pane[data-selected="true"]');
const rail = (page: Page) => page.getByRole('complementary', { name: '会话导航', exact: true });
const posts = () => calls.filter(call => call.method === 'POST' && call.path === endpoint).map(call => call.input);
const groupCalls = () => calls.filter(call => call.path.startsWith(groupsEndpoint)).map(call => [call.method, call.path, call.input]);
const reads = () => calls.filter(call => call.path.endsWith('/read')).map(call => [call.method, call.path, call.input]);

async function signIn(page: Page) {
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密钥', { exact: true }).fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await expect(page.getByRole('heading', { name: '选择会话', exact: true })).toBeVisible();
}

async function openRow(page: Page, name: string) {
  await row(page, name).click();
  await expect(thread(page).getByRole('heading', { name, exact: true })).toBeVisible();
}

test.use({ viewport: { width: 1440, height: 980 }, ignoreHTTPSErrors: true, timezoneId: 'Asia/Shanghai' });
test.beforeAll(async ({}, testInfo) => {
  const work = join(testInfo.project.outputDir, 'team-messages-https');
  mkdirSync(work, { recursive: true });
  const key = join(work, 'key.pem');
  const cert = join(work, 'cert.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert,
    '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1', '-days', '1'], { stdio: 'ignore' });
  const assets = fixtureAssets();
  const https: Server = createFixture({ assets, tls: { key: readFileSync(key), cert: readFileSync(cert) } });
  server = https;
  const fallback = https.listeners('request')[0];
  https.removeListener('request', fallback as (request: IncomingMessage, response: ServerResponse) => void);
  https.on('request', async (request, response) => {
    const { pathname: path, search, searchParams } = new URL(request.url ?? '/', origin);
    if (path === '/api/web-auth' && request.method === 'DELETE') {
      return json(response, { ok: true }, 200, { 'set-cookie': 'pi_web_session=; Path=/; HttpOnly; Secure; Max-Age=0' });
    }
    const cookie = /(?:^|; )pi_web_session=fixture\.token(?:;|$)/.test(request.headers.cookie ?? '');
    if (path === '/api/workspaces' && request.method === 'GET') return cookie ? json(response, workspaceIndex) : json(response, {}, 401);
    const groups = path === groupsEndpoint || path.startsWith(`${groupsEndpoint}/`);
    const local = path.startsWith('/api/local-') || path === '/api/inbox/ack';
    if (!local && path !== endpoint && !path.startsWith(`${endpoint}/`) && !groups) {
      fallback.call(https, request, response);
      return;
    }
    const method = request.method;
    let input: { to?: unknown; conversation?: unknown; text?: string; reply_to?: unknown; seq?: unknown; name?: string; members?: string[] } | undefined;
    if (method === 'POST') {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk);
      input = JSON.parse(Buffer.concat(chunks).toString());
    }
    calls.push({ method, path, search, cookie, auth: request.headers.authorization, input });
    if (!cookie) return json(response, { error: '需要登录' }, 401);
    if (local) {
      if (path === '/api/inbox/ack') {
        const letter = localMail.find(row => row.id === (input as { id?: unknown })?.id);
        if (!letter) return json(response, { error: 'Message not found' }, 404);
        letter.read = true;
        return json(response, { ok: true });
      }
      if (path === '/api/local-agents' && method === 'GET') {
        return json(response, { self: { kind: 'user', role: 'user', address: 'user:owner@localhost' }, agents: localAgents });
      }
      if (path === '/api/local-messages' && method === 'GET') return json(response, { messages: localMail });
      if (path === '/api/local-messages' && method === 'POST') {
        const sent = { id: `local-sent-${calls.length}`, from: 'user:owner@localhost', to: String((input as { to?: unknown })?.to ?? ''),
          text: String((input as { text?: unknown })?.text ?? ''), at: at('09:52'), read: false, status: 'delivered' };
        return json(response, { id: sent.id, state: 'delivered', from: sent.from, to: sent.to });
      }
      if (path === '/api/local-messages/reply' && method === 'POST') {
        const original = localMail.find(row => row.id === (input as { id?: unknown })?.id);
        return json(response, { id: `local-reply-${calls.length}`, state: 'delivered', from: 'user:owner@localhost',
          to: original?.from ?? localAddressA });
      }
      if (path === '/api/local-messages/status' && method === 'GET') {
        return json(response, { id: searchParams.get('id') ?? '', state: 'delivered', read: true,
          from: 'user:owner@localhost', to: localAddressA });
      }
      return json(response, { kind: 'unavailable', reason: 'missing-target' });
    }
    // Every team request names an AIHub some workspace maps, and no workspace.
    if (searchParams.has('workspace') || !workspaceIndex.workspaces.some(row =>
      row.bindings.some(binding => binding.profile === searchParams.get('profile')))) {
      return json(response, { error: '此 AIHub 不在工作空间的范围内。' }, 403);
    }
    if (searchParams.get('profile') === 'lab') {
      if (method === 'GET' && path === endpoint) return json(response, { owner, contacts: [], conversations: [], projects: [] });
      return json(response, { error: '会话不存在' }, 404);
    }
    if (groups) {
      await groupGates.shift();
      if (method === 'POST') {
        const conversation: Conversation = { id: `group-${index.length}`, kind: 'group', name: input!.name!, unread: 0, createdBy: owner,
          members: [owner, ...input!.members!], memberNames: Object.fromEntries([[owner, '我'],
            ...input!.members!.map(id => [id, contacts.find(contact => contact.id === id)?.name ?? id])]) };
        index.push(conversation);
        threads.set(conversation.id, []);
        return json(response, { conversation });
      }
      if (groupMode === 'delete-fails-once' && method === 'DELETE') {
        groupMode = 'ok';
        return json(response, { error: '主机暂时无法删除群聊。' }, 503);
      }
      const id = decodeURIComponent(path.slice(groupsEndpoint.length + 1));
      const group = index.find(item => item.id === id && item.kind === 'group');
      if (!group) return json(response, { error: '群聊不存在或你已不在群内。' }, 404);
      if (group.createdBy !== owner) return json(response, { error: '只有群的创建者可以删除群聊。' }, 403);
      index = index.filter(item => item !== group);
      threads.delete(id);
      return json(response, { deleted: true });
    }
    if (method === 'GET' && path === endpoint) return json(response, { owner, contacts, conversations: index, projects, unavailable });
    if (method === 'GET') {
      const id = decodeURIComponent(path.slice(endpoint.length + 1));
      const messages = threads.get(id)?.slice();
      const conversation = index.find(item => item.id === id);
      if (failDetail === id) return json(response, { error: '暂时无法读取正文' }, 503);
      if (!messages || !conversation) return json(response, { error: '会话不存在' }, 404);
      await detailGates.get(id);
      // Reading is pure; the client acknowledges the newest shown sequence through POST …/read.
      return json(response, { messages, unread: conversation.unread, ...(messages.length ? { newestSeq: messages.length } : {}) });
    }
    if (method === 'POST' && path.endsWith('/read')) {
      const conversation = index.find(item => item.id === decodeURIComponent(path.slice(endpoint.length + 1, -'/read'.length)));
      if (!conversation || input?.seq !== threads.get(conversation.id)?.length) return json(response, { error: '无效的已读位置' }, 400);
      conversation.unread = 0;
      return json(response, { unread: 0 });
    }
    const peer = contacts.find(contact => contact.id === input?.to);
    const group = index.find(item => item.kind === 'group' && item.id === input?.conversation);
    const replyTo = typeof input?.reply_to === 'string' ? input.reply_to : undefined;
    const keys = Object.keys(input ?? {});
    const validKeys = keys.length === (replyTo ? 3 : 2) && keys.every(key => ['to', 'conversation', 'text', 'reply_to'].includes(key));
    if (method !== 'POST' || path !== endpoint || (!peer && !group) || !input?.text?.trim() || !validKeys || (group && replyTo)) {
      return json(response, { error: '无效收件人或内容' }, 400);
    }
    const outcome = mode;
    if (outcome === 'rejected') return json(response, { error: '收件人暂不可用' }, 409);
    const conversationId = group?.id ?? index.find(item => item.peer === peer!.id)?.id ?? `opened/${peer!.id}`;
    const sent = { ...message(`sent-${posts().length}`, input.text, '09:44', true), ...(replyTo && { replyTo }) };
    if (!threads.has(conversationId)) {
      threads.set(conversationId, []);
      index.push({ id: conversationId, kind: 'direct', name: peer!.name, peer: peer!.id, unread: 0 });
    }
    threads.get(conversationId)!.push(sent);
    await postGate;
    if (outcome === 'lost') {
      response.writeHead(200, { 'content-type': 'application/json', 'content-length': '10000' });
      response.write('{"message":', () => response.destroy());
      return;
    }
    if (outcome === 'unknown') return json(response, { error: '回执丢失', ok: false, outcome: 'unknown' }, 502);
    json(response, { message: sent, conversationId });
  });
  https.listen(0, '127.0.0.1');
  await once(https, 'listening');
  const address = https.address();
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
  workspaceIndex.workspaces.splice(1);
  index = structuredClone(conversations);
  threads = structuredClone(histories);
  calls = [];
  mode = 'success';
  groupMode = 'ok';
  unavailable = undefined;
  failDetail = undefined;
  detailGates = new Map();
  postGate = undefined;
  groupGates = [];
  localAgents = [
    localAgent(localAddressA, '同名实例', { mailed: true }),
    localAgent(localAddressB, '同名实例', { state: 'running' }),
  ];
  localMail = [{ id: 'local-in-1', from: `session:${localAddressA.slice(6, -10)}`, to: 'user:owner@localhost',
    text: '来自本机 Agent 的来信', at: at('09:50'), read: false, status: 'delivered' },
    { id: 'failure:reply:demo:me:r1', from: `session:${localAddressA.slice(6, -10)}`, to: 'user:owner@localhost',
      text: '自动回投失败：agent:aaaaaaaa-1111-4111-8111-111111111111@localhost 不可用', at: at('09:49'), read: false,
      status: 'delivered', source: 'system', notice: true }];
  expect((await page.request.post(`${origin}/__fixture/reset`, { data: {} })).ok()).toBe(true);
  await page.goto(origin);
});

test('same-origin cookie inbox, unread counts, direct replies, and group conversations', async ({ page }, testInfo) => {
  threads.get(zhouId)![1].text = multiline.split('\n')[0];
  localMail = [];
  await toggle(page).click();
  await expect(panel(page).getByText('请先登录主机。')).toBeVisible();
  expect(calls).toEqual([]);
  await signIn(page);
  // The tool button counts both tabs: 3 team messages here, no local mail.
  await expect(toggle(page)).toHaveAccessibleDescription('3 条未读');
  await expect(row(page, '周遥')).toHaveAccessibleDescription('2 条未读');
  await expect(row(page, '周遥')).toContainText('你：收到，谢谢。');
  await expect(row(page, '陈嘉')).toContainText('连接与模型设置的回归已经跑完。');
  await expect(row(page, '陈嘉').locator('time')).toHaveText('09:40');
  await expect(row(page, '何澄')).toContainText('尚未开始会话');
  expect(teamCalls().filter(call => call.path !== endpoint)).toEqual([]);
  await openRow(page, '周遥');
  await expect(thread(page).getByRole('button', { name: '← 消息列表', exact: true })).toBeFocused();
  await expect(thread(page).getByText(original, { exact: true })).toBeVisible();
  await expect(quote(page, original)).toBeDisabled();
  await expect(toggle(page)).toHaveAccessibleDescription('1 条未读');
  expect(index.find(item => item.id === zhouId)!.unread).toBe(0);
  expect(reads()).toEqual([['POST', `${endpoint}/${encodeURIComponent(zhouId)}/read`, { seq: threads.get(zhouId)!.length }]]);
  await expect(row(page, '周遥')).toHaveAttribute('aria-pressed', 'true');
  // The selected contact keeps its selected look under the pointer.
  const background = () => row(page, '周遥').evaluate(element => getComputedStyle(element).backgroundColor);
  const selected = await background();
  await row(page, '周遥').hover();
  await expect.poll(background).toBe(selected);
  const [left, right] = await Promise.all([thread(page).boundingBox(), panel(page).getByRole('region', { name: '联系人分组' }).boundingBox()]);
  expect(left!.x + left!.width).toBeCloseTo(right!.x);
  await rail(page).getByRole('button', { name: 'Claude 历史 Claude Code', exact: true }).click();
  await expect(page.getByText('Claude 历史回答', { exact: true })).toBeVisible();
  await reply(page, '周遥').focus();
  await page.screenshot({ path: testInfo.outputPath('client-team-messages-1440x980.png') });

  await reply(page, '周遥').fill('周遥的草稿');
  await page.getByRole('button', { name: '文件', exact: true }).click();
  await expect(panel(page)).toBeHidden();
  await toggle(page).click();
  await expect(reply(page, '周遥')).toHaveValue('周遥的草稿');
  await openRow(page, '首期评审组');
  await expect(thread(page).getByText('步骤能力档的审查已通过。')).toBeVisible();
  await expect(thread(page).locator('.team-messages-thread-head')).toContainText('3 人');
  await expect(thread(page).getByRole('listitem').locator('.team-messages-meta strong')).toHaveText(['周遥']);
  await expect(reply(page, '首期评审组')).toBeVisible();
  // Only its creator deletes a group.
  await expect(thread(page).getByRole('button', { name: '删群', exact: true })).toHaveCount(0);
  await expect(toggle(page).getByTitle('1 条未读', { exact: true })).toHaveCount(0);

  await openRow(page, '何澄');
  // New unread messages arrive upstream: the count shown is the workstation's, not a local estimate.
  index.find(item => item.id === zhouId)!.unread = 3;
  // An icon: its tooltip says 「刷新」, the whole its accessible name (UI-COPY R2).
  await expect(panel(page).getByRole('button', { name: '刷新团队消息', exact: true })).toHaveAttribute('title', '刷新');
  await panel(page).getByRole('button', { name: '刷新团队消息', exact: true }).click();
  await expect(toggle(page)).toHaveAccessibleDescription('3 条未读');
  await expect(row(page, '周遥')).toHaveAccessibleDescription('3 条未读');
  await expect(row(page, '首期评审组')).not.toHaveAccessibleDescription(/未读/);
  await reply(page, '何澄').fill('草'.repeat(1366));
  await expect(thread(page).getByRole('button', { name: '发送', exact: true })).toBeDisabled();
  await expect(thread(page).getByRole('status')).toHaveText('正文最多 4096 字节，草稿已保留。');
  expect(posts()).toEqual([]);
  await reply(page, '何澄').fill('第一条消息');
  await thread(page).getByRole('button', { name: '发送', exact: true }).click();
  await expect(thread(page).getByRole('listitem').filter({ hasText: '第一条消息' })).toHaveCount(1);
  await expect(reply(page, '何澄')).toHaveValue('');
  await expect.poll(() => calls.map(call => call.path)).toContain(`${endpoint}/opened%2Ftarget-he`);
  await expect(row(page, '何澄')).toContainText('你：第一条消息');
  await openRow(page, '周遥');
  await expect(reply(page, '周遥')).toHaveValue('周遥的草稿');
  await expect(toggle(page)).not.toHaveAccessibleDescription(/未读/);
  expect(posts()).toEqual([{ to: 'target-he', text: '第一条消息' }]);
  expect(calls.some(call => call.path === `${endpoint}/team%2Fzhou%20%231`)).toBe(true);
  expect(calls.every(call => call.cookie && !call.auth)).toBe(true);
  // The panel reads the first AIHub of the session's workspace.
  expect(teamCalls().every(call => call.search === scope())).toBe(true);
});

test('unknown outcome retains the draft, requires a readable refresh, and never resends on its own', async ({ page }) => {
  await signIn(page);
  await toggle(page).click();
  await openRow(page, '周遥');
  const sendButton = thread(page).getByRole('button', { name: '回复', exact: true });
  const verify = thread(page).getByRole('button', { name: '刷新核对', exact: true });
  const text = '回执丢失但后台已写入。';
  mode = 'unknown';
  await reply(page, '周遥').fill(text);
  await sendButton.click();
  await expect(thread(page).getByRole('alert')).toContainText('草稿已保留，请刷新核对');
  await expect(reply(page, '周遥')).toHaveValue(text);
  await expect(sendButton).toBeDisabled();
  failDetail = zhouId;
  await verify.click();
  await expect(thread(page).getByText('暂时无法读取正文')).toBeVisible();
  await expect(sendButton).toBeDisabled();
  failDetail = undefined;
  await verify.click();
  await expect(thread(page).getByRole('status')).toContainText('请核对消息记录');
  await expect(thread(page).getByRole('listitem').filter({ hasText: text })).toHaveCount(1);
  await expect(reply(page, '周遥')).toHaveValue(text);
  await expect(thread(page).getByRole('button', { name: '确认重新发送', exact: true })).toBeEnabled();
  await panel(page).getByRole('button', { name: '关闭团队消息栏', exact: true }).click();
  await toggle(page).click();
  await expect(reply(page, '周遥')).toHaveValue(text);
  expect(posts()).toEqual([{ to: 'target-zhou', text }]);
});

test('lost first-send response is reconciled by server conversation ID; explicit rejection remains retryable', async ({ page }) => {
  await signIn(page);
  await toggle(page).click();
  await openRow(page, '何澄');
  const send = thread(page).getByRole('button', { name: '发送', exact: true });
  const draft = '  保留原始草稿  ';
  await reply(page, '何澄').fill(draft);
  mode = 'rejected';
  await send.click();
  await expect(thread(page).getByRole('alert')).toHaveText('收件人暂不可用');
  await expect(send).toBeEnabled();
  mode = 'lost';
  await send.click();
  await expect(thread(page).getByRole('alert')).toContainText('发送结果未知');
  await thread(page).getByRole('button', { name: '刷新核对', exact: true }).click();
  await expect(thread(page).getByRole('button', { name: '确认重新发送', exact: true })).toBeEnabled();
  await expect(thread(page).getByRole('listitem').filter({ hasText: draft.trim() })).toHaveCount(1);
  await expect(reply(page, '何澄')).toHaveValue(draft);
  expect(posts()).toEqual([{ to: 'target-he', text: draft }, { to: 'target-he', text: draft }]);
});

test('quote follows the active split draft, preserving text and project memory', async ({ page, request }, testInfo) => {
  await signIn(page);
  await rail(page).getByRole('button', { name: 'Pi 历史 Pi', exact: true }).click();
  await composer(page, 'seed-pi').fill('左侧原草稿');
  await selectedPane(page).locator('summary[aria-label="窗格布局"]').click();
  await selectedPane(page).getByRole('button', { name: '左右分屏', exact: true }).click();
  await rail(page).getByRole('button', { name: 'Claude 历史 Claude Code', exact: true }).click();
  await composer(page, 'seed-claude').fill('右侧原草稿');
  await toggle(page).click();
  await openRow(page, '周遥');
  await quote(page, '你看一下').click();
  const rightDraft = `右侧原草稿\n\n[引用团队消息] 周遥 · 周遥 · polyforge#286\n${multiline.split('\n').map(line => line ? `> ${line}` : '>').join('\n')}`;
  await expect(thread(page).getByRole('status')).toHaveText('已填入当前会话草稿。');
  await expect(composer(page, 'seed-claude')).toHaveValue(rightDraft);
  await expect(composer(page, 'seed-pi')).toHaveValue('左侧原草稿');
  await composer(page, 'seed-pi').click();
  await quote(page, original).click();
  await expect(composer(page, 'seed-pi')).toHaveValue(`左侧原草稿\n\n[引用团队消息] 周遥 · 周遥 · polyforge#286\n> ${original}`);
  await expect(composer(page, 'seed-claude')).toHaveValue(rightDraft);
  await rail(page).getByRole('button', { name: '记忆', exact: true }).click();
  await expect(page.getByRole('heading', { name: '记忆', exact: true })).toBeVisible();
  await expect(quote(page, original)).toBeDisabled();
  // The sidebar's session row leaves the memory page (no 「返回会话」, owner 2026-12-02).
  await rail(page).getByRole('button', { name: 'Pi 历史 Pi', exact: true }).click();
  await expect(quote(page, original)).toBeEnabled();

  await page.setViewportSize({ width: 390, height: 844 });
  const divider = panel(page).getByRole('separator', { name: '调整联系人列表宽度', exact: true });
  await divider.press('Home');
  await expect(divider).toHaveAttribute('aria-valuenow', '106');
  await divider.press('ArrowLeft');
  await expect(divider).toHaveAttribute('aria-valuenow', '122');
  await expect.poll(async () => (await (await page.request.get(`${origin}/api/client-state`)).json()).state.contactsWidth).toBe(122);
  await panel(page).getByRole('button', { name: '收起联系人', exact: true }).click();
  await expect(row(page, '周遥')).toBeHidden();
  await expect(reply(page, '周遥')).toBeInViewport();
  await panel(page).getByRole('button', { name: '展开联系人', exact: true }).click();
  await expect(row(page, '周遥')).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('client-team-messages-390x844.png') });
  expect(posts()).toEqual([]);
  const trace = await (await request.get(`${origin}/__fixture/trace`, { ignoreHTTPSErrors: true })).json() as { type?: string }[];
  expect(trace.filter(item => item.type === 'prompt')).toEqual([]);

  // The workstation keeps the contacts width and the open side panel across reloads.
  await page.setViewportSize({ width: 1440, height: 980 });
  await page.reload();
  await expect(toggle(page)).toHaveAttribute('aria-expanded', 'true');
  await openRow(page, '周遥');
  await expect(divider).toHaveAttribute('aria-valuenow', '122');
});

test('late history and send results stay with their conversation and connection', async ({ page }) => {
  await signIn(page);
  await toggle(page).click();
  const delayedHistory = Promise.withResolvers<void>();
  detailGates.set(zhouId, delayedHistory.promise);
  await openRow(page, '周遥');
  await expect.poll(() => calls.some(call => call.path === `${endpoint}/team%2Fzhou%20%231`)).toBe(true);
  await openRow(page, '陈嘉');
  await expect(thread(page).getByText('连接与模型设置的回归已经跑完。')).toBeVisible();
  delayedHistory.resolve();
  detailGates.delete(zhouId);
  await expect(thread(page).getByText(original)).toHaveCount(0);

  const delayedPost = Promise.withResolvers<void>();
  postGate = delayedPost.promise;
  await reply(page, '陈嘉').fill('只属于陈嘉的回执');
  await thread(page).getByRole('button', { name: '回复', exact: true }).click();
  await expect.poll(posts).toHaveLength(1);
  await openRow(page, '周遥');
  await reply(page, '周遥').fill('周遥草稿');
  delayedPost.resolve();
  postGate = undefined;
  await expect(thread(page).getByRole('button', { name: '回复', exact: true })).toBeEnabled();
  await expect(reply(page, '周遥')).toHaveValue('周遥草稿');
  await expect(thread(page).getByText('只属于陈嘉的回执')).toHaveCount(0);
  await openRow(page, '陈嘉');
  await expect(thread(page).getByRole('listitem').filter({ hasText: '只属于陈嘉的回执' })).toHaveCount(1);
  await expect(reply(page, '陈嘉')).toHaveValue('');

  const delayedSignoutPost = Promise.withResolvers<void>();
  postGate = delayedSignoutPost.promise;
  await reply(page, '陈嘉').fill('旧连接在途消息');
  await thread(page).getByRole('button', { name: '回复', exact: true }).click();
  await expect.poll(posts).toHaveLength(2);
  // Signing out is on Settings → 主机 (the station menu lists workstations only).
  await page.getByRole('button', { name: '设置', exact: true }).click();
  const settings = page.getByRole('dialog', { name: '设置', exact: true });
  await goToSettings(page, '此主机');
  await settings.getByRole('button', { name: '退出此浏览器', exact: true }).click();
  await page.getByRole('dialog', { name: '退出此浏览器？' }).getByRole('button', { name: '退出', exact: true }).click();
  await expect(panel(page).getByText('请先登录主机。')).toBeVisible();
  index = structuredClone(conversations);
  threads = new Map([[zhouId, [message('new-login', '新连接正文', '09:55')]]]);
  await signIn(page);
  await openRow(page, '周遥');
  delayedSignoutPost.resolve();
  await expect(thread(page).getByText('新连接正文')).toBeVisible();
  await expect(reply(page, '周遥')).toHaveValue('');
  await expect(thread(page).getByText('旧连接在途消息')).toHaveCount(0);
  expect(posts()).toEqual([{ to: 'target-chen', text: '只属于陈嘉的回执' }, { to: 'target-chen', text: '旧连接在途消息' }]);
});

test('project groups list member contacts and open their direct conversation', async ({ page }) => {
  await signIn(page);
  await toggle(page).click();
  const groups = panel(page).getByRole('region', { name: '项目', exact: true });
  const group = (name: string) => groups.locator('summary').filter({ hasText: name });
  await expect(group('polyforge')).toContainText('2 人');
  await expect(group('web')).toContainText('1 人');
  await expect(group('sandbox')).toContainText('0 人');
  await expect(groups.getByRole('button', { name: '陈嘉', exact: true })).toBeHidden();
  await group('sandbox').click();
  await expect(groups.getByText('暂无联系人', { exact: true })).toBeVisible();
  await group('web').click();
  await groups.getByRole('button', { name: '何澄', exact: true }).click();
  await expect(thread(page).getByRole('heading', { name: '何澄', exact: true })).toBeVisible();
  await expect(groups.getByRole('button', { name: '何澄', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await group('polyforge').click();
  await groups.getByRole('button', { name: '周遥', exact: true }).click();
  await expect(thread(page).getByText(original)).toBeVisible();
  await expect(panel(page).getByRole('region', { name: '单聊', exact: true }).getByRole('button', { name: '周遥', exact: true }))
    .toHaveAttribute('aria-pressed', 'true');
  expect(posts()).toEqual([]);
});

test('unavailable and empty responses show distinct states', async ({ page }) => {
  unavailable = '主机暂未配置团队消息。';
  await signIn(page);
  await toggle(page).click();
  await expect(panel(page).getByRole('status')).toHaveText(unavailable);
  await expect(row(page, '周遥')).toHaveCount(0);
  unavailable = undefined;
  index = [];
  await panel(page).getByRole('button', { name: '刷新团队消息', exact: true }).click();
  await expect(row(page, '周遥')).toBeVisible();
  await expect(panel(page).getByText('从右侧选择联系人或群聊')).toBeVisible();
  expect(posts()).toEqual([]);
});

const groupList = (page: Page) => panel(page).getByRole('region', { name: '群聊', exact: true });

// On a 普通屏, the design's values through ./screens.ts (it shows them at 13/12).
test.describe(`on a ${screens[0].name}`, () => {
  const [screen] = screens;
  test.use({ deviceScaleFactor: screen.deviceScaleFactor });
  test('groups: create with a name and members, write into it, and only the creator deletes it', async ({ page }, testInfo) => {
    await signIn(page);
    await toggle(page).click();
    await groupList(page).getByRole('button', { name: '建群', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: '建群' });
    const create = dialog.getByRole('button', { name: '建群', exact: true });
    // Mounted inside the 13px side panel, the dialog keeps ui/Dialog's look: 14px base, a 14px title and the 12px band
    // padding, not the panel's 13px text or its --shell-tabs-height head.
    await expect(dialog).toHaveCSS('font-size', fontSize(screen, 14));
    const head = dialog.locator('.desktop-dialog-head');
    await expect(head.getByRole('heading', { name: '建群', exact: true })).toHaveCSS('font-size', fontSize(screen, 14));
    await expect(head).toHaveCSS('padding-left', '12px');
    const panelHead = page.locator('.team-messages > header');
    await expect(panelHead).toHaveCSS('height', '32px');
    expect(await head.evaluate(element => getComputedStyle(element).height)).not.toBe('32px');
    await expect(create).toBeDisabled();
    await dialog.getByRole('textbox', { name: '群名' }).fill('发布小组');
    await expect(create).toBeDisabled();
    await dialog.getByRole('checkbox', { name: '周遥' }).check();
    await dialog.getByRole('checkbox', { name: '何澄' }).check();
    await expect(dialog.getByText('成员（2 人）')).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath('client-team-group-create-1440x980.png') });
    await create.click();
    await expect(dialog).toBeHidden();
    await expect(thread(page).getByRole('heading', { name: '发布小组', exact: true })).toBeVisible();
    await expect(thread(page).locator('.team-messages-thread-head')).toContainText('3 人');
    await expect(groupList(page).getByRole('button', { name: '发布小组', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await reply(page, '发布小组').fill('hi team');
    await thread(page).getByRole('button', { name: '发送', exact: true }).click();
    await expect(thread(page).getByRole('listitem').filter({ hasText: 'hi team' })).toHaveCount(1);
    expect(posts()).toEqual([{ conversation: 'group-3', text: 'hi team' }]);

    await thread(page).getByRole('button', { name: '删群', exact: true }).click();
    const confirm = page.getByRole('dialog', { name: '删除群「发布小组」？' });
    await expect(confirm).toHaveAccessibleDescription('群内全部消息将一并删除，所有成员都看不到。');
    // A delete confirms in red, as every delete or remove confirmation does.
    await expect(confirm.getByRole('button', { name: '确认删群', exact: true })).toHaveAttribute('data-kind', 'danger');
    await confirm.getByRole('button', { name: '确认删群', exact: true }).click();
    await expect(confirm).toBeHidden();
    await expect(thread(page).getByRole('status')).toHaveText('已删除群「发布小组」。');
    await expect(groupList(page).getByRole('button', { name: '发布小组', exact: true })).toHaveCount(0);
    expect(groupCalls()).toEqual([['POST', groupsEndpoint, { name: '发布小组', members: ['target-zhou', 'target-he'] }],
      ['DELETE', `${groupsEndpoint}/group-3`, undefined]]);
    expect(calls.filter(call => call.path.startsWith(groupsEndpoint)).every(call => call.search === scope())).toBe(true);
  });
});

test('a failed group removal keeps the confirmation open with the reason, and confirming again retries', async ({ page }) => {
  index.push({ id: 'group-mine', kind: 'group', name: '发布小组', unread: 0, createdBy: owner,
    members: [owner, contacts[0].id], memberNames: { [owner]: '我', [contacts[0].id]: '周遥' } });
  threads.set('group-mine', []);
  groupMode = 'delete-fails-once';
  await signIn(page);
  await toggle(page).click();
  await groupList(page).getByRole('button', { name: '发布小组', exact: true }).click();
  await thread(page).getByRole('button', { name: '删群', exact: true }).click();
  const confirm = page.getByRole('dialog', { name: '删除群「发布小组」？' });
  await confirm.getByRole('button', { name: '确认删群', exact: true }).click();
  await expect(confirm.getByRole('alert')).toHaveText('主机暂时无法删除群聊。');
  await expect(groupList(page).getByRole('button', { name: '发布小组', exact: true })).toBeVisible();
  await confirm.getByRole('button', { name: '重试删群', exact: true }).click();
  await expect(confirm).toBeHidden();
  await expect(thread(page).getByRole('status')).toHaveText('已删除群「发布小组」。');
  expect(groupCalls()).toEqual([['DELETE', `${groupsEndpoint}/group-mine`, undefined], ['DELETE', `${groupsEndpoint}/group-mine`, undefined]]);
});

test('建群 and 删群 close on ×, Esc or 取消 while they run: the write finishes behind them and a toast says how it ended', async ({ page }, testInfo) => {
  index.push({ id: 'group-mine', kind: 'group', name: '旧小组', unread: 0, createdBy: owner,
    members: [owner, contacts[0].id], memberNames: { [owner]: '我', [contacts[0].id]: '周遥' } });
  threads.set('group-mine', []);
  const gates = [Promise.withResolvers<void>(), Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  groupGates = gates.map(gate => gate.promise);
  await signIn(page);
  await toggle(page).click();
  await openRow(page, '周遥');

  // A group being made goes on after ×; it is listed while the panel stays on the conversation open meanwhile.
  await groupList(page).getByRole('button', { name: '建群', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '建群' });
  await dialog.getByRole('textbox', { name: '群名' }).fill('发布小组');
  await dialog.getByRole('checkbox', { name: '周遥' }).check();
  await dialog.getByRole('button', { name: '建群', exact: true }).click();
  await expect(dialog.getByRole('button', { name: '正在建群…' })).toBeDisabled();
  await expect(dialog.getByRole('button', { name: '取消' })).toBeEnabled();
  await page.screenshot({ path: testInfo.outputPath('client-team-group-create-pending.png') });
  await dialog.getByRole('button', { name: '关闭', exact: true }).click();
  await expect(dialog).toBeHidden();
  gates[0].resolve();
  await expect(page.locator('.desktop-toast')).toHaveText('已建群「发布小组」');
  await expect(groupList(page).getByRole('button', { name: '发布小组', exact: true })).toBeVisible();
  await expect(thread(page).getByRole('heading', { name: '周遥', exact: true })).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('client-team-group-create-closed.png') });

  // 取消 while another create runs: the same.
  await groupList(page).getByRole('button', { name: '建群', exact: true }).click();
  await dialog.getByRole('textbox', { name: '群名' }).fill('评审二组');
  await dialog.getByRole('checkbox', { name: '陈嘉' }).check();
  await dialog.getByRole('button', { name: '建群', exact: true }).click();
  await expect(dialog.getByRole('button', { name: '正在建群…' })).toBeDisabled();
  await dialog.getByRole('button', { name: '取消' }).click();
  await expect(dialog).toBeHidden();
  gates[1].resolve();
  await expect(page.locator('.desktop-toast')).toHaveText('已建群「评审二组」');
  await expect(groupList(page).getByRole('button', { name: '评审二组', exact: true })).toBeVisible();

  // A removal the host refuses, closed with Esc meanwhile: the reason comes as a toast, the confirmation stays closed.
  groupMode = 'delete-fails-once';
  await openRow(page, '旧小组');
  await thread(page).getByRole('button', { name: '删群', exact: true }).click();
  const confirm = page.getByRole('dialog', { name: '删除群「旧小组」？' });
  await confirm.getByRole('button', { name: '确认删群', exact: true }).click();
  await expect(confirm.getByRole('button', { name: '正在删群…' })).toBeDisabled();
  await page.keyboard.press('Escape');
  await expect(confirm).toBeHidden();
  gates[2].resolve();
  await expect(page.getByRole('alert').filter({ hasText: '主机暂时无法删除群聊' })).toHaveText('删除群「旧小组」出错：主机暂时无法删除群聊。');
  await expect(confirm).toHaveCount(0);
  await expect(groupList(page).getByRole('button', { name: '旧小组', exact: true })).toBeVisible();
  expect(groupCalls()).toEqual([
    ['POST', groupsEndpoint, { name: '发布小组', members: ['target-zhou'] }], ['POST', groupsEndpoint, { name: '评审二组', members: ['target-chen'] }],
    ['DELETE', `${groupsEndpoint}/group-mine`, undefined]]);
});

test('a deleted or left group leaves the list with a notice; sender names fall back for members who left', async ({ page }) => {
  threads.set('team-review', [
    { ...message('review-1', '已离开的成员留下的话。', '09:30'), sender: contacts[2].id },
    { ...message('review-2', '未知成员的话。', '09:31'), sender: 'usr_gone' },
    { ...message('review-3', '主机已解析的名字。', '09:32'), sender: contacts[0].id, senderName: '周遥（评审）' },
  ]);
  await signIn(page);
  await toggle(page).click();
  await openRow(page, '首期评审组');
  await expect(thread(page).getByRole('listitem').locator('.team-messages-meta strong')).toHaveText(['何澄', 'usr_gone', '周遥（评审）']);
  // Another device deletes the group (or the owner left it): the next read drops it.
  index = index.filter(item => item.id !== 'team-review');
  await thread(page).getByRole('button', { name: '← 消息列表', exact: true }).click();
  await row(page, '首期评审组').click();
  await expect(panel(page).getByRole('status').filter({ hasText: '首期评审组' }))
    .toHaveText('群「首期评审组」已被删除或你已不在群内，已从列表移除。');
  await expect(row(page, '首期评审组')).toHaveCount(0);
  await expect(groupList(page).getByText('暂无群聊')).toBeVisible();
});

test('two workspaces on one AIHub list it once, without a workspace name; one appearing keeps the draft and the open conversation', async ({ page }) => {
  await signIn(page);
  await toggle(page).click();
  await openRow(page, '周遥');
  await reply(page, '周遥').fill('多一个工作空间前的草稿');
  // A workspace added elsewhere: the shell reads the index again and the panel follows it in place.
  workspaceIndex.workspaces.push({ path: other, name: 'other', bindings: [{ profile: 'public', projects: ['web'] }, { profile: 'third', projects: ['x'] }] });
  // The list rereads by a wheel pulled past its top (the station menu has no refresh item).
  const list = page.getByLabel('会话列表', { exact: true });
  await list.evaluate(el => { el.scrollTop = 0; });
  await list.hover();
  await page.waitForTimeout(350);
  await page.mouse.wheel(0, -120);
  await expect.poll(async () => await scopeChoices(panel(page), 'AIHub')).toEqual({ '': ['public', 'lab', 'third'] });
  await expect(scopeButton(panel(page), 'AIHub')).toHaveAttribute('title', 'public');
  await expect(thread(page).getByRole('heading', { name: '周遥', exact: true })).toBeVisible();
  await expect(reply(page, '周遥')).toHaveValue('多一个工作空间前的草稿');
  expect(posts()).toEqual([]);
});

test('the AIHub follows the session\'s workspace until the owner picks one', async ({ page }) => {
  // The session's workspace is not the first one, and its AIHub not the first in the list.
  workspaceIndex.workspaces.unshift({ path: other, name: 'other', bindings: [{ profile: 'lab', projects: ['lab'] }] });
  try {
    await signIn(page);
    await rail(page).getByRole('button', { name: 'Pi 历史 Pi', exact: true }).click();
    await expect(selectedPane(page)).toBeVisible();
    await toggle(page).click();
    await expect(scopeButton(panel(page), 'AIHub')).toHaveText('public');
    await expect(row(page, '周遥')).toBeVisible();
    expect(await scopeChoices(panel(page), 'AIHub')).toEqual({ '': ['lab', 'public'] });
    await pickScope(panel(page), 'lab', { label: 'AIHub' });
    await expect(panel(page).getByText('暂无联系人或会话', { exact: true })).toBeVisible();
    await rail(page).getByRole('button', { name: 'Claude 历史 Claude Code', exact: true }).click();
    await expect(scopeButton(panel(page), 'AIHub')).toHaveText('lab');
  } finally { workspaceIndex.workspaces.shift(); }
});

test('the panel reads one AIHub; another one is read on its own', async ({ page }) => {
  await signIn(page);
  await toggle(page).click();
  await expect(row(page, '周遥')).toBeVisible();
  expect(await scopeChoices(panel(page), 'AIHub')).toEqual({ '': ['public', 'lab'] });
  await expect(scopeButton(panel(page), 'AIHub')).toHaveText('public');
  await pickScope(panel(page), 'lab', { label: 'AIHub' });
  await expect(panel(page).getByText('暂无联系人或会话', { exact: true })).toBeVisible();
  await expect(row(page, '周遥')).toHaveCount(0);
  expect(teamCalls().map(call => call.search)).toEqual([scope(), scope('lab')]);
});

// Work item links need App.tsx to pass onOpenWorkItem; the harness mounts the panel with it.
test.describe('work item references', () => {
  let vite: Awaited<ReturnType<typeof viteHarness>>;
  let harness: string;
  test.beforeAll(async ({}, testInfo) => {
    vite = await viteHarness('test/team-memory-fixture.tsx', join(testInfo.project.outputDir, 'team-vite-cache'));
    harness = `${vite.origin}/test/team-memory-fixture.html`;
  });
  test.afterAll(async () => { await vite?.close(); });

  test('message references open work items; only mapped project slugs and wi IDs link', async ({ page }) => {
    await page.route('**/api/workspaces', route => route.fulfill({ json: { ...workspaceIndex,
      workspaces: [{ ...workspaceIndex.workspaces[0], path: '/workspace/polyforge' }] } }));
    await page.route('**/api/client-state', route => route.fulfill({ json: { state: {} } }));
    let readFails = true;
    const readBodies: unknown[] = [];
    await page.route('**/api/team-messages**', route => {
      const { pathname } = new URL(route.request().url());
      if (pathname === endpoint) return route.fulfill({ json: {
        owner, contacts: [contacts[0]], projects: [{ name: 'polyforge', members: [contacts[0].id] }],
        conversations: [{ id: zhouId, kind: 'direct', peer: contacts[0].id, name: contacts[0].name, unread: 2 }],
      } });
      if (pathname.endsWith('/read')) {
        readBodies.push(route.request().postDataJSON());
        return readFails ? route.fulfill({ status: 502, json: { error: '无法标记会话已读。' } }) : route.fulfill({ json: { unread: 0 } });
      }
      return route.fulfill({ json: { unread: 2, newestSeq: 9, messages: [
        message('ref-1', '请看 polyforge#286 和 wi_abc123；C#1、other#7、wi_bad-id 不是工单。', '09:38', false, 'polyforge#286'),
      ] } });
    });
    await page.goto(harness);
    const unread = page.getByRole('status', { name: '未读总数' });
    await expect(unread).toHaveText('2');
    // The read acknowledgement fails upstream: the server count stays.
    await openRow(page, '周遥');
    await expect.poll(() => readBodies).toEqual([{ seq: 9 }]);
    await expect(row(page, '周遥')).toHaveAccessibleDescription('2 条未读');
    readFails = false;
    await panel(page).getByRole('button', { name: '刷新团队消息', exact: true }).click();
    await expect(unread).toHaveText('0');
    expect(readBodies).toEqual([{ seq: 9 }, { seq: 9 }]);

    const bubble = thread(page).getByRole('listitem');
    await expect(bubble.getByRole('button', { name: /^(polyforge#286|wi_abc123)$/ })).toHaveCount(3);
    for (const text of ['C#1', 'other#7', 'wi_bad']) await expect(bubble.getByRole('button', { name: text })).toHaveCount(0);
    await bubble.getByRole('button', { name: 'wi_abc123', exact: true }).click();
    await bubble.getByRole('button', { name: 'polyforge#286', exact: true }).first().click();
    await bubble.locator('.team-messages-actions').getByRole('button', { name: 'polyforge#286', exact: true }).click();
    await expect(page.getByRole('status', { name: '打开的工单' })).toHaveText('wi_abc123 polyforge#286 polyforge#286');
  });
});

test('a read the host never answers is the connection bar\'s to say; one the host answers wrongly says so in Chinese', async ({ page }) => {
  await page.route(url => url.pathname === endpoint, route => route.abort('internetdisconnected'));
  await signIn(page);
  await toggle(page).click();
  await page.waitForTimeout(1_000);
  await expect(panel(page).getByRole('alert')).toHaveCount(0);
  await expect(panel(page)).not.toContainText('无法连接主机');
  // The host answers again (wrongly): the panel reads by itself once the connection is back, and says what it got.
  await page.unroute(url => url.pathname === endpoint);
  await page.route(url => url.pathname === endpoint, route => route.fulfill({ status: 200, contentType: 'application/json', body: '{"owner":' }));
  await expect(panel(page).getByRole('alert')).toHaveText('主机返回了无效的响应。', { timeout: 20_000 });
});

test('the inbox reads again every 15 seconds while the page is visible: a new message shows without 刷新', async ({ page }) => {
  await page.clock.install();
  await page.reload();
  await signIn(page);
  await toggle(page).click();
  await openRow(page, '陈嘉');
  await expect(row(page, '周遥')).toHaveAccessibleDescription('2 条未读');
  const listReads = () => calls.filter(call => call.method === 'GET' && call.path === endpoint).length;
  const before = listReads();
  index.find(item => item.id === zhouId)!.unread = 3;
  threads.get('team-chen')!.push(message('chen-2', '回归报告已上传。', '09:45'));
  await page.clock.fastForward(15_000);
  await expect.poll(listReads).toBeGreaterThan(before);
  await expect(row(page, '周遥')).toHaveAccessibleDescription('3 条未读');
  await expect(thread(page).getByText('回归报告已上传。', { exact: true })).toBeVisible();
});

test('the reply box continues a Markdown list on Enter and an empty item ends it', async ({ page }) => {
  await signIn(page);
  await toggle(page).click();
  await openRow(page, '周遥');
  const box = reply(page, '周遥');
  await box.pressSequentially('- 远端连接');
  await box.press('Enter');
  await expect(box).toHaveValue('- 远端连接\n- ');
  await box.pressSequentially('工单问答');
  await box.press('Enter');
  await box.press('Enter');
  await expect(box).toHaveValue('- 远端连接\n- 工单问答\n');
  expect(posts()).toEqual([]);
});

// One row at the top (the tabs, 团队's AIHub, 刷新, ×), and nothing in it moves when the tab changes; on a
// phone (390, 360 px) and in the narrowest and the widest panel too, nothing running past the panel.
for (const [name, width, panelWidth] of [['desktop', 1440], ['1280', 1280], ['narrowest', 1440, 'Home'], ['widest', 1440, 'End'],
  ['390', 390], ['360', 360]] as const) {
  test(`the head is one row and stays put when the tab changes (${name})`, async ({ page }, testInfo) => {
    if (width !== 1440) await page.setViewportSize({ width, height: 844 });
    workspaceIndex.workspaces.push({ path: other, name: 'other', bindings: [{ profile: 'an-aihub-with-a-rather-long-name', projects: ['x'] }] });
    index[0].unread = 120;
    localAgents[0].name = '一个名字特别长的会话，长到这一行怎么也放不下，还带着没有空格的英文 averyveryverylongwordwithoutanyspaces';
    await signIn(page);
    await toggle(page).click();
    if (panelWidth) await page.getByRole('separator', { name: '调整右栏宽度', exact: true }).press(panelWidth);
    await pickScope(panel(page), 'an-aihub-with-a-rather-long-name', { label: 'AIHub' });
    const box = async (target: ReturnType<Page['locator']>) => (await target.boundingBox())!;
    const head = panel(page).locator('header');
    const items = () => Promise.all([head, panel(page).getByRole('tab', { name: '团队', exact: true }), localTab(page),
      panel(page).getByRole('button', { name: /^刷新/ }), panel(page).getByRole('button', { name: '关闭团队消息栏', exact: true }),
      panel(page).locator('.team-messages-columns:visible')].map(box));
    const inOrder = (row: { x: number; y: number; width: number; height: number }[]) => {
      const [bar, ...parts] = row;
      for (const [i, part] of parts.entries()) {
        expect(part.y).toBeGreaterThanOrEqual(bar.y);
        expect(part.y + part.height).toBeLessThanOrEqual(bar.y + bar.height + 0.5);
        expect(part.x).toBeGreaterThanOrEqual(i ? parts[i - 1].x + parts[i - 1].width - 0.5 : bar.x);
        expect(part.x + part.width).toBeLessThanOrEqual(bar.x + bar.width + 0.5);
      }
    };
    const fits = () => panel(page).evaluate(node => [node, ...node.querySelectorAll('header, .team-messages-contact-list, .team-messages-stream')]
      .every(part => part.scrollWidth <= part.clientWidth));
    // The AIHub's own list is empty: read the first one, whose columns show.
    await pickScope(panel(page), 'public', { label: 'AIHub' });
    await expect(row(page, '周遥')).toBeVisible();
    const team = await items();
    const picker = await box(scopeButton(panel(page), 'AIHub'));
    inOrder([team[0], team[1], team[2], picker, team[3], team[4]]);
    // 团队's AIHub right after the tabs, 刷新 and × at the right end; the conversation starts right below.
    expect(picker.x - (team[2].x + team[2].width)).toBeLessThanOrEqual(12);
    expect(team[0].x + team[0].width - (team[4].x + team[4].width)).toBeLessThanOrEqual(8);
    expect(team[5].y - (team[0].y + team[0].height)).toBeLessThanOrEqual(1);
    expect(await fits()).toBe(true);
    if (width === 1440 && !panelWidth) expect(team[0].height).toBe(32);
    await localTab(page).click();
    await expect(scopeButton(panel(page), 'AIHub')).toHaveCount(0);
    await expect(localSessions(page)).toHaveCount(2);
    expect(await items()).toEqual(team);
    await localSessions(page).nth(1).click();
    expect(await fits()).toBe(true);
    await panel(page).screenshot({ path: testInfo.outputPath(`messages-head-${name}.png`) });
  });
}

test('the tabs look as the settings\' segmented choices do', async ({ page }) => {
  await signIn(page);
  await toggle(page).click();
  const look = (target: ReturnType<Page['locator']>) => target.evaluate(node => {
    const { color, backgroundColor, fontSize, fontWeight, borderRadius, borderTopWidth } = getComputedStyle(node);
    return { color, backgroundColor, fontSize, fontWeight, borderRadius, borderTopWidth };
  });
  const tabs = panel(page).getByRole('tablist', { name: '消息类型', exact: true });
  await expect(tabs.getByRole('tab', { name: '团队', exact: true })).toHaveAttribute('aria-selected', 'true');
  const [chosen, plain] = [await look(tabs.getByRole('tab').nth(0)), await look(tabs.getByRole('tab').nth(1))];
  await rail(page).getByRole('button', { name: '设置', exact: true }).click();
  const choice = page.getByRole('dialog', { name: '设置', exact: true }).locator('.pf-inline-segments').first();
  await expect(choice).toBeVisible();
  expect(chosen).toEqual(await look(choice.locator('label[data-checked]')));
  expect(plain).toEqual(await look(choice.locator('label:not([data-checked])').first()));
});

test('without an AIHub 团队 says so and 本机 works', async ({ page }) => {
  await page.route('**/api/workspaces', route => route.fulfill({ json: { ...workspaceIndex, workspaces: [{ path: home, name: 'fixture', bindings: [] }] } }));
  await signIn(page);
  await toggle(page).click();
  await expect(panel(page).getByRole('status')).toHaveText('工作空间均未配置 AIHub · 项目');
  await expect(panel(page).getByRole('group', { name: '数据范围' })).toHaveCount(0);
  await expect(panel(page).getByRole('button', { name: '刷新团队消息', exact: true })).toBeEnabled();
  await localTab(page).click();
  await expect(localSessions(page)).toHaveCount(2);
  expect(teamCalls()).toEqual([]);
});

test('a tab keeps its draft and its open conversation, and 团队 its unread count, while the other one shows', async ({ page }) => {
  await page.clock.install();
  await page.reload();
  await signIn(page);
  await toggle(page).click();
  const teamTab = panel(page).getByRole('tab', { name: '团队', exact: true });
  await expect(teamTab).toHaveAccessibleDescription('3 条未读');
  await openRow(page, '陈嘉');
  await reply(page, '陈嘉').fill('团队草稿');
  await localTab(page).click();
  await localSessions(page).nth(1).click();
  await localThread(page).getByRole('textbox').fill('本机草稿');
  // A message for the conversation 团队 left open: it is not on screen, so it stays unread and counts.
  threads.get('team-chen')!.push(message('chen-2', '回归报告已上传。', '09:45'));
  index.find(item => item.id === 'team-chen')!.unread = 1;
  await page.clock.fastForward(15_000);
  await expect(teamTab).toHaveAccessibleDescription('4 条未读');
  expect(reads()).toEqual([]);
  await teamTab.click();
  await expect(reply(page, '陈嘉')).toHaveValue('团队草稿');
  await expect(teamTab).toHaveAccessibleDescription('3 条未读');
  expect(reads()).toHaveLength(1);
  await localTab(page).click();
  await expect(localThread(page).getByRole('textbox')).toHaveValue('本机草稿');
});

test.describe('on a phone', () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  test('刷新页面 asks before it loses an unsent team or local message, and no more once the box is empty', async ({ page }) => {
    await signIn(page);
    const ask = page.getByRole('dialog', { name: '刷新页面？', exact: true });
    const refreshPage = async () => {
      await page.getByRole('button', { name: '会话导航', exact: true }).click();
      await rail(page).getByRole('button', { name: '刷新页面', exact: true }).click();
    };
    const asked = async () => {
      await refreshPage();
      await expect(ask).toContainText('还没发出或保存，刷新后会丢：团队消息。');
      await ask.getByRole('button', { name: '取消', exact: true }).click();
      await page.keyboard.press('Escape');
      await expect(rail(page)).toBeHidden();
    };
    await toggle(page).click();
    await openRow(page, '陈嘉');
    await reply(page, '陈嘉').fill('团队草稿');
    // Another conversation is open by now, and the panel is closed: the draft is still there to lose.
    await openRow(page, '周遥');
    await toggle(page).click();
    await asked();
    await toggle(page).click();
    await openRow(page, '陈嘉');
    await reply(page, '陈嘉').fill('');
    await localTab(page).click();
    await localSessions(page).nth(1).click();
    await localThread(page).getByRole('textbox').fill('本机草稿');
    await toggle(page).click();
    await asked();
    await toggle(page).click();
    await localThread(page).getByRole('textbox').fill('');
    await toggle(page).click();
    const loaded = page.waitForEvent('load');
    await refreshPage();
    await loaded;
  });
});

/** Plays the page going to the background (`hidden`) or coming back (`visible`), as the browser reports it. */
async function setVisibility(page: Page, state: 'hidden' | 'visible') {
  await page.evaluate(value => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => value });
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => value === 'hidden' });
    document.dispatchEvent(new Event('visibilitychange'));
  }, state);
}

// CU10: a hidden page polls nothing; shown again, it reads at once instead of waiting for the next 15 s.
test('a hidden page does not read the inbox; shown again, it reads at once', async ({ page }) => {
  await page.clock.install();
  await page.reload();
  await signIn(page);
  await toggle(page).click();
  await expect(row(page, '周遥')).toHaveAccessibleDescription('2 条未读');
  const listReads = () => calls.filter(call => call.method === 'GET' && call.path === endpoint).length;
  await setVisibility(page, 'hidden');
  const before = listReads();
  index.find(item => item.id === zhouId)!.unread = 3;
  await page.clock.fastForward(45_000);
  await page.waitForTimeout(500);
  expect(listReads()).toBe(before);
  await expect(row(page, '周遥')).toHaveAccessibleDescription('2 条未读');
  await setVisibility(page, 'visible');
  await expect.poll(listReads, { timeout: 3_000 }).toBeGreaterThan(before);
  await expect(row(page, '周遥')).toHaveAccessibleDescription('3 条未读');
});


test('本机 opens a session, replies to its message and shows how sending went, no ID or address on screen', async ({ page }) => {
  await signIn(page);
  await toggle(page).click();
  await localTab(page).click();
  await panel(page).getByRole('button', { name: '刷新本机消息', exact: true }).click();
  // Two sessions of one name: the address tells them apart in the tooltip and to a screen reader, not on screen.
  await expect(localSessions(page)).toHaveCount(2);
  await expect(localSessions(page).nth(0)).toHaveAccessibleDescription(localAddressB);
  await expect(localSessions(page).nth(0)).toContainText('运行中');
  const session = localSessions(page).nth(1);
  await expect(session).toHaveAccessibleDescription(localAddressA);
  await expect(session).toContainText('来自本机 Agent 的来信');
  await session.click();
  const thread = localThread(page);
  await expect(thread.getByRole('heading', { name: '同名实例', exact: true })).toBeVisible();
  await expect(thread.getByRole('listitem')).toContainText('来自本机 Agent 的来信');
  await thread.getByRole('button', { name: '回信', exact: true }).click();
  await expect(thread.getByRole('status')).toContainText('回复 同名实例：来自本机 Agent 的来信');
  await thread.getByRole('textbox', { name: '给 同名实例 的本机消息', exact: true }).fill('收到来信');
  await thread.getByRole('button', { name: '发送', exact: true }).click();
  await expect(thread.getByText('收到来信', { exact: true })).toBeVisible();
  await expect(thread.locator('.team-messages-status')).toHaveText('已送达');
  const replyCall = calls.find(call => call.path === '/api/local-messages/reply');
  expect(replyCall?.input).toEqual({ id: 'local-in-1', text: '收到来信' });
  await thread.getByRole('textbox', { name: '给 同名实例 的本机消息', exact: true }).fill('普通本机消息');
  await thread.getByRole('button', { name: '发送', exact: true }).click();
  await expect(thread.getByText('普通本机消息', { exact: true })).toBeVisible();
  expect(calls.find(call => call.path === '/api/local-messages' && call.method === 'POST')?.input)
    .toEqual({ to: localAddressA, text: '普通本机消息' });
  expect(calls.filter(call => call.path.startsWith('/api/local-')).every(call => call.search === '')).toBe(true);
  expect(await panel(page).innerText()).not.toMatch(internals);
});

for (const width of [1440, 390]) test(`13 or 40 reminders are one row: the list and the conversation stay at the top; opened they are one card per kind (${width})`, async ({ page }, testInfo) => {
  await page.setViewportSize({ width, height: 844 });
  localMail.push(...Array.from({ length: 12 }, (_, n) => waitReminder(n + 1)));
  await signIn(page);
  await expect(toggle(page)).toHaveAccessibleDescription('16 条未读');
  await toggle(page).click();
  await expect(localTab(page)).toHaveAccessibleDescription('13 条未读');
  await localTab(page).click();
  const reminders = localList(page).getByRole('button', { name: '系统提醒', exact: true });
  await expect(reminders).toHaveAccessibleDescription('13 条未读');
  await expect(reminders).toContainText('12 张票提交后一直没开跑');
  // The columns start right under the head and fill the panel, the sessions in view under the one row.
  const box = async (target: ReturnType<Page['locator']>) => (await target.boundingBox())!;
  const whole = await box(panel(page));
  const head = await box(panel(page).locator('header'));
  const atTop = async () => {
    for (const part of [localList(page), localThread(page)]) {
      const rect = await box(part);
      expect(rect.y - (head.y + head.height)).toBeLessThanOrEqual(1);
      expect(Math.abs(rect.y + rect.height - (whole.y + whole.height))).toBeLessThanOrEqual(1);
    }
    expect((await box(reminders)).y - head.y).toBeLessThan(60);
    await expect(localSessions(page).first()).toBeInViewport();
  };
  await atTop();
  expect(acks()).toEqual([]);

  await reminders.click();
  const cards = localThread(page).getByRole('group');
  await expect(cards).toHaveCount(2);
  await expect(cards.nth(0)).toContainText('12 张票提交后一直没开跑');
  await expect(cards.nth(0).getByRole('listitem')).toHaveCount(12);
  await expect(cards.nth(0).getByRole('listitem').first()).toHaveText('polyforge#1主机没有空位');
  await expect(cards.nth(1)).toContainText('1 条回复没有送到');
  await expect(cards.nth(1).getByRole('listitem')).toBeHidden();
  await cards.nth(1).getByText('1 条回复没有送到').click();
  await expect(cards.nth(1).getByRole('listitem')).toHaveText('会话「同名实例」没有收到');
  // Shown, they are read; there is nothing to answer.
  await expect(reminders).not.toHaveAccessibleDescription(/未读/);
  await expect(localTab(page)).not.toHaveAccessibleDescription(/未读/);
  await expect(toggle(page)).toHaveAccessibleDescription('3 条未读');
  expect(acks().sort()).toEqual(localMail.filter(mail => mail.notice).map(mail => mail.id).sort());
  await expect(localThread(page).getByRole('textbox')).toHaveCount(0);
  await atTop();
  expect(await panel(page).innerText()).not.toMatch(internals);
  await panel(page).screenshot({ path: testInfo.outputPath(`messages-reminders-${width}.png`) });

  // 40 of them read again: still one row, the new ones read at once as they are on screen.
  localMail.push(...Array.from({ length: 28 }, (_, n) => waitReminder(n + 13)));
  await panel(page).getByRole('button', { name: '刷新本机消息', exact: true }).click();
  await expect(cards.nth(0)).toContainText('40 张票提交后一直没开跑');
  await expect(localTab(page)).not.toHaveAccessibleDescription(/未读/);
  await atTop();
  expect(await panel(page).evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
});

test('a reminder opens its ticket; an old one keeps its whole sentence; the last one gone, the row goes too', async ({ page }) => {
  localMail = [waitReminder(1), waitReminder(2, { slug: undefined, reason: undefined, text: '这张票提交后一直没开跑' }),
    { ...waitReminder(3), id: 'failure:gone-1', ref: undefined, from: 'session:eeeeeeee-1111-4111-8111-111111111111' },
    { ...waitReminder(4), id: 'failure:gone-2', ref: undefined, from: 'session:ffffffff-1111-4111-8111-111111111111' }];
  await signIn(page);
  await toggle(page).click();
  await localTab(page).click();
  const reminders = localList(page).getByRole('button', { name: '系统提醒', exact: true });
  await reminders.click();
  const cards = localThread(page).getByRole('group');
  await expect(cards.nth(0).getByRole('listitem')).toHaveText(['polyforge#1主机没有空位', 'wi_wait2这张票提交后一直没开跑']);
  await cards.nth(1).locator('summary').click();
  await expect(cards.nth(1).getByRole('listitem')).toHaveText('一个已经不在的会话（2 条）');
  await cards.nth(0).getByRole('button', { name: 'polyforge#1', exact: true }).click();
  await expect(page.getByRole('main', { name: '工作', exact: true })).toBeVisible();
  await rail(page).getByRole('button', { name: 'Pi 历史 Pi', exact: true }).click();
  if (!await panel(page).isVisible()) await toggle(page).click();
  // The tickets started and the host took the reminders back.
  localMail = [];
  await panel(page).getByRole('button', { name: '刷新本机消息', exact: true }).click();
  await expect(reminders).toHaveCount(0);
  await expect(localThread(page)).toHaveText('从右侧选一个');
});

test('of 600 sessions the list shows those that run or have mail; the search finds the others by the sidebar\'s name', async ({ page }) => {
  localAgents = [...Array.from({ length: 600 }, (_, n) => localAgent(`agent:${String(n).padStart(8, '0')}-3333-4333-8333-333333333333@localhost`, `旧会话 ${n}`)),
    // A session nobody named goes by its first message, as the host lists it in the sidebar.
    localAgent('agent:eeeeeeee-3333-4333-8333-333333333333@localhost', '帮我看看登录为什么失败'),
    ...localAgents, localAgent('agent:99999999-3333-4333-8333-333333333333@localhost', '主人写过信的', { mailed: true })];
  await signIn(page);
  await toggle(page).click();
  await localTab(page).click();
  const names = () => localSessions(page).evaluateAll(rows => rows.map(item => item.getAttribute('aria-label')));
  await expect(localSessions(page)).toHaveCount(3);
  // What runs comes first, then the latest mail.
  expect(await names()).toEqual(['同名实例', '同名实例', '主人写过信的']);
  const search = localList(page).getByRole('searchbox', { name: '找其他会话', exact: true });
  await search.fill('登录');
  await expect(localSessions(page)).toHaveCount(1);
  await expect(localSessions(page)).toHaveAccessibleName('帮我看看登录为什么失败');
  await localSessions(page).click();
  await search.fill('旧会话 59');
  await expect(localSessions(page)).toHaveCount(11);
  await search.fill('没有这个');
  await expect(localList(page).getByText('没有找到', { exact: true })).toBeVisible();
  // Written to, the session found stays in the list.
  await search.fill('');
  await localThread(page).getByRole('textbox', { name: '给 帮我看看登录为什么失败 的本机消息', exact: true }).fill('看到了吗');
  await localThread(page).getByRole('button', { name: '发送', exact: true }).click();
  await expect(localThread(page).getByRole('listitem')).toContainText('看到了吗');
  await localSessions(page).filter({ hasText: '主人写过信的' }).click();
  await expect(localSessions(page).filter({ hasText: '帮我看看登录为什么失败' })).toContainText('你：看到了吗');
  expect(await panel(page).innerText()).not.toMatch(internals);
});

for (const width of [1440, 390]) test(`letters from a step or a ticket butler count as unread until shown, name their ticket and take a reply (${width})`, async ({ page }) => {
  await page.setViewportSize({ width, height: 844 });
  const letter = { to: 'user:owner@localhost', read: false, status: 'delivered' };
  localMail.push(
    { ...letter, id: 'letter-butler', from: 'session:cccccccc-1111-4111-8111-111111111111', source: 'butler', workItem: 'wi_shop12', slug: 'shop#12', text: '收尾好了，请看一眼结果', at: at('09:55') },
    { ...letter, id: 'letter-step', from: 'session:dddddddd-1111-4111-8111-111111111111', source: 'step', ref: { wi: 'wi_shop15' }, dispatch: { step: 'review' }, text: '另一张票的接口也要改', at: at('09:56') });
  const teamUnread = conversations.reduce((sum, row) => sum + row.unread, 0);
  await signIn(page);
  // The two letters and the reminder.
  await expect(toggle(page)).toHaveAccessibleDescription(`${teamUnread + 3} 条未读`);
  await toggle(page).click();
  const tab = localTab(page);
  await expect(tab).toHaveAccessibleDescription('3 条未读');
  await tab.click();
  const others = panel(page).getByRole('button', { name: '来信', exact: true });
  await expect(others).toHaveAccessibleDescription('2 条未读');
  expect(calls.filter(call => call.path === '/api/inbox/ack')).toEqual([]);
  await others.click();
  const items = panel(page).getByRole('list', { name: '本机消息记录' }).getByRole('listitem');
  await expect(items).toHaveCount(2);
  await expect(items.nth(0)).toContainText('票管家');
  await expect(items.nth(0).getByRole('button', { name: 'shop#12', exact: true })).toBeVisible();
  await expect(items.nth(1)).toContainText('步骤 review');
  // A letter that names its ticket by the ID only: a link without the ID.
  await expect(items.nth(1).getByRole('button', { name: '工单', exact: true })).toBeVisible();
  expect(await panel(page).innerText()).not.toMatch(internals);
  await expect(others).not.toHaveAttribute('aria-description');
  await expect(tab).toHaveAccessibleDescription('1 条未读');
  expect(calls.filter(call => call.path === '/api/inbox/ack').map(call => call.input)).toEqual([{ id: 'letter-butler' }, { id: 'letter-step' }]);
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/letters-${width}.png` });
  await items.nth(0).getByRole('button', { name: '回信', exact: true }).click();
  await panel(page).getByRole('textbox', { name: '给 票管家 的本机消息', exact: true }).fill('看过了，可以');
  await panel(page).getByRole('button', { name: '发送', exact: true }).click();
  await expect(items).toHaveCount(3);
  expect(calls.find(call => call.path === '/api/local-messages/reply')?.input).toEqual({ id: 'letter-butler', text: '看过了，可以' });
});

test('paired device keeps team messages and requests no local agent controls', async ({ page, context }) => {
  await context.addCookies([{ name: 'pi_web_session', value: 'fixture.token', url: origin }]);
  await page.route('**/api/web-auth', route => route.request().method() === 'GET'
    ? route.fulfill({ json: { enabled: true, authenticated: true, device: { id: 'device-1', name: 'Phone' } } }) : route.fallback());
  await page.reload();
  await expect(toggle(page)).toBeVisible();
  await toggle(page).click();
  await expect(row(page, '周遥')).toBeVisible();
  await expect(panel(page).getByRole('tab', { name: '本机', exact: true })).toHaveCount(0);
  await panel(page).getByRole('button', { name: '关闭团队消息栏', exact: true }).click();
  await page.getByRole('button', { name: '文件', exact: true }).click();
  await toggle(page).click();
  await expect(row(page, '周遥')).toBeVisible();
  expect(calls.filter(call => call.path.startsWith('/api/local-'))).toEqual([]);
});


test('quoting a direct message previews, cancels, and sends reply_to only for the quoted reply', async ({ page }) => {
  await signIn(page);
  await toggle(page).click();
  await openRow(page, '周遥');
  const bubble = thread(page).getByRole('listitem').filter({ hasText: original });
  await bubble.getByRole('button', { name: '回复此消息', exact: true }).click();
  await expect(thread(page).getByRole('status').filter({ hasText: '回复 周遥：' })).toBeVisible();
  await thread(page).getByRole('button', { name: '取消回复', exact: true }).click();
  await expect(thread(page).getByRole('status').filter({ hasText: '回复 周遥：' })).toHaveCount(0);
  await reply(page, '周遥').fill('普通消息');
  await thread(page).getByRole('button', { name: '回复', exact: true }).click();
  await expect.poll(() => posts()).toEqual([{ to: 'target-zhou', text: '普通消息' }]);
  await bubble.getByRole('button', { name: '回复此消息', exact: true }).click();
  await reply(page, '周遥').fill('引用回复');
  await thread(page).getByRole('button', { name: '回复', exact: true }).click();
  await expect.poll(() => posts()).toEqual([{ to: 'target-zhou', text: '普通消息' }, { to: 'target-zhou', text: '引用回复', reply_to: 'zhou-1' }]);
  await expect(thread(page).getByRole('status').filter({ hasText: '回复 周遥：' })).toHaveCount(0);
  await openRow(page, '首期评审组');
  await expect(thread(page).getByRole('button', { name: '回复此消息', exact: true })).toHaveCount(0);
});
