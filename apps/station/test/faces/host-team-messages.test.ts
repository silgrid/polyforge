// carries: packages/messaging/src/team-messages.ts packages/workspace/src/data-scope.ts apps/station/test/station-fake.ts
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { pfConcurrency } from '@polyforge/contract/host';
import { AihubClient } from '@polyforge/hub';
import { teamPages } from '../../src/faces/host.ts';
import { signedIn } from './accounts-page.ts';
import type { Pair } from '@polyforge/workspace';
import { serveRoute, stubScope, unregistered } from '../data-routes.ts';
import { fakeStation, ok, refuse as refusal } from '../station-fake.ts';
import type { FakeReply, FakeRequest } from '../station-fake.ts';

const api = '/api/team-messages';
const groupsApi = '/api/team-groups';
const owner = 'owner-fixture';
const peer = 'peer-fixture';
const otherPeer = 'contact-fixture';
const id = 'conv_fixture';
const groupId = 'conv_group';
const createdAt = '2026-11-29T15:50:03.123456789Z';
// The AIHub requests the pf ops make, as `<METHOD> <path>[?query][ <body>]` (the station's /aihub proxy stripped).
const whoamiArgs = 'GET /api/v1/me';
/** `msg contacts` reads each project the Cell maps (fixture-cell: polyforge and web). */
const contactsArgs = (project: string) => `GET /api/v1/projects/${project}/members`;
const listArgs = 'GET /api/v1/conversations';
const historyArgs = (conv = id) => `GET /api/v1/conversations/${conv}/messages?before=9223372036854775807&limit=50`;
const previewArgs = (conv: string) => `GET /api/v1/conversations/${conv}/messages?before=9223372036854775807&limit=1`;
const ackArgs = (conv: string, seq: number) => `POST /api/v1/messages/ack ${JSON.stringify({ conversation_id: conv, seq })}`;
const projectArgs = (name: string) => `GET /api/v1/projects/${name}`;
const sendArgs = (to: string, text: string) => `POST /api/v1/messages ${JSON.stringify({ to, text })}`;
const groupSendArgs = (conv: string, text: string) => `POST /api/v1/messages ${JSON.stringify({ conversation_id: conv, text })}`;
const isSend = (args: string) => args.startsWith('POST /api/v1/messages ');
const line = (args: string) => args;
const scopeUnavailable = '无法读取工作空间的 AIHub 配置。';
const conversation = {
  id, kind: 'direct', members: [owner, peer], member_names: { [owner]: 'Owner', [peer]: '同行', outsider: 'private name' },
  created_at: createdAt, last_seq: 7, unread: 3,
};
const group = {
  id: groupId, kind: 'group', name: ' core team ', created_by: owner, members: [owner, peer, otherPeer],
  member_names: { [owner]: 'Owner', [peer]: '同行', [otherPeer]: '新联系人', outsider: 'private name' }, created_at: createdAt, last_seq: 0,
};
const projectedGroup = {
  id: groupId, kind: 'group', name: 'core team', members: [owner, peer, otherPeer],
  memberNames: { [owner]: 'Owner', [peer]: '同行', [otherPeer]: '新联系人' }, createdBy: owner, unread: 0,
};
const received = {
  id: 'msg_received', seq: 7, sender_id: peer, conversation_id: id, text: '  收到\n第二行  ', created_at: createdAt,
  about_wi: 'polyforge#286', hidden: 'fixture-secret',
};
const sent = { id: 'msg_sent', seq: 8, sender_id: owner, conversation_id: id, text: '确认', created_at: createdAt };
/** What the fake AIHub answers a verb with: JSON, a refusal, a server failure (`exit`), a body that is no JSON or no UTF-8, one of another shape (`large`), no answer, or JSON once a release file appears. */
type Reply = { kind: 'json'; body: unknown } | { kind: 'refuse'; code: string; detail: string } | { kind: 'exit'; body?: unknown }
  | { kind: 'bytes'; mime: string; body: Buffer } | { kind: 'bad-json' | 'bad-utf8' | 'large' | 'timeout' } | { kind: 'wait'; release: string; body: unknown };
const json = (body: unknown) => ({ kind: 'json', body }) as const;
const refuse = (code: string, detail: string) => ({ kind: 'refuse', code, detail }) as const;
const members = (...users: string[]) => users.map(user_id => ({ user_id, role: 'writer' }));
const baseline = {
  whoami: json({ id: owner, display_name: 'Owner', user_type: 'human', hidden: 'fixture-secret' }),
  contacts: json({ contacts: [{ id: otherPeer, display_name: ' 新联系人 ', hidden: 'fixture-secret' }] }),
  list: json({ conversations: [conversation] }),
  preview: json({ messages: [received], last_seq: 7 }),
  history: json({ messages: [received, sent], last_seq: 8 }),
  ack: json({ ok: true }),
  send: json(sent),
  'project:polyforge': json({ id: 'prj_1', name: 'polyforge', members: members(owner, peer, otherPeer) }),
  'project:web': json({ id: 'prj_2', name: 'web', members: members(otherPeer) }),
  'project:docs': json({ id: 'prj_3', name: 'docs', members: members(peer) }),
};
const defaultPairs = (a: string, b: string): Pair[] => [
  { workspace: a, profile: 'fixture-cell', project: 'polyforge' },
  { workspace: a, profile: 'fixture-cell', project: 'web' },
  { workspace: b, profile: 'second-cell', project: 'docs' },
];
/** A route path for one Cell, the profile query every team-messages request carries. */
const at = (path: string, profile = 'fixture-cell', workspace?: string) =>
  `${path}?profile=${profile}${workspace ? `&workspace=${encodeURIComponent(workspace)}` : ''}`;

/** The verb a request answers for, as the replies name it (see fixture). */
function verbOf(req: FakeRequest): string {
  const conversation = /^\/api\/v1\/conversations\/([^/]+)/.exec(req.path)?.[1];
  if (req.path === '/api/v1/me') return 'whoami';
  if (/^\/api\/v1\/projects\/[^/]+\/members$/.test(req.path)) return 'contacts';
  const project = /^\/api\/v1\/projects\/([^/]+)$/.exec(req.path)?.[1];
  if (project) return `project:${project}`;
  if (req.method === 'GET' && req.path === '/api/v1/conversations') return 'list';
  if (req.method === 'GET' && conversation && req.path.endsWith('/messages')) return `${req.query.get('limit') === '1' ? 'preview' : 'history'}:${conversation}`;
  if (req.path === '/api/v1/messages/ack') return 'ack';
  if (/^\/api\/v1\/messages\/[^/]+\/images\/[^/]+$/.test(req.path)) return req.method === 'GET' ? 'image' : 'image-delete';
  if (req.path === '/api/v1/messages') return req.json()?.conversation_id ? 'send-group' : 'send';
  if (req.method === 'POST' && req.path === '/api/v1/conversations') return 'group-create';
  if (conversation && req.path.includes('/members')) return req.method === 'POST' ? 'group-add' : 'group-remove';
  if (conversation && req.path.endsWith('/leave')) return 'group-leave';
  if (req.method === 'DELETE' && conversation) return 'group-delete';
  return 'unknown';
}

/** `aihub`: the version its last heartbeat named, null before the first one. */
async function fixture(t: TestContext, options: { unreadable?: boolean; pairs?: (a: string, b: string) => Pair[]; aihub?: number | null } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'pf-team-messages-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const a = join(root, 'ws-a');
  const b = join(root, 'ws-b');
  await mkdir(a);
  await mkdir(b);
  const station = fakeStation({ root, cells: { default: {}, 'fixture-cell': { workspaces: { [a]: ['polyforge', 'web'] } },
    'second-cell': { workspaces: { [b]: ['docs'] } } } });
  let current: Record<string, Reply> = {};
  /** The most specific reply wins: `<profile>/<verb>`, `<verb>`, `<profile>/<verb kind>`, `<verb kind>`. */
  const answer = async (req: FakeRequest): Promise<FakeReply> => {
    const verb = verbOf(req);
    const kind = verb.split(':')[0];
    const reply = current[`${req.profile}/${verb}`] ?? current[verb] ?? current[`${req.profile}/${kind}`] ?? current[kind];
    switch (reply?.kind) {
      case 'json': return ok(reply.body);
      case 'exit': return refusal('CORE-500', 'fixture-secret upstream log');
      case 'refuse': return refusal(reply.code, reply.detail);
      case 'bytes': return { status: 200, headers: { 'content-type': reply.mime }, body: reply.body };
      case 'bad-json': return { text: '{fixture-secret' };
      case 'bad-utf8': return { status: 200, headers: { 'content-type': 'application/json' },
        body: Buffer.concat([Buffer.from('{"data":"'), Buffer.from([0xff]), Buffer.from('"}')]) };
      case 'large': return ok({ hidden: 'x'.repeat(5 * 1024 * 1024) });
      case 'timeout': return new Promise(() => {});
      case 'wait':
        while (existsSync(root) && !existsSync(join(root, reply.release))) await delay(10);
        return ok(reply.body);
      default: return refusal('CORE-501', `fixture: no ${verb} reply`);
    }
  };
  for (const method of ['GET', 'POST', 'DELETE']) station.hub(method, '/api/v1/{rest...}', answer);
  const pairs = (options.pairs ?? defaultPairs)(a, b);
  const { scope, state } = stubScope(options.unreadable ? undefined : pairs, [a, b]);
  const draftsSent: string[] = [];
  const served = await serveRoute(t, signedIn(teamPages(station.pf, scope, { version: () => options.aihub === undefined ? 3 : options.aihub, drafts: { sent: draft => { draftsSent.push(draft); },
    find: draft => ({ draft_ready: { profile: 'fixture-cell', conversation: id, state: 'written' as const, text: '好的' },
      draft_stopped: { profile: 'fixture-cell', conversation: id, state: 'done' as const } })[draft] } })));
  /** Every AIHub request the station's pf made: its Cell and the request. */
  const allCalls = async () => station.seen.filter(entry => entry.includes('|') && entry.split('|')[1]!.split(' ')[1]!.startsWith('/aihub/'))
    .map(entry => {
      const [profile, rest] = [entry.slice(0, entry.indexOf('|')), entry.slice(entry.indexOf('|') + 1)];
      return { profile, args: rest.replace(' /aihub/', ' /') };
    });
  /** The requests, each of them through fixture-cell. */
  const calls = async () => (await allCalls()).map(call => {
    assert.equal(call.profile, 'fixture-cell');
    return call.args;
  });
  const waitForCall = async (match: string, count = 1) => {
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      if ((await allCalls()).filter(call => line(call.args) === line(match)).length >= count) return;
      await delay(20);
    }
    assert.fail(`the fake AIHub did not see ${match}`);
  };
  const replies = async (overrides: Record<string, unknown> = {}) => { current = { ...baseline, ...overrides } as Record<string, Reply>; };
  await replies();
  /** `signal`: the client gives up (its connection closes) when it aborts. */
  function raw(path: string, { method = 'GET', body, messageKey = randomUUID(), signal }:
    { method?: string; body?: unknown; messageKey?: string | null; signal?: AbortSignal } = {}) {
    const headers: Record<string, string> = {};
    if (path.startsWith(`${api}?`) && method === 'POST' && messageKey) headers['idempotency-key'] = messageKey;
    return served.raw(path, { method, body, headers, signal });
  }
  return { ...served, draftsSent, raw, a, b, pairs, state, station, calls, allCalls, waitForCall, replies, release: (name: string) => writeFile(join(root, name), '') };
}

function markAmbient(t: TestContext) {
  for (const key of ['PF_PROFILE', 'PF_USER_ID', 'PF_STATION_PASSWORD', 'PF_API_KEY', 'PF_WI_ID', 'NODE_OPTIONS']) {
    const previous = process.env[key];
    process.env[key] = 'fixture-secret';
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
}

test('every request names a Cell with a pair in the scope; an unreadable scope degrades the list only', async t => {
  const f = await fixture(t);
  for (const path of [api, `${api}?profile=--host`, `${api}?profile=fixture-cell&profile=fixture-cell`,
    `${api}?profile=fixture-cell&cwd=/tmp`, `${api}?profile=fixture-cell&workspace=relative`]) {
    assert.equal((await f.raw(path)).status, 400, path);
  }
  for (const path of [at(api, 'nobody'), at(api, 'fixture-cell', f.b), at(`${api}/${id}`, 'second-cell', f.a),
    at(groupsApi, 'nobody')]) {
    const res = await f.raw(path, path.startsWith(groupsApi) ? { method: 'POST', body: { name: 'x', members: [peer] } } : {});
    assert.equal(res.status, 403, path);
    assert.equal(res.body.error, '该 AIHub 不属于此工作空间。');
  }
  assert.deepEqual(await f.raw(at(api, 'fixture-cell', '/elsewhere')), { status: 404, body: { error: unregistered } });
  assert.deepEqual(await f.allCalls(), []);

  const unreadable = await fixture(t, { unreadable: true });
  assert.deepEqual((await unreadable.raw(at(api))).body,
    { owner: null, contacts: [], conversations: [], projects: [], unavailable: scopeUnavailable });
  assert.equal((await unreadable.raw(at(`${api}/${id}`))).status, 503);
  assert.equal((await unreadable.raw(at(api), { method: 'POST', body: { to: peer, text: 'hi' } })).status, 503);
  assert.equal((await unreadable.raw(at(groupsApi), { method: 'POST', body: { name: 'x', members: [peer] } })).status, 503);
  assert.deepEqual(await unreadable.allCalls(), []);
});

test('projects contacts, member-only direct and group conversations, the owner and the newest page with exact requests', async t => {
  markAmbient(t);
  const f = await fixture(t);
  await f.replies({
    contacts: json({ contacts: [{ id: owner, display_name: 'Owner' }, { id: '--profile', display_name: 'invalid' },
      { id: 'missing-name' }, { id: otherPeer, display_name: ' 新联系人 ', email: 'fixture-secret' },
      { id: otherPeer, display_name: 'duplicate' }] }),
    list: json({ conversations: [conversation, group,
      { ...conversation, id: 'conv_admin', members: ['outsider-a', 'outsider-b'] },
      { ...group, id: 'conv_admin_group', members: ['outsider-a', 'outsider-b'] },
      { ...group, id: 'conv_unnamed_group', name: ' ' },
      { ...conversation, id: 'conv_invalid', members: [owner, peer, 'outsider-a'] },
      { ...conversation, id: 'conv_no_name', members: [owner, 'unnamed'], member_names: {}, unread: undefined },
      { ...conversation, id: 'conv_bad_unread', unread: -1 },
    ] }),
  });
  const index = await f.raw(at(api));
  assert.equal(index.status, 200);
  // conv_no_name's preview reply belongs to another conversation, so it is dropped.
  assert.deepEqual(index.body, {
    owner,
    // msg contacts decodes each row: a contact without a display name reads as the empty one
    contacts: [{ id: 'missing-name', name: '' }, { id: otherPeer, name: '新联系人' }],
    conversations: [{ id, kind: 'direct', name: '同行', peer, unread: 3, last: { text: '收到 第二行', createdAt, mine: false } },
      projectedGroup, { id: 'conv_no_name', kind: 'direct', name: '', peer: 'unnamed', unread: 0 }],
    projects: [{ name: 'polyforge', members: [otherPeer] }, { name: 'web', members: [otherPeer] }],
  });
  const detail = await f.raw(at(`${api}/${id}`));
  assert.equal(detail.status, 200);
  assert.deepEqual(detail.body, { messages: [
    { id: received.id, text: received.text, createdAt, mine: false, aboutWi: received.about_wi },
    { id: sent.id, text: sent.text, createdAt, mine: true },
  ], unread: 3, newestSeq: sent.seq });
  const argv = await f.calls();
  assert.deepEqual(argv[0], whoamiArgs);
  assert.deepEqual(argv.slice(1, -3).map(line).sort(), [contactsArgs('polyforge'), contactsArgs('web'), listArgs, projectArgs('polyforge'),
    projectArgs('web'), previewArgs(id), previewArgs('conv_no_name')].map(line).sort());
  assert.deepEqual(argv.slice(-3), [whoamiArgs, listArgs, historyArgs()]);
  assert.equal((await f.raw(at(`${api}/conv_admin`))).status, 404);
  assert.equal((await f.raw(at(`${api}/conv_admin_group`))).status, 404);
  assert.equal((await f.calls()).filter(args => line(args) === line(historyArgs())).length, 1);
});

test('reading a conversation is pure; opening it acknowledges exactly the shown sequence through POST read', async t => {
  const f = await fixture(t);
  const acks = async () => (await f.calls()).filter(args => args.startsWith('POST /api/v1/messages/ack'));
  const read = at(`${api}/${id}/read`);
  for (let i = 0; i < 2; i++) assert.equal((await f.raw(at(`${api}/${id}`))).body.unread, 3);
  assert.deepEqual(await acks(), []);
  await f.replies({ history: json({ messages: [] }) });
  assert.deepEqual((await f.raw(at(`${api}/${id}`))).body, { messages: [], unread: 3 });
  await f.replies();

  const opened = await f.raw(read, { method: 'POST', body: { seq: sent.seq } });
  assert.equal(opened.status, 200);
  assert.deepEqual(opened.body, { unread: 0 });
  assert.deepEqual((await f.calls()).slice(-3), [whoamiArgs, listArgs, ackArgs(id, sent.seq)]);
  // A message newer than the shown one stays unread until the next listing counts it.
  assert.deepEqual((await f.raw(read, { method: 'POST', body: { seq: 6 } })).body, { unread: 3 });
  assert.deepEqual((await acks()).at(-1), ackArgs(id, 6));

  await f.replies({ ack: { kind: 'exit', body: { ok: true } } });
  assert.deepEqual(await f.raw(read, { method: 'POST', body: { seq: sent.seq } }), { status: 502, body: { error: '无法标记会话已读。' } });
  await f.replies({ ack: json({ ok: false }) });
  assert.equal((await f.raw(read, { method: 'POST', body: { seq: sent.seq } })).status, 502);
  assert.equal((await acks()).length, 4);

  await f.replies({ list: json({ conversations: [{ ...conversation, unread: undefined }] }) });
  assert.deepEqual((await f.raw(read, { method: 'POST', body: { seq: sent.seq } })).body, { unread: 0 });
  assert.equal((await f.raw(at(`${api}/conv_other/read`), { method: 'POST', body: { seq: 1 } })).status, 404);
  assert.equal((await acks()).length, 4);
});

test('a conversation with a message of 16 KB opens, and one a byte longer is not shown', async t => {
  const f = await fixture(t);
  const text = '长'.repeat(5461) + 'x';
  await f.replies({ history: json({ messages: [{ ...received, text }], last_seq: 7 }) });
  const shown = await f.raw(at(`${api}/${id}`));
  assert.deepEqual([shown.status, shown.body.messages[0].text], [200, text]);
  await f.replies({ history: json({ messages: [{ ...received, text: `${text}x` }], last_seq: 7 }) });
  assert.notEqual((await f.raw(at(`${api}/${id}`))).status, 200);
});

test('previews are fetched once per last_seq, bounded per listing and refreshed by sends', async t => {
  const f = await fixture(t);
  const previews = async () => (await f.calls()).filter(args => args.endsWith('&limit=1'));
  assert.deepEqual((await f.raw(at(api))).body.conversations[0].last, { text: '收到 第二行', createdAt, mine: false });
  assert.deepEqual((await f.raw(at(api))).body.conversations[0].last, { text: '收到 第二行', createdAt, mine: false });
  assert.deepEqual(await previews(), [previewArgs(id)]);

  const long = { ...received, id: 'msg_long', seq: 9, text: `${'长'.repeat(79)}\n\n界限之后` };
  await f.replies({ list: json({ conversations: [{ ...conversation, last_seq: 9 }] }), preview: json({ messages: [long] }) });
  assert.deepEqual((await f.raw(at(api))).body.conversations[0].last, { text: `${'长'.repeat(79)} …`, createdAt, mine: false });
  assert.equal((await previews()).length, 2);

  await f.replies({ send: json({ ...sent, seq: 10 }), list: json({ conversations: [{ ...conversation, last_seq: 10 }] }) });
  assert.equal((await f.raw(at(api), { method: 'POST', body: { to: peer, text: sent.text } })).status, 200);
  assert.deepEqual((await f.raw(at(api))).body.conversations[0].last, { text: sent.text, createdAt, mine: true });
  assert.equal((await previews()).length, 2);

  const many = Array.from({ length: 14 }, (_, i) => ({
    ...conversation, id: `conv_many${i}`, members: [owner, `peer-${i}`], unread: i === 13 ? 1 : 0,
  }));
  await f.replies({ list: json({ conversations: many }) });
  const before = (await previews()).length;
  const listing = await f.raw(at(api));
  assert.equal(listing.body.conversations.length, 14);
  assert.ok(listing.body.conversations.every((row: { last?: unknown }) => row.last === undefined));
  const fetched = (await previews()).slice(before);
  assert.equal(fetched.length, 12);
  const conversationOf = (args: string) => /conversations\/([^/]+)\//.exec(args)?.[1];
  assert.deepEqual(fetched.map(conversationOf).sort()[0], 'conv_many0');
  assert.ok(fetched.some(args => conversationOf(args) === 'conv_many13'));
});

test('project groups are the Cell\'s projects in the scope and list only human contacts', async t => {
  const f = await fixture(t);
  await f.replies({
    contacts: json({ contacts: [{ id: peer, display_name: '同行' }, { id: otherPeer, display_name: '新联系人' }] }),
    'project:polyforge': json({ id: 'prj_1', name: 'polyforge', members: [{ user_id: owner, role: 'maintainer' },
      { user_id: peer, role: 'writer' }, { user_id: 'machine-fixture', role: 'writer' }, { user_id: otherPeer, role: 'viewer' }] }),
    'project:web': json({ id: 'prj_2', name: 'web', members: [{ user_id: otherPeer, role: 'writer' }, { user_id: '--profile' }] }),
    'second-cell/whoami': json({ id: owner }),
    'second-cell/list': json({ conversations: [] }),
  });
  const expected = [{ name: 'polyforge', members: [peer, otherPeer] }, { name: 'web', members: [otherPeer] }];
  assert.deepEqual((await f.raw(at(api))).body.projects, expected);
  assert.deepEqual((await f.raw(at(api, 'fixture-cell', f.a))).body.projects, expected);
  assert.deepEqual((await f.raw(at(api, 'second-cell', f.b))).body.projects, [{ name: 'docs', members: [peer] }]);
  const reads = (await f.allCalls()).filter(call => /^GET \/api\/v1\/projects\/[^/]+$/.test(call.args));
  // Cached per Cell for two minutes.
  assert.deepEqual(reads.map(call => [call.profile, call.args]).sort(), [
    ['fixture-cell', projectArgs('polyforge')], ['fixture-cell', projectArgs('web')], ['second-cell', projectArgs('docs')]].sort());
});

test('unreadable project membership is explicit and leaves the inbox available', async t => {
  for (const override of [{ 'project:polyforge': { kind: 'exit', body: {} } }, { 'project:web': json({ name: 'other', members: [] }) },
    { 'project:web': { kind: 'bad-json' } }]) {
    const f = await fixture(t);
    await f.replies(override);
    const index = await f.raw(at(api));
    assert.equal(index.status, 200);
    assert.equal(index.body.unavailable, undefined);
    assert.deepEqual(index.body.projects, []);
    assert.equal(index.body.projectsUnavailable, '无法读取项目成员。');
    assert.equal(index.body.conversations[0].id, id);
  }
});

test('invalid route, send and group fields are refused before reading the scope or spawning pf', async t => {
  const f = await fixture(t);
  for (const badId of ['--profile', 'conv_x%0a', 'conv_x%2fy', 'conv_']) {
    assert.equal((await f.raw(at(`${api}/${badId}`))).status, 400);
  }
  assert.equal((await f.raw(at(`${api}/${id}`), { method: 'POST', body: { to: peer, text: 'hi' } })).status, 405);
  assert.equal((await f.raw(at(`${api}/${id}/read`))).status, 405);
  assert.equal((await f.raw(at(`${api}/--profile/read`), { method: 'POST', body: { seq: 1 } })).status, 400);
  for (const body of [{}, { seq: 0 }, { seq: 1.5 }, { seq: '8' }, { seq: 8, profile: 'browser' }]) {
    assert.equal((await f.raw(at(`${api}/${id}/read`), { method: 'POST', body })).status, 400);
  }
  assert.equal((await f.raw(at(`${api}/${id}/read`), { method: 'POST', body: { seq: 1, pad: 'x'.repeat(2048) } })).status, 413);
  for (const body of [
    { to: peer, text: 'hi', profile: 'browser' }, { to: peer, text: 'hi', cwd: '/tmp', command: 'msg' },
    { to: '--to', text: 'hi' }, { to: `${peer}\n`, text: 'hi' }, { to: [peer], text: 'hi' },
    { to: peer, text: ' \n\t' }, { to: peer, text: 'hi\0' }, { to: peer, text: '\ud800' }, { to: peer, text: '界'.repeat(5462) },
    { conversation: '--conversation', text: 'hi' }, { to: peer, conversation: groupId, text: 'hi' }, { conversation: groupId },
    { to: peer, text: 'hi', reply_to: 'x' }, { conversation: groupId, text: 'hi', draft: 7 },
  ]) assert.equal((await f.raw(at(api), { method: 'POST', body })).status, 400, JSON.stringify(body));
  assert.equal((await f.raw(at(api), { method: 'POST', body: { to: peer, text: 'x'.repeat(8 * 1024 * 1024) } })).status, 413);
  assert.equal((await f.raw(at(api), { method: 'POST', body: { to: peer, text: 'hi' }, messageKey: null })).status, 400);
  for (const body of [{}, { name: ' ', members: [peer] }, { name: 'x', members: [] }, { name: 'x'.repeat(129), members: [peer] },
    { name: 'a\nb', members: [peer] }, { name: 'x', members: ['--member'] }, { name: 'x', members: [peer, peer] },
    { name: 'x', members: Array.from({ length: 64 }, (_, i) => `user-${i}`) }, { name: 'x', members: [peer], about: 'x' },
    { name: 'x', members: peer }]) {
    assert.equal((await f.raw(at(groupsApi), { method: 'POST', body })).status, 400, JSON.stringify(body));
  }
  assert.equal((await f.raw(at(groupsApi))).status, 405);
  assert.equal((await f.raw(at(groupsApi), { method: 'DELETE' })).status, 405);
  assert.equal((await f.raw(at(`${groupsApi}/${groupId}`), { method: 'POST', body: {} })).status, 405);
  assert.equal((await f.raw(at(`${groupsApi}/--profile`), { method: 'DELETE' })).status, 400);
  for (const body of [{}, { members: [] }, { members: ['--member'] }, { members: [peer, peer] }, { members: [peer], name: 'x' }]) {
    assert.equal((await f.raw(at(`${groupsApi}/${groupId}/members`), { method: 'POST', body })).status, 400, JSON.stringify(body));
  }
  assert.equal((await f.raw(at(`${groupsApi}/${groupId}/members/--profile`), { method: 'DELETE' })).status, 400);
  assert.deepEqual(await f.allCalls(), []);
  assert.deepEqual(f.state.asked, []);
});

test('the owner is who the Cell\'s AIHub key answers for (whoami): a Cell added in Settings has no local user_id', async t => {
  const f = await fixture(t);
  // Settings' cell add writes no user_id: the Cell's file has none, pf answers the empty default.
  await f.replies({ config: json({ key: 'user_id', source: 'default', value: '' }),
    whoami: json({ id: owner, display_name: 'Owner', user_type: 'human', hidden: 'fixture-secret' }) });
  const listed = (await f.raw(at(api))).body;
  assert.equal(listed.unavailable, undefined, listed.unavailable);
  assert.equal(listed.owner, owner);
  assert.equal((await f.raw(at(`${api}/${id}`))).status, 200);
  assert.equal((await f.raw(at(api), { method: 'POST', body: { to: peer, text: '确认' } })).status, 200);
  // A local user_id that names someone else does not decide: the key's user does.
  await f.replies({ config: json({ key: 'user_id', source: 'file', value: 'someone-else' }), whoami: json({ id: owner }) });
  assert.equal((await f.raw(at(api))).body.owner, owner);
  assert.ok((await f.calls()).every(args => !args.includes('config')), 'the local user_id is never read');
});

test('any whoami refusal keeps the general reason, an unknown route (a wrong server address) too', async t => {
  const f = await fixture(t);
  await f.replies({ whoami: refuse('HTTP-404', '404 page not found') });
  assert.equal((await f.raw(at(api))).body.unavailable, '无法核实团队消息账号。');
  await f.replies({ whoami: refuse('AUTH-401', 'the key is not valid') });
  assert.equal((await f.raw(at(api))).body.unavailable, '无法核实团队消息账号。');
  assert.ok((await f.calls()).every(args => args === whoamiArgs), 'nothing past the identity, no config read');
});

test('absent identity and invalid history fail closed, while partial list failure is explicit', async t => {
  const f = await fixture(t);
  await f.replies({ whoami: json({ display_name: 'no id', user_type: 'human' }) });
  assert.match((await f.raw(at(api))).body.unavailable, /账号/);
  assert.equal((await f.raw(at(`${api}/${id}`))).status, 503);
  assert.equal((await f.raw(at(api), { method: 'POST', body: { to: peer, text: 'hi' } })).status, 503);
  assert.equal((await f.raw(at(groupsApi), { method: 'POST', body: { name: 'x', members: [peer] } })).status, 503);
  assert.deepEqual(await f.calls(), [whoamiArgs, whoamiArgs, whoamiArgs, whoamiArgs]);

  // a project whose members cannot be read adds no contact (msg contacts); the conversations still list
  await f.replies({ contacts: { kind: 'bad-utf8' } });
  const partial = await f.raw(at(api));
  assert.equal(partial.status, 200);
  assert.equal(partial.body.unavailable, undefined);
  assert.deepEqual(partial.body.contacts, []);
  assert.equal(partial.body.conversations[0].id, id);
  // the conversations unreadable: said, beside the contacts
  await f.replies({ list: { kind: 'bad-utf8' } });
  const noList = await f.raw(at(api));
  assert.equal(noList.status, 200);
  assert.match(noList.body.unavailable, /会话/);
  assert.deepEqual(noList.body.conversations, []);
  assert.equal(noList.body.contacts.length, 1);

  for (const row of [
    { ...received, conversation_id: 'conv_other' }, { ...received, sender_id: 'outsider' },
    { ...received, sender_id: undefined }, { ...received, text: undefined }, { ...received, created_at: 'invalid' },
  ]) {
    await f.replies({ history: json({ messages: [row] }) });
    const res = await f.raw(at(`${api}/${id}`));
    assert.equal(res.status, 502);
    assert.deepEqual(res.body, { error: '无法读取会话正文。' });
  }
});

test('sends once to a verified direct peer or contact and treats text as one literal flag value', async t => {
  const f = await fixture(t);
  assert.equal((await f.raw(at(api), { method: 'POST', body: { to: owner, text: 'hi' } })).status, 400);
  assert.equal((await f.raw(at(api), { method: 'POST', body: { to: id, text: 'hi' } })).status, 403);
  assert.deepEqual((await f.calls()).filter(isSend), []);
  const text = '--profile another\n"$(literal)" @file';
  await f.replies({ send: json({ ...sent, text, hidden: 'fixture-secret' }) });
  const existing = await f.raw(at(api), { method: 'POST', body: { to: peer, text } });
  assert.equal(existing.status, 200);
  assert.deepEqual(existing.body, { conversationId: id, message: { id: sent.id, text, createdAt, mine: true } });
  const newId = 'conv_new';
  await f.replies({ send: json({ ...sent, conversation_id: newId, text: '@literal' }) });
  const fresh = await f.raw(at(api), { method: 'POST', body: { to: otherPeer, text: '@literal' } });
  assert.equal(fresh.status, 200);
  assert.deepEqual(fresh.body, {
    conversationId: newId, message: { id: sent.id, text: '@literal', createdAt, mine: true },
  });
  // A receipt in a listed group is not the direct conversation with the recipient.
  await f.replies({ list: json({ conversations: [conversation, group] }), send: json({ ...sent, conversation_id: groupId, text: 'x' }) });
  assert.equal((await f.raw(at(api), { method: 'POST', body: { to: otherPeer, text: 'x' } })).status, 502);
  assert.deepEqual((await f.calls()).filter(isSend),
    [sendArgs(peer, text), sendArgs(otherPeer, '@literal'), sendArgs(otherPeer, 'x')]);
});

test('a repeated message request shares the pending result and replays the completed receipt', async t => {
  const f = await fixture(t);
  const body = { to: peer, text: sent.text };
  const messageKey = randomUUID();
  const request = { method: 'POST', body, messageKey };
  await f.replies({ send: { kind: 'wait', release: 'release-send', body: sent } });
  const first = f.raw(at(api), request);
  await f.waitForCall(sendArgs(peer, sent.text));
  const retry = f.raw(at(api), request);
  assert.equal((await f.raw(at(api), { ...request, body: { ...body, text: 'different' } })).status, 409);
  await f.release('release-send');
  const receipt = await first;
  assert.equal(receipt.status, 200);
  assert.deepEqual(await retry, receipt);
  assert.deepEqual(await f.raw(at(api), request), receipt);
  // The request ID belongs to its login session and its Cell.
  f.switchSession('session-2');
  await f.replies({ send: json({ ...sent, seq: 9 }) });
  assert.equal((await f.raw(at(api), request)).status, 200);
  assert.deepEqual((await f.calls()).filter(isSend), [sendArgs(peer, sent.text), sendArgs(peer, sent.text)]);
});

test('indeterminate writes are distinguished and never retried, including a timeout', { timeout: 15000 }, async t => {
  const f = await fixture(t);
  const failures = [
    { kind: 'exit', body: sent }, { kind: 'bad-json' }, { kind: 'large' }, json({ ...sent, sender_id: peer }),
    json({ ...sent, conversation_id: 'conv_other' }), json({ ...sent, text: 'different' }), { kind: 'timeout' },
  ];
  for (const send of failures) {
    await f.replies({ send });
    const request = { method: 'POST', body: { to: peer, text: sent.text }, messageKey: randomUUID() };
    const res = await f.raw(at(api), request);
    assert.equal(res.status, 502);
    assert.deepEqual(res.body, { error: '无法确认消息是否已发送，请刷新核对。', ok: false, outcome: 'unknown' });
    assert.deepEqual(await f.raw(at(api), request), res);
  }
  assert.deepEqual((await f.calls()).filter(isSend), failures.map(() => sendArgs(peer, sent.text)));
});

test('same-recipient sends conflict, and logout during preflight revokes authorization', async t => {
  const f = await fixture(t);
  await f.replies({ send: { kind: 'wait', release: 'release-send', body: sent } });
  const pending = f.raw(at(api), { method: 'POST', body: { to: peer, text: sent.text } });
  await f.waitForCall(sendArgs(peer, sent.text));
  assert.equal((await f.raw(at(api), { method: 'POST', body: { to: peer, text: sent.text } })).status, 409);
  const independent = await f.raw(at(api), { method: 'POST', body: { to: 'different-recipient', text: sent.text } });
  assert.equal(independent.status, 403);
  await f.release('release-send');
  assert.equal((await pending).status, 200);
  assert.deepEqual((await f.calls()).filter(isSend), [sendArgs(peer, sent.text)]);

  const listCount = (await f.calls()).filter(args => args === listArgs).length;
  await f.replies({ list: { kind: 'wait', release: 'release-list', body: baseline.list.body } });
  const held = f.raw(at(api), { method: 'POST', body: { to: peer, text: 'after logout' } });
  await f.waitForCall(listArgs, listCount + 1);
  f.logout();
  await f.release('release-list');
  assert.equal((await held).status, 401);
  assert.deepEqual((await f.calls()).filter(isSend), [sendArgs(peer, sent.text)]);
});

test('logout after dispatch hides the raw receipt and reports unknown to the revoked session', async t => {
  const f = await fixture(t);
  await f.replies({ send: { kind: 'wait', release: 'release-send', body: sent } });
  const pending = f.raw(at(api), { method: 'POST', body: { to: peer, text: sent.text } });
  await f.waitForCall(sendArgs(peer, sent.text));
  f.logout();
  await f.release('release-send');
  const outcome = await pending;
  assert.equal(outcome.status, 401);
  assert.deepEqual(outcome.body, { error: '主机登录已失效，请重新登录。', ok: false, outcome: 'unknown' });
  assert.deepEqual((await f.calls()).filter(isSend), [sendArgs(peer, sent.text)]);
});

test('each Cell has its own instance: identity, previews and pf calls in its own workspace', async t => {
  const f = await fixture(t);
  const second = { ...conversation, id: 'conv_second', members: ['second-owner', peer] };
  await f.replies({
    'second-cell/whoami': json({ id: 'second-owner' }),
    'second-cell/list': json({ conversations: [second, conversation] }),
    'second-cell/preview': json({ messages: [{ ...received, conversation_id: 'conv_second' }] }),
  });
  const first = (await f.raw(at(api))).body;
  const other = (await f.raw(at(api, 'second-cell', f.b))).body;
  assert.equal(first.owner, owner);
  assert.equal(other.owner, 'second-owner');
  // The second Cell does not see the first Cell's direct conversation as its own.
  assert.deepEqual(other.conversations.map((row: { id: string }) => row.id), ['conv_second']);
  assert.equal(other.conversations[0].last.text, '收到 第二行');
  await f.raw(at(api));
  await f.raw(at(api, 'second-cell'));
  const calls = await f.allCalls();
  // One preview fetch per Cell: the second listings reuse each Cell's own cache.
  assert.deepEqual(calls.filter(call => call.args.endsWith('&limit=1')).map(call => [call.profile, /conversations\/([^/]+)\//.exec(call.args)?.[1]]),
    [['fixture-cell', id], ['second-cell', 'conv_second']]);
});

test('groups: the owner creates one with exact values, and an AIHub without groups or a refusal is reported as such', async t => {
  const f = await fixture(t);
  const created = { ...group, member_names: { [owner]: 'Owner', [peer]: '同行', [otherPeer]: '新联系人' } };
  await f.replies({ 'group-create': json(created) });
  const res = await f.raw(at(groupsApi), { method: 'POST', body: { name: ' core team ', members: [peer, otherPeer] } });
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { conversation: projectedGroup });
  assert.deepEqual((await f.calls()).slice(-1), [`POST /api/v1/conversations ${JSON.stringify({ name: 'core team', members: [peer, otherPeer] })}`]);
  const name = '--name "$(x)"';
  await f.raw(at(groupsApi), { method: 'POST', body: { name, members: [peer] } });
  assert.deepEqual((await f.calls()).at(-1), `POST /api/v1/conversations ${JSON.stringify({ name, members: [peer] })}`);

  assert.equal((await f.raw(at(groupsApi), { method: 'POST', body: { name: 'x', members: [owner] } })).status, 400);
  await f.replies({ 'group-create': refuse('CORE-404', 'user "ghost" is not a human user') });
  assert.deepEqual(await f.raw(at(groupsApi), { method: 'POST', body: { name: 'x', members: ['ghost'] } }),
    { status: 404, body: { error: 'CORE-404: user "ghost" is not a human user', code: 'CORE-404', ok: false, outcome: 'refused' } });
  for (const reply of [json({ ...created, created_by: peer }), json({ ok: true }), { kind: 'timeout' }]) {
    await f.replies({ 'group-create': reply });
    const unknown = await f.raw(at(groupsApi), { method: 'POST', body: { name: 'x', members: [peer] } });
    assert.equal(unknown.status, 502);
    assert.equal(unknown.body.outcome, 'unknown');
  }
});

test('groups: only the creator deletes, and a deleted or left group is dropped', async t => {
  const f = await fixture(t);
  const deletes = async () => (await f.calls()).filter(args => args.startsWith('DELETE '));
  await f.replies({ list: json({ conversations: [conversation, group, { ...group, id: 'conv_theirs', created_by: peer }] }),
    'group-delete': json({ ok: true }) });
  assert.deepEqual(await f.raw(at(`${groupsApi}/${groupId}`), { method: 'DELETE' }), { status: 200, body: { deleted: true } });
  assert.deepEqual(await deletes(), [`DELETE /api/v1/conversations/${groupId}`]);
  assert.deepEqual(await f.raw(at(`${groupsApi}/conv_theirs`), { method: 'DELETE' }),
    { status: 403, body: { error: '只有群的创建者可以删除群聊。' } });
  assert.equal((await f.raw(at(`${groupsApi}/conv_gone`), { method: 'DELETE' })).status, 404);
  assert.equal((await f.raw(at(`${groupsApi}/${id}`), { method: 'DELETE' })).status, 400);
  assert.equal((await deletes()).length, 1);

  await f.replies({ list: json({ conversations: [group] }), 'group-delete': refuse('CORE-404', `conversation "${groupId}"`) });
  assert.deepEqual(await f.raw(at(`${groupsApi}/${groupId}`), { method: 'DELETE' }),
    { status: 404, body: { error: '此群聊已删除或你已不在群内。' } });
  await f.replies({ list: json({ conversations: [group] }), 'group-delete': refuse('AUTH-403', `only the creator of group ${groupId} deletes it`) });
  assert.deepEqual(await f.raw(at(`${groupsApi}/${groupId}`), { method: 'DELETE' }),
    { status: 403, body: { error: `AUTH-403: only the creator of group ${groupId} deletes it`, code: 'AUTH-403', ok: false, outcome: 'refused' } });
});

test('group messages name every sender, members who left through the contacts and then by id', async t => {
  const f = await fixture(t);
  const inGroup = (sender: string, seq: number) => ({ ...received, id: `msg_${seq}`, seq, sender_id: sender, conversation_id: groupId });
  await f.replies({
    list: json({ conversations: [{ ...group, last_seq: 4, unread: 2 }] }),
    contacts: json({ contacts: [{ id: peer, display_name: '同行' }, { id: 'left-member', display_name: '已退群的人' }] }),
    preview: json({ messages: [inGroup('ghost', 4)] }),
    history: json({ messages: [inGroup(owner, 1), inGroup(peer, 2), inGroup('left-member', 3), inGroup('ghost', 4)] }),
  });
  const listed = (await f.raw(at(api))).body.conversations;
  assert.deepEqual(listed, [{ ...projectedGroup, unread: 2, last: { text: '收到 第二行', createdAt, mine: false } }]);
  const shown = await f.raw(at(`${api}/${groupId}`));
  assert.equal(shown.status, 200);
  assert.deepEqual(shown.body.messages.map(({ sender, senderName, mine }: Record<string, unknown>) => [sender, senderName, mine]), [
    [owner, 'Owner', true], [peer, '同行', false], ['left-member', '已退群的人', false], ['ghost', 'ghost', false]]);
  assert.equal(shown.body.newestSeq, 4);
  // The contacts are read only because some sender has left the project.
  await f.replies({ list: json({ conversations: [{ ...group, last_seq: 4 }] }), history: json({ messages: [inGroup(peer, 2)] }) });
  const before = (await f.calls()).filter(args => args === contactsArgs('polyforge')).length;
  assert.equal((await f.raw(at(`${api}/${groupId}`))).body.messages[0].senderName, '同行');
  assert.equal((await f.calls()).filter(args => args === contactsArgs('polyforge')).length, before);
});

test('a group pf answers 404 or 403 for is dropped from the listing and refused, and group sends use --conversation', async t => {
  const f = await fixture(t);
  const groups = [{ ...group, last_seq: 3, unread: 1 }, { ...group, id: 'conv_left', last_seq: 2 }];
  await f.replies({
    list: json({ conversations: [conversation, ...groups] }),
    [`preview:${groupId}`]: refuse('CORE-404', `conversation "${groupId}"`),
    'preview:conv_left': refuse('AUTH-403', 'group conv_left is visible to its members only (admins included)'),
  });
  assert.deepEqual((await f.raw(at(api))).body.conversations.map((row: { id: string }) => row.id), [id]);
  await f.replies({ list: json({ conversations: groups }), history: refuse('AUTH-403', 'group is visible to its members only') });
  assert.deepEqual(await f.raw(at(`${api}/conv_left`)), { status: 404, body: { error: '此群聊已删除或你已不在群内。' } });
  await f.replies({ list: json({ conversations: groups }), ack: refuse('CORE-404', 'conversation') });
  assert.equal((await f.raw(at(`${api}/${groupId}/read`), { method: 'POST', body: { seq: 3 } })).status, 404);

  const message = { ...sent, conversation_id: groupId, text: 'hi team' };
  await f.replies({ list: json({ conversations: groups }), 'send-group': json(message) });
  const res = await f.raw(at(api), { method: 'POST', body: { conversation: groupId, text: 'hi team' } });
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { conversationId: groupId,
    message: { id: sent.id, text: 'hi team', createdAt, mine: true, sender: owner, senderName: 'Owner' } });
  assert.deepEqual((await f.calls()).at(-1), groupSendArgs(groupId, 'hi team'));
  await f.replies({ list: json({ conversations: groups }), 'send-group': refuse('CORE-404', `conversation "${groupId}"`) });
  assert.deepEqual(await f.raw(at(api), { method: 'POST', body: { conversation: groupId, text: 'again' } }),
    { status: 404, body: { error: '此群聊已删除或你已不在群内。' } });
  await f.replies({ list: json({ conversations: [conversation, ...groups] }) });
  assert.equal((await f.raw(at(api), { method: 'POST', body: { conversation: 'conv_unknown', text: 'x' } })).status, 404);
  assert.equal((await f.raw(at(api), { method: 'POST', body: { conversation: id, text: 'x' } })).status, 400);
  assert.deepEqual((await f.calls()).filter(isSend).map(args => JSON.parse(args.slice(args.indexOf('{'))).text), ['hi team', 'again']);
});

test('a request that ends while its pf calls wait for a slot runs none of them later; a send, shared by its retries, still runs', async t => {
  const f = await fixture(t);
  // Every service-wide pf slot busy for about 1.5 s.
  const busy = Array.from({ length: pfConcurrency }, () => f.station.pf.local('hold', { cwd: f.a }, () => delay(1500)));
  const gone = async (path: string, options: { method?: string; body?: unknown } = {}) => {
    const client = new AbortController();
    const request = f.raw(path, { ...options, signal: client.signal });
    await delay(200);
    client.abort();
    await assert.rejects(request, { name: 'AbortError' });
  };
  await gone(at(api));
  await gone(at(`${api}/${id}`));
  await gone(at(`${api}/${id}/read`), { method: 'POST', body: { seq: 7 } });
  await gone(at(groupsApi), { method: 'POST', body: { name: 'x', members: [peer] } });
  const key = randomUUID();
  const client = new AbortController();
  const send = f.raw(at(api), { method: 'POST', body: { to: peer, text: sent.text }, messageKey: key, signal: client.signal });
  await delay(200);
  client.abort();
  await assert.rejects(send, { name: 'AbortError' });
  await Promise.all(busy);
  await f.waitForCall(sendArgs(peer, sent.text));
  // Only the send ran (its owner, contacts and conversations read first); its retry answers its receipt without sending again.
  assert.deepEqual((await f.calls()).sort(), [whoamiArgs, contactsArgs('polyforge'), contactsArgs('web'), listArgs, sendArgs(peer, sent.text)].sort());
  const retry = await f.raw(at(api), { method: 'POST', body: { to: peer, text: sent.text }, messageKey: key });
  assert.equal(retry.status, 200);
  assert.equal((await f.calls()).filter(isSend).length, 1);
});


test('replies keep reply_to through send and show, in a direct conversation and in a group', async t => {
  const f = await fixture(t);
  await f.replies({ send: json({ ...sent, text: '回复', reply_to: received.id }) });
  const sentReply = await f.raw(at(api), { method: 'POST', body: { to: peer, text: '回复', reply_to: received.id }, messageKey: randomUUID() });
  assert.equal(sentReply.status, 200);
  assert.equal(sentReply.body.message.replyTo, received.id);
  assert.deepEqual(JSON.parse((await f.calls()).filter(isSend).at(-1)!.slice('POST /api/v1/messages '.length)),
    { to: peer, text: '回复', reply_to: received.id });
  await f.replies({ list: json({ conversations: [group] }),
    'send-group': json({ ...sent, conversation_id: groupId, text: '群里回', reply_to: received.id }) });
  const inGroup = await f.raw(at(api), { method: 'POST', body: { conversation: groupId, text: '群里回', reply_to: received.id } });
  assert.equal(inGroup.body.message.replyTo, received.id);
  assert.equal((await f.calls()).at(-1), `POST /api/v1/messages ${JSON.stringify({ conversation_id: groupId, text: '群里回', reply_to: received.id })}`);
  await f.replies({ history: json({ messages: [{ ...received, reply_to: sent.id }] }) });
  const detail = await f.raw(at(`${api}/${id}`));
  assert.equal(detail.body.messages[0].replyTo, sent.id);
  await f.replies({ history: json({ messages: [{ ...received, conversation_id: groupId, reply_to: sent.id }] }),
    list: json({ conversations: [conversation, group] }) });
  assert.equal((await f.raw(at(`${api}/${groupId}`))).body.messages[0].replyTo, sent.id);
});

test('the longest message goes out whole when every character of it takes two in the request', async t => {
  const f = await fixture(t), text = `"${'\n"'.repeat(8 * 1024 - 1)}\\`;
  assert.equal(Buffer.byteLength(text), 16 * 1024);
  await f.replies({ send: json({ ...sent, text }) });
  const answer = await f.raw(at(api), { method: 'POST', body: { to: peer, text, reply_to: received.id } });
  assert.deepEqual([answer.status, answer.body.message.text === text], [200, true]);
});

test('a message goes out marked only as the draft waiting to be sent, and whoever reads the chat sees the mark', async t => {
  const f = await fixture(t);
  await f.replies({ send: json({ ...sent, text: '好的', ai_drafted: true }), history: json({ messages: [{ ...received, ai_drafted: true }, sent] }) });
  const posted = async (draft: string) => (await f.raw(at(api), { method: 'POST', body: { to: peer, text: '好的', draft } })).body.message;
  assert.equal((await posted('draft_ready')).aiDrafted, true);
  assert.equal((await f.calls()).at(-1), `POST /api/v1/messages ${JSON.stringify({ to: peer, text: '好的', ai_drafted: true })}`);
  await posted('draft_stopped');
  assert.equal((await f.calls()).at(-1), sendArgs(peer, '好的'));
  assert.deepEqual(f.draftsSent, ['draft_ready']);
  await f.replies({ list: json({ conversations: [conversation, group] }), history: json({ messages: [{ ...received, ai_drafted: true }, sent] }) });
  for (const body of [{ conversation: groupId, draft: 'draft_ready' }, { to: otherPeer, draft: 'draft_ready' }, { to: peer, draft: 'draft_unknown' }]) {
    assert.deepEqual(await f.raw(at(api), { method: 'POST', body: { text: '好的', ...body } }),
      { status: 400, body: { error: '这条草稿不是这个聊天的，没有发出去。' } });
  }
  assert.equal((await f.calls()).filter(isSend).length, 2);
  assert.deepEqual((await f.raw(at(`${api}/${id}`))).body.messages.map((row: { aiDrafted?: true }) => row.aiDrafted), [true, undefined]);
});

test('groups: the creator adds and removes members, and any member leaves', async t => {
  const f = await fixture(t);
  const theirs = { ...group, id: 'conv_theirs', created_by: peer }, two = { ...group, members: [owner, peer] };
  const members = `${groupsApi}/${groupId}/members`;
  await f.replies({ list: json({ conversations: [conversation, two, theirs] }),
    'group-add': json(group), 'group-remove': json({ ok: true }), 'group-leave': json({ ok: true }) });
  assert.deepEqual(await f.raw(at(members), { method: 'POST', body: { members: [otherPeer] } }), { status: 200, body: { conversation: projectedGroup } });
  assert.equal((await f.calls()).at(-1), `POST /api/v1/conversations/${groupId}/members ${JSON.stringify({ members: [otherPeer] })}`);
  assert.deepEqual(await f.raw(at(`${members}/${peer}`), { method: 'DELETE' }), { status: 200, body: { ok: true } });
  assert.equal((await f.calls()).at(-1), `DELETE /api/v1/conversations/${groupId}/members/${peer}`);
  assert.deepEqual(await f.raw(at(`${groupsApi}/conv_theirs/leave`), { method: 'POST' }), { status: 200, body: { left: true } });
  assert.equal((await f.calls()).at(-1), 'POST /api/v1/conversations/conv_theirs/leave');

  const writes = async () => (await f.calls()).filter(args => !args.startsWith('GET ')).length, before = await writes();
  assert.deepEqual(await f.raw(at(`${groupsApi}/conv_theirs/members`), { method: 'POST', body: { members: [otherPeer] } }),
    { status: 403, body: { error: '只有群的创建者可以给群聊加人。' } });
  assert.deepEqual(await f.raw(at(`${groupsApi}/conv_theirs/members/${otherPeer}`), { method: 'DELETE' }),
    { status: 403, body: { error: '只有群的创建者可以从群聊移人。' } });
  assert.deepEqual(await f.raw(at(`${groupsApi}/${id}/leave`), { method: 'POST' }), { status: 400, body: { error: '只能退出群聊。' } });
  assert.equal((await f.raw(at(`${groupsApi}/conv_gone/leave`), { method: 'POST' })).status, 404);
  assert.equal(await writes(), before);
});

test('groups: why a member change did not happen is said, an AIHub too old to remove members included', async t => {
  const f = await fixture(t);
  const members = `${groupsApi}/${groupId}/members`, listing = { list: json({ conversations: [group] }) };
  await f.replies({ ...listing, 'group-add': refuse('CORE-404', 'user "ghost" is not a human user'),
    'group-remove': refuse('HTTP-404', '404 page not found'), 'group-leave': refuse('AUTH-403', 'not a member') });
  assert.deepEqual(await f.raw(at(members), { method: 'POST', body: { members: ['ghost'] } }),
    { status: 404, body: { error: 'CORE-404: user "ghost" is not a human user', code: 'CORE-404', ok: false, outcome: 'refused' } });
  assert.deepEqual(await f.raw(at(`${members}/${peer}`), { method: 'DELETE' }), { status: 409, body: { error: 'AIHub 版本太旧，升级后才能移人。' } });
  assert.deepEqual(await f.raw(at(`${groupsApi}/${groupId}/leave`), { method: 'POST' }), { status: 404, body: { error: '此群聊已删除或你已不在群内。' } });
  await f.replies({ ...listing, 'group-remove': refuse('CORE-404', `user "${peer}" is not a member of group ${groupId}`), 'group-add': json({ ok: true }) });
  assert.match((await f.raw(at(`${members}/${peer}`), { method: 'DELETE' })).body.error, /is not a member/);
  assert.equal((await f.raw(at(members), { method: 'POST', body: { members: [peer] } })).body.outcome, 'unknown');
});

/** Bytes a PNG begins with, `size` of them, no two images alike. */
const png = (size: number) => Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), randomBytes(size - 8)]);
const sentImage = (bytes: Buffer, mime = 'image/png') => ({ mime, data: bytes.toString('base64') });
const imagesApi = '/api/team-message-images/msg_sent';

test('images of over 1 MB go out with a message and are read back byte for byte', { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  const pictures = [png(1_900_000), png(1_500_000)], images = pictures.map(bytes => sentImage(bytes));
  const kept = [{ id: 'img_aaaaaaaaaaa1', mime: 'image/png', size: 1_900_000 }, { id: 'img_aaaaaaaaaaa2', mime: 'image/png', size: 1_500_000 }];
  await f.replies({ send: json({ ...sent, images: kept }) });
  const answer = await f.raw(at(api), { method: 'POST', body: { to: peer, text: sent.text, images } });
  assert.deepEqual(answer, { status: 200, body: { conversationId: id, message: { id: sent.id, text: sent.text, createdAt, mine: true, images: kept } } });
  const body = JSON.parse((await f.calls()).filter(isSend)[0]!.slice('POST /api/v1/messages '.length));
  assert.deepEqual([body.text, body.images.length], [sent.text, 2]);
  body.images.forEach((image: { data: string }, n: number) => assert.ok(Buffer.from(image.data, 'base64').equals(pictures[n]!)));

  await f.replies({ image: { kind: 'bytes', mime: 'image/png', body: pictures[0] } });
  const read = await f.bytes(at(`${imagesApi}/${kept[0]!.id}`));
  assert.ok(read.body.equals(pictures[0]!));
  assert.deepEqual([read.status, read.headers['content-type'], read.headers['cache-control'], read.headers['x-content-type-options']],
    [200, 'image/png', 'private, max-age=31536000, immutable', 'nosniff']);
  assert.equal((await f.calls()).at(-1), `GET /api/v1/messages/msg_sent/images/${kept[0]!.id}`);
});

test('a message of images alone has 「[图片]」 for its text', async t => {
  const f = await fixture(t);
  const images = [sentImage(png(64)), sentImage(Buffer.from('GIF89a…'), 'image/gif')];
  await f.replies({ send: json({ ...sent, text: '[图片]' }) });
  assert.equal((await f.raw(at(api), { method: 'POST', body: { to: peer, text: '', images } })).body.message.text, '[图片]');
  assert.equal((await f.calls()).at(-1), `POST /api/v1/messages ${JSON.stringify({ to: peer, text: '[图片]', images })}`);
  assert.equal((await f.raw(at(api), { method: 'POST', body: { to: peer, text: '', images: [] } })).status, 400);
});

test('a chat names each image of a message, the deleted ones too', async t => {
  const f = await fixture(t);
  await f.replies({ history: json({ messages: [{ ...received, images: [{ id: 'img_aaaaaaaaaaa1', mime: 'image/webp', size: 7, hidden: 'fixture-secret' },
    { id: 'img_aaaaaaaaaaa2', mime: 'image/png', size: 9, deleted: true }] }, sent] }) });
  const { messages } = (await f.raw(at(`${api}/${id}`))).body;
  assert.deepEqual(messages.map((row: { images?: unknown }) => row.images), [[{ id: 'img_aaaaaaaaaaa1', mime: 'image/webp', size: 7 },
    { id: 'img_aaaaaaaaaaa2', mime: 'image/png', size: 9, deleted: true }], undefined]);
});

test('an AIHub too old for images and one whose version is not known yet are told apart; words still go out', async t => {
  const images = [sentImage(png(64))];
  for (const [aihub, reason] of [[2, 'AIHub 版本太旧，升级后才能发图。'], [null, '正在确认 AIHub 版本，稍后再试。']] as const) {
    const f = await fixture(t, { aihub });
    assert.equal((await f.raw(at(api))).body.imagesUnavailable, reason);
    const refused = await f.raw(at(api), { method: 'POST', body: { to: peer, text: '看图', images } });
    assert.deepEqual([refused.status, refused.body.error], [409, reason]);
    assert.deepEqual((await f.calls()).filter(isSend), []);
    assert.equal((await f.raw(at(api), { method: 'POST', body: { to: peer, text: sent.text } })).status, 200);
  }
  assert.equal('imagesUnavailable' in (await (await fixture(t)).raw(at(api))).body, false);
});

test('images over a limit, of another format or not base64 are refused before anything is sent', async t => {
  const f = await fixture(t), small = sentImage(png(64)), limits = '最多发送 4 张图片，单张不超过 2 MB，合计不超过 4 MB。';
  const invalid = '图片无效，请选择 PNG、JPEG、GIF 或 WebP。', big = 2 * 1024 * 1024;
  for (const [images, status, error] of [
    [Array(5).fill(small), 413, limits], [[sentImage(png(big + 1))], 413, limits], [[png(big), png(big), png(64)].map(bytes => sentImage(bytes)), 413, limits],
    [[{ ...small, mime: 'image/jpeg' }], 400, invalid], [[sentImage(Buffer.from('<svg/>'), 'image/svg+xml')], 400, invalid],
    [[{ mime: 'image/png', data: `${small.data} ` }], 400, invalid], [[{ mime: 'image/png' }], 400, invalid], ['x', 400, invalid],
  ] as const) {
    const refused = await f.raw(at(api), { method: 'POST', body: { to: peer, text: '看图', images } });
    assert.deepEqual([refused.status, refused.body.error], [status, error]);
  }
  assert.deepEqual(await f.calls(), []);
});

test('a message with images sent again under its request ID gets the first receipt; the ID takes no other images', async t => {
  const options: { aihub: number | null } = { aihub: 3 }, f = await fixture(t, options), kept = [{ id: 'img_aaaaaaaaaaa1', mime: 'image/png', size: 1_200_000 }];
  const request = { method: 'POST', body: { to: peer, text: sent.text, images: [sentImage(png(1_200_000))] }, messageKey: randomUUID() };
  await f.replies({ send: { kind: 'wait', release: 'release-send', body: { ...sent, images: kept } } });
  // The page's time ran out: its connection closes while the AIHub still takes the message.
  const client = new AbortController(), first = f.raw(at(api), { ...request, signal: client.signal });
  const deadline = Date.now() + 20_000;
  while (!(await f.calls()).some(isSend) && Date.now() < deadline) await delay(20);
  client.abort();
  await assert.rejects(first, { name: 'AbortError' });
  assert.equal((await f.raw(at(api), { ...request, body: { ...request.body, images: [sentImage(png(64))] } })).status, 409);
  await f.release('release-send');
  // The receipt stands even while the AIHub's version is being asked for again.
  options.aihub = null;
  assert.deepEqual((await f.raw(at(api), request)).body.message.images, kept);
  assert.equal((await f.calls()).filter(isSend).length, 1);
});

test('a send with images waits 60 seconds for the AIHub, one of words alone 8', async t => {
  const f = await fixture(t), hub = t.mock.method(f.station.pf, 'hub');
  const image = { id: 'img_aaaaaaaaaaa1', mime: 'image/png', size: 64 };
  for (const [images, timeoutMs] of [[[sentImage(png(64))], 60_000], [undefined, 8000]] as const) {
    await f.replies({ send: json({ ...sent, ...(images && { images: [image] }) }) });
    hub.mock.resetCalls();
    assert.equal((await f.raw(at(api), { method: 'POST', body: { to: peer, text: sent.text, images } })).status, 200);
    assert.deepEqual(hub.mock.calls.filter(call => call.arguments[0] === 'msg send').map(call => call.arguments[3]?.timeoutMs), [timeoutMs]);
  }
});

test('an image is deleted by its sender alone; one that is gone, or not to be seen, is not found and not kept', async t => {
  const f = await fixture(t), image = at(`${imagesApi}/img_aaaaaaaaaaa1`);
  await f.replies({ 'image-delete': json({ ok: true }) });
  for (let n = 0; n < 2; n++) assert.deepEqual(await f.raw(image, { method: 'DELETE' }), { status: 200, body: { deleted: true } });
  assert.equal((await f.calls()).at(-1), 'DELETE /api/v1/messages/msg_sent/images/img_aaaaaaaaaaa1');
  await f.replies({ 'image-delete': refuse('AUTH-403', 'only the sender'), image: refuse('CORE-404', 'deleted by its sender') });
  assert.deepEqual(await f.raw(image, { method: 'DELETE' }), { status: 403, body: { error: '只能删除自己发的图片。' } });
  const missing = await f.bytes(image);
  assert.deepEqual([missing.status, missing.headers['cache-control'], JSON.parse(missing.body.toString())], [404, undefined, { error: '图片已删除，或你看不到这条消息。' }]);
  await f.replies({ 'image-delete': { kind: 'exit' }, image: { kind: 'exit' } });
  assert.equal((await f.raw(image, { method: 'DELETE' })).body.outcome, 'unknown');
  assert.equal((await f.raw(image)).status, 502);
  const before = (await f.calls()).length;
  for (const path of ['/api/team-message-images/conv_x/img_a', `${imagesApi}/msg_x`]) assert.equal((await f.raw(at(path))).status, 400);
  assert.equal((await f.raw(at(`${imagesApi}/img_a`, 'nobody'))).status, 403);
  assert.equal((await f.calls()).length, before);
});

test('a page that no longer waits for an image ends its read at the AIHub', async t => {
  const f = await fixture(t), client = new AbortController();
  let ended: AbortSignal | undefined;
  t.mock.method(AihubClient.prototype, 'getMessageImage', (_message: string, _image: string, options?: { signal?: AbortSignal }) => {
    ended = options?.signal;
    return new Promise((_, reject) => ended!.addEventListener('abort', () => reject(ended!.reason)));
  });
  const read = f.raw(at(`${imagesApi}/img_aaaaaaaaaaa1`), { signal: client.signal });
  const deadline = Date.now() + 20_000;
  while (!ended && Date.now() < deadline) await delay(10);
  client.abort();
  await assert.rejects(read, { name: 'AbortError' });
  while (!ended?.aborted && Date.now() < deadline) await delay(10);
  assert.equal(ended?.aborted, true);
});
