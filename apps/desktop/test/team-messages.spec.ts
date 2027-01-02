// carries: packages/ui/src/messaging/TeamMessages.tsx, packages/ui/src/messaging/Liaison.tsx, packages/ui/src/messaging/message-drafts.ts, packages/ui/src/messaging/DraftStrip.tsx, packages/ui/src/messaging/GroupMembers.tsx, packages/ui/src/messaging/team-request.ts, packages/ui/src/session/SessionPickPopover.tsx, packages/ui/src/messaging/parts.tsx, packages/ui/src/messaging/ChatImages.tsx, packages/ui/src/kit/image-attachments.ts, packages/ui/src/kit/AttachmentList.tsx, packages/ui/src/kit/attachment-list.css, packages/ui/src/messaging/stream-end.ts, packages/ui/src/kit/FoldedMarkdown.tsx, packages/ui/src/kit/as-written.ts, packages/ui/src/messaging/work-refs.ts, packages/ui/src/kit/plain-lines.ts, packages/ui/src/kit/work-ref.ts, apps/desktop/src/renderer/session-chooser.tsx, packages/ui/src/messaging/team-messages.css, apps/desktop/src/renderer/App.tsx, apps/desktop/src/renderer/useDesktop.tsx, apps/desktop/src/renderer/pages/*, packages/ui/src/kit/client-state.ts, packages/ui/src/kit/markdown-list-continuation.ts
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { json, signIn, tlsFixture } from './page-fixture.ts';
import { button, expectFinger, iconButton } from './finger-target.ts';
import type { MessageDraft } from '@polyforge/contract/host';
import { goToSettings } from './settings-nav.ts';
import { screenshot } from './chat-pictures.ts';
import { expectScopeWorkspace, pickScope, scopeButton, scopeChoices } from './scope-picker.ts';
import { viteHarness } from './vite-harness.ts';
import { fontSize, screens } from './screens.ts';

const endpoint = '/api/team-messages';
const groupsEndpoint = '/api/team-groups';
const imagesEndpoint = '/api/team-message-images';
const zhouId = 'team/zhou #1';
const owner = 'target-me';
const home = '/fixture/work';
const other = '/fixture/other';
const workspaceIndex = { root: '/workspace', hostRoot: null, unregistered: [], cells: [], workspaces: [
  { path: home, name: 'fixture', bindings: [{ profile: 'public', projects: ['polyforge', 'web', 'sandbox'] }, { profile: 'lab', projects: ['lab'] }] },
] };
const scope = (profile = 'public') => `?${new URLSearchParams({ profile })}`;
const fixedDate = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' }).format(new Date());
const at = (time: string) => `${fixedDate}T${time}:00+08:00`;
type Message = { id: string; text: string; createdAt: string; mine: boolean; aboutWi?: string; replyTo?: string; aiDrafted?: true; sender?: string; senderName?: string;
  images?: { id: string; mime: string; size: number; deleted?: true }[] };
const message = (id: string, text: string, time: string, mine = false, aboutWi?: string): Message => ({
  id, text, createdAt: at(time), mine, aboutWi,
});
const original = '我整理了首期验收项，先核对 Linux Web、远端连接和工单问答。';
const multiline = '你看一下「消息」放进统一侧栏后，手机上能不能顺手完成回复？\n\n  保留原文末尾空格  ';
const contacts = [{ id: 'target-zhou', name: '周遥' }, { id: 'target-chen', name: '陈嘉' }, { id: 'target-he', name: '何澄' }];
type Preview = { text: string; createdAt: string; mine: boolean };
type Conversation = { id: string; kind: 'direct' | 'group'; peer?: string; name: string; unread: number; last?: Preview;
  members?: string[]; memberNames?: Record<string, string>; createdBy?: string; slack?: 'on' | 'off' };
const conversations: Conversation[] = [
  { id: zhouId, kind: 'direct', peer: contacts[0].id, name: contacts[0].name, unread: 2, last: { text: '收到，谢谢。', createdAt: at('09:42'), mine: true } },
  { id: 'team-chen', kind: 'direct', peer: contacts[1].id, name: contacts[1].name, unread: 0,
    last: { text: '连接与模型设置的回归已经跑完。', createdAt: at('09:40'), mine: false } },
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

let origin: string;
let index: typeof conversations;
let threads: typeof histories;
let calls: { method?: string; path: string; search: string; cookie: boolean; auth?: string; input?: unknown }[];
let groupMode: 'ok' | 'delete-fails-once' | 'refuses-removal' | 'refuses-slack';
let mode: 'success' | 'unknown' | 'lost' | 'rejected';
let unavailable: string | undefined;
let failDetail: string | undefined;
let detailGates: Map<string, Promise<void>>;
let postGate: Promise<void> | undefined;
let groupGates: Promise<void>[];
type Reply = MessageDraft & { messages: { id: string; from: string; text: string; images?: string[] }[] };
let replies: Reply[];
let refuses: string | undefined;
let pairedDevice: boolean;
let pictures: Map<string, { mime: string; bytes: Buffer }>;
let imageGate: Promise<void> | undefined;
let lab: { conversations: Conversation[]; down?: true };
const teamCalls = () => calls.filter(call => !call.path.startsWith('/api/agent-rounds') && !call.path.startsWith('/api/message-drafts'));
const toggle = (page: Page) => page.getByRole('button', { name: '团队消息', exact: true });
const panel = (page: Page) => page.getByRole('complementary', { name: '团队消息', exact: true });
const thread = (page: Page) => panel(page).getByRole('region', { name: '消息对话', exact: true });
const row = (page: Page, name: string) => panel(page).getByRole('button', { name, exact: true });
const reply = (page: Page, name: string) => thread(page).getByRole('textbox', { name: `给 ${name} 的消息`, exact: true });
const bubble = (page: Page, text: string) => thread(page).getByRole('listitem').filter({ hasText: text });
const strip = (page: Page) => thread(page).getByRole('group', { name: 'AI 起草', exact: true });
const sendButton = (page: Page) => thread(page).getByRole('button', { name: '发送', exact: true });
const picker = (page: Page) => page.getByRole('dialog', { name: '@ 哪个会话？', exact: true });
const composer = (page: Page, id: string) => page.locator(`.conversation-pane[data-session="${id}"]`)
  .getByRole('textbox', { name: '消息', exact: true });
const selectedPane = (page: Page) => page.locator('.conversation-pane[data-selected="true"]');
const rail = (page: Page) => page.getByRole('complementary', { name: '会话导航', exact: true });
const posts = () => calls.filter(call => call.method === 'POST' && call.path === endpoint).map(call => call.input);
const groupCalls = () => calls.filter(call => call.path.startsWith(groupsEndpoint)).map(call => [call.method, call.path, call.input]);
const reads = () => calls.filter(call => call.path.endsWith('/read')).map(call => [call.method, call.path, call.input]);

async function openRow(page: Page, name: string) {
  await row(page, name).click();
  await expect(thread(page).getByRole('heading', { name, exact: true })).toBeVisible();
}

test.use({ viewport: { width: 1440, height: 980 }, ignoreHTTPSErrors: true, timezoneId: 'Asia/Shanghai' });
const fixture = tlsFixture(async (request, response, { url: { pathname: path, search, searchParams }, authenticated: cookie }) => {
  if (path === '/api/web-auth' && request.method === 'DELETE') {
    return json(response, { ok: true }, 200, { 'set-cookie': 'pi_web_session=; Path=/; HttpOnly; Secure; Max-Age=0' });
  }
  if (path === '/api/workspaces' && request.method === 'GET') return cookie ? json(response, workspaceIndex) : json(response, {}, 401);
  const groups = path === groupsEndpoint || path.startsWith(`${groupsEndpoint}/`);
  const local = path.startsWith('/api/agent-rounds') || path.startsWith('/api/message-drafts');
  const image = path.startsWith(`${imagesEndpoint}/`);
  if (!local && !image && path !== endpoint && !path.startsWith(`${endpoint}/`) && !groups) return false;
  const method = request.method;
  let input: { to?: unknown; conversation?: unknown; text?: string; reply_to?: unknown; seq?: unknown; name?: string; members?: string[]; draft?: string; images?: { mime: string; data: string }[]; on?: boolean } | undefined;
  if (method === 'POST') {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    input = JSON.parse(Buffer.concat(chunks).toString());
  }
  calls.push({ method, path, search, cookie, auth: request.headers.authorization, input });
  if (!cookie) return json(response, { error: '需要登录' }, 401);
  if (local) {
    if (path === '/api/message-drafts') {
      if (method === 'GET') return json(response, { drafts: replies });
      if (refuses) return json(response, { error: refuses }, 409);
      const { messages, session, note: _note, ...chat } = input as unknown as Reply & { note: string };
      for (const row of replies) if (row.conversation === chat.conversation && !['sent', 'done'].includes(row.state)) row.state = 'done';
      const now = new Date().toISOString();
      const draft: Reply = { ...chat, messages, session, id: `draft_${replies.length + 1}`, state: 'working', first: messages[0]!.text.replace(/\s+/g, ' ').slice(0, 80),
        count: messages.length, sessionName: { 'seed-pi': 'Pi 历史', 'seed-claude': 'Claude 历史' }[session] ?? `回复${chat.name}`, at: now, changedAt: now };
      replies.unshift(draft);
      return json(response, { draft });
    }
    if (path.startsWith('/api/message-drafts/')) {
      const draft = replies.find(row => path === `/api/message-drafts/${row.id}/done`)!;
      if (refuses) return json(response, { error: refuses }, 502);
      draft.state = 'done';
      return json(response, { draft });
    }
    const none = { total: 0, rows: [] };
    return json(response, { missing: [], hubs: [], groups: { pending: none, away: none, local: none, done: none } });
  }
  if (searchParams.has('workspace') || !workspaceIndex.workspaces.some(row =>
    row.bindings.some(binding => binding.profile === searchParams.get('profile')))) {
    return json(response, { error: '此 AIHub 不在工作空间的范围内。' }, 403);
  }
  if (searchParams.get('profile') === 'lab') {
    if (lab.down) return json(response, { error: '读不到。' }, 502);
    if (method === 'GET' && path === endpoint) return json(response, { owner, contacts: [], conversations: lab.conversations, projects: [] });
    const chat = lab.conversations.find(({ id }) => path.startsWith(`${endpoint}/${id}`));
    if (chat && method === 'POST') chat.unread = 0;
    if (chat) return json(response, { messages: [message('lab-1', '推荐排序试好了，你看一下。', '09:20')], unread: chat.unread, newestSeq: 1 });
    return json(response, { error: '会话不存在' }, 404);
  }
  if (image) {
    const [messageId, imageId] = path.slice(imagesEndpoint.length + 1).split('/').map(decodeURIComponent);
    const row = [...threads.values()].flat().find(row => row.id === messageId), kept = row?.images?.find(entry => entry.id === imageId);
    if (method === 'DELETE') {
      if (refuses) return json(response, { error: refuses }, 502);
      if (!row?.mine || !kept) return json(response, { error: '只能删除自己发的图片。' }, 403);
      kept.deleted = true;
      return json(response, { deleted: true });
    }
    await imageGate;
    const picture = pictures.get(imageId!);
    if (!kept || kept.deleted || !picture) return json(response, { error: '图片已删除，或你看不到这条消息。' }, 404);
    response.writeHead(200, { 'content-type': picture.mime, 'cache-control': 'private, max-age=31536000, immutable', 'x-content-type-options': 'nosniff' });
    return void response.end(picture.bytes);
  }
  if (groups) {
    await groupGates.shift();
    if (method === 'POST' && path === groupsEndpoint) {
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
    const [id, part, user] = path.slice(groupsEndpoint.length + 1).split('/').map(decodeURIComponent);
    const group = index.find(item => item.id === id && item.kind === 'group');
    if (!group) return json(response, { error: '群聊不存在或你已不在群内。' }, 404);
    if (part === 'leave') {
      index = index.filter(item => item !== group);
      return json(response, { left: true });
    }
    if (part === 'slack') {
      if (groupMode === 'refuses-slack') return json(response, { error: 'AIHub 暂时连不上。' }, 503);
      group.slack = input!.on ? 'on' : 'off';
      return json(response, { ok: true });
    }
    if (part === 'members') {
      if (group.createdBy !== owner) return json(response, { error: '只有群的创建者可以给群聊加人。' }, 403);
      if (user === undefined) {
        group.members!.push(...input!.members!);
        for (const id of input!.members!) group.memberNames![id] = contacts.find(contact => contact.id === id)!.name;
        return json(response, { conversation: group });
      }
      if (groupMode === 'refuses-removal') return json(response, { error: '他已经不在这个群里。' }, 409);
      group.members = group.members!.filter(member => member !== user);
      return json(response, { ok: true });
    }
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
  const validKeys = keys.length === 2 + Number(replyTo !== undefined) + Number(input?.draft !== undefined) + Number(input?.images !== undefined) &&
    keys.every(key => ['to', 'conversation', 'text', 'images', 'reply_to', 'draft'].includes(key));
  if (method !== 'POST' || path !== endpoint || (!peer && !group) || !(input?.text?.trim() || (input?.text === '' && input.images?.length)) || !validKeys) {
    return json(response, { error: '无效收件人或内容' }, 400);
  }
  const outcome = mode;
  if (outcome === 'rejected') return json(response, { error: '收件人暂不可用' }, 409);
  const conversationId = group?.id ?? index.find(item => item.peer === peer!.id)?.id ?? `opened/${peer!.id}`;
  const reply = replies.find(row => row.id === input!.draft);
  if (input.draft !== undefined && reply?.conversation !== conversationId) return json(response, { error: '这条草稿不是这个聊天的，没有发出去。' }, 400);
  const images = input.images?.map(({ mime, data }) => {
    const id = `img_${pictures.size + 1}`, bytes = Buffer.from(data, 'base64');
    pictures.set(id, { mime, bytes });
    return { id, mime, size: bytes.length };
  });
  const sent = { ...message(`sent-${posts().length}`, input.text || '[图片]', '09:44', true), ...(replyTo && { replyTo }), ...(images && { images }),
    ...(reply?.text !== undefined && { aiDrafted: true as const }) };
  if (!threads.has(conversationId)) {
    threads.set(conversationId, []);
    index.push({ id: conversationId, kind: 'direct', name: peer!.name, peer: peer!.id, unread: 0 });
  }
  threads.get(conversationId)!.push(sent);
  await postGate;
  if (reply && outcome !== 'unknown') reply.state = 'sent';
  if (outcome === 'lost') {
    response.writeHead(200, { 'content-type': 'application/json', 'content-length': '10000' });
    response.write('{"message":', () => response.destroy());
    return;
  }
  if (outcome === 'unknown') return json(response, { error: '回执丢失', ok: false, outcome: 'unknown' }, 502);
  json(response, { message: sent, conversationId });
});
test.beforeAll(() => { ({ origin } = fixture); });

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
  replies = [];
  refuses = undefined;
  pairedDevice = false;
  imageGate = undefined;
  pictures = new Map();
  lab = { conversations: [] };
  expect((await page.request.post(`${origin}/__fixture/reset`, { data: { backgrounds: null } })).ok()).toBe(true);
});

test('same-origin cookie inbox, unread counts, direct replies, and group conversations', async ({ page }, testInfo) => {
  threads.get(zhouId)![1].text = multiline.split('\n')[0];
  await page.goto(origin);
  await toggle(page).click();
  await expect(panel(page).getByText('请先登录主机。')).toBeVisible();
  expect(calls).toEqual([]);
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密钥', { exact: true }).fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await expect(toggle(page)).toHaveAccessibleDescription('3 条未读');
  await expect(row(page, '周遥')).toHaveAccessibleDescription('2 条未读');
  await expect(row(page, '周遥')).toContainText('你：收到，谢谢。');
  await expect(row(page, '陈嘉')).toContainText('连接与模型设置的回归已经跑完。');
  await expect(row(page, '陈嘉').locator('time')).toHaveText('09:40');
  await expect(row(page, '何澄')).toContainText('尚未开始会话');
  expect(teamCalls().filter(call => call.path !== endpoint)).toEqual([]);
  await openRow(page, '周遥');
  await expect(thread(page).getByRole('button', { name: '返回列表', exact: true })).toBeFocused();
  await expect(thread(page).getByText(original, { exact: true })).toBeVisible();
  await expect(toggle(page)).toHaveAccessibleDescription('1 条未读');
  expect(index.find(item => item.id === zhouId)!.unread).toBe(0);
  expect(reads()).toEqual([['POST', `${endpoint}/${encodeURIComponent(zhouId)}/read`, { seq: threads.get(zhouId)!.length }]]);
  await expect(row(page, '周遥')).toHaveAttribute('aria-pressed', 'true');
  const background = () => row(page, '周遥').evaluate(element => getComputedStyle(element).backgroundColor);
  await row(page, '周遥').evaluate(node => Promise.allSettled(node.getAnimations().map(fade => fade.finished)));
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
  await page.getByRole('group', { name: '工作区工具' }).getByRole('button', { name: '运行中的工作流', exact: true }).click();
  await expect(panel(page)).toBeHidden();
  await toggle(page).click();
  await expect(reply(page, '周遥')).toHaveValue('周遥的草稿');
  await openRow(page, '首期评审组');
  await expect(thread(page).getByText('步骤能力档的审查已通过。')).toBeVisible();
  await expect(thread(page).locator('.team-messages-thread-head')).toContainText('3 人');
  await expect(thread(page).getByRole('listitem').locator('.team-messages-meta strong')).toHaveText(['周遥']);
  await expect(reply(page, '首期评审组')).toBeVisible();
  await expect(thread(page).getByRole('button', { name: '删群', exact: true })).toHaveCount(0);
  await expect(toggle(page).getByTitle('1 条未读', { exact: true })).toHaveCount(0);

  await openRow(page, '何澄');
  index.find(item => item.id === zhouId)!.unread = 3;
  await expect(panel(page).getByRole('button', { name: '刷新团队消息', exact: true })).toHaveAttribute('title', '刷新');
  await panel(page).getByRole('button', { name: '刷新团队消息', exact: true }).click();
  await expect(toggle(page)).toHaveAccessibleDescription('3 条未读');
  await expect(row(page, '周遥')).toHaveAccessibleDescription('3 条未读');
  await expect(row(page, '首期评审组')).not.toHaveAccessibleDescription(/未读/);
  await reply(page, '何澄').fill('草'.repeat(5462));
  await expect(thread(page).getByRole('button', { name: '发送', exact: true })).toBeDisabled();
  await expect(thread(page).getByRole('status')).toHaveText('正文最多 16 KB，草稿已保留。');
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
  expect(teamCalls().every(call => call.search === scope() || call.search === scope('lab') && call.path === endpoint)).toBe(true);
});

test('unknown outcome retains the draft, requires a readable refresh, and never resends on its own', async ({ page }) => {
  await signIn(page, { origin });
  await toggle(page).click();
  await openRow(page, '周遥');
  const sendButton = thread(page).getByRole('button', { name: '发送', exact: true });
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
  await signIn(page, { origin });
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

test('the contacts width and the open panel are kept across a reload, and the list folds beside an open chat', async ({ page }, testInfo) => {
  await signIn(page, { origin });
  await toggle(page).click();
  await openRow(page, '周遥');

  await page.setViewportSize({ width: 760, height: 844 });
  const divider = panel(page).getByRole('separator', { name: '调整联系人列表宽度', exact: true });
  await expect(divider).toHaveAttribute('aria-valuenow', '165');
  await divider.press('Home');
  await expect(divider).toHaveAttribute('aria-valuenow', '106');
  await divider.press('ArrowLeft');
  await divider.press('ArrowLeft');
  await expect(divider).toHaveAttribute('aria-valuenow', '138');
  await expect.poll(async () => (await (await page.request.get(`${origin}/api/client-state`)).json()).state.contactsWidth).toBe(138);
  await panel(page).getByRole('button', { name: '收起联系人', exact: true }).click();
  await expect(row(page, '周遥')).toBeHidden();
  await expect(reply(page, '周遥')).toBeInViewport();
  await panel(page).getByRole('button', { name: '展开联系人', exact: true }).click();
  await expect(row(page, '周遥')).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('client-team-messages-760x844.png') });
  await page.setViewportSize({ width: 1440, height: 980 });
  await page.reload();
  await expect(toggle(page)).toHaveAttribute('aria-expanded', 'true');
  await openRow(page, '周遥');
  await expect(divider).toHaveAttribute('aria-valuenow', '138');
  const grip = () => divider.evaluate(node => getComputedStyle(node, '::before').backgroundColor);
  await reply(page, '周遥').hover();
  expect(await grip()).toBe('rgba(0, 0, 0, 0)');
  await divider.hover();
  await expect.poll(grip).not.toBe('rgba(0, 0, 0, 0)');
});

test('late history and send results stay with their conversation and connection', async ({ page }) => {
  await signIn(page, { origin });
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
  await thread(page).getByRole('button', { name: '发送', exact: true }).click();
  await expect.poll(posts).toHaveLength(1);
  await openRow(page, '周遥');
  await reply(page, '周遥').fill('周遥草稿');
  delayedPost.resolve();
  postGate = undefined;
  await expect(thread(page).getByRole('button', { name: '发送', exact: true })).toBeEnabled();
  await expect(reply(page, '周遥')).toHaveValue('周遥草稿');
  await expect(thread(page).getByText('只属于陈嘉的回执')).toHaveCount(0);
  await openRow(page, '陈嘉');
  await expect(thread(page).getByRole('listitem').filter({ hasText: '只属于陈嘉的回执' })).toHaveCount(1);
  await expect(reply(page, '陈嘉')).toHaveValue('');

  const delayedSignoutPost = Promise.withResolvers<void>();
  postGate = delayedSignoutPost.promise;
  await reply(page, '陈嘉').fill('旧连接在途消息');
  await thread(page).getByRole('button', { name: '发送', exact: true }).click();
  await expect.poll(posts).toHaveLength(2);
  await page.getByRole('button', { name: '设置', exact: true }).click();
  const settings = page.getByRole('dialog', { name: '设置', exact: true });
  await goToSettings(page, '此主机');
  await settings.getByRole('button', { name: '退出此浏览器', exact: true }).click();
  await page.getByRole('dialog', { name: '退出此浏览器？' }).getByRole('button', { name: '退出', exact: true }).click();
  await expect(panel(page).getByText('请先登录主机。')).toBeVisible();
  index = structuredClone(conversations);
  threads = new Map([[zhouId, [message('new-login', '新连接正文', '09:55')]]]);
  await signIn(page, { origin });
  await openRow(page, '周遥');
  delayedSignoutPost.resolve();
  await expect(thread(page).getByText('新连接正文')).toBeVisible();
  await expect(reply(page, '周遥')).toHaveValue('');
  await expect(thread(page).getByText('旧连接在途消息')).toHaveCount(0);
  expect(posts()).toEqual([{ to: 'target-chen', text: '只属于陈嘉的回执' }, { to: 'target-chen', text: '旧连接在途消息' }]);
});

test('project groups list member contacts and open their direct conversation', async ({ page }) => {
  await signIn(page, { origin });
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
  await signIn(page, { origin });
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

test.describe(`on a ${screens[0].name}`, () => {
  const [screen] = screens;
  test.use({ deviceScaleFactor: screen.deviceScaleFactor });
  test('groups: create with a name and members, write into it, and only the creator deletes it', async ({ page }, testInfo) => {
    await signIn(page, { origin });
    await toggle(page).click();
    await groupList(page).getByRole('button', { name: '建群', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: '建群' });
    const create = dialog.getByRole('button', { name: '建群', exact: true });
    await expect(dialog).toHaveCSS('font-size', fontSize(screen, 14));
    const head = dialog.locator('.desktop-dialog-head');
    await expect(head.getByRole('heading', { name: '建群', exact: true })).toHaveCSS('font-size', fontSize(screen, 14));
    await expect(head).toHaveCSS('padding-left', '20px');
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
  await signIn(page, { origin });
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

test('a group made beside the liaison opens in its place, and only then is read', async ({ page }) => {
  await signIn(page, { origin });
  await toggle(page).click();
  await panel(page).getByRole('button', { name: '联络员', exact: true }).click();
  const liaison = panel(page).getByRole('region', { name: '和联络员的对话', exact: true });
  await expect(liaison).toBeVisible();
  await groupList(page).getByRole('button', { name: '建群', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '建群' });
  await dialog.getByRole('textbox', { name: '群名' }).fill('发布小组');
  await dialog.getByRole('checkbox', { name: '周遥' }).check();
  await dialog.getByRole('button', { name: '建群', exact: true }).click();
  await expect(thread(page).getByRole('heading', { name: '发布小组', exact: true })).toBeVisible();
  await expect(liaison).toHaveCount(0);
});

test('建群 and 删群 close on ×, Esc or 取消 while they run: the write finishes behind them and a toast says how it ended', async ({ page }, testInfo) => {
  index.push({ id: 'group-mine', kind: 'group', name: '旧小组', unread: 0, createdBy: owner,
    members: [owner, contacts[0].id], memberNames: { [owner]: '我', [contacts[0].id]: '周遥' } });
  threads.set('group-mine', []);
  const gates = [Promise.withResolvers<void>(), Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  groupGates = gates.map(gate => gate.promise);
  await signIn(page, { origin });
  await toggle(page).click();
  await openRow(page, '周遥');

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
  await signIn(page, { origin });
  await toggle(page).click();
  await openRow(page, '首期评审组');
  await expect(thread(page).getByRole('listitem').locator('.team-messages-meta strong')).toHaveText(['何澄', 'usr_gone', '周遥（评审）']);
  index = index.filter(item => item.id !== 'team-review');
  await thread(page).getByRole('button', { name: '返回列表', exact: true }).click();
  await row(page, '首期评审组').click();
  await expect(panel(page).getByRole('status').filter({ hasText: '首期评审组' }))
    .toHaveText('群「首期评审组」已被删除或你已不在群内，已从列表移除。');
  await expect(row(page, '首期评审组')).toHaveCount(0);
  await expect(groupList(page).getByText('暂无群聊')).toBeVisible();
});

test('two workspaces on one AIHub list it once, without a workspace name; one appearing keeps the draft and the open conversation', async ({ page }) => {
  await signIn(page, { origin });
  await toggle(page).click();
  await openRow(page, '周遥');
  await reply(page, '周遥').fill('多一个工作空间前的草稿');
  workspaceIndex.workspaces.push({ path: other, name: 'other', bindings: [{ profile: 'public', projects: ['web'] }, { profile: 'third', projects: ['x'] }] });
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
  workspaceIndex.workspaces.unshift({ path: other, name: 'other', bindings: [{ profile: 'lab', projects: ['lab'] }] });
  try {
    await signIn(page, { origin });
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

test('one UI state for the page: the panel follows a workspace picked on the work items page', async ({ page }) => {
  workspaceIndex.workspaces.push({ path: other, name: 'other', bindings: [{ profile: 'lab', projects: ['lab'] }] });
  let reads = 0;
  page.on('request', request => { if (request.method() === 'GET' && new URL(request.url()).pathname === '/api/client-state') reads++; });
  await signIn(page, { origin });
  const signedIn = reads;
  await rail(page).getByRole('button', { name: '工单入口', exact: true }).click();
  await toggle(page).click();
  await expect(scopeButton(panel(page), 'AIHub')).toHaveText('public');
  await pickScope(page.locator('.shell-center'), '全部项目', { workspace: 'other' });
  await expect(scopeButton(panel(page), 'AIHub')).toHaveText('lab');
  expect(reads, 'the views read no state of their own').toBe(signedIn);
});

test('with words not sent the panel stays on its AIHub when a workspace is picked, and follows the next pick', async ({ page }) => {
  workspaceIndex.workspaces.push({ path: other, name: 'other', bindings: [{ profile: 'lab', projects: ['lab'] }] });
  await signIn(page, { origin });
  await rail(page).getByRole('button', { name: '工单入口', exact: true }).click();
  await toggle(page).click();
  await openRow(page, '周遥');
  await reply(page, '周遥').fill('写了一半的话');
  await pickScope(page.locator('.shell-center'), '全部项目', { workspace: 'other' });
  await expectScopeWorkspace(page.locator('.shell-center'), 'other');
  await expect(scopeButton(panel(page), 'AIHub')).toHaveText('public');
  await expect(reply(page, '周遥')).toHaveValue('写了一半的话');
  await reply(page, '周遥').fill('');
  await expect(scopeButton(panel(page), 'AIHub')).toHaveText('public');
  await pickScope(page.locator('.shell-center'), '全部项目', { workspace: 'fixture' });
  await pickScope(page.locator('.shell-center'), '全部项目', { workspace: 'other' });
  await expect(scopeButton(panel(page), 'AIHub')).toHaveText('lab');
});

test('the panel shows one AIHub at a time, and reads the list of the others too', async ({ page }) => {
  await signIn(page, { origin });
  await toggle(page).click();
  await expect(row(page, '周遥')).toBeVisible();
  expect(await scopeChoices(panel(page), 'AIHub')).toEqual({ '': ['public', 'lab'] });
  await expect(scopeButton(panel(page), 'AIHub')).toHaveText('public');
  await pickScope(panel(page), 'lab', { label: 'AIHub' });
  await expect(panel(page).getByText('暂无联系人或会话', { exact: true })).toBeVisible();
  await expect(row(page, '周遥')).toHaveCount(0);
  await expect.poll(() => teamCalls().map(call => [call.path, call.search]).sort()).toEqual([scope('lab'), scope('lab'), scope(), scope()].map(search => [endpoint, search]));
});

for (const width of [1440, 390]) test.describe(`unread elsewhere at ${width}`, () => {
  if (width === 390) test.use({ viewport: { width, height: 844 }, isMobile: true, hasTouch: true });
  test(`unread of another AIHub counts and leads there (${width})`, async ({ page }, testInfo) => {
    for (const chat of index) chat.unread = 0;
    lab.conversations = [{ id: 'lab-lin', kind: 'direct', peer: 'lin', name: '林一', unread: 3 }];
    const workspaces = page.waitForResponse(res => new URL(res.url()).pathname === '/api/workspaces' && res.ok());
    await signIn(page, { origin });
    await workspaces;
    const three = async () => {
      await expect(toggle(page)).toHaveAccessibleDescription('3 条未读');
      await expect(elsewhere).toHaveText(/^其他 AIHublab有新消息3$/);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      expect(await panel(page).evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
    };
    const elsewhere = panel(page).getByRole('region', { name: '其他 AIHub', exact: true });
    const again = async () => {
      const read = page.waitForResponse(response => response.url().endsWith(`${endpoint}${scope('lab')}`));
      await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
      await read;
    };
    await toggle(page).click();
    await expect(row(page, '周遥')).toBeVisible();
    await three();
    expect((await elsewhere.boundingBox())!.y).toBeLessThan((await panel(page).getByRole('region', { name: '单聊', exact: true }).boundingBox())!.y);
    await page.screenshot({ path: testInfo.outputPath(`unread-elsewhere-${width}.png`) });
    lab.down = true;
    await again();
    await expect(row(page, '周遥')).toBeVisible();
    await three();
    delete lab.down;
    unavailable = '连不上 AIHub，稍后会再试。';
    await panel(page).getByRole('button', { name: '刷新团队消息', exact: true }).click();
    await expect(panel(page).getByText(unavailable, { exact: true })).toBeVisible();
    await three();
    await page.screenshot({ path: testInfo.outputPath(`unread-elsewhere-down-${width}.png`) });
    await row(page, 'lab').click();
    await expect(scopeButton(panel(page), 'AIHub')).toHaveText('lab');
    await expect(elsewhere).toHaveCount(0);
    await expect(toggle(page)).toHaveAccessibleDescription('3 条未读');
    await openRow(page, '林一');
    await expect(toggle(page)).not.toHaveAccessibleDescription(/未读/);

    lab.down = true;
    unavailable = undefined;
    await pickScope(panel(page), 'public', { label: 'AIHub' });
    await expect(row(page, '周遥')).toBeVisible();
    await expect(elsewhere).toHaveCount(0);
    await expect(toggle(page)).not.toHaveAccessibleDescription(/未读/);
  });
});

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
      const { pathname, search } = new URL(route.request().url());
      if (search !== scope()) return route.fulfill({ json: { owner, contacts: [], projects: [], conversations: [] } });
      if (pathname === endpoint) return route.fulfill({ json: {
        owner, contacts: [contacts[0]], projects: [{ name: 'polyforge', members: [contacts[0].id] }],
        conversations: [{ id: zhouId, kind: 'direct', peer: contacts[0].id, name: contacts[0].name, unread: 2 }],
      } });
      if (pathname.endsWith('/read')) {
        readBodies.push(route.request().postDataJSON());
        return readFails ? route.fulfill({ status: 502, json: { error: '无法标记会话已读。' } }) : route.fulfill({ json: { unread: 0 } });
      }
      return route.fulfill({ json: { unread: 2, newestSeq: 9, messages: [
        message('ref-1', '请看 polyforge#286 和 **wi_abc123**；C#1、other#7、wi_bad-id 不是工单。', '09:38', false, 'polyforge#286'),
      ] } });
    });
    await page.goto(harness);
    const unread = page.getByRole('status', { name: '未读总数' });
    await expect(unread).toHaveText('2');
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
  await signIn(page, { origin });
  await toggle(page).click();
  await page.waitForTimeout(1_000);
  await expect(panel(page).getByRole('alert')).toHaveCount(0);
  await expect(panel(page)).not.toContainText('无法连接主机');
  await page.unroute(url => url.pathname === endpoint);
  await page.route(url => url.pathname === endpoint, route => route.fulfill({ status: 200, contentType: 'application/json', body: '{"owner":' }));
  await expect(panel(page).getByRole('alert')).toHaveText('主机返回了无效的响应。', { timeout: 20_000 });
});

test('the inbox reads again every 15 seconds while the page is visible: a new message shows without 刷新', async ({ page }) => {
  await page.clock.install();
  await page.reload();
  await signIn(page, { origin });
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

test('a list the 15-second read could not get stays as it was, and the next good read updates it; 刷新 says it is unavailable', async ({ page }) => {
  await page.clock.install();
  await page.reload();
  await signIn(page, { origin });
  await toggle(page).click();
  await openRow(page, '陈嘉');
  const listReads = () => calls.filter(call => call.method === 'GET' && call.path === endpoint).length;
  const poll = async () => {
    const before = listReads();
    const answered = page.waitForResponse(response => new URL(response.url()).pathname === endpoint);
    await page.clock.fastForward(15_000);
    await answered;
    expect(listReads()).toBeGreaterThan(before);
  };
  index.find(item => item.id === zhouId)!.unread = 3;
  unavailable = '无法读取团队会话。';
  await poll();
  await poll();
  await expect(row(page, '周遥')).toHaveAccessibleDescription('2 条未读');
  await expect(panel(page).getByText(unavailable)).toHaveCount(0);
  await expect(row(page, '陈嘉')).toHaveAttribute('aria-pressed', 'true');
  unavailable = undefined;
  await poll();
  await expect(row(page, '周遥')).toHaveAccessibleDescription('3 条未读');
  unavailable = '无法读取团队会话。';
  await panel(page).getByRole('button', { name: '刷新团队消息', exact: true }).click();
  await expect(panel(page).getByRole('status')).toHaveText(unavailable);
});

test('the reply box continues a Markdown list on Enter and an empty item ends it', async ({ page }) => {
  await signIn(page, { origin });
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

for (const [name, width, panelWidth] of [['desktop', 1440], ['narrowest', 1440, 'Home'], ['widest', 1440, 'End'],
  ['390', 390], ['360', 360]] as const) {
  test(`the head is one row: the title, the AIHub, 刷新 and 关闭 (${name})`, async ({ page }, testInfo) => {
    if (width !== 1440) await page.setViewportSize({ width, height: 844 });
    workspaceIndex.workspaces.push({ path: other, name: 'other', bindings: [{ profile: 'an-aihub-with-a-rather-long-name', projects: ['x'] }] });
    index[0].unread = 120;
    await signIn(page, { origin });
    await toggle(page).click();
    if (panelWidth) await page.getByRole('separator', { name: '调整右栏宽度', exact: true }).press(panelWidth);
    const box = async (target: ReturnType<Page['locator']>) => (await target.boundingBox())!;
    for (const hub of ['an-aihub-with-a-rather-long-name', 'public']) {
      await pickScope(panel(page), hub, { label: 'AIHub' });
      const [bar, ...parts] = await Promise.all([panel(page).locator('header'), panel(page).getByRole('heading', { name: '团队消息', exact: true }), scopeButton(panel(page), 'AIHub'),
        panel(page).getByRole('button', { name: /^刷新/ }), panel(page).getByRole('button', { name: '关闭团队消息栏', exact: true })].map(box));
      for (const [i, part] of parts.entries()) {
        expect(part.y).toBeGreaterThanOrEqual(bar.y);
        expect(part.y + part.height).toBeLessThanOrEqual(bar.y + bar.height + 0.5);
        expect(part.x).toBeGreaterThanOrEqual(i ? parts[i - 1].x + parts[i - 1].width - 0.5 : bar.x);
        expect(part.x + part.width).toBeLessThanOrEqual(bar.x + bar.width + 0.5);
      }
      expect(parts[1].x - (parts[0].x + parts[0].width)).toBeLessThanOrEqual(12);
      expect(bar.x + bar.width - (parts[3].x + parts[3].width)).toBeLessThanOrEqual(8);
      expect((await box(panel(page).locator('.team-messages-columns'))).y - (bar.y + bar.height)).toBeLessThanOrEqual(1);
      if (width === 1440 && !panelWidth) expect(bar.height).toBe(32);
      expect(await panel(page).evaluate(node => [node, ...node.querySelectorAll('header, .team-messages-contact-list')].every(part => part.scrollWidth <= part.clientWidth))).toBe(true);
    }
    await expect(row(page, '周遥')).toBeVisible();
    await panel(page).screenshot({ path: testInfo.outputPath(`messages-head-${name}.png`) });
  });
}

test('without an AIHub the panel says so and asks for no chat', async ({ page }) => {
  await page.route('**/api/workspaces', route => route.fulfill({ json: { ...workspaceIndex, workspaces: [{ path: home, name: 'fixture', bindings: [] }] } }));
  await signIn(page, { origin });
  await toggle(page).click();
  await expect(panel(page).getByRole('status')).toHaveText('工作空间均未配置 AIHub · 项目');
  await expect(panel(page).getByRole('group', { name: '数据范围' })).toHaveCount(0);
  await expect(panel(page).getByRole('button', { name: '刷新团队消息', exact: true })).toBeEnabled();
  expect(teamCalls()).toEqual([]);
});

test.describe('on a phone', () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  test('刷新页面 asks before it loses an unsent team message, and no more once the box is empty', async ({ page }) => {
    await signIn(page, { origin });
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
    const list = () => panel(page).getByRole('button', { name: '返回列表', exact: true }).click();
    await openRow(page, '陈嘉');
    await reply(page, '陈嘉').fill('团队草稿');
    await list();
    await openRow(page, '周遥');
    await toggle(page).click();
    await asked();
    await toggle(page).click();
    await list();
    await openRow(page, '陈嘉');
    await reply(page, '陈嘉').fill('');
    await paste(reply(page, '陈嘉'), { name: '截图.png', bytes: await screenshot(page, 'login') });
    await expect(waiting(page).getByRole('listitem')).toHaveCount(1);
    await toggle(page).click();
    await asked();
    await toggle(page).click();
    await waiting(page).getByRole('button', { name: '移除附件 截图.png', exact: true }).click();
    await toggle(page).click();
    const loaded = page.waitForEvent('load');
    await refreshPage();
    await loaded;
  });
});

async function setVisibility(page: Page, state: 'hidden' | 'visible') {
  await page.evaluate(value => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => value });
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => value === 'hidden' });
    document.dispatchEvent(new Event('visibilitychange'));
  }, state);
}

test('a hidden page does not read the inbox; shown again, it reads at once', async ({ page }) => {
  await page.clock.install();
  await page.reload();
  await signIn(page, { origin });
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



test('quoting a direct message previews, cancels, and sends reply_to only for the quoted reply', async ({ page }) => {
  await signIn(page, { origin });
  await toggle(page).click();
  await openRow(page, '周遥');
  const quoted = thread(page).getByRole('status').filter({ hasText: '引用 周遥：' });
  await bubble(page, original).getByRole('button', { name: '引用', exact: true }).click();
  await expect(quoted).toBeVisible();
  await expect(reply(page, '周遥')).toBeFocused();
  await thread(page).getByRole('button', { name: '取消', exact: true }).click();
  await expect(quoted).toHaveCount(0);
  await reply(page, '周遥').fill('普通消息');
  await sendButton(page).click();
  await expect.poll(() => posts()).toEqual([{ to: 'target-zhou', text: '普通消息' }]);
  await bubble(page, original).getByRole('button', { name: '引用', exact: true }).click();
  await reply(page, '周遥').fill('引用回复');
  await sendButton(page).click();
  await expect.poll(() => posts()).toEqual([{ to: 'target-zhou', text: '普通消息' }, { to: 'target-zhou', text: '引用回复', reply_to: 'zhou-1' }]);
  await expect(quoted).toHaveCount(0);
  await expect(bubble(page, '引用回复')).toContainText(`周遥：${original}`);
  await expect(bubble(page, '普通消息').locator('.team-messages-quoted')).toHaveCount(0);
});

test('quote in a group: the message names whom it answers, and one no longer shown is only said to be earlier', async ({ page }) => {
  threads.get('team-review')!.push({ ...message('review-2', '早的那条', '09:36'), sender: contacts[1].id, senderName: '陈嘉', replyTo: 'gone' });
  await signIn(page, { origin });
  await toggle(page).click();
  await openRow(page, '首期评审组');
  await expect(bubble(page, '早的那条').locator('.team-messages-quoted')).toHaveText('引用了更早的一条消息');
  await bubble(page, '审查已通过').getByRole('button', { name: '引用', exact: true }).click();
  await expect(thread(page).getByRole('status').filter({ hasText: '引用 周遥：步骤能力档的审查已通过。' })).toBeVisible();
  await reply(page, '首期评审组').fill('好');
  await sendButton(page).click();
  await expect.poll(() => posts()).toEqual([{ conversation: 'team-review', text: '好', reply_to: 'review-1' }]);
  await expect(bubble(page, '好').locator('.team-messages-quoted')).toHaveText('周遥：步骤能力档的审查已通过。');
});

const members = (page: Page) => page.getByRole('dialog', { name: '成员', exact: true });
async function openMembers(page: Page, own = false) {
  if (own) index.find(row => row.id === 'team-review')!.createdBy = owner;
  await signIn(page, { origin });
  await toggle(page).click();
  await openRow(page, '首期评审组');
  await thread(page).getByRole('button', { name: '成员', exact: true }).click();
}

test('group members: whoever did not create the group sees them, takes nobody out, and leaves after a word', async ({ page }) => {
  await openMembers(page);
  await expect(members(page).getByRole('listitem')).toHaveText(['你', '周遥创建人', '陈嘉']);
  await expect(members(page).getByRole('button', { name: /移出|拉进群/ })).toHaveCount(0);
  await members(page).getByRole('button', { name: '退出群聊', exact: true }).click();
  const confirm = page.getByRole('dialog', { name: '退出群「首期评审组」？', exact: true });
  await confirm.getByRole('button', { name: '取消', exact: true }).click();
  expect(groupCalls()).toEqual([]);
  await members(page).getByRole('button', { name: '退出群聊', exact: true }).click();
  await confirm.getByRole('button', { name: '退出', exact: true }).click();
  await expect(members(page)).toHaveCount(0);
  await expect(row(page, '首期评审组')).toHaveCount(0);
  await expect(thread(page).getByRole('status')).toHaveText('已退出群「首期评审组」。');
  expect(groupCalls()).toEqual([['POST', `${groupsEndpoint}/team-review/leave`, {}]]);
});

test('group members: the creator adds contacts who are not in it and takes one out', async ({ page }) => {
  await openMembers(page, true);
  await expect(members(page).getByRole('button', { name: '退出群聊', exact: true })).toHaveCount(0);
  await expect(members(page).getByRole('button', { name: '拉进群', exact: true })).toBeDisabled();
  await expect(members(page).getByRole('checkbox')).toHaveCount(1);
  await members(page).getByRole('checkbox', { name: '何澄', exact: true }).check();
  await members(page).getByRole('button', { name: '拉进群', exact: true }).click();
  await expect(members(page).getByRole('region', { name: '群成员' }).getByRole('listitem')).toHaveText(['你创建人', '周遥移出', '陈嘉移出', '何澄移出']);
  await expect(members(page).getByText('联系人都在群里了')).toBeVisible();
  await members(page).getByRole('button', { name: '移出 陈嘉', exact: true }).click();
  await page.getByRole('dialog', { name: '把 陈嘉 移出群「首期评审组」？', exact: true }).getByRole('button', { name: '移出', exact: true }).click();
  await expect(members(page).getByRole('region', { name: '群成员' }).getByRole('listitem')).toHaveText(['你创建人', '周遥移出', '何澄移出']);
  await members(page).getByRole('button', { name: '关闭', exact: true }).click();
  await expect(thread(page).locator('.team-messages-thread-head')).toContainText('3 人');
  expect(groupCalls()).toEqual([['POST', `${groupsEndpoint}/team-review/members`, { members: ['target-he'] }],
    ['DELETE', `${groupsEndpoint}/team-review/members/target-chen`, undefined]]);
});

test('group members: a refused removal says why, and the list stays', async ({ page }) => {
  groupMode = 'refuses-removal';
  await openMembers(page, true);
  await members(page).getByRole('button', { name: '移出 陈嘉', exact: true }).click();
  await page.getByRole('dialog', { name: /^把 陈嘉 移出/ }).getByRole('button', { name: '移出', exact: true }).click();
  await expect(members(page).getByRole('alert')).toHaveText('他已经不在这个群里。');
  await expect(members(page).getByRole('region', { name: '群成员' }).getByRole('listitem')).toHaveCount(3);
});

const slackSwitch = (page: Page) => members(page).getByRole('switch', { name: '有新消息时在 Slack 提醒我', exact: true });

test('group members: without a bound Slack account there is no Slack switch', async ({ page }) => {
  await openMembers(page);
  await expect(members(page).getByRole('listitem')).toHaveCount(3);
  await expect(members(page).getByRole('switch')).toHaveCount(0);
  await expect(members(page).getByText('Slack')).toHaveCount(0);
});

for (const [name, viewport] of [['computer', { width: 1440, height: 900 }], ['phone', { width: 390, height: 844 }]] as const) {
  test.describe(`Slack switch on a ${name}`, () => {
    test.use({ viewport, ...(name === 'phone' && { isMobile: true, hasTouch: true }) });
    test('whoever bound Slack turns the reminders of a group off and on', async ({ page }, testInfo) => {
      index.find(row => row.id === 'team-review')!.slack = 'on';
      await openMembers(page);
      await expect(slackSwitch(page)).toBeChecked();
      if (name === 'phone') await expectFinger(slackSwitch(page).locator('..'), { box: 44 });
      await page.screenshot({ path: testInfo.outputPath(`group-members-slack-${name}.png`) });
      await slackSwitch(page).click();
      await expect(slackSwitch(page)).not.toBeChecked();
      await members(page).getByRole('button', { name: '关闭', exact: true }).click();
      await thread(page).getByRole('button', { name: '成员', exact: true }).click();
      await expect(slackSwitch(page)).not.toBeChecked();
      await slackSwitch(page).click();
      await expect(slackSwitch(page)).toBeChecked();
      groupMode = 'refuses-slack';
      await slackSwitch(page).click();
      await expect(members(page).getByRole('alert')).toHaveText('AIHub 暂时连不上。');
      await expect(slackSwitch(page)).toBeChecked();
      expect(groupCalls()).toEqual([false, true, false].map(on => ['POST', `${groupsEndpoint}/team-review/slack`, { on }]));
    });
  });
}

async function changed(page: Page, change: () => void) {
  change();
  replies.sort((a, b) => b.changedAt.localeCompare(a.changedAt));
  expect((await page.request.post(`${origin}/__fixture/publish`, { data: { topic: 'drafts', kind: 'draft.changed' } })).ok()).toBe(true);
}
const writes = (page: Page, text: string, draft = replies[0]!) =>
  changed(page, () => { Object.assign(draft, { state: 'written', text, changedAt: new Date().toISOString() }); });
async function openChat(page: Page, name = '周遥') {
  await signIn(page, { origin });
  await toggle(page).click();
  await openRow(page, name);
}
async function askAI(page: Page, text = original, session = 'Pi 历史') {
  await bubble(page, text).getByRole('button', { name: '@AI', exact: true }).click();
  await picker(page).getByRole('button', { name: new RegExp(`^${session}`) }).click();
  await expect(picker(page)).toHaveCount(0);
}
const handovers = () => calls.filter(call => call.method === 'POST' && call.path === '/api/message-drafts').map(call => call.input);
const progress = (page: Page) => strip(page).getByRole('status');
const written = '有用到，两处：登录回调和用户列表。';

test('ask AI: a session gets the message and the wish, the owner goes on in the chat, and the reply waits in the box to be sent', async ({ page }) => {
  await openChat(page);
  await bubble(page, original).getByRole('button', { name: '@AI', exact: true }).click();
  await expect(picker(page).getByText('带上 1 条消息', { exact: true })).toBeVisible();
  expect((await picker(page).boundingBox())!.width).toBeCloseTo(400, 0);
  await picker(page).getByRole('textbox', { name: '想怎么处理', exact: true }).fill('委婉一点');
  await picker(page).getByRole('button', { name: /^Pi 历史/ }).click();
  await expect(picker(page)).toHaveCount(0);
  expect(handovers()).toEqual([{ profile: 'public', conversation: zhouId, group: false, name: '周遥', session: 'seed-pi', note: '委婉一点',
    messages: [{ id: 'zhou-1', from: '周遥', text: original }] }]);
  await expect(progress(page)).toHaveText('会话「Pi 历史」正在处理');
  await expect(page.getByRole('heading', { name: '选择会话', exact: true })).toBeVisible();
  await reply(page, '周遥').fill('稍等，我看一下');
  await sendButton(page).click();
  await expect(bubble(page, '稍等')).toHaveCount(1);
  await expect(progress(page)).toHaveText('会话「Pi 历史」正在处理');
  await expect(reply(page, '周遥')).toHaveValue('');

  await writes(page, written);
  await expect(reply(page, '周遥')).toHaveValue(written);
  await expect(progress(page)).toHaveText('会话「Pi 历史」写的，可以改；发出后会标「AI 生成」');
  expect(posts()).toHaveLength(1);
  await reply(page, '周遥').press('End');
  await reply(page, '周遥').pressSequentially('周五前切完。');
  await sendButton(page).click();
  await expect(reply(page, '周遥')).toHaveValue('');
  await expect(strip(page)).toHaveCount(0);
  expect(posts()).toEqual([{ to: 'target-zhou', text: '稍等，我看一下' }, { to: 'target-zhou', text: `${written}周五前切完。`, draft: 'draft_1' }]);
  await expect(bubble(page, '周五前切完').getByText('AI 生成', { exact: true })).toBeVisible();
  await expect(bubble(page, '稍等').getByText('AI 生成', { exact: true })).toHaveCount(0);
  await changed(page, () => undefined);
  await expect(reply(page, '周遥')).toHaveValue('');
});

test('ask AI: several messages are picked in the chat and go along in its order; a refused hand-over can be tried again', async ({ page }) => {
  await openChat(page);
  await bubble(page, '收到，谢谢').getByRole('button', { name: '@AI', exact: true }).click();
  await picker(page).getByRole('button', { name: '再选几条', exact: true }).click();
  await expect(picker(page)).toHaveCount(0);
  await expect(thread(page).getByText('已选 1 条', { exact: true })).toBeVisible();
  await expect(reply(page, '周遥')).toBeHidden();
  await expect(thread(page).getByRole('button', { name: '引用', exact: true })).toHaveCount(0);
  await bubble(page, original).getByRole('checkbox', { name: '选这条', exact: true }).check();
  await bubble(page, '收到，谢谢').getByRole('checkbox').uncheck();
  await bubble(page, original).getByRole('checkbox').uncheck();
  await expect(thread(page).getByRole('button', { name: '@AI', exact: true })).toBeDisabled();
  await bubble(page, '收到，谢谢').getByRole('checkbox').check();
  await bubble(page, original).getByRole('checkbox').check();
  await expect(thread(page).getByText('已选 2 条', { exact: true })).toBeVisible();
  await thread(page).getByRole('button', { name: '@AI', exact: true }).click();
  await expect(picker(page).getByText('带上 2 条消息', { exact: true })).toBeVisible();
  await expect(picker(page).getByRole('button', { name: '再选几条', exact: true })).toHaveCount(0);
  refuses = '这个会话现在不能用，请换一个。';
  await picker(page).getByRole('button', { name: /^Pi 历史/ }).click();
  await expect(picker(page).getByRole('alert')).toHaveText(refuses);
  refuses = undefined;
  await picker(page).getByRole('button', { name: /^Claude 历史/ }).click();
  await expect(progress(page)).toHaveText('会话「Claude 历史」正在处理');
  await expect(reply(page, '周遥')).toBeVisible();
  await expect(thread(page).getByRole('checkbox')).toHaveCount(0);
  expect(handovers().at(-1)).toMatchObject({ session: 'seed-claude', messages: [{ id: 'zhou-1', from: '周遥' }, { id: 'zhou-3', from: '我' }] });
  await bubble(page, original).getByRole('button', { name: '@AI', exact: true }).click();
  await picker(page).getByRole('button', { name: '再选几条', exact: true }).click();
  await thread(page).getByRole('button', { name: '取消', exact: true }).click();
  await expect(reply(page, '周遥')).toBeVisible();
});

test('ask AI: words being typed are not covered; once they are sent and the box is empty the reply goes in', async ({ page }) => {
  await openChat(page);
  await askAI(page);
  await reply(page, '周遥').fill('我先说一句');
  await writes(page, written);
  await expect(progress(page)).toHaveText('会话「Pi 历史」写好了，没动你写的字');
  await expect(reply(page, '周遥')).toHaveValue('我先说一句');
  await sendButton(page).click();
  await expect(reply(page, '周遥')).toHaveValue(written);
  expect(posts()).toEqual([{ to: 'target-zhou', text: '我先说一句' }]);
  await sendButton(page).click();
  await expect(strip(page)).toHaveCount(0);
  await reply(page, '周遥').fill('又一句');
  await askAI(page);
  await writes(page, '第二份');
  await strip(page).getByRole('button', { name: '换成它写的', exact: true }).click();
  await expect(reply(page, '周遥')).toHaveValue('第二份');
  await expect(progress(page)).toContainText('写的，可以改');
  await expect(strip(page).getByRole('button', { name: '换成它写的', exact: true })).toHaveCount(0);
});

test('ask AI: 停止 puts the line away, and one that did not stop keeps it, says why and stops with the next press; 不要了 takes the text back', async ({ page }) => {
  await openChat(page);
  await askAI(page);
  await reply(page, '周遥').fill('我的话');
  refuses = '会话没有停下。';
  const stop = strip(page).getByRole('button', { name: '停止', exact: true });
  await stop.click();
  await expect(strip(page).getByRole('alert')).toHaveText('没有停下：会话没有停下。');
  await expect(progress(page)).toHaveText('会话「Pi 历史」正在处理');
  refuses = undefined;
  await stop.click();
  await expect(strip(page)).toHaveCount(0);
  await expect(reply(page, '周遥')).toHaveValue('我的话');
  await sendButton(page).click();
  await askAI(page);
  await writes(page, written);
  await expect(reply(page, '周遥')).toHaveValue(written);
  await strip(page).getByRole('button', { name: '不要了', exact: true }).click();
  await expect(strip(page)).toHaveCount(0);
  await expect(reply(page, '周遥')).toHaveValue('');
  expect(replies.map(row => row.state)).toEqual(['done', 'done']);
  expect(posts()).toEqual([{ to: 'target-zhou', text: '我的话' }]);
});

test('ask AI: 不要了 leaves a reply the owner changed in the box, and it goes out marked; written anew after clearing it does not', async ({ page }) => {
  await openChat(page);
  for (const cleared of [false, true]) {
    await askAI(page);
    await writes(page, written);
    await expect(reply(page, '周遥')).toHaveValue(written);
    await reply(page, '周遥').press('End');
    await reply(page, '周遥').pressSequentially('我改过');
    await strip(page).getByRole('button', { name: '不要了', exact: true }).click();
    await expect(strip(page)).toHaveCount(0);
    await expect(reply(page, '周遥')).toHaveValue(`${written}我改过`);
    if (cleared) {
      await reply(page, '周遥').fill('');
      await reply(page, '周遥').pressSequentially('自己写的');
    }
    await sendButton(page).click();
    await expect(reply(page, '周遥')).toHaveValue('');
  }
  expect(posts()).toEqual([{ to: 'target-zhou', text: `${written}我改过`, draft: 'draft_1' }, { to: 'target-zhou', text: '自己写的' }]);
  await expect(bubble(page, '我改过').getByText('AI 生成', { exact: true })).toBeVisible();
  await expect(bubble(page, '自己写的').getByText('AI 生成', { exact: true })).toHaveCount(0);
});

test('ask AI: a reply the owner cleared does not come back by itself, after a reload neither; what is written instead is the owner\'s own', async ({ page }) => {
  await openChat(page);
  await askAI(page);
  await writes(page, written);
  await expect(reply(page, '周遥')).toHaveValue(written);
  await reply(page, '周遥').fill('');
  await expect(progress(page)).toHaveText('会话「Pi 历史」写好了');
  await expect(reply(page, '周遥')).toHaveValue('');
  await page.reload();
  await openRow(page, '周遥');
  await expect(progress(page)).toHaveText('会话「Pi 历史」写好了');
  await expect(reply(page, '周遥')).toHaveValue('');
  await strip(page).getByRole('button', { name: '换成它写的', exact: true }).click();
  await expect(reply(page, '周遥')).toHaveValue(written);
  await reply(page, '周遥').press('ControlOrMeta+a');
  await reply(page, '周遥').pressSequentially('我自己写');
  await expect(progress(page)).toHaveText('会话「Pi 历史」写好了，没动你写的字');
  await sendButton(page).click();
  await expect(bubble(page, '我自己写')).toHaveCount(1);
  await expect(reply(page, '周遥')).toHaveValue('');
  expect(posts()).toEqual([{ to: 'target-zhou', text: '我自己写' }]);
});

test('ask AI: a reply sent or put away on another page leaves the box, unless the owner changed it; that still goes out marked', async ({ page }) => {
  await openChat(page);
  for (const state of ['sent', 'done'] as const) {
    await askAI(page);
    await writes(page, written);
    await expect(reply(page, '周遥')).toHaveValue(written);
    await changed(page, () => { replies[0]!.state = state; });
    await expect(strip(page)).toHaveCount(0);
    await expect(reply(page, '周遥')).toHaveValue('');
  }
  await askAI(page);
  await writes(page, written);
  await reply(page, '周遥').press('End');
  await reply(page, '周遥').pressSequentially('我改过');
  await changed(page, () => { replies[0]!.state = 'sent'; });
  await expect(strip(page)).toHaveCount(0);
  await expect(reply(page, '周遥')).toHaveValue(`${written}我改过`);
  await sendButton(page).click();
  await expect(bubble(page, '我改过').getByText('AI 生成', { exact: true })).toBeVisible();
  expect(posts()).toEqual([{ to: 'target-zhou', text: `${written}我改过`, draft: 'draft_3' }]);
});

test('ask AI: nothing goes into the box while a message is on its way, and what is typed on meanwhile stays the session\'s', async ({ page }) => {
  await openChat(page);
  await askAI(page);
  await writes(page, written);
  await expect(reply(page, '周遥')).toHaveValue(written);
  const gate = Promise.withResolvers<void>();
  postGate = gate.promise;
  await sendButton(page).click();
  await expect.poll(() => posts().length).toBe(1);
  const reads = () => calls.filter(call => call.method === 'GET' && call.path === '/api/message-drafts').length, before = reads();
  await writes(page, '第二版');
  await expect.poll(reads).toBeGreaterThan(before);
  await expect(progress(page)).toHaveText('会话「Pi 历史」写好了，没动你写的字');
  await expect(reply(page, '周遥')).toHaveValue(written);
  await reply(page, '周遥').press('End');
  await reply(page, '周遥').pressSequentially('还有一句');
  gate.resolve();
  await expect(bubble(page, written)).toHaveCount(1);
  await expect(strip(page)).toHaveCount(0);
  await expect(reply(page, '周遥')).toHaveValue(`${written}还有一句`);
  await sendButton(page).click();
  await expect(bubble(page, '还有一句').getByText('AI 生成', { exact: true })).toBeVisible();
  expect(posts().map(row => (row as { draft?: string }).draft)).toEqual(['draft_1', 'draft_1']);
});

test('ask AI: a reply whose receipt was lost stays in the box, and sent again it is still marked', async ({ page }) => {
  await openChat(page);
  await askAI(page);
  await writes(page, written);
  await expect(reply(page, '周遥')).toHaveValue(written);
  mode = 'lost';
  await sendButton(page).click();
  await expect(thread(page).getByRole('alert')).toContainText('发送结果未知');
  await changed(page, () => undefined);
  await expect(strip(page)).toHaveCount(0);
  await expect(reply(page, '周遥')).toHaveValue(written);
  mode = 'success';
  await thread(page).getByRole('button', { name: '刷新核对', exact: true }).click();
  await thread(page).getByRole('button', { name: '确认重新发送', exact: true }).click();
  await expect(reply(page, '周遥')).toHaveValue('');
  await expect(bubble(page, written).getByText('AI 生成', { exact: true })).toHaveCount(2);
  expect(posts().map(row => (row as { draft?: string }).draft)).toEqual(['draft_1', 'draft_1']);
});

test('ask AI: a cleared reply brought back by undo is the session\'s again', async ({ page }) => {
  await openChat(page);
  await askAI(page);
  await writes(page, written);
  await expect(reply(page, '周遥')).toHaveValue(written);
  await reply(page, '周遥').press('End');
  for (const change of ['', '我改过']) {
    await reply(page, '周遥').pressSequentially(change);
    await reply(page, '周遥').press('ControlOrMeta+a');
    await reply(page, '周遥').press('Delete');
    await expect(progress(page)).toHaveText('会话「Pi 历史」写好了');
    await reply(page, '周遥').press('ControlOrMeta+z');
    await expect(reply(page, '周遥')).toHaveValue(`${written}${change}`);
    await expect(progress(page)).toContainText('写的，可以改');
    await reply(page, '周遥').press('End');
  }
  await sendButton(page).click();
  await expect(bubble(page, '我改过').getByText('AI 生成', { exact: true })).toBeVisible();
  expect(posts()).toEqual([{ to: 'target-zhou', text: `${written}我改过`, draft: 'draft_1' }]);
});

test('ask AI: a text written anew after deleting the reply letter by letter is the owner\'s own, however it begins', async ({ page }) => {
  await openChat(page);
  const box = reply(page, '周遥'), letterByLetter = async (text: string) => { for (const _ of Array.from(text)) await box.press('Backspace'); };
  await askAI(page);
  await writes(page, '好的，周五给你');
  await expect(box).toHaveValue('好的，周五给你');
  await box.press('End');
  await letterByLetter('好的，周五给你');
  await box.pressSequentially('好');
  await expect(progress(page)).toHaveText('会话「Pi 历史」写好了，没动你写的字');
  await box.pressSequentially('吧明天我自己说');
  await sendButton(page).click();
  await expect(bubble(page, '好吧明天')).toHaveCount(1);
  await box.press('End');
  await box.pressSequentially('好');
  await box.press('ControlOrMeta+z');
  await expect(progress(page)).not.toContainText('写的，可以改');
  await box.fill('');
  await strip(page).getByRole('button', { name: '换成它写的', exact: true }).click();
  await box.press('End');
  await box.pressSequentially('，下午');
  await letterByLetter('好的，周五给你，下午');
  await expect(box).toHaveValue('');
  for (let n = 0; n < 12 && await box.inputValue() !== '好的，周五给你，下午'; n++) await box.press('ControlOrMeta+z');
  await expect(box).toHaveValue('好的，周五给你，下午');
  await expect(progress(page)).toContainText('写的，可以改');
  expect(posts()).toEqual([{ to: 'target-zhou', text: '好吧明天我自己说' }]);
});

test('ask AI: why a session did not stop goes with the state it was about', async ({ page }) => {
  await openChat(page);
  await askAI(page);
  refuses = '会话没有停下。';
  await strip(page).getByRole('button', { name: '停止', exact: true }).click();
  await expect(strip(page).getByRole('alert')).toBeVisible();
  await changed(page, () => { replies[0]!.state = 'unwritten'; });
  await expect(progress(page)).toHaveText('会话「Pi 历史」没写出来');
  await expect(strip(page).getByRole('alert')).toHaveCount(0);
});

test('ask AI: messages that could not be handed to a new session go to the same one with the next try', async ({ page }) => {
  await openChat(page);
  const made: string[] = [];
  page.on('response', response => { if (new URL(response.url()).pathname === '/api/agent/new') made.push(response.url()); });
  await bubble(page, original).getByRole('button', { name: '@AI', exact: true }).click();
  refuses = '带的消息太长，请少选几条。';
  const start = picker(page).getByRole('button', { name: '新建会话', exact: true });
  await start.click();
  await expect(picker(page).getByRole('alert')).toHaveText(refuses);
  refuses = undefined;
  await start.click();
  await expect(progress(page)).toHaveText('会话「回复周遥」正在处理');
  expect(made).toHaveLength(1);
  const [first, second] = handovers() as { session: string }[];
  expect(second!.session).toBe(first!.session);
});

test('ask AI: with the keyboard alone, picking starts at the message and 取消 goes back to the box', async ({ page }) => {
  await openChat(page);
  await bubble(page, original).getByRole('button', { name: '@AI', exact: true }).press('Enter');
  await picker(page).getByRole('button', { name: '再选几条', exact: true }).press('Enter');
  await expect(bubble(page, original).getByRole('checkbox')).toBeFocused();
  await page.keyboard.press('Space');
  await expect(thread(page).getByText('已选 0 条', { exact: true })).toBeVisible();
  await thread(page).getByRole('button', { name: '取消', exact: true }).press('Enter');
  await expect(reply(page, '周遥')).toBeFocused();
});

test('ask AI: a rewritten reply takes the place of one nobody changed, and leaves one the owner changed', async ({ page }) => {
  await openChat(page);
  await askAI(page);
  await writes(page, written);
  await expect(reply(page, '周遥')).toHaveValue(written);
  await writes(page, '第二版');
  await expect(reply(page, '周遥')).toHaveValue('第二版');
  await reply(page, '周遥').press('End');
  await reply(page, '周遥').pressSequentially('，我改过');
  await writes(page, '第三版');
  await expect(progress(page)).toHaveText('会话「Pi 历史」写好了，没动你写的字');
  await expect(reply(page, '周遥')).toHaveValue('第二版，我改过');
  await sendButton(page).click();
  await expect(strip(page)).toHaveCount(0);
  await expect(reply(page, '周遥')).toHaveValue('');
  expect(posts()).toEqual([{ to: 'target-zhou', text: '第二版，我改过', draft: 'draft_1' }]);
});

test('ask AI: a reload keeps the line, another chat\'s box stays its own, and a second hand-over takes the first one\'s place', async ({ page }) => {
  await openChat(page);
  await askAI(page);
  await page.reload();
  await openRow(page, '周遥');
  await expect(progress(page)).toHaveText('会话「Pi 历史」正在处理');
  await openRow(page, '陈嘉');
  await expect(strip(page)).toHaveCount(0);
  await writes(page, written);
  await expect.poll(() => calls.filter(call => call.path === '/api/message-drafts').length).toBeGreaterThanOrEqual(4);
  await expect(reply(page, '陈嘉')).toHaveValue('');
  await openRow(page, '周遥');
  await expect(reply(page, '周遥')).toHaveValue(written);
  await askAI(page, '你看一下', 'Claude 历史');
  await expect(progress(page)).toHaveText('会话「Claude 历史」正在处理');
  await writes(page, '第二份');
  await expect(reply(page, '周遥')).toHaveValue('第二份');
  expect(replies.map(row => [row.session, row.state])).toEqual([['seed-claude', 'written'], ['seed-pi', 'done']]);
});

test('ask AI: a session that wrote nothing can be opened to go on; one the question never reached says why', async ({ page }) => {
  await openChat(page);
  await askAI(page);
  await changed(page, () => { replies[0]!.state = 'unwritten'; });
  await expect(progress(page)).toHaveText('会话「Pi 历史」没写出来');
  await strip(page).getByRole('button', { name: '打开会话', exact: true }).click();
  await expect(composer(page, 'seed-pi')).toBeVisible();
  await changed(page, () => { replies[0]!.reason = '主机重启时还在排队，问题没有交给会话，请重新交一次。'; });
  await expect(progress(page)).toHaveText('会话「Pi 历史」没写出来：主机重启时还在排队，问题没有交给会话，请重新交一次。');
  await expect(strip(page).getByRole('button', { name: '打开会话', exact: true })).toHaveCount(0);
  await writes(page, written);
  await expect(reply(page, '周遥')).toHaveValue(written);
});

async function standsAt(page: Page, popover: ReturnType<typeof picker>, button: ReturnType<Page['locator']>) {
  await expect(popover).toBeVisible();
  const [box, at, screen] = [(await popover.boundingBox())!, (await button.boundingBox())!, page.viewportSize()!];
  expect(box.x).toBeGreaterThanOrEqual(8);
  expect(box.y).toBeGreaterThanOrEqual(8);
  expect(box.x + box.width).toBeLessThanOrEqual(screen.width - 8 + .5);
  expect(box.y + box.height).toBeLessThanOrEqual(screen.height - 8 + .5);
  expect(box.height).toBeLessThanOrEqual(screen.height * .7 + .5);
  expect(Math.min(Math.abs(box.y - at.y - at.height), Math.abs(at.y - box.y - box.height))).toBeCloseTo(6, 0);
}

test('ask AI: the sessions open at the button, not over a dimmed page; Esc and a press outside close them, the focus back on it', async ({ page }) => {
  await openChat(page);
  const first = bubble(page, original).getByRole('button', { name: '@AI', exact: true }), last = bubble(page, '收到，谢谢').getByRole('button', { name: '@AI', exact: true });
  await first.click();
  await standsAt(page, picker(page), first);
  await expect(page.locator('dialog[open]')).toHaveCount(0);
  await expect(picker(page).getByRole('searchbox')).toHaveCount(1);
  await expect(picker(page).getByRole('button', { name: /^Pi 历史/ })).toHaveText(/^Pi 历史[^·]+$/);
  await picker(page).press('Escape');
  await expect(picker(page)).toHaveCount(0);
  await expect(first).toBeFocused();
  await expect(panel(page)).toBeVisible();
  await first.click();
  await thread(page).getByRole('heading', { name: '周遥', exact: true }).click();
  await expect(picker(page)).toHaveCount(0);
  await expect(first).toBeFocused();
  await first.click();
  await first.click();
  await expect(picker(page)).toHaveCount(0);
  await last.click();
  await first.click();
  await standsAt(page, picker(page), first);
  await expect(picker(page).getByRole('textbox', { name: '想怎么处理', exact: true })).toBeFocused();
  await page.keyboard.press('ArrowUp');
  await expect(picker(page).getByRole('button', { name: '新建会话', exact: true })).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowDown');
  const second = picker(page).getByRole('button').nth(2);
  await expect(second).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(strip(page)).toBeVisible();
  expect(handovers()).toEqual([expect.objectContaining({ messages: [{ id: 'zhou-1', from: '周遥', text: original }] })]);
});

test('ask AI: many sessions scroll by themselves under the search; a new one asks for its workspace in the same place', async ({ page }) => {
  workspaceIndex.workspaces.push({ path: other, name: '另一个', bindings: [{ profile: 'public', projects: ['web'] }] });
  const sessions = Array.from({ length: 20 }, (_, n) => ({ id: `many-${n}`, name: `第 ${n} 个会话`, cwd: home }));
  expect((await page.request.post(`${origin}/__fixture/reset`, { data: { sessions } })).ok()).toBe(true);
  await openChat(page);
  const button = bubble(page, original).getByRole('button', { name: '@AI', exact: true });
  await button.click();
  await standsAt(page, picker(page), button);
  const list = picker(page).locator('.session-pick-rows');
  expect(await list.evaluate(node => node.scrollHeight > node.clientHeight)).toBe(true);
  await expect(picker(page).getByRole('button', { name: '新建会话', exact: true })).toBeInViewport();
  await picker(page).getByRole('searchbox', { name: '搜索会话', exact: true }).fill('第 17 个');
  await expect(list.getByRole('button')).toHaveText([/^第 17 个会话/]);
  await picker(page).getByRole('searchbox', { name: '搜索会话', exact: true }).fill('没有这个');
  await expect(list).toHaveText('没有匹配的会话');
  await picker(page).getByRole('textbox', { name: '想怎么处理', exact: true }).fill('简短些');
  await picker(page).getByRole('button', { name: '新建会话', exact: true }).click();
  await expect(picker(page).getByText('在哪个工作空间新建？', { exact: true })).toBeVisible();
  await expect(list.getByRole('button').first()).toBeFocused();
  await picker(page).getByRole('button', { name: '返回', exact: true }).click();
  await expect(picker(page).getByRole('textbox', { name: '想怎么处理', exact: true })).toHaveValue('简短些');
  await picker(page).getByRole('button', { name: '新建会话', exact: true }).click();
  await list.getByRole('button', { name: /^另一个/ }).click();
  await expect(progress(page)).toHaveText('会话「回复周遥」正在处理');
  expect(handovers()).toEqual([expect.objectContaining({ note: '简短些', session: expect.stringMatching(/^fixture-/) })]);
});

const pickRows = (page: Page) => picker(page).locator('.session-pick-rows');
const pickHeads = (page: Page) => pickRows(page).getByRole('heading');
const pickGroup = (page: Page, name: string) => pickRows(page).getByRole('region', { name, exact: true });
const moreOf = (page: Page, name: string) => pickGroup(page, name).getByRole('button', { name: /还有/ });
async function openCrowded(page: Page) {
  workspaceIndex.workspaces.push({ path: other, name: '另一个', bindings: [{ profile: 'public', projects: ['web'] }] });
  const sessions = [
    ...Array.from({ length: 33 }, (_, n) => ({ id: `many-${n}`, name: n ? `${['文档', '登录', '发布'][n % 3]} ${n}` : '主会话', cwd: home, ago: n ? 10 * n : 1 })),
    ...Array.from({ length: 6 }, (_, n) => ({ id: `other-${n}`, name: n ? `首页 ${n}` : '登录弹窗', cwd: other, ago: 10 * n + 5 })),
    { id: 'review', name: '接口变慢', cwd: home, ago: 700, agent: { id: 'review', name: '代码审查' } },
    { id: 'general', name: '随便聊聊', cwd: '/fixture', ago: .5 }, { id: 'loose', name: '临时看看', cwd: '/fixture/loose', ago: .2 },
  ];
  expect((await page.request.post(`${origin}/__fixture/reset`, { data: { empty: true, sessions, workspaces: { list: workspaceIndex.workspaces },
    lastMessageAt: Object.fromEntries(sessions.map(({ id, ago }) => [id, Date.now() - ago * 60_000])) } })).ok()).toBe(true);
  await openChat(page);
  await bubble(page, original).getByRole('button', { name: '@AI', exact: true }).click();
}

test('ask AI: the sessions stand under their workspaces, ten of each at first and ten more at every 「…」, in a search too', async ({ page }) => {
  await openCrowded(page);
  const home = pickGroup(page, 'fixture').getByRole('button'), more = moreOf(page, 'fixture'), search = picker(page).getByRole('searchbox', { name: '搜索会话', exact: true });
  await expect(pickHeads(page)).toHaveText(['fixture33', '另一个6', '智能体1', '对话2']);
  await expect(home).toHaveCount(11);
  await expect(home.first()).toHaveText(/^主会话[^·]+$/);
  await expect(more).toHaveText('…还有 23 个');
  await expect(pickGroup(page, '另一个').getByRole('button')).toHaveCount(6);
  await expect(pickGroup(page, '智能体').getByRole('button')).toHaveText(/^接口变慢代码审查 · fixture · [^·]+$/);
  await expect(pickGroup(page, '对话').getByRole('button')).toHaveText([/^临时看看loose · [^·]+$/, /^随便聊聊[^·]+$/]);

  for (let n = 0; n < 11; n++) await page.keyboard.press('ArrowDown');
  await expect(more).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(more).toHaveText('…还有 13 个');
  await expect(home.nth(10)).toBeFocused();
  await expect(home.nth(10)).toHaveText(/^登录 10/);
  await more.click();
  await expect(more).toHaveText('…还有 3 个');
  await expect(home.nth(20)).toBeFocused();
  await more.click();
  await expect(more).toHaveCount(0);
  await expect(home).toHaveCount(33);
  await expect(home.nth(30)).toBeFocused();
  for (let n = 29; n >= 0; n--) {
    await page.keyboard.press('ArrowUp');
    await expect(home.nth(n)).toBeFocused();
    expect(await home.nth(n).evaluate(node => node.getBoundingClientRect().top - node.closest('section')!.querySelector('h4')!.getBoundingClientRect().bottom)).toBeGreaterThanOrEqual(-.5);
  }

  await search.fill('登录');
  await expect(pickHeads(page)).toHaveText(['另一个1', 'fixture11']);
  await expect(more).toHaveText('…还有 1 个');
  await more.click();
  await expect(home).toHaveCount(11);
  await expect(more).toHaveCount(0);
  await search.fill('登');
  await expect(more).toHaveText('…还有 1 个');
  await search.fill('文档');
  await expect(pickHeads(page)).toHaveText(['fixture10']);
  await expect(home).toHaveCount(10);
  await search.fill('');
  await expect(pickHeads(page)).toHaveText(['fixture33', '另一个6', '智能体1', '对话2']);
  await expect(more).toHaveText('…还有 23 个');

  await home.first().click();
  await expect(picker(page)).toHaveCount(0);
  await bubble(page, original).getByRole('button', { name: '@AI', exact: true }).click();
  await expect(pickRows(page).getByRole('button').first()).toHaveText(/^主会话上次 · fixture · [^·]+$/);
  await expect(pickHeads(page)).toHaveText(['fixture32', '另一个6', '智能体1', '对话2']);
  await expect(home.first()).toHaveText(/^登录 1/);
  await expect(more).toHaveText('…还有 22 个');
  await search.fill('主会话');
  await expect(pickRows(page).getByRole('button')).toHaveText([/^主会话上次/]);
  await expect(pickHeads(page)).toHaveCount(0);
  await search.fill('首页');
  await expect(pickHeads(page)).toHaveText(['另一个5']);
  await expect(pickRows(page).getByRole('button')).toHaveCount(5);
});

test.describe('ask AI, the sessions by workspace at 390', () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  test('ask AI: on a phone every session and 「…」 is tall enough to tap, and 新建会话 stays in sight', async ({ page }) => {
    await openCrowded(page);
    await expect(moreOf(page, 'fixture')).toHaveText('…还有 23 个');
    expect(await pickRows(page).getByRole('button').evaluateAll(nodes => Math.min(...nodes.map(node => node.getBoundingClientRect().height)))).toBeGreaterThanOrEqual(44);
    expect(await fitsScreen(page)).toEqual([]);
    await moreOf(page, 'fixture').tap();
    await expect(moreOf(page, 'fixture')).toHaveText('…还有 13 个');
    expect(await fitsScreen(page)).toEqual([]);
    await expect(picker(page).getByRole('button', { name: '新建会话', exact: true })).toBeInViewport({ ratio: 1 });
  });
});

test('ask AI: a new session is named after the chat and opens no pane', async ({ page }) => {
  await openChat(page, '首期评审组');
  await bubble(page, '审查已通过').getByRole('button', { name: '@AI', exact: true }).click();
  await picker(page).getByRole('button', { name: '新建会话', exact: true }).click();
  await expect(progress(page)).toHaveText('会话「回复首期评审组」正在处理');
  expect(handovers()).toEqual([expect.objectContaining({ conversation: 'team-review', group: true, name: '首期评审组', session: expect.stringMatching(/^fixture-/),
    messages: [{ id: 'review-1', from: '周遥', text: '步骤能力档的审查已通过。' }] })]);
  await expect(page.getByRole('heading', { name: '选择会话', exact: true })).toBeVisible();
  await expect(rail(page).getByRole('button', { name: /^回复首期评审组/ })).toHaveCount(1);
});

test('ask AI: the session this chat was last given to comes first, marked 「上次」', async ({ page }) => {
  const rows = picker(page).locator('.session-pick-rows button');
  const offered = async (text = original) => {
    const button = bubble(page, text).getByRole('button', { name: '@AI', exact: true });
    await button.click();
    await expect(rows.first()).toBeVisible();
    const said = await rows.evaluateAll(nodes => nodes.map(node => ({ name: node.querySelector('strong')!.textContent!, last: node.querySelector('small')!.textContent!.startsWith('上次 · ') })));
    await button.click();
    await expect(picker(page)).toHaveCount(0);
    return said;
  };
  await openChat(page);
  const before = await offered();
  expect(before.map(row => row.last)).toEqual(before.map(() => false));
  const first = (name: string) => [{ name, last: true }, ...before.filter(row => row.name !== name)];
  await askAI(page, original, 'Claude 历史');
  expect(await offered()).toEqual(first('Claude 历史'));
  await askAI(page, original, 'Pi 历史');
  expect(await offered()).toEqual(first('Pi 历史'));

  const [pi, claude] = replies as [Reply, Reply];
  await changed(page, () => {
    Object.assign(pi, { state: 'written', text: written });
    claude.changedAt = new Date(Date.now() + 60_000).toISOString();
  });
  await expect(reply(page, '周遥')).toHaveValue(written);
  expect(replies[0]).toBe(claude);
  expect(await offered()).toEqual(first('Pi 历史'));

  await openRow(page, '首期评审组');
  expect(await offered('审查已通过')).toEqual(before);

  await openRow(page, '周遥');
  await changed(page, () => { Object.assign(pi, { session: 'archived', sessionName: '归档了的' }); });
  await expect(progress(page)).toContainText('归档了的');
  expect(await offered()).toEqual(before);
});

test('ask AI: a paired device has 引用 and 成员, no 「@AI」, and asks for no drafts', async ({ page, context }) => {
  await context.addCookies([{ name: 'pi_web_session', value: 'fixture.token', url: origin }]);
  await page.route('**/api/web-auth', route => route.request().method() === 'GET'
    ? route.fulfill({ json: { enabled: true, authenticated: true, device: { id: 'device-1', name: 'Phone' } } }) : route.fallback());
  await page.goto(origin);
  calls = [];
  await toggle(page).click();
  await openRow(page, '首期评审组');
  await expect(bubble(page, '审查已通过').getByRole('button')).toHaveText(['引用']);
  await expect(thread(page).getByRole('button', { name: '成员', exact: true })).toBeVisible();
  expect(calls.filter(call => call.path.startsWith('/api/message-drafts'))).toEqual([]);
});

const fitsScreen = (page: Page) => page.evaluate(() => [document.documentElement, ...document.querySelectorAll('.team-messages, .team-messages *, dialog[open], dialog[open] *, .session-pick, .session-pick *')]
  .filter(node => node.checkVisibility() && ((node.scrollWidth > node.clientWidth + 1 && !['hidden', 'visible', 'clip'].includes(getComputedStyle(node).overflowX)) ||
    node.getBoundingClientRect().right > innerWidth + 1)).map(node => `${node.tagName}.${node.className}`));
for (const width of [390, 360]) test.describe(`ask AI at ${width}`, () => {
  test.use({ viewport: { width, height: 844 }, isMobile: true, hasTouch: true });
  test(`ask AI: on a phone the window, the picking and every line over the box fit the screen (${width})`, async ({ page }) => {
    const long = 'averyveryverylongwordwithoutanyspacesaveryveryverylongwordwithoutanyspaces';
    threads.get('team-review')![0]!.text = `${long} 步骤能力档的审查已通过`;
    index.find(row => row.id === 'team-review')!.createdBy = owner;
    await openChat(page, '首期评审组');
    await bubble(page, long).getByRole('button', { name: '@AI', exact: true }).click();
    await standsAt(page, picker(page), bubble(page, long).getByRole('button', { name: '@AI', exact: true }));
    expect(await fitsScreen(page)).toEqual([]);
    await expect(picker(page)).toBeFocused();
    await picker(page).getByRole('button', { name: '再选几条', exact: true }).click();
    await expect(thread(page).getByText('已选 1 条')).toBeVisible();
    expect(await fitsScreen(page)).toEqual([]);
    await thread(page).getByRole('button', { name: '@AI', exact: true }).click();
    await standsAt(page, picker(page), thread(page).getByRole('button', { name: '@AI', exact: true }));
    expect(await fitsScreen(page)).toEqual([]);
    await page.setViewportSize({ width, height: 420 });
    await expect.poll(async () => { const box = (await picker(page).boundingBox())!; return box.y >= 7 && box.y + box.height <= 413; }).toBe(true);
    await page.setViewportSize({ width, height: 844 });
    await picker(page).getByRole('button', { name: /^Pi 历史/ }).click();
    await expect(progress(page)).toBeVisible();
    await expect(panel(page)).toBeVisible();
    await changed(page, () => { replies[0]!.sessionName = long; });
    await expect(progress(page)).toContainText(long);
    expect(await fitsScreen(page)).toEqual([]);
    await reply(page, '首期评审组').fill('我的话');
    await bubble(page, long).getByRole('button', { name: '引用', exact: true }).click();
    await writes(page, `${long}${long}`);
    await expect(progress(page)).toContainText('没动你写的字');
    expect(await fitsScreen(page)).toEqual([]);
    for (const name of ['换成它写的', '打开会话', '不要了']) expect((await strip(page).getByRole('button', { name, exact: true }).boundingBox())!.height).toBeGreaterThanOrEqual(40);
    await strip(page).getByRole('button', { name: '换成它写的', exact: true }).click();
    await sendButton(page).click();
    await expect(bubble(page, 'AI 生成')).toHaveCount(1);
    expect(await fitsScreen(page)).toEqual([]);
    await thread(page).getByRole('button', { name: '成员', exact: true }).click();
    await expect(members(page)).toBeVisible();
    expect(await fitsScreen(page)).toEqual([]);
  });
});

for (const [width, height] of [[667, 220], [360, 380]] as const) test.describe(`${width}×${height}`, () => {
  test.use({ viewport: { width, height }, isMobile: true, hasTouch: true });
  test(`ask AI: on a screen this low the sessions and 新建会话 are all in reach (${width}×${height})`, async ({ page }) => {
    const sessions = Array.from({ length: 20 }, (_, n) => ({ id: `many-${n}`, name: `第 ${n} 个会话`, cwd: home }));
    expect((await page.request.post(`${origin}/__fixture/reset`, { data: { sessions } })).ok()).toBe(true);
    await openChat(page);
    await bubble(page, original).getByRole('button', { name: '@AI', exact: true }).click();
    const box = (await picker(page).boundingBox())!, list = picker(page).locator('.session-pick-rows');
    expect(box.y).toBeGreaterThanOrEqual(8);
    expect(box.y + box.height).toBeLessThanOrEqual(height - 8 + .5);
    expect((await list.boundingBox())!.height).toBeGreaterThanOrEqual(80);
    const last = list.getByRole('button').last(), start = picker(page).getByRole('button', { name: '新建会话', exact: true });
    for (const target of [last, start]) {
      await target.scrollIntoViewIfNeeded();
      await expect(target).toBeInViewport({ ratio: .9 });
      expect((await target.boundingBox())!.y).toBeGreaterThanOrEqual(box.y);
      expect((await target.boundingBox())!.y).toBeLessThan(box.y + box.height);
    }
    await start.click();
    await expect(progress(page)).toBeVisible();
  });
});

for (const width of [390, 360]) test.describe(`contacts at ${width}`, () => {
  test.use({ viewport: { width, height: 844 }, isMobile: true, hasTouch: true });
  test(`on a phone the contacts fill the screen, with every name, count and button whole (${width})`, async ({ page }) => {
    index.find(row => row.id === 'team-chen')!.unread = 12;
    index.find(row => row.id === 'team-review')!.name = '登录改造群';
    await signIn(page, { origin });
    await toggle(page).click();
    await expect(row(page, '周遥')).toBeVisible();
    const contacts = panel(page).getByRole('region', { name: '联系人分组' });
    expect((await contacts.boundingBox())!.width).toBe(width);
    expect(await contacts.evaluate(node => [...node.querySelectorAll('h3, button, .team-messages-row > strong, .team-messages-project-name, .team-messages-unread')]
      .filter(item => item.checkVisibility() && item.scrollWidth > item.clientWidth + 1).map(item => item.textContent))).toEqual([]);
    await expect(contacts.getByRole('button', { name: '建群', exact: true })).toBeInViewport({ ratio: 1 });
    expect(await fitsScreen(page)).toEqual([]);
    await expect(panel(page).getByRole('separator', { name: '调整联系人列表宽度', exact: true })).toHaveCount(0);
  });
});

const answer = `**结论：可以合入，先补一处手机宽度的问题。** 桌面和主机两边都验过，剩下的不影响这次发布。

## 已经核对的

- **草稿不丢**：切换标签、断线重连、刷新页面，输入框里的字都在。
- **未读数对得上**：\`/api/team-messages\` 返回的数和页面显示一致。
- 旧版 AIHub 上只是没有「AI 生成」标记，聊天照常，见 polyforge#286。

## 各项用时

| 检查 | 结果 | 用时 | 说明 |
|---|---|---|---|
| 页面测试 | 通过 | 4 分 12 秒 | 62 条，重跑 10 次没有红过 |
| 主机测试 | 通过 | 1 分 40 秒 | 含断线与重启 |
| 手机宽度 | **没过** | 38 秒 | 360 宽时表格把页面撑开 |

消息从写到发的过程：

\`\`\`svg
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 420 84" fill="none" stroke="currentColor" font-family="sans-serif" font-size="13">
<title>起草到发送</title>
<rect x="4" y="22" width="110" height="40" rx="8"/><rect x="155" y="22" width="110" height="40" rx="8"/><rect x="306" y="22" width="110" height="40" rx="8"/>
<path d="M114 42h36m-6-5 6 5-6 5M265 42h36m-6-5 6 5-6 5"/>
<g stroke="none" fill="currentColor" text-anchor="middle"><text x="59" y="47">会话起草</text><text x="210" y="47">你来修改</text><text x="361" y="47">点发送</text></g>
</svg>
\`\`\`

## 接下来

1. 表格放进自己的滚动框，改动见 polyforge#692。
2. 在 360 和 412 宽各跑一次：

\`\`\`bash
npx -w apps/desktop playwright test team-messages mobile-chrome-height --reporter=list
\`\`\`

3. 跑完我再来回你，不用等。`;
const typed = '@陈嘉 先看这两件：\n1. 登录脚本报 401\n是签名过期\n2. 测试库连接数\n下午三点前给我';
const talk = () => [message('talk-1', '手机上的消息栏这次能一起发吗？', '09:38'), { ...message('talk-2', answer, '09:41', true, 'polyforge#286'), aiDrafted: true as const, replyTo: 'talk-1' },
  message('talk-3', typed, '09:43'), message('talk-4', '好，我来补。', '09:44', true)];
const lines = (target: ReturnType<Page['locator']>) => target.evaluate(node => (node as HTMLElement).innerText.split(/\n+/).filter(Boolean));
const stream = (page: Page) => panel(page).locator('.team-messages-stream:visible');
const fromEnd = (page: Page) => stream(page).evaluate(node => Math.round(node.scrollHeight - node.clientHeight - node.scrollTop));
const more = (within: ReturnType<Page['locator']>) => within.getByRole('button', { name: '展开全文', exact: true });
const less = (within: ReturnType<Page['locator']>) => within.getByRole('button', { name: '收起正文', exact: true });

test('Markdown: a message shows lists, bold, code, a table and a picture, keeps each line break, and opens its work items', async ({ page }, testInfo) => {
  await signIn(page, { origin });
  await toggle(page).click();
  threads.set(zhouId, [message('talk-0', '贴一段配置：\n\n<host>\n  <port>22</port>\n</host>', '09:30'), ...talk()]);
  await openRow(page, '周遥');
  expect(await lines(bubble(page, '贴一段配置').locator('.session-markdown'))).toEqual(['贴一段配置：', '<host>', '<port>22</port>', '</host>']);
  const items = panel(page).locator('.team-messages-bubble:visible');
  const long = items.filter({ hasText: '结论' });
  await more(long).click();
  await expect(long.locator('strong').filter({ hasText: '结论：可以合入' })).toBeVisible();
  await expect(long.locator('ul > li')).toHaveCount(3);
  await expect(long.locator('ol > li').first()).toHaveCSS('list-style-type', 'decimal');
  await expect(long.locator('code', { hasText: '/api/team-messages' })).toBeVisible();
  await expect(long.getByRole('table')).toContainText('页面测试');
  await expect(long.locator('.session-code pre')).toContainText('playwright test team-messages');
  await expect(long.locator('.svg-picture-host svg text').first()).toHaveText('会话起草');
  const size = (target: ReturnType<Page['locator']>) => target.evaluate(node => parseFloat(getComputedStyle(node).fontSize));
  expect(await size(long.getByRole('heading', { name: '已经核对的' }))).toBeLessThanOrEqual(await size(long.locator('ul > li').first()) * 1.1);
  await panel(page).screenshot({ path: testInfo.outputPath('markdown-chat.png') });
  const plain = items.filter({ hasText: '@陈嘉' });
  expect(await lines(plain.locator('.session-markdown'))).toEqual(['@陈嘉 先看这两件：', '登录脚本报 401', '是签名过期', '测试库连接数', '下午三点前给我']);
  await expect(long.locator('.team-messages-quoted')).toHaveText('周遥：手机上的消息栏这次能一起发吗？');
  await long.locator('.session-markdown').getByRole('button', { name: 'polyforge#692', exact: true }).click();
  await expect(page.getByRole('heading', { name: '工单', exact: true })).toBeVisible();
});

test('Markdown: a long message shows its start until 展开全文; a short one has no such button', async ({ page }) => {
  await signIn(page, { origin });
  await toggle(page).click();
  threads.set(zhouId, talk());
  await openRow(page, '周遥');
  const items = panel(page).locator('.team-messages-bubble:visible'), long = items.filter({ hasText: '结论' });
  await expect(more(items)).toHaveCount(1);
  await expect(more(long)).toHaveAttribute('aria-expanded', 'false');
  const text = long.locator('.folded-markdown-text'), height = async () => (await text.boundingBox())!.height;
  const line = await long.locator('.session-markdown').evaluate(node => parseFloat(getComputedStyle(node).lineHeight));
  const folded = await height();
  expect(folded / line).toBeGreaterThan(11);
  expect(folded / line).toBeLessThan(17);
  await expect(long.locator('.svg-picture-host svg')).toBeAttached();
  expect(await fromEnd(page)).toBeLessThanOrEqual(1);
  await more(long).scrollIntoViewIfNeeded();
  const at = () => stream(page).evaluate(node => node.scrollTop);
  const before = await at();
  await more(long).click();
  await expect(less(long)).toHaveAttribute('aria-expanded', 'true');
  expect(await height()).toBeGreaterThan(folded * 1.8);
  expect(await text.evaluate(node => node.scrollHeight - node.clientHeight)).toBeLessThanOrEqual(1);
  expect(await at()).toBe(before);
  await less(long).click();
  await expect(more(long)).toBeInViewport();
  expect(await height()).toBe(folded);
});

async function openTexts(page: Page, texts: string[]) {
  threads.set(zhouId, texts.map((text, n) => message(`text-${n}`, text, `09:${10 + n}`)));
  if (await panel(page).isHidden()) await toggle(page).click();
  await openRow(page, '周遥');
  const items = panel(page).locator('.team-messages-bubble:visible');
  await expect(items).toHaveCount(texts.length);
  return items;
}

test('Markdown: a message loses no word its writer meant as plain text', async ({ page }) => {
  await signIn(page, { origin });
  const items = (await openTexts(page, ['工期大概 3~5 天，测试 7~9 天，~~不加人~~', '[设计稿]: https://example.com/a', '[注意]: 明天上线\n[负责人]: 陈嘉',
    '[^2]: 没有人引用的注', '见说明[^1] 和 [文档][d]\n\n[^1]: 说明在这里\n\n[d]: https://example.com/d', '1. 可以\n3. 先不做\n   1. 里面的\n   5. 里面又一条\n4. 再说', '1. 甲\n1. 乙\n1. 丙'])).locator('.session-markdown');
  expect(await lines(items.nth(0))).toEqual(['工期大概 3~5 天，测试 7~9 天，不加人']);
  await expect(items.nth(0).locator('del')).toHaveText('不加人');
  expect(await lines(items.nth(1))).toEqual(['[设计稿]: https://example.com/a']);
  expect(await lines(items.nth(2))).toEqual(['[注意]: 明天上线', '[负责人]: 陈嘉']);
  expect(await lines(items.nth(3))).toEqual(['[^2]: 没有人引用的注']);
  await expect(items.nth(4).getByRole('link', { name: '文档', exact: true })).toHaveAttribute('href', 'https://example.com/d');
  await expect(items.nth(4).getByText('说明在这里')).toHaveCount(1);
  expect(await items.nth(5).locator('li').evaluateAll(nodes => nodes.map(node => (node as HTMLLIElement).value))).toEqual([1, 3, 1, 5, 4]);
  await expect(items.nth(6).locator('li')).toHaveCount(3);
  await expect(items.nth(6).locator('li[value]')).toHaveCount(0);
});

test('Markdown: a path under this host\'s ports or files in a message is no link, for its writer\'s host may be another', async ({ page }) => {
  await signIn(page, { origin });
  const items = await openTexts(page, ['看 /preview/5173/ 和 `/files/work/report/`，或 [这里](/preview/5173/a)、http://localhost:5173/preview/5173/，不是 https://example.com/b']);
  await expect(items).toContainText('/preview/5173/ 和 /files/work/report/，或 这里、http://localhost:5173/preview/5173/，');
  await expect(items.getByRole('link')).toHaveText(['https://example.com/b']);
});

test('Markdown: typing in a session parses no message again, its panel open or put away', async ({ page }) => {
  await page.addInitScript(() => {
    const { matchAll } = String.prototype;
    Object.assign(window, { parses: 0 });
    String.prototype.matchAll = function (this: string, pattern: RegExp) {
      if (String(this).includes('数一数')) (window as unknown as { parses: number }).parses += 1;
      return matchAll.call(this, pattern);
    };
  });
  const parses = () => page.evaluate(() => (window as unknown as { parses: number }).parses);
  await page.reload();
  await signIn(page, { origin });
  await rail(page).getByRole('button', { name: /^Pi 历史/ }).click();
  const box = composer(page, 'seed-pi');
  await expect(box).toBeVisible();
  await openTexts(page, ['数一数 polyforge#692', '数一数第二条']);
  await box.pressSequentially('先');
  const before = await parses();
  expect(before).toBeGreaterThan(0);
  await box.pressSequentially('写十个字看看');
  await expect(box).toHaveValue('先写十个字看看');
  expect(await parses()).toBe(before);
  await toggle(page).click();
  await expect(panel(page)).toBeHidden();
  await box.pressSequentially('再写几个');
  await expect(box).toHaveValue('先写十个字看看再写几个');
  expect(await parses()).toBe(before);
});

test('Markdown: a long message folded from its end has its start in sight', async ({ page }) => {
  await signIn(page, { origin });
  const items = await openTexts(page, ['先说一句', answer, ...Array.from({ length: 12 }, (_, n) => `后面第 ${n + 1} 条`)]), long = items.nth(1);
  await more(long).click();
  await less(long).scrollIntoViewIfNeeded();
  await expect(long.getByText('结论：可以合入')).not.toBeInViewport();
  await less(long).click();
  await expect(long.getByText('结论：可以合入')).toBeInViewport({ ratio: 1 });
});

test('Markdown: a read that brings nothing new leaves the reader in place; a new message goes to the end', async ({ page }) => {
  await page.clock.install();
  await page.reload();
  threads.set(zhouId, talk());
  await signIn(page, { origin });
  await toggle(page).click();
  await openRow(page, '周遥');
  const long = bubble(page, '结论');
  await more(long).scrollIntoViewIfNeeded();
  await more(long).click();
  await long.getByRole('table').scrollIntoViewIfNeeded();
  const at = () => stream(page).evaluate(node => node.scrollTop);
  const place = await at();
  expect(await fromEnd(page)).toBeGreaterThan(100);
  const reads = () => calls.filter(call => call.method === 'GET' && call.path.startsWith(`${endpoint}/`)).length;
  let before = reads();
  await page.clock.fastForward(15_000);
  await expect.poll(reads, { timeout: 20_000 }).toBeGreaterThan(before);
  before = reads();
  await page.clock.fastForward(15_000);
  await expect.poll(reads, { timeout: 20_000 }).toBeGreaterThan(before);
  expect(await at()).toBe(place);
  await expect(less(long)).toBeVisible();
  threads.get(zhouId)!.push(message('talk-5', '补好了，你再看一眼。', '09:50'));
  await page.clock.fastForward(15_000);
  await expect(bubble(page, '补好了')).toBeInViewport({ ratio: 1, timeout: 20_000 });
  await expect.poll(() => fromEnd(page), { timeout: 20_000 }).toBeLessThanOrEqual(1);
});

test('Markdown: a row of one line shows no marks, a quote as it was written', async ({ page }) => {
  const text = '**可以合入** 见 polyforge#286\n- 改 a_b.ts';
  threads.set(zhouId, [message('one-1', text, '09:38'), { ...message('one-2', '好', '09:39', true), replyTo: 'one-1' }]);
  threads.set('team-chen', [message('one-3', text, '09:40')]);
  Object.assign(index.find(item => item.id === 'team-chen')!, { last: { text, createdAt: at('09:40'), mine: false } });
  await signIn(page, { origin });
  await toggle(page).click();
  await expect(row(page, '陈嘉').locator('small')).toHaveText('可以合入 见 polyforge#286 改 a_b.ts');
  await openRow(page, '周遥');
  await expect(thread(page).locator('.team-messages-quoted')).toHaveText('周遥：**可以合入** 见 polyforge#286 - 改 a_b.ts');
});

test('Markdown: 引用 and @AI are out of sight until the pointer or the keyboard is on their message, and take no room', async ({ page }) => {
  threads.set(zhouId, talk());
  await signIn(page, { origin });
  await toggle(page).click();
  await openRow(page, '周遥');
  const last = bubble(page, '好，我来补。'), quote = last.getByRole('button', { name: '引用', exact: true }), ask = last.getByRole('button', { name: '@AI', exact: true });
  await reply(page, '周遥').hover();
  const both = last.locator('.team-messages-hover');
  await expect(both).toHaveCSS('opacity', '0');
  expect(await last.evaluate(node => {
    const css = getComputedStyle(node), box = node.getBoundingClientRect();
    const first = node.firstElementChild!.getBoundingClientRect(), text = node.querySelector('.session-markdown')!.getBoundingClientRect();
    return { frame: css.borderTopWidth, corner: css.borderRadius, over: Math.round(first.top - box.top), under: Math.round(box.bottom - text.bottom) };
  })).toEqual({ frame: '0px', corner: '20px', over: 8, under: 8 });
  await last.hover();
  await expect(both).toHaveCSS('opacity', '1');
  for (const button of [quote, ask]) await expect(button).toHaveCSS('opacity', '1');
  await reply(page, '周遥').hover();
  await expect(both).toHaveCSS('opacity', '0');
  await quote.focus();
  await expect(both).toHaveCSS('opacity', '1');
  await page.keyboard.press('Tab');
  await expect(ask).toBeFocused();
  await expect(both).toHaveCSS('opacity', '1');
  await quote.click();
  await expect(thread(page).getByText('引用 你：好，我来补。', { exact: true })).toBeVisible();
});

for (const width of [360, 412]) test.describe(`Markdown at ${width}`, () => {
  test.use({ viewport: { width, height: 844 }, isMobile: true, hasTouch: true });
  test(`Markdown: on a phone a wide table and long code scroll in their own frame, and the buttons are plain to see (${width})`, async ({ page }) => {
    const wide = `${answer}\n\n\`\`\`text\n${'averyveryverylongline'.repeat(12)}\n\`\`\`\n\n${'averyveryverylongword'.repeat(8)}`;
    threads.set(zhouId, [...talk(), message('talk-6', wide, '09:46')]);
    await signIn(page, { origin });
    await toggle(page).click();
    await openRow(page, '周遥');
    const sideways = () => page.evaluate(() => [document.documentElement, ...document.querySelectorAll<HTMLElement>('.team-messages, .team-messages *')]
      .filter(node => node.checkVisibility() && !node.closest('.session-markdown-table, .svg-picture') &&
        node.scrollWidth > node.clientWidth + 1 && !['hidden', 'visible', 'clip'].includes(getComputedStyle(node).overflowX)).map(node => `${node.tagName}.${node.className}`));
    const check = async () => {
      const last = panel(page).locator('.team-messages-bubble:visible').last();
      expect(await sideways()).toEqual([]);
      await more(last).click();
      expect(await sideways()).toEqual([]);
      const frame = last.locator('.session-markdown-table');
      expect(await frame.evaluate(node => node.scrollWidth - node.clientWidth)).toBeGreaterThan(0);
      expect((await frame.boundingBox())!.x + (await frame.boundingBox())!.width).toBeLessThanOrEqual(width);
      expect((await less(last).boundingBox())!.height).toBeGreaterThanOrEqual(40);
    };
    await expect(bubble(page, '好，我来补。')).toBeVisible();
    const buttons = await thread(page).getByRole('button', { name: /^(引用|@AI)$/ }).all();
    expect(buttons).toHaveLength(10);
    for (const button of buttons) await expect(button).toHaveCSS('opacity', '1');
    for (const pair of await thread(page).locator('.team-messages-hover').all()) await expect(pair).toHaveCSS('opacity', '1');
    await page.setViewportSize({ width, height: 500 });
    await expect.poll(() => fromEnd(page), { timeout: 20_000 }).toBeLessThanOrEqual(1);
    await page.setViewportSize({ width, height: 844 });
    await check();
  });
});

const picking = (page: Page) => thread(page).getByRole('button', { name: '添加图片', exact: true });
const waiting = (page: Page) => thread(page).getByRole('list', { name: '待发送的图片', exact: true });
const waitingNames = (page: Page) => waiting(page).locator('.attachment-list-name');
type File = { name: string; bytes: Buffer; type?: string };
const paste = (box: Locator, file: File, text?: string) => box.evaluate((element, { name, type, base64, text }) => {
  const clipboardData = new DataTransfer();
  clipboardData.items.add(new File([Uint8Array.from(atob(base64), char => char.charCodeAt(0))], name, { type }));
  if (text) clipboardData.setData('text/plain', text);
  return element.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
}, { name: file.name, type: file.type ?? 'image/png', base64: file.bytes.toString('base64'), text });
async function pick(page: Page, ...files: File[]) {
  const chooser = page.waitForEvent('filechooser');
  await picking(page).click();
  await (await chooser).setFiles(files.map(({ name, bytes, type = 'image/png' }) => ({ name, mimeType: type, buffer: bytes })));
}
function pictured(id: string, text: string, time: string, images: Buffer[], mine = false): Message {
  return { ...message(id, text, time, mine), images: images.map((bytes, n) => {
    pictures.set(`img_${id}_${n + 1}`, { mime: 'image/png', bytes });
    return { id: `img_${id}_${n + 1}`, mime: 'image/png', size: bytes.length };
  }) };
}
const imagesOf = (within: Locator) => within.getByRole('group', { name: '图片', exact: true });
const lastBubble = (page: Page) => thread(page).locator('.team-messages-bubble').last();
const drawn = (picture: Locator) => expect.poll(() => picture.evaluate(node => (node as HTMLImageElement).naturalWidth), { timeout: 20_000 }).toBeGreaterThan(0);
const imageReads = () => calls.filter(call => call.method === 'GET' && call.path.startsWith(imagesEndpoint)).map(call => call.path);

test('images: pasted and picked ones wait over the box, each to be taken out, wait in their own chat, and go out with the words', async ({ page }) => {
  const [login, checks, phone] = [await screenshot(page, 'login'), await screenshot(page, 'checks'), await screenshot(page, 'phone')];
  await openChat(page);
  expect(await paste(reply(page, '周遥'), { name: 'image.png', bytes: login })).toBe(false);
  await expect(waitingNames(page)).toHaveText(['image.png']);
  await expect(sendButton(page)).toBeEnabled();
  await pick(page, { name: '回归.png', bytes: checks }, { name: '手机.png', bytes: phone });
  await expect(waitingNames(page)).toHaveText(['image.png', '回归.png', '手机.png']);
  await waiting(page).getByRole('button', { name: '移除附件 回归.png', exact: true }).click();
  await expect(waitingNames(page)).toHaveText(['image.png', '手机.png']);
  await waiting(page).getByRole('button', { name: '移除附件 手机.png', exact: true }).click();
  await expect(picking(page)).toBeFocused();
  await pick(page, { name: '手机.png', bytes: phone });
  await expect(waitingNames(page)).toHaveText(['image.png', '手机.png']);
  await reply(page, '周遥').fill('登录报 401，手机上也一样');
  await openRow(page, '陈嘉');
  await expect(waiting(page)).toHaveCount(0);
  await expect(sendButton(page)).toBeDisabled();
  await openRow(page, '周遥');
  await expect(waitingNames(page)).toHaveText(['image.png', '手机.png']);
  await sendButton(page).click();
  const sent = bubble(page, '登录报 401');
  await expect(imagesOf(sent).getByRole('img')).toHaveCount(2);
  await expect(waiting(page)).toHaveCount(0);
  await expect(reply(page, '周遥')).toHaveValue('');
  expect(posts()).toEqual([{ to: 'target-zhou', text: '登录报 401，手机上也一样',
    images: [login, phone].map(bytes => ({ mime: 'image/png', data: bytes.toString('base64') })) }]);
  for (const picture of await imagesOf(sent).getByRole('img').all()) await drawn(picture);
});

test('images: a message may be images alone: no words stand in the chat, 「[图片]」 in the list and where it is quoted', async ({ page }) => {
  const login = await screenshot(page, 'login');
  await openChat(page);
  await paste(reply(page, '周遥'), { name: 'image.png', bytes: login });
  await expect(waitingNames(page)).toHaveCount(1);
  await sendButton(page).click();
  const sent = lastBubble(page);
  await drawn(imagesOf(sent).getByRole('img'));
  expect(posts()).toEqual([{ to: 'target-zhou', text: '', images: [{ mime: 'image/png', data: login.toString('base64') }] }]);
  await expect(sent).not.toContainText('[图片]');
  await expect(row(page, '周遥')).toContainText('你：[图片]');
  await sent.getByRole('button', { name: '引用', exact: true }).click();
  await expect(thread(page).getByText('引用 你：[图片]', { exact: true })).toBeVisible();
  await imagesOf(sent).getByRole('button', { name: /图片 1$/ }).first().click();
  const zoom = page.getByRole('dialog', { name: '图片预览：图片 1', exact: true });
  await expect(zoom).toBeVisible();
  expect((await zoom.getByRole('img').boundingBox())!.width).toBeGreaterThan(600);
  await page.keyboard.press('Escape');
  await expect(zoom).toHaveCount(0);
});

test('images: words copied with a picture are pasted as words too', async ({ page }) => {
  await openChat(page);
  expect(await paste(reply(page, '周遥'), { name: 'image.png', bytes: await screenshot(page, 'login') }, '表格里的字')).toBe(true);
  await expect(waitingNames(page)).toHaveCount(1);
});

test('images: a send that fails, or whose outcome is unknown, keeps the images and the words', async ({ page }) => {
  await openChat(page);
  await paste(reply(page, '周遥'), { name: 'image.png', bytes: await screenshot(page, 'login') });
  await expect(waitingNames(page)).toHaveCount(1);
  await reply(page, '周遥').fill('看图');
  mode = 'rejected';
  await sendButton(page).click();
  await expect(thread(page).getByRole('alert')).toHaveText('收件人暂不可用');
  await expect(waitingNames(page)).toHaveCount(1);
  await expect(reply(page, '周遥')).toHaveValue('看图');
  mode = 'unknown';
  await sendButton(page).click();
  await expect(thread(page).getByText('发送结果未知，草稿已保留，请刷新核对。')).toBeVisible();
  await expect(waitingNames(page)).toHaveCount(1);
  mode = 'success';
  await thread(page).getByRole('button', { name: '刷新核对', exact: true }).click();
  await thread(page).getByRole('button', { name: '确认重新发送', exact: true }).click();
  await expect(waiting(page)).toHaveCount(0);
  expect(posts()).toHaveLength(3);
});

test('images: one for somebody new stays in the box when the receipt is lost and the chat is listed', async ({ page }) => {
  await openChat(page, '何澄');
  await paste(reply(page, '何澄'), { name: 'image.png', bytes: await screenshot(page, 'login') });
  await expect(waitingNames(page)).toHaveCount(1);
  mode = 'lost';
  await sendButton(page).click();
  await thread(page).getByRole('button', { name: '刷新核对', exact: true }).click();
  await expect(thread(page).getByText('已刷新，请核对消息记录，确认未送达再重发。')).toBeVisible();
  await expect(imagesOf(lastBubble(page)).getByRole('img')).toHaveCount(1);
  await expect(waitingNames(page)).toHaveCount(1);
});

test('images: the owner deletes one of their own after a word, and it is asked for no more; another\'s has no such button', async ({ page }) => {
  const login = await screenshot(page, 'login'), checks = await screenshot(page, 'checks');
  threads.set(zhouId, [pictured('theirs', '我这边是这样', '09:38', [login]), pictured('own', '我这边两张', '09:40', [checks, login], true)]);
  await openChat(page);
  const theirs = imagesOf(bubble(page, '我这边是这样'));
  await drawn(theirs.getByRole('img'));
  await expect(theirs.getByRole('img')).toHaveAttribute('loading', 'lazy');
  await expect(theirs.getByRole('button')).toHaveCount(1);
  const own = bubble(page, '我这边两张'), dialog = page.getByRole('dialog', { name: '删除这张图片？', exact: true });
  await drawn(imagesOf(own).getByRole('img').first());
  await imagesOf(own).getByRole('button', { name: '删除图片 1', exact: true }).click();
  await dialog.getByRole('button', { name: '取消', exact: true }).click();
  await expect(imagesOf(own).getByRole('img')).toHaveCount(2);
  await imagesOf(own).getByRole('button', { name: '删除图片 1', exact: true }).click();
  refuses = '无法确认图片是否已删除，请重试。';
  await dialog.getByRole('button', { name: '删除图片', exact: true }).click();
  await expect(dialog.getByText(refuses, { exact: true })).toBeVisible();
  refuses = undefined;
  const chatReads = () => calls.filter(call => call.method === 'GET' && call.path.startsWith(`${endpoint}/`)).length, readsBefore = chatReads();
  await dialog.getByRole('button', { name: '重试删除', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect.poll(chatReads).toBeGreaterThan(readsBefore);
  await expect(imagesOf(own).getByText('图片已删除', { exact: true })).toBeVisible();
  await expect(imagesOf(own).getByRole('img')).toHaveCount(1);
  await expect(own).toContainText('我这边两张');
  const asked = () => imageReads().filter(path => path.endsWith('/img_own_1')).length, before = asked();
  await page.reload();
  await openRow(page, '周遥');
  await expect(imagesOf(own).getByText('图片已删除', { exact: true })).toBeVisible();
  expect(asked()).toBe(before);
});

test('images: deleted by keyboard, the focus goes on to what follows in the message', async ({ page }) => {
  const login = await screenshot(page, 'login');
  threads.set(zhouId, [pictured('own', '我这边两张', '09:40', [login, login], true)]);
  await openChat(page);
  const own = bubble(page, '我这边两张'), dialog = page.getByRole('dialog', { name: '删除这张图片？', exact: true });
  const remove = async (n: number) => {
    await own.getByRole('button', { name: `删除图片 ${n}`, exact: true }).press('Enter');
    await dialog.getByRole('button', { name: '删除图片', exact: true }).press('Enter');
    await expect(imagesOf(own).getByText('图片已删除', { exact: true })).toHaveCount(n);
    await expect(dialog).toHaveCount(0);
  };
  await drawn(imagesOf(own).getByRole('img').first());
  await remove(1);
  await expect(own.getByRole('button', { name: '放大查看：图片 2', exact: true })).toBeFocused();
  await remove(2);
  await expect(own.getByRole('button', { name: '引用', exact: true })).toBeFocused();
});

test('images: a send takes along what it had: what is pasted meanwhile, and what waits in another chat, stays', async ({ page }) => {
  const login = await screenshot(page, 'login');
  await openChat(page, '陈嘉');
  await paste(reply(page, '陈嘉'), { name: '给陈嘉.png', bytes: login });
  await expect(waitingNames(page)).toHaveCount(1);
  await openRow(page, '周遥');
  await paste(reply(page, '周遥'), { name: '第一张.png', bytes: login });
  await expect(waitingNames(page)).toHaveCount(1);
  const { promise, resolve } = Promise.withResolvers<void>();
  postGate = promise;
  await sendButton(page).click();
  await paste(reply(page, '周遥'), { name: '第二张.png', bytes: login });
  await expect(waitingNames(page)).toHaveText(['第一张.png', '第二张.png']);
  resolve();
  await expect(waitingNames(page)).toHaveText(['第二张.png']);
  await openRow(page, '陈嘉');
  await expect(waitingNames(page)).toHaveText(['给陈嘉.png']);
});

test('images: a send with them is waited for 90 seconds, one of words alone 30', async ({ page }) => {
  await page.clock.install();
  // The browser's own timeout signals do not follow the test's clock.
  await page.addInitScript(() => {
    AbortSignal.timeout = ms => {
      const over = new AbortController();
      setTimeout(() => over.abort(new DOMException('timed out', 'TimeoutError')), ms);
      return over.signal;
    };
  });
  await page.reload();
  const login = await screenshot(page, 'login');
  await openChat(page);
  const { promise, resolve } = Promise.withResolvers<void>();
  postGate = promise;
  const sending = thread(page).getByRole('button', { name: '发送中…', exact: true }), unknown = thread(page).getByText('发送结果未知，草稿已保留，请刷新核对。');
  const sendFor = async (seconds: number, count: number) => {
    await sendButton(page).click();
    await expect.poll(() => posts().length).toBe(count);
    await page.clock.fastForward((seconds - 5) * 1000);
    await page.evaluate(() => fetch('/api/web-auth').then(() => undefined));
    await expect(sending).toBeVisible();
    await page.clock.fastForward(6_000);
    await expect(unknown).toBeVisible();
  };
  await paste(reply(page, '周遥'), { name: 'image.png', bytes: login });
  await expect(waitingNames(page)).toHaveCount(1);
  await sendFor(90, 1);
  await openRow(page, '陈嘉');
  await reply(page, '陈嘉').fill('只有字');
  await sendFor(30, 2);
  resolve();
});

test('images: one that could not be read is tried again with each read of the chat; one that is there stays as it is', async ({ page }) => {
  await page.clock.install();
  await page.reload();
  const login = await screenshot(page, 'login');
  threads.set(zhouId, [pictured('two', '两张', '09:40', [login, login])]);
  const held = pictures.get('img_two_2')!;
  pictures.delete('img_two_2');
  await openChat(page);
  const images = imagesOf(bubble(page, '两张')), broken = images.getByText('图片打不开', { exact: true });
  const reads = (n: number) => imageReads().filter(path => path.endsWith(`/img_two_${n}`)).length;
  await expect(broken).toBeVisible();
  await drawn(images.getByRole('img'));
  await images.getByRole('img').evaluate(node => { (window as unknown as { first: Element }).first = node; });
  let before = reads(2);
  await page.clock.fastForward(15_000);
  await expect.poll(() => reads(2), { timeout: 20_000 }).toBeGreaterThan(before);
  await expect(broken).toBeVisible();
  pictures.set('img_two_2', held);
  before = reads(2);
  await panel(page).getByRole('button', { name: '刷新团队消息', exact: true }).click();
  await expect(images.getByRole('img')).toHaveCount(2);
  await drawn(images.getByRole('img').last());
  expect(reads(2)).toBeGreaterThan(before);
  await expect(broken).toHaveCount(0);
  expect(await images.getByRole('img').first().evaluate(node => node === (window as unknown as { first: Element }).first)).toBe(true);
  expect(reads(1)).toBe(1);
});

test('images: 删除 stays off a picture until the pointer or the keyboard is on that one; a narrow window always shows it', async ({ page }) => {
  const login = await screenshot(page, 'login');
  threads.set(zhouId, [pictured('own', '我这边两张', '09:40', [login, login], true)]);
  await openChat(page);
  const images = imagesOf(bubble(page, '我这边两张')), remove = (n: number) => images.getByRole('button', { name: `删除图片 ${n}`, exact: true });
  const zoom = images.getByRole('button', { name: '放大查看：图片 1', exact: true });
  const shown = async (first: string, second: string) => {
    await expect(remove(1)).toHaveCSS('opacity', first);
    await expect(remove(2)).toHaveCSS('opacity', second);
  };
  await drawn(images.getByRole('img').first());
  await reply(page, '周遥').hover();
  await shown('0', '0');
  await zoom.hover();
  await shown('1', '0');
  await zoom.click();
  await page.getByRole('dialog', { name: '图片预览：图片 1', exact: true }).getByRole('button', { name: /^关闭/ }).click();
  await reply(page, '周遥').hover();
  await expect(zoom).toBeFocused();
  await shown('0', '0');
  await page.keyboard.press('Tab');
  await expect(remove(1)).toBeFocused();
  await shown('1', '0');
  await page.keyboard.press('Tab');
  await page.keyboard.press('Tab');
  await expect(remove(2)).toBeFocused();
  await shown('0', '1');
  await page.keyboard.press('Enter');
  await expect(page.getByRole('dialog', { name: '删除这张图片？', exact: true })).toBeVisible();
  await page.keyboard.press('Escape');
  await page.setViewportSize({ width: 690, height: 900 });
  await shown('1', '1');
});

test('images: more than fit in a message, and a file that is no image, are refused with the reason; what waits stays', async ({ page }) => {
  const login = { name: '登录.png', bytes: await screenshot(page, 'login') };
  await openChat(page);
  await pick(page, login, login, login);
  await expect(waitingNames(page)).toHaveCount(3);
  await page.evaluate(() => {
    const read = window.createImageBitmap;
    Object.assign(window, { opened: 0, createImageBitmap: (...input: Parameters<typeof read>) => {
      (window as unknown as { opened: number }).opened += 1;
      return read(...input);
    } });
  });
  await pick(page, login, login);
  await expect(thread(page).getByRole('alert')).toHaveText('最多发送 4 张图片，单张不超过 2 MB，合计不超过 4 MB。');
  await expect(waitingNames(page)).toHaveCount(3);
  expect(await page.evaluate(() => (window as unknown as { opened: number }).opened)).toBe(0);
  await paste(reply(page, '周遥'), { name: '说明.svg', type: 'image/svg+xml', bytes: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>') });
  await expect(thread(page).getByRole('alert')).toHaveText('图片无效，请选择 PNG、JPEG、GIF 或 WebP。');
  await expect(waitingNames(page)).toHaveCount(3);
  await waiting(page).getByRole('button', { name: '移除附件 登录.png', exact: true }).first().click();
  await expect(thread(page).getByRole('alert')).toHaveCount(0);
  const gif = { name: '动图.gif', type: 'image/gif', bytes: Buffer.concat([Buffer.from('GIF89a'), Buffer.alloc(2 * 1024 * 1024 - 6)]) };
  await pick(page, gif, gif);
  await expect(thread(page).getByRole('alert')).toHaveText('最多发送 4 张图片，单张不超过 2 MB，合计不超过 4 MB。');
  await expect(waitingNames(page)).toHaveText(['登录.png', '登录.png']);
});

test('images: nothing is sent while one is being made ready', async ({ page }) => {
  await page.addInitScript(() => {
    const read = window.createImageBitmap;
    const { promise, resolve } = Promise.withResolvers<void>();
    Object.assign(window, { ready: resolve, createImageBitmap: (...input: Parameters<typeof read>) => promise.then(() => read(...input)) });
  });
  await page.reload();
  await openChat(page);
  await reply(page, '周遥').fill('看图');
  await expect(sendButton(page)).toBeEnabled();
  await paste(reply(page, '周遥'), { name: 'image.png', bytes: await screenshot(page, 'login') });
  await expect(thread(page).getByText('正在处理图片…', { exact: true })).toBeVisible();
  await expect(sendButton(page)).toBeDisabled();
  await page.evaluate(() => (window as unknown as { ready(): void }).ready());
  await expect(waitingNames(page)).toHaveCount(1);
  await expect(thread(page).getByText('正在处理图片…', { exact: true })).toHaveCount(0);
  await expect(sendButton(page)).toBeEnabled();
});

test('images: they come late without moving the chat, which stays at its latest message; one that cannot be read says so', async ({ page }) => {
  const login = await screenshot(page, 'login'), phone = await screenshot(page, 'phone');
  threads.set(zhouId, [...Array.from({ length: 6 }, (_, n) => message(`old-${n}`, `前面第 ${n + 1} 条`, '09:30')),
    pictured('three', '一共三张', '09:38', [login, phone, login]), pictured('alone', '[图片]', '09:40', [login]), pictured('lost', '这张没了', '09:41', [login])]);
  pictures.delete('img_lost_1');
  const { promise, resolve } = Promise.withResolvers<void>();
  imageGate = promise;
  await openChat(page);
  await expect(imagesOf(bubble(page, '这张没了')).getByRole('img')).toHaveCount(1);
  const height = () => stream(page).evaluate(node => node.scrollHeight);
  const before = await height();
  expect(await fromEnd(page)).toBeLessThanOrEqual(1);
  resolve();
  await expect(imagesOf(bubble(page, '这张没了')).getByText('图片打不开', { exact: true })).toBeVisible();
  for (const picture of await thread(page).locator('.team-messages-image img').all()) await drawn(picture);
  expect(await height()).toBe(before);
  expect(await fromEnd(page)).toBeLessThanOrEqual(1);
  const reads = () => imageReads().filter(path => !path.endsWith('/img_lost_1')).length, readBefore = reads();
  await panel(page).getByRole('button', { name: '刷新团队消息', exact: true }).click();
  await expect(panel(page).getByRole('button', { name: '刷新团队消息', exact: true })).toBeEnabled();
  expect(reads()).toBe(readBefore);
});

test('ask AI: a message\'s images go along by their IDs, the deleted ones not', async ({ page }) => {
  const login = await screenshot(page, 'login');
  const some = pictured('some', '三张里删了一张', '09:38', [login, login, login]), gone = pictured('gone', '都删了', '09:39', [login], true);
  some.images![1]!.deleted = true;
  gone.images![0]!.deleted = true;
  threads.set(zhouId, [some, gone]);
  await openChat(page);
  await bubble(page, '三张里删了一张').getByRole('button', { name: '@AI', exact: true }).click();
  await picker(page).getByRole('button', { name: '再选几条', exact: true }).click();
  await bubble(page, '都删了').getByRole('checkbox', { name: '选这条', exact: true }).check();
  await expect(imagesOf(bubble(page, '都删了')).getByText('图片已删除', { exact: true })).toBeVisible();
  await thread(page).getByRole('button', { name: '@AI', exact: true }).click();
  await picker(page).getByRole('button', { name: /^Pi 历史/ }).click();
  await expect(picker(page)).toHaveCount(0);
  expect((handovers()[0] as unknown as Reply).messages).toEqual([
    { id: 'some', from: '周遥', text: '三张里删了一张', images: ['img_some_1', 'img_some_3'] }, { id: 'gone', from: '我', text: '都删了' }]);
});

for (const width of [360, 412]) test.describe(`images at ${width}`, () => {
  test.use({ viewport: { width, height: 844 }, isMobile: true, hasTouch: true });
  test(`images: on a phone the button opens the album, and nothing in the chat is wider than the screen (${width})`, async ({ page }) => {
    const pictures = [await screenshot(page, 'login'), await screenshot(page, 'phone'), await screenshot(page, 'checks')];
    threads.set(zhouId, [pictured('three', '看这三张', '09:38', pictures), pictured('alone', '[图片]', '09:40', [pictures[1]!], true)]);
    await openChat(page);
    const input = thread(page).locator('input[type="file"]');
    await expect(input).toHaveAttribute('accept', 'image/*');
    await expect(input).toHaveAttribute('multiple', '');
    await pick(page, { name: '一张名字很长很长很长很长很长的手机截图.png', bytes: pictures[1]! }, { name: '回归.png', bytes: pictures[2]! });
    await expect(waitingNames(page)).toHaveCount(2);
    await expectFinger(picking(page), iconButton);
    await expectFinger(sendButton(page), button);
    const [album, send] = [(await picking(page).boundingBox())!, (await sendButton(page).boundingBox())!];
    expect(Math.abs(album.y + album.height / 2 - send.y - send.height / 2)).toBeLessThanOrEqual(1);
    for (const picture of await thread(page).locator('.team-messages-image img').all()) await drawn(picture);
    await expect(imagesOf(lastBubble(page)).getByRole('button', { name: '删除图片 1', exact: true })).toHaveCSS('opacity', '1');
    expect(await fitsScreen(page)).toEqual([]);
    for (const frame of await thread(page).locator('.team-messages-image').all()) expect((await frame.boundingBox())!.height).toBe(160);
    expect(await fromEnd(page)).toBeLessThanOrEqual(1);
  });
});
