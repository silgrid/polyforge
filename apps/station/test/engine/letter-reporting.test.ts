// carries: packages/messaging/src/progress.ts packages/hub/src/cells/heartbeat.ts packages/execution/src/station/connect.ts packages/execution/src/station/views.ts packages/messaging/src/agent-index.ts packages/messaging/src/local-mail.ts apps/station/src/engine/routes.ts
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { AgentIndex } from '@polyforge/contract';
import type { api } from '@polyforge/contract/host';
import { run } from '@polyforge/pf/kernel';
import { owner } from '../../src/services.ts';
import { sharingHost } from '../sharing-host.ts';

const T = { timeout: 120_000 }, soon = { timeout: 30_000 };
const since = '2026-12-29T00:00:00Z';
const mail = (id: string, to: string, sender = 'usr_2'): api.AgentMail => ({ id, seq: 1, conversation_id: `conv_${id}`, to_agent: `agent:${to}`,
  from_agent: 'agent:11111111-1111-4111-8111-111111111111', from_start: true, sender_id: sender, sender_name: '李然', from_machine_name: 'dev', text: `看一下 ${id}`, created_at: since });

/** A host whose harness answers each letter only once `finish` is called. */
async function world(t: TestContext, tickets: readonly string[] = []) {
  const rounds: api.AgentConversation[] = [], json = (data: unknown) => ({ status: 200, body: JSON.stringify(data) });
  let away = false, arrives: (letters: api.AgentMail[]) => void = () => {};
  const host = await sharingHost(t, tickets, {
    prompt: `async () => {
      const { existsSync } = await import('node:fs');
      while (!existsSync(new URL('finish', import.meta.url))) await new Promise(resolve => setTimeout(resolve, 20));
      return '看完了。';
    }`,
    answer({ uri, method, body }) {
      if (away) return { status: 503, body: '{"code":"CORE-503","detail":"away"}' };
      if (uri.includes('/machines/inbox')) return new Promise(resolve => { arrives = messages => resolve(json({ queries: [], messages })); });
      if (uri.includes('/agent-conversations')) return json({ conversations: rounds, pending: 0, open: rounds.length, done: 0 });
      if (uri.endsWith('/agent-messages') && method === 'POST') {
        const letter = JSON.parse(body.toString());
        return json({ ...letter, seq: 1, conversation_id: `conv_${letter.id}`, sender_id: 'usr_me', created_at: since });
      }
      return undefined;
    } });
  const { services, page } = await host.start();
  const session = async (name: string, isPublic = true) => {
    const { id } = await services.sessions.start(owner, { cwd: host.workspace, harness: 'pi' });
    await services.sessions.patch(owner, { id, name });
    await page('PATCH', `/api/sessions/${id}`, { public: isPublic });
    return id;
  };
  const pf = async (from: string, ...args: string[]) => {
    let stdout = '', stderr = '';
    const code = await run(args, { stdin: { readAll: () => Buffer.alloc(0) }, cwd: host.workspace,
      stdout: { write: (text: string) => { stdout += text; return true; } }, stderr: { write: (text: string) => { stderr += text; return true; } },
      env: { PATH: process.env.PATH ?? '', HOME: host.root, XDG_CONFIG_HOME: join(host.root, 'xdg'), PF_DAEMON_SOCKET: join(host.root, 'station.sock'), PF_STATION_SESSION: from } } as never);
    assert.equal(code, 0, stderr);
    return stdout;
  };
  const status = async (from: string, id: string) => JSON.parse(await pf(from, '--json', 'msg', 'status', id)) as Record<string, any>;
  const local = (from: string, to: string, text: string) =>
    services.mailbox.local({ kind: 'agent', address: `session:${from}` }).send({ to: `agent:${to}@localhost`, text });
  const live = () => host.beats().at(-1)?.live;
  return { host, services, page, session, pf, status, local, live, rounds,
    arrives: (...letters: api.AgentMail[]) => arrives(letters),
    reads: (check: () => void | Promise<void>) => t.waitFor(check, soon),
    finish: () => writeFileSync(join(host.root, 'finish'), ''),
    leave() { away = true; } };
}

test('the beat carries letters and states', T, async t => {
  const w = await world(t), id = await w.session('网关');
  w.arrives(mail('msg_1', id));
  await w.reads(() => assert.deepEqual([w.live()!.letters?.map(row => [row.id, row.state]), w.live()!.agents?.map(row => [row.id, row.state])],
    [[['msg_1', 'working']], [[id, 'busy']]]));
  const [letter] = w.live()!.letters!, [agent] = w.live()!.agents!;
  assert.deepEqual([letter!.tools ?? 0, Date.parse(letter!.since) > Date.parse(since), Date.parse(agent!.since) > Date.parse(since)], [0, true, true]);
  w.finish();
  await w.reads(() => assert.deepEqual([w.live()!.letters, w.live()!.agents?.map(row => row.state)], [undefined, ['idle']]));
  const [stopped, ...more] = w.host.sent<api.AgentLetter>('/agent-messages');
  assert.deepEqual([stopped!.id, stopped!.reply_to, stopped!.from_agent, more], ['msg_stopped-1', 'msg_1', `agent:${id}`, []]);
  assert.match(stopped!.text, /它最后说：「看完了。」/);
});

test('letters of a private session stay on the host', T, async t => {
  const w = await world(t), id = await w.session('网关', false);
  w.arrives(mail('msg_1', id), mail('msg_2', id, 'usr_me'));
  await w.reads(() => assert.deepEqual(w.live()!.letters?.map(row => [row.id, row.state]), [['msg_2', 'queued']]));
  assert.ok(w.host.beats().every(({ live }) => live?.letters?.every(row => row.id !== 'msg_1') !== false));
});

test('the beat goes on once a session is deleted, and while a letter waits for a butler not up yet', T, async t => {
  const w = await world(t, ['wi_one']), id = await w.session('网关');
  await w.services.hub('default').tools.call({ kind: 'user' }, '/run/start', { wi: 'wi_one' });
  w.arrives(mail('msg_1', id));
  await w.reads(() => assert.equal(w.live()!.letters?.length, 1));
  w.finish();
  await w.reads(() => assert.equal(w.live()!.letters, undefined));
  w.services.mailbox.accept({ id: 'msg_2', from: 'agent:11111111-1111-4111-8111-111111111111@aihub', to: 'butler:default/demo', text: '问票', at: since,
    source: 'agent', workItem: 'wi_2', aihub: 'default', conversation: 'conv_2', fromStart: true, sender: { own: false, owner: '李然' } });
  await w.services.sessions.erase(owner, { id, removeWorktrees: false });
  await w.reads(() => assert.deepEqual([w.live()?.jobs?.length, w.live()?.agents?.some(row => row.id === id) ?? false, w.live()?.letters], [1, false, undefined]));
});

test('the list of rounds carries progress', T, async t => {
  const w = await world(t), a = await w.session('甲'), b = await w.session('乙'), { id } = await w.local(a, b, '看一下');
  w.rounds.push({ id: 'conv_1', title: '网关限流', state: 'working', created_at: since, last_id: 'msg_9', last_seq: 1, last_at: since,
    from: { user_id: 'usr_me', user_name: '我', agent: `agent:${a}` }, to: { user_id: 'usr_2', user_name: '李然', agent: 'agent:11111111-1111-4111-8111-111111111111' },
    progress: { id: 'msg_9', state: 'awaiting', since, said: '要发布吗', tools: 3 } });
  const rows = async () => (await w.page<AgentIndex>('GET', '/api/agent-rounds?away=50&local=50')).body.groups;
  await w.reads(async () => assert.equal((await rows()).local!.rows[0]?.progress?.state, 'working'));
  const { local, away } = await rows();
  assert.deepEqual([local!.rows[0]!.lastId, local!.rows[0]!.progress!.tools], [id, 0]);
  assert.deepEqual([away!.rows[0]!.state, away!.rows[0]!.progress], ['working', { state: 'awaiting', since, said: '要发布吗', tools: 3 }]);
  w.finish();
  await w.reads(async () => assert.deepEqual([(await rows()).local!.rows[0]!.state, (await rows()).local!.rows[0]!.progress?.state], ['stopped', 'idle']));
});

test('a ticket that waits for its owner says since when', T, async t => {
  const w = await world(t, ['wi_one']), connection = w.services.hub('default'), { guard } = connection;
  await connection.tools.call({ kind: 'user' }, '/run/start', { wi: 'wi_one' });
  const at = (kind: string) => guard.ledger('wi_one').findLast(({ change }) => change.kind === kind)!.at;
  const told = () => w.live()!.jobs!.map(({ wi, state, state_since }) => [wi, state, state_since]);
  await w.reads(() => assert.deepEqual(told(), [['wi_one', 'running', at('run.opened')]]));
  const { step, round } = guard.get('wi_one');
  await guard.apply('wi_one', { kind: 'decision', action: 'park', why: '等主人定' }, { step, round });
  await w.reads(() => assert.deepEqual(told(), [['wi_one', 'paused', at('decision')]]));
});

test('msg status answers the writing side alone', T, async t => {
  const w = await world(t), a = await w.session('甲'), b = await w.session('乙'), { id } = await w.local(a, b, '看一下');
  await w.reads(async () => assert.equal((await w.status(a, id)).progress?.state, 'working'));
  const asked = await w.status(b, id);
  assert.deepEqual([asked.state, 'progress' in asked, 'answer' in asked], ['delivered', false, false]);

  const sent = JSON.parse(await w.pf(a, '--json', 'msg', 'send', '--to', 'agent:11111111-1111-4111-8111-111111111111@aihub', '--text', '网关'));
  assert.deepEqual(['progress', 'answer'].filter(key => key in sent), []);
  assert.equal('progress' in await w.status(a, sent.id), false, 'AIHub has said nothing of it yet');
  const party = { user_id: 'usr_2', user_name: '李然', agent: 'agent:11111111-1111-4111-8111-111111111111' };
  w.rounds.push({ id: 'conv_1', title: '网关', state: 'working', created_at: since, last_id: sent.id, last_seq: 1, last_at: since,
    from: { user_id: 'usr_me', user_name: '我', agent: `agent:${a}` }, to: party, progress: { id: sent.id, state: 'working', since, said: '在看网关', tools: 31 } });
  assert.deepEqual((await w.status(a, sent.id)).progress, { state: 'working', since, said: '在看网关', tools: 31 });
  const words = (await w.pf(a, 'msg', 'status', sent.id)).split('\n');
  assert.deepEqual([words[0], words[2]], [`${sent.id}  sent  agent:${a}@aihub -> ${party.agent}@aihub  unread`, '最新一句：「在看网关」']);
  assert.match(words[1]!, /^对方在做，已 .+ · 用了 31 次工具$/u);
});

test('msg status says when AIHub does not answer', T, async t => {
  const w = await world(t), a = await w.session('甲');
  const { id } = JSON.parse(await w.pf(a, '--json', 'msg', 'send', '--to', 'agent:11111111-1111-4111-8111-111111111111@aihub', '--text', '网关'));
  w.leave();
  assert.equal(await w.pf(a, 'msg', 'status', id),
    `${id}  sent  agent:${a}@aihub -> agent:11111111-1111-4111-8111-111111111111@aihub  unread\n连不上 AIHub，暂时看不到对方的进展\n`);
  assert.equal((await w.status(a, id)).answer, 'unreachable');
});

test('msg status wakes nobody', T, async t => {
  const w = await world(t), a = await w.session('甲'), b = await w.session('乙'), { id } = await w.local(a, b, '看一下');
  await w.reads(async () => assert.equal((await w.status(a, id)).progress?.state, 'working'));
  const seen = () => [a, b].map(session => [w.services.sessions.hosts.get(session)?.status().running, w.services.sessions.store.history(session, Infinity).messages.length]);
  const before = seen();
  for (let i = 0; i < 3; i++) await w.status(a, id);
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.deepEqual(seen(), before);
  assert.equal(before[0]![0], false);
});
