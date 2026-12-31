// carries: apps/station/src/faces/local.ts apps/station/src/services.ts packages/messaging/src/drafts.ts packages/workspace/src/data-scope.ts
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { PfRefusal, type api } from '@polyforge/contract/host';
import { createDirectory, type DirectoryInput } from '@polyforge/messaging';
import type { Adapter } from '@polyforge/session/host';
import type { Pair } from '@polyforge/workspace';
import { localPages, type AgentSearch, type LocalPagePorts } from '../../src/faces/local.ts';
import { owner, stationServices } from '../../src/services.ts';
import { serveRoute, stubScope } from '../data-routes.ts';
import { signedIn } from './accounts-page.ts';

const timeout = 20_000;
const id = (last: number) => `00000000-0000-4000-8000-${String(last).padStart(12, '0')}`;
const pairs: Pair[] = [
  { workspace: '/w/a', profile: 'default', project: 'polyforge' }, { workspace: '/w/a', profile: 'default', project: 'web' },
  { workspace: '/w/b', profile: 'second', project: 'docs' },
];
const entry: api.AgentEntry = { address: 'agent:far', name: '部署', projects: ['polyforge'], user_id: 'u_me', user_name: '我', machine_id: 'm-dev',
  machine_name: 'dev', last_active_at: '2026-12-25T01:00:00Z' };

function serve(t: TestContext, change: Partial<LocalPagePorts> = {}, members: DirectoryInput = {}, kind: 'user' | 'device' = 'user') {
  const asked: { profile: string; cwd: string; search: AgentSearch }[] = [];
  const read: unknown[][] = [];
  const stored = [{ id: id(1), cwd: '/w/a/sub' }, { id: id(2), cwd: '/w/b' }, { id: id(3), cwd: '/home/me' },
    { id: id(4), cwd: '/w/a', butler: { cell: 'default', project: 'polyforge', wi: 'wi_1', generation: 2 } }];
  const rounds = {
    letters: async (...args: unknown[]) => { read.push(['letters', ...args]); return []; },
  };
  const liaison = {
    mark: async (...args: unknown[]) => { read.push(['done', ...args]); },
    list: async (...args: unknown[]) => { read.push(['list', ...args]); return { groups: {}, missing: [] }; },
    waitsHere: async () => false,
    finished: () => false,
    closed: () => false,
  };
  const svc = {
    liaison, directory: createDirectory(members), rounds,
    sessions: { rows: () => ({ sessions: [{ id: id(1), name: '看看这个报错', lastMessageAt: 70 }] }),
      store: { sessions: new Map(stored.map(row => [row.id, row])), lastMessageAt: () => 90 } },
    scope: stubScope(pairs).scope, workspaceOf: (cwd: string) => pairs.find(pair => cwd.startsWith(pair.workspace))?.workspace,
    hubs: () => new Map([['default', { machine: 'm-here' }]]), defaultHub: async () => ({ identity: 'builtin' }), ticketSlug: (_: string, wi: string) => wi === 'wi_1' ? 'polyforge#640' : undefined,
    who: async () => ({ owner: 'u_me' }),
    searchAgents: async ({ profile, cwd }: { profile: string; cwd: string }, search: AgentSearch) => {
      asked.push({ profile, cwd, search });
      return { agents: [entry], next_cursor: 'c2' };
    },
    ...change,
  };
  return serveRoute(t, signedIn(localPages(svc as unknown as Parameters<typeof localPages>[0]), kind)).then(route => ({ ...route, asked, read }));
}

test('the AIHub directory is asked for eight agents of other machines, on the AIHub the session\'s workspace is bound to', { timeout }, async t => {
  const { raw, asked } = await serve(t);
  assert.deepEqual(await raw(`/api/aihub-agents?session=${id(1)}`), { status: 200, body: { agents: [entry], next_cursor: 'default:c2', me: 'u_me' } });
  await raw(`/api/aihub-agents?session=${id(1)}&q=${encodeURIComponent(' 部署 ')}&after=default:c2`);
  assert.deepEqual(asked, [
    { profile: 'default', cwd: '/w/a', search: { limit: 8, notMachine: 'm-here' } },
    { profile: 'default', cwd: '/w/a', search: { q: '部署', after: 'c2', limit: 8, notMachine: 'm-here' } },
  ]);
});

test('the page hands a chat to a session, reads every draft and marks one done', { timeout }, async t => {
  const seen: unknown[] = [], draft = { id: 'draft_1', state: 'working' };
  const drafts = { list: () => [draft], start(input: unknown) { seen.push(input); return draft; }, done(id: string) { seen.push(id); return { ...draft, state: 'done' }; } };
  const { raw } = await serve(t, { drafts } as unknown as Partial<LocalPagePorts>);
  const handed = { profile: 'default', conversation: 'conv_1' };
  assert.deepEqual(await raw('/api/message-drafts', { method: 'POST', body: handed }), { status: 200, body: { draft } });
  assert.deepEqual(await raw('/api/message-drafts'), { status: 200, body: { drafts: [draft] } });
  assert.deepEqual(await raw('/api/message-drafts/draft_1/done', { method: 'POST' }), { status: 200, body: { draft: { ...draft, state: 'done' } } });
  assert.deepEqual(seen, [handed, 'draft_1']);
});

test('a chat\'s images reach the session with its question, read once and only when the session is free', { timeout }, async t => {
  const state = await mkdtemp(join(tmpdir(), 'station-draft-images-'));
  const prompts: { text: string; images: unknown }[] = [], settle = new Map<string, () => void>(), read: string[] = [];
  const adapter: Adapter = { available: async () => true, async start({ id, onEvent, onExit }) {
    settle.set(id, () => onEvent({ type: 'agent_settled' }));
    return { async prompt(text, images) { prompts.push({ text, images }); onEvent({ type: 'agent_start' }); }, async deliver() { assert.fail('never into a running reply'); },
      async abort() { onEvent({ type: 'agent_settled' }); }, close() { onExit(); } };
  } };
  const services = stationServices({ state, workspace: state, adapters: { pi: adapter, claude: adapter } }, undefined, () => {});
  const { sessions, drafts } = services;
  t.after(async () => {
    services.hubs.clear();
    for (const id of sessions.hosts.keys()) await sessions.stop(owner, { id });
    await rm(state, { recursive: true, force: true });
  });
  let answer = Promise.withResolvers<void>();
  const limits: unknown[] = [];
  const client = { async getMessageImage(message: string, image: string, opts?: { signal?: AbortSignal }) {
    read.push(`${message} ${image}`);
    limits.push(opts?.signal);
    await answer.promise;
    return { mime: 'image/png', data: Buffer.from('png') };
  } };
  services.hubs.set('default', { client, guard: { view: () => undefined, list: () => [] } } as never);
  const until = async (held: () => boolean, what: string) => {
    for (const end = Date.now() + 15_000; !held(); await delay(10)) assert.ok(Date.now() < end, what);
  };
  const { sessionId: session } = await sessions.ensure(owner, { harness: 'pi', cwd: state });
  const { raw } = await serve(t, { drafts });
  const ask = async (n: number): Promise<string> => {
    const { status, body } = await raw('/api/message-drafts', { method: 'POST', body: { profile: 'default', conversation: `conv_${n}`, group: false, name: '张三', session,
      messages: [{ id: `msg_${n}`, from: '张三', text: '[图片]', images: [`img_${String(n).padStart(12, '0')}`] }] } });
    assert.equal(status, 200);
    return body.draft.id;
  };
  const turn = (text: string) => { const running = sessions.turn(owner, { id: session, text }); running.catch(() => {}); return running; };
  sessions.hostFor(sessions.store.sessions.get(session)!);
  void turn('手上的事');
  await until(() => prompts.length === 1, 'the session is busy');
  const dropped = await ask(1), asked = await ask(2);
  assert.equal((await raw(`/api/message-drafts/${dropped}/done`, { method: 'POST' })).status, 200);
  await delay(50);
  assert.deepEqual(read, [], 'nothing is read for a session that is busy');
  settle.get(session)!();
  await until(() => read.length === 1, 'the images of the draft still wanted are read');
  void turn('插进来的事');
  await until(() => prompts.length === 2, 'the session is busy again');
  answer.resolve();
  await delay(50);
  assert.equal(prompts.length, 2);
  settle.get(session)!();
  await until(() => prompts.length === 3, 'the question reaches the session');
  assert.ok(prompts[2]!.text.includes(asked));
  assert.match(prompts[2]!.text, /（这条消息带的图：图 1）/);
  assert.deepEqual(prompts[2]!.images, [{ type: 'image', mimeType: 'image/png', data: Buffer.from('png').toString('base64') }]);
  assert.deepEqual(read, ['msg_2 img_000000000002'], 'read once, and never for a draft its owner stopped');
  assert.ok(limits[0] instanceof AbortSignal, 'the read carries its time limit');
  settle.get(session)!();

  answer = Promise.withResolvers();
  const stopped = await ask(3);
  await until(() => read.length === 2, 'its image is on its way');
  await raw(`/api/message-drafts/${stopped}/done`, { method: 'POST' });
  answer.resolve();
  await delay(50);
  assert.equal(prompts.length, 3, 'a draft stopped meanwhile is not asked');
});

test('with several AIHubs connected the answer names the one it read', { timeout }, async t => {
  const { raw, asked } = await serve(t, { hubs: () => new Map([['default', { machine: 'm-here' }], ['second', { machine: 'm-other' }]]) });
  assert.equal((await raw(`/api/aihub-agents?session=${id(2)}`)).body.profile, 'second');
  assert.deepEqual(asked.map(({ profile, search }) => [profile, search.notMachine]), [['second', 'm-other']]);
});

test('a workspace bound to two AIHubs lists the agents of one after the other', { timeout }, async t => {
  const agent = (address: string) => ({ ...entry, address });
  async function pages(first: api.AgentsList) {
    const asked: unknown[] = [], pages: Record<string, any>[] = [];
    const { raw } = await serve(t, {
      scope: stubScope([{ workspace: '/w/a', profile: 'default', project: 'polyforge' }, { workspace: '/w/a', profile: 'second', project: 'docs' }]).scope,
      hubs: () => new Map([['default', { machine: 'm-here' }], ['second', { machine: 'm-other' }]]),
      who: async ({ profile }) => ({ owner: `u_${profile}` }),
      searchAgents: async ({ profile }, { after, notMachine }) => {
        asked.push([profile, notMachine, after]);
        return profile === 'second' ? { agents: [agent('agent:c')] } : after ? { agents: [agent('agent:b')] } : first;
      },
    });
    for (let after: string | undefined = ''; after !== undefined; after = pages.at(-1)!.next_cursor) {
      const { status, body } = await raw(`/api/aihub-agents?session=${id(1)}${after && `&after=${encodeURIComponent(after)}`}`);
      assert.equal(status, 200);
      pages.push(body);
    }
    return { asked, pages: pages.map(({ agents, me, profile }) => [agents.map((row: api.AgentEntry) => row.address), me, profile]) };
  }
  const last = [['agent:c'], 'u_second', 'second'];
  assert.deepEqual(await pages({ agents: [agent('agent:a')], next_cursor: 'c:2' }), {
    asked: [['default', 'm-here', undefined], ['default', 'm-here', 'c:2'], ['second', 'm-other', undefined]],
    pages: [[['agent:a'], 'u_default', 'default'], [['agent:b'], 'u_default', 'default'], last],
  });
  assert.deepEqual(await pages({ agents: [] }), {
    asked: [['default', 'm-here', undefined], ['second', 'm-other', undefined]], pages: [last],
  });
});

test('why the other hosts\' agents cannot be read is said: no project bound, not connected, a refusal', { timeout }, async t => {
  const refusal = (code: string) => async () => new PfRefusal('agents list', { code, detail: 'no answer', declined: true });
  const cases: [string, Partial<LocalPagePorts>, number, RegExp][] = [
    [id(9), {}, 404, /找不到这个会话/], [id(3), {}, 409, /没有绑定 AIHub 项目/], [id(2), {}, 503, /还没连上 AIHub「second」/],
    [id(1), { searchAgents: refusal('CORE-500') }, 502, /^读不到内置 AIHub：.*no answer/],
  ];
  for (const [session, change, status, words] of cases) {
    const answer = await (await serve(t, change)).raw(`/api/aihub-agents?session=${session}`);
    assert.equal(answer.status, status);
    assert.match(answer.body.error, words);
  }
});

test('one AIHub that cannot be read does not hide the next: its agents come with the reason', { timeout }, async t => {
  const down = new Set(['default']);
  const { raw } = await serve(t, {
    scope: stubScope([{ workspace: '/w/a', profile: 'default', project: 'polyforge' }, { workspace: '/w/a', profile: 'second', project: 'docs' }]).scope,
    hubs: () => new Map([['default', { machine: 'm-here' }], ['second', { machine: 'm-other' }]]),
    searchAgents: async ({ profile }) => down.has(profile) ? new PfRefusal('agents list', { code: 'CORE-500', detail: 'no answer', declined: true }) : { agents: [entry] },
  });
  const { status, body: { missing, ...body } } = await raw(`/api/aihub-agents?session=${id(1)}`);
  assert.equal(status, 200);
  assert.deepEqual(body, { agents: [entry], me: 'u_me', profile: 'second' });
  assert.equal(missing.length, 1);
  assert.match(missing[0], /^读不到内置 AIHub：.*no answer/);
  assert.doesNotMatch(missing[0], /default/);
  down.add('second');
  const none = await raw(`/api/aihub-agents?session=${id(1)}`);
  assert.equal(none.status, 502);
  assert.match(none.body.error, /^读不到 AIHub「second」：.*no answer/);
});

test('a local agent\'s row names its session, projects and latest message; butlers are listed when asked for, each by its ticket', { timeout }, async t => {
  const ticket = { cell: 'default', project: 'polyforge', wi: 'wi_1' };
  const { raw } = await serve(t, {}, {
    sessions: [{ id: id(1), harness: 'pi', cwd: '/w/a', workspace: '/w/a' },
      { id: id(4), harness: 'pi', cwd: '/w/a', kind: 'butler', butler: { ...ticket, generation: 2 } }],
    mappings: [{ cell: 'default', workspace: '/w/a', projects: ['polyforge', 'web'] }],
    executions: [{ ...ticket, status: 'active', step: 'build', round: 1, session: id(5), members: { agents: { build: id(5) }, butler: id(7) } }],
    butlers: [{ ...ticket, generation: 2, session: id(4), state: 'running' }],
  });
  const rows = async (query: string) => (await raw(`/api/local-agents${query}`)).body.agents.map(
    ({ address, session, name, workItem, projects, lastMessageAt }: Record<string, unknown>) => ({ address, session, name, workItem, projects, lastMessageAt }));
  assert.deepEqual(await rows(''), [{ address: `agent:${id(1)}@localhost`, session: id(1), name: '看看这个报错', workItem: undefined,
    projects: ['polyforge', 'web'], lastMessageAt: 70 }]);
  assert.deepEqual(await rows('?role=butler'), [{ address: `agent:${id(7)}@localhost`, session: id(4), name: 'butler', workItem: 'polyforge#640',
    projects: ['polyforge'], lastMessageAt: 90 }]);
});

test('a paired device reads both session lists as the host\'s owner does, and no agent\'s details', { timeout }, async t => {
  const members: DirectoryInput = { sessions: [{ id: id(1), harness: 'pi', cwd: '/w/a', workspace: '/w/a' }] };
  const change = { drafts: { list: () => [] } } as unknown as Partial<LocalPagePorts>;
  const [host, device] = [await serve(t, change, members), await serve(t, change, members, 'device')];
  for (const path of ['/api/local-agents', `/api/aihub-agents?session=${id(1)}`]) {
    const answer = await device.raw(path);
    assert.equal(answer.status, 200, path);
    assert.equal(answer.body.agents.length, 1);
    assert.deepEqual(answer, await host.raw(path));
  }
  for (const path of [`/api/local-agents/show?to=agent:${id(1)}@localhost`, '/api/message-drafts']) {
    assert.equal((await host.raw(path)).status, 200, path);
    assert.equal((await device.raw(path)).status, 403, path);
  }
});

test('the agent rounds: as many of each group as asked for, a round by its AIHub, and nothing of this host for a device', { timeout }, async t => {
  const { raw, read } = await serve(t);
  await raw('/api/agent-rounds?pending=20&local=10');
  await raw('/api/agent-rounds?away=20&profile=red');
  await raw('/api/agent-rounds/conv_1?profile=red');
  await raw('/api/agent-rounds/m-1/done', { method: 'POST', body: { done: false, lastId: 'm-2' } });
  assert.deepEqual(read, [['list', { pending: 20, away: 0, local: 10, done: 0 }, true, undefined],
    ['list', { pending: 0, away: 20, local: 0, done: 0 }, true, 'red'], ['letters', 'conv_1', 'red'], ['done', 'm-1', false, undefined, 'm-2']]);
  for (const path of ['/api/agent-rounds?pending=x', '/api/agent-rounds?pending=-1', '/api/agent-rounds?all=1']) assert.equal((await raw(path)).status, 400);
  assert.equal((await raw('/api/agent-rounds/m-1/done', { method: 'POST', body: {} })).status, 400);

  const device = await serve(t, {}, {}, 'device');
  assert.equal((await device.raw('/api/agent-rounds?pending=20')).status, 200);
  assert.equal((await device.raw('/api/agent-rounds/conv_1/done?profile=red', { method: 'POST', body: { done: true } })).status, 200);
  assert.deepEqual(device.read, [['list', { pending: 20, away: 0, local: 0, done: 0 }, false, undefined], ['done', 'conv_1', true, 'red', undefined]]);
  assert.equal((await device.raw('/api/agent-rounds/m-1')).status, 403);
  assert.equal((await device.raw('/api/agent-rounds/m-1/done', { method: 'POST', body: { done: true } })).status, 403);
});
