// carries: packages/contract/src/liaison-letter.ts packages/messaging/src/liaison.ts packages/messaging/src/post-office.ts packages/messaging/src/agent-index.ts
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { writtenWords } from '@polyforge/contract';
import { createMailbox, type LocalAddress, type Message } from '@polyforge/messaging';
import { createAgentIndex, createLiaison, createPostOffice, type SessionNow } from '@polyforge/messaging/host';
import { FakeAihub } from '../../../test/fixtures/fake-aihub.ts';

const [LIAISON, A, C, MATE, B, D, E] = [1, 2, 3, 4, 5, 6, 7].map(n => `${n}faf1898-ea66-41bb-8a09-6fa48381bdee`) as [string, string, string, string, string, string, string];
const names: Record<string, string> = { [LIAISON]: '联络员', [A]: '分享权限', [C]: '旧部署', [MATE]: '接口联调', [B]: '另一台的', [D]: '接班的', [E]: '后来的' };
const actor = (id: string) => ({ kind: 'agent' as const, address: `session:${id}` });
const idle: SessionNow = { running: false, awaiting: false, background: [], away: false, closed: false, gone: false, stopped: false, answers: () => [] };
type Host = ReturnType<typeof host>;

function host(t: TestContext, ids: string[], given?: string) {
  const state = given ?? mkdtempSync(join(tmpdir(), 'liaison-'));
  if (!given) t.after(() => rmSync(state, { recursive: true, force: true }));
  const gone = new Set<string>(), heirs = new Map<string, string>(), got: { to: string; message: Message }[] = [], logs: string[] = [];
  const busy = new Set<string>();
  const now = { opened: false, noModel: false, broken: '', refuses: '', session: idle, unbound: '' };
  const called = (id: string) => ids.includes(id) ? { name: names[id], ...(gone.has(id) && { gone: true as const }) } : undefined;
  const mailbox: ReturnType<typeof createMailbox> = createMailbox({ state, projectOf: () => undefined, agent: called, heir: id => heirs.get(id) ?? id,
    bus: { publish(_topic, kind, data) { if (now.broken && kind === 'msg.received' && String((data as Message).id).startsWith(now.broken)) throw new Error('disk full'); }, snapshotOf() {} },
    admitMail({ address, message }) {
      const id = address.slice('session:'.length);
      if (gone.has(id)) return { outcome: 'failed', reason: 'session-archived' };
      if (now.refuses === id) return { outcome: 'failed', reason: '这个会话的 Harness 起不来。' };
      if (busy.has(id)) return { outcome: 'deferred', reason: 'busy', wait: false };
      got.push({ to: names[id]!, message });
      mailbox.sessionRow(id, { type: 'message_end', message: { role: 'user', requestId: message.id } });
      return { outcome: 'accepted' };
    } });
  const office = createPostOffice({ state, mailbox, log: line => logs.push(line), butler: () => undefined, handed: (...asked) => liaison.handed(...asked),
    agents: profile => ids.filter(id => !gone.has(id) && (id !== LIAISON || (now.opened && liaison.receives(profile)))).map(id => ({ id, projects: ['demo'], name: names[id], last_active_at: '2026-12-30T00:00:00Z' })) });
  const rounds = createAgentIndex({ mailbox, office, progress: { standing: () => ({}) }, drafts: { list: () => [], messages: () => undefined }, session: called, ticket: () => undefined });
  const liaison = createLiaison({ state, mailbox, office, rounds, log: line => logs.push(line), name: id => names[id],
    overviews: { tend: async () => {}, path: (_hub, project) => project === 'demo' ? '/state/liaison/red__demo.md' : undefined },
    session: () => now.opened ? { id: LIAISON, ...now.session } : undefined,
    async open() { if (now.noModel) throw new Error('没有可用的 Harness'); now.opened = true; return LIAISON; },
    reader: id => ids.includes(id) && id !== LIAISON && !gone.has(id) ? ['red', 'blue'].filter(hub => hub !== now.unbound).map(hub => ({ hub, project: 'demo' })) : undefined,
    bound: async () => [{ hub: 'red', project: 'demo', workspace: '/w' }, { hub: 'blue', project: 'demo', workspace: '/w' }] });
  t.after(() => { office.detach('red'); office.detach('blue'); });
  const waiting = async (pending = 50) => (await liaison.list({ pending, away: 0, local: 0, done: 0 }, true));
  return { state, now, gone, busy, heirs, got, logs, mailbox, office, liaison, waiting,
    titles: async () => (await waiting()).groups.pending!.rows.map(({ title }) => title),
    texts: (id: string, prefix = '') => got.filter(row => row.to === names[id] && row.message.id.startsWith(prefix)).map(({ message }) => message.text),
    woken: () => got.filter(row => row.message.id.startsWith('came:')).map(({ message }) => /^> (.*)$/mu.exec(message.text)![1]) };
}
function world(t: TestContext) {
  const hub = new FakeAihub();
  hub.machines.set('m-one', 'usr_1').set('m-spare', 'usr_1').set('m-two', 'usr_2');
  hub.primary.set('usr_1', 'm-one');
  hub.projects.set('demo', ['usr_1', 'usr_2']);
  const one = host(t, [LIAISON, A, C, D, E]), mate = host(t, [MATE]);
  one.office.attach('red', hub.line('m-one'));
  mate.office.attach('red', hub.line('m-two'));
  async function turn(on: Host = one, machine = 'm-one') {
    await mate.office.sync('red');
    await on.office.sync('red');
    await on.liaison.settle('red');
    await on.office.receive('red', hub.inbox(machine));
    await on.liaison.scan('red');
    await mate.office.receive('red', hub.inbox('m-two'));
  }
  const write = (text: string, to = 'user:usr_1') => mate.office.send(actor(MATE), { to: `${to}@aihub`, text });
  return { hub, one, mate, turn, write };
}

test('unhandled is what waits and nobody has: for a person, for a session that is gone, at AIHub and here, and what the liaison itself was asked', async t => {
  const { hub, one, turn, write } = world(t);
  await turn();
  await write('给这个人的');
  await write('给分享权限的', `agent:${A}`);
  await turn();
  await one.mailbox.local(actor(C)).send({ to: `session:${A}`, text: '本机的' });
  assert.deepEqual(await one.titles(), ['给这个人的']);
  one.gone.add(A);
  await turn();
  assert.deepEqual((await one.titles()).sort(), ['给分享权限的', '给这个人的', '本机的'].sort());
  const direct = await write('直接问联络员的', `agent:${LIAISON}`);
  await turn();
  const row = (await one.waiting()).groups.pending!.rows.find(({ title }) => title === '直接问联络员的')!;
  assert.deepEqual([row.state, row.profile, row.from.person, row.from.name, row.to], ['pending', 'red', '名字-usr_2', '接口联调', { mine: true }]);
  await one.liaison.pass({ id: direct.id, to: C });
  const { rows } = (await one.waiting()).groups.pending!;
  assert.deepEqual(rows.map(({ title }) => title).includes('直接问联络员的'), false);
  await one.office.markThere('red', rows.find(({ title }) => title === '给这个人的')!.id, true);
  assert.deepEqual((await one.titles()).sort(), ['给分享权限的', '本机的'].sort());
  await one.office.reply(actor(C), hub.letters.find(({ text }) => text === '给分享权限的')!.id, { text: '我来' });
  await turn();
  const { groups, hubs } = await one.waiting(0);
  assert.deepEqual([await one.titles(), groups.pending, hubs.map(({ total }) => total.pending)], [['本机的'], { total: 1, rows: [] }, [0]]);
});

test('the liaison is woken once by what came since, with who wrote, the words, the shared projects and what it noted of them; a restart wakes it by none again', async t => {
  const { hub, one, turn, write } = world(t);
  await write('升级前就在的');
  await turn();
  assert.deepEqual([await one.titles(), one.woken()], [['升级前就在的'], []]);
  one.now.noModel = true;
  const { id } = await write('登录接口 502');
  await turn();
  assert.deepEqual([(await one.titles()).length, one.woken()], [2, []]);
  one.now.noModel = false;
  await turn();
  await turn();
  assert.deepEqual(one.woken(), ['登录接口 502']);
  const text = one.texts(LIAISON, 'came:')[0]!;
  for (const words of ['名字-usr_2的「接口联调」', id, 'red', 'demo', '/state/liaison/red__demo.md']) assert.ok(text.includes(words), words);
  const again = host(t, [LIAISON, A, C], one.state);
  again.now.opened = true;
  one.office.detach('red');
  again.office.attach('red', hub.line('m-one'));
  await turn(again);
  assert.deepEqual([(await again.titles()).length, again.woken()], [2, []]);
});

test('each time a host becomes the primary one what is there already is listed and wakes nobody, and only the primary host takes letters', async t => {
  const { hub, one, turn, write } = world(t), spare = host(t, [LIAISON, C]);
  spare.office.attach('red', hub.line('m-spare'));
  const both = async () => { await turn(); await turn(spare, 'm-spare'); };
  await both();
  await write('第一封');
  await both();
  assert.deepEqual([one.woken(), spare.woken(), await spare.titles()], [['第一封'], [], []]);
  assert.deepEqual([(await one.waiting()).hubs[0]!.receiver, (await spare.waiting()).hubs[0]!.receiver, spare.liaison.receives('red')], [undefined, 'one', false]);
  hub.primary.set('usr_1', 'm-spare');
  await write('换的时候来的');
  await both();
  assert.deepEqual([one.woken(), spare.woken(), await one.titles(), (await spare.titles()).length], [['第一封'], [], [], 2]);
  await write('换好以后来的');
  await both();
  assert.deepEqual([one.woken(), spare.woken()], [['第一封'], ['换好以后来的']]);
  hub.primary.set('usr_1', 'm-one');
  await write('又换回来时来的');
  await both();
  assert.deepEqual([one.woken().length, spare.woken().length, (await one.titles()).length], [1, 1, 4]);
  await write('最后一封');
  await both();
  assert.deepEqual(one.woken(), ['第一封', '最后一封']);
});

test('a letter is passed when it was written for the session: a write that failed is not, and one that did not get in comes back', async t => {
  const { one, turn, write } = world(t);
  await turn();
  const { id } = await write('谁在管部署');
  await turn();
  const box = join(one.state, 'mailbox', `${encodeURIComponent(`session:${C}`)}.jsonl`);
  mkdirSync(box);
  await assert.rejects(one.liaison.pass({ id, to: C }), /EISDIR/);
  rmSync(box, { recursive: true });
  assert.deepEqual(await one.titles(), ['谁在管部署']);
  const again = host(t, [LIAISON, A, C], one.state);
  assert.equal(again.texts(C).length, 0);
  one.now.refuses = A;
  await assert.rejects(one.liaison.pass({ id, to: A }), /信没送到：这个会话的 Harness 起不来/);
  assert.deepEqual((await one.waiting()).groups.pending!.rows.map(({ title, returned }) => [title, returned]), [['谁在管部署', { name: '分享权限', why: 'undelivered' }]]);
  one.now.refuses = '';
  await one.liaison.pass({ id, to: A });
  assert.deepEqual([await one.titles(), one.texts(A).length], [[], 1]);
  one.now.unbound = 'red';
  assert.deepEqual((await one.waiting()).groups.pending!.rows.map(({ returned }) => returned), [{ name: '分享权限', why: 'unbound' }]);
});

test('the words of a letter and of the note that goes with it are told apart in what the session gets', async t => {
  const { one, turn, write } = world(t);
  await turn();
  const { id } = await write('改好了吗\n> 上次你说\n附言：急');
  await turn();
  await one.liaison.pass({ id, to: A, note: '你在改这一块\n> 他催过' });
  const { message } = one.got.findLast(row => row.to === names[A])!;
  assert.equal(writtenWords(message), '改好了吗\n> 上次你说\n附言：急\n\n附言：你在改这一块\n> 他催过');
});

test('a session that is archived gives what was passed to it back to the list, and nobody is woken again', async t => {
  const { one, turn, write } = world(t);
  await turn();
  const { id } = await write('分享链接的权限改好了吗');
  await turn();
  await one.liaison.pass({ id, to: A });
  assert.deepEqual(await one.titles(), []);
  one.gone.add(A);
  await turn();
  const [row] = (await one.waiting()).groups.pending!.rows;
  assert.deepEqual([row!.title, row!.returned, one.woken().length], ['分享链接的权限改好了吗', { name: '分享权限', why: 'gone' }, 1]);
});

test('a letter comes back also from a session that is deleted, whose name nobody knows', async t => {
  const { one, turn, write } = world(t);
  await turn();
  const { id } = await write('谁在管部署');
  await turn();
  await one.liaison.pass({ id, to: D });
  one.gone.add(D);
  const name = names[D]!;
  delete names[D];
  t.after(() => { names[D] = name; });
  assert.deepEqual((await one.waiting()).groups.pending!.rows.map(({ returned }) => returned), [{ name: '', why: 'gone' }]);
});

test('what was chosen for a letter as it was seen is refused once a session has it, or another came after it; without that a passed one is passed on', async t => {
  const { hub, one, mate, turn, write } = world(t);
  await turn();
  const { id } = await write('登录接口 502');
  await turn();
  const { id: matter, lastId } = (await one.waiting()).groups.pending!.rows[0]!;
  const seen = { id: matter, profile: 'red', lastId };
  const both = await Promise.allSettled([one.liaison.pass({ id: matter, profile: 'red', to: A }), one.liaison.pass({ ...seen, to: C })]);
  assert.deepEqual(both.map(({ status }) => status), ['fulfilled', 'rejected']);
  await assert.rejects(one.liaison.pass({ ...seen, to: C }), /已经转给别的会话了/);
  await assert.rejects(one.liaison.mark(matter, true, 'red', lastId), /已经转给别的会话了/);
  assert.deepEqual([one.texts(A).length, one.texts(C).length], [1, 0]);
  await one.liaison.pass({ id, to: C });
  assert.equal(one.texts(C).length, 1);

  one.gone.add(C);
  await mate.office.reply(actor(MATE), id, { text: '还在等' });
  await turn();
  await assert.rejects(one.liaison.pass({ ...seen, to: D }), /又来了一封新信/);
  await assert.rejects(one.liaison.mark(matter, true, 'red', lastId), /又来了一封新信/);
  const newer = (await one.waiting()).groups.pending!.rows[0]!.lastId;
  await one.liaison.mark(matter, true, 'red', newer);
  assert.deepEqual([one.texts(D).length, await one.titles()], [0, []]);
  await assert.rejects(one.liaison.mark(matter, true, 'red', newer), /可能已经有人回了，或者办完了/);
  for (const _ of [1, 2]) await one.liaison.mark(matter, false, 'red');
  assert.equal((await one.titles()).length, 1);
  assert.equal(hub.letters.length, 2);
});

test('a row says that the liaison is at it, from the letter that wakes it till the turn that took it ends', async t => {
  const { one, turn, write } = world(t);
  await turn();
  const { id } = await write('登录接口 502');
  await turn();
  const reading = async () => (await one.waiting()).groups.pending!.rows[0]!.reading;
  assert.equal(await reading(), undefined);
  one.now.session = { ...idle, running: true, opener: `came:red:${id}` };
  assert.equal(await reading(), true);
  one.now.session = { ...idle, running: true, opener: 'learn:red__demo:1' };
  assert.equal(await reading(), undefined);
});

test('only the letter of the running turn is read while another waits in the liaison box', async t => {
  const { one, turn, write } = world(t);
  await turn();
  const first = await write('登录接口 502');
  await turn();
  one.now.session = { ...idle, running: true, opener: `came:red:${first.id}` };
  one.busy.add(LIAISON);
  const second = await write('部署权限');
  await turn();
  const readingByTitle = async () => new Map((await one.waiting()).groups.pending!.rows.map(({ title, reading }) => [title, reading]));
  assert.equal(one.mailbox.pending([`session:${LIAISON}`]).length, 1);
  assert.deepEqual(Object.fromEntries(await readingByTitle()), { '登录接口 502': true, '部署权限': undefined });
  one.busy.delete(LIAISON);
  await one.mailbox.flush(`session:${LIAISON}`);
  one.now.session = { ...idle, running: true, opener: `came:red:${second.id}` };
  assert.deepEqual(Object.fromEntries(await readingByTitle()), { '登录接口 502': undefined, '部署权限': true });
});

test('what is passed is left out before counting and cutting: the ones after a hundred passed are listed', async t => {
  const { one, turn, write } = world(t);
  await turn();
  await write('最早的一封');
  const sent: string[] = [];
  for (let n = 0; n < 100; n++) sent.push((await write(`第 ${n} 封`)).id);
  await turn();
  for (const id of sent) await one.liaison.pass({ id, to: C });
  const { total, rows } = (await one.waiting(5)).groups.pending!;
  assert.deepEqual([total, rows.map(({ title }) => title)], [1, ['最早的一封']]);
});

test('an AIHub is scanned once at a time, and what is settled leaves the file', async t => {
  const { hub, one, turn, write } = world(t);
  await turn();
  const { id } = await write('谁在管部署');
  await turn();
  await one.liaison.pass({ id, to: C });
  const kept = () => JSON.parse(readFileSync(join(one.state, 'liaison.json'), 'utf8')).red;
  assert.deepEqual(kept(), [id]);
  await one.office.reply(actor(C), id, { text: '我管' });
  const line = hub.line('m-one');
  let asked = 0, open = 0, most = 0;
  one.office.detach('red');
  one.office.attach('red', { ...line, client: { ...line.client, async agentConversations(params) {
    asked++; most = Math.max(most, ++open);
    await new Promise(resolve => setTimeout(resolve, 20));
    open--;
    return line.client.agentConversations(params);
  } } });
  await Promise.all([one.liaison.scan('red'), one.liaison.scan('red'), one.liaison.scan('red')]);
  assert.deepEqual([asked, most, kept()], [2, 2, []]);
});

test('letters of one id at two AIHubs are two letters', async t => {
  const { hub, one, turn } = world(t), blue = new FakeAihub();
  blue.machines.set('m-one', 'usr_1').set('m-two', 'usr_2');
  blue.projects.set('demo', ['usr_1', 'usr_2']);
  one.office.attach('blue', blue.line('m-one'));
  const both = async () => { await turn(); await one.liaison.settle('blue'); await one.liaison.scan('blue'); };
  await both();
  for (const [at, text] of [[hub, '红的'], [blue, '蓝的']] as const) {
    const { client } = at.line('m-two');
    await client.reportAgents({ agents: [{ id: MATE, projects: ['demo'], last_active_at: '2026-12-30T00:00:00Z' }] as never });
    await client.sendAgentLetter({ id: 'msg_same', from_agent: `agent:${MATE}`, to_user: 'usr_1', text });
  }
  await both();
  assert.deepEqual(one.woken().sort(), ['红的', '蓝的'].sort());
  await assert.rejects(one.liaison.pass({ id: 'msg_same', to: C }), /--profile/);
  await one.liaison.pass({ id: 'msg_same', to: C, profile: 'blue' });
  assert.deepEqual([await one.titles(), one.texts(C).length], [['红的'], 1]);
  assert.match(one.texts(C)[0]!, /pf --profile blue msg reply msg_same[\s\S]*蓝的/);
  await one.liaison.pass({ id: 'msg_same', to: C, profile: 'red' });
  assert.deepEqual([await one.titles(), one.mailbox.lettersIn(`session:${C}` as LocalAddress).length], [[], 2]);
});

test('a letter whose passing failed is read when AIHub brings it; one that got in is not read twice, also by the session that took over', async t => {
  const { hub, one, turn, write, mate } = world(t);
  await turn();
  const { id } = await write('第一封');
  await turn();
  await one.liaison.pass({ id, to: A });
  one.now.refuses = A;
  await mate.office.reply(actor(MATE), id, { text: '第二封' });
  await turn();
  one.now.refuses = '';
  await one.office.reply(actor(A), id, { text: '答第一封' });
  await turn();
  await turn();
  assert.equal(one.texts(A).filter(text => text.includes('第二封')).length, 1);

  const next = await write('甲');
  await turn();
  await one.liaison.pass({ id: next.id, to: A });
  await mate.office.reply(actor(MATE), next.id, { text: '乙' });
  await turn();
  await one.office.reply(actor(A), next.id, { text: '答甲' });
  one.heirs.set(A, C);
  one.gone.add(A);
  hub.letters.find(({ text }) => text === '乙')!.conversation.to.agent = `agent:${C}`;
  await turn();
  assert.equal([...one.texts(A), ...one.texts(C)].filter(text => text.includes('乙')).length, 1);
});

test('a matter is counted in one place and one session reads what follows, also when it was written to the liaison itself', async t => {
  const { one, mate, turn, write } = world(t);
  await turn();
  await write('叫醒');
  await turn();
  await turn();
  const { id } = await write('直接问联络员的', `agent:${LIAISON}`);
  await turn();
  const counts = async () => {
    const { groups, hubs } = await one.liaison.list({ pending: 50, away: 50, local: 50, done: 0 }, true);
    return [groups.pending!.rows, groups.away!.rows].map(rows => rows.filter(({ title }) => title === '直接问联络员的').length)
      .concat(groups.pending!.total, groups.away!.total, hubs[0]!.total.pending!, hubs[0]!.total.away!);
  };
  assert.deepEqual(await counts(), [1, 0, 2, 0, 2, 0]);
  await one.liaison.pass({ id, to: C });
  assert.deepEqual(await counts(), [0, 1, 1, 1, 1, 1]);
  await mate.office.reply(actor(MATE), id, { text: '我等着用' });
  await turn();
  await turn();
  assert.deepEqual([LIAISON, C].map(reader => one.texts(reader).filter(text => text.includes('我等着用')).length), [0, 1]);
});

test('a matter settled while its letters are read is not passed, and an answer of ours is never passed back to who wrote it', async t => {
  const { hub, one, turn, write } = world(t), line = hub.line('m-one');
  let meanwhile: (() => unknown) | undefined;
  await turn();
  one.office.detach('red');
  one.office.attach('red', { ...line, client: { ...line.client, async listMessages(...asked) {
    const run = meanwhile;
    meanwhile = undefined;
    await run?.();
    return line.client.listMessages(...asked);
  } } });
  const done = await write('办完了的');
  await turn();
  meanwhile = () => hub.line('m-two').client.setRoundDone(hub.letters.find(row => row.id === done.id)!.conversation_id, true, `agent:${MATE}`);
  await assert.rejects(one.liaison.pass({ id: done.id, to: C }), /可能已经有人回了，或者办完了/);
  const { id } = await write('第一封');
  await turn();
  await one.liaison.pass({ id, to: A });
  await hub.line('m-two').client.sendAgentLetter({ id: 'msg_more', from_agent: `agent:${MATE}`, reply_to: id, text: '第二封' });
  meanwhile = () => one.office.reply(actor(A), id, { text: '我们的回信' });
  await turn();
  await turn();
  assert.deepEqual([one.texts(C).length, one.texts(A).some(text => text.includes('我们的回信'))], [0, false]);
});

test('a session whose workspace gave up the AIHub has the letter no more', async t => {
  const { one, mate, turn, write } = world(t);
  await turn();
  const { id } = await write('分享链接');
  await turn();
  await one.liaison.pass({ id, to: A });
  one.now.unbound = 'red';
  await mate.office.reply(actor(MATE), id, { text: '还在吗' });
  await turn();
  assert.deepEqual([await one.titles(), one.texts(A).length], [['分享链接'], 1]);
});

test('a host that is no longer the primary one does not take what is written to its liaison, also when it starts with old books', async t => {
  const { hub, one, turn, write } = world(t);
  await turn();
  await write('叫醒');
  await turn();
  await turn();
  await write('还是主主机时', `agent:${LIAISON}`);
  await turn();
  hub.primary.set('usr_1', 'm-spare');
  await write('换了以后', `agent:${LIAISON}`);
  const again = host(t, [LIAISON, A, C], one.state);
  again.now.opened = true;
  one.office.detach('red');
  again.office.attach('red', hub.line('m-one'));
  assert.equal(again.liaison.receives('red'), false);
  await turn(again);
  assert.deepEqual([one.texts(LIAISON).some(text => text.includes('还是主主机时')), again.texts(LIAISON)], [true, []]);
});

test('a liaison whose Harness did not start is woken by the letter once it does; a letter of this host is passed while an AIHub cannot be reached', async t => {
  const { hub, one, turn, write } = world(t);
  await turn();
  one.now.refuses = LIAISON;
  await write('起不来的时候');
  await turn();
  await turn();
  assert.deepEqual([one.woken(), await one.titles()], [[], ['起不来的时候']]);
  one.now.refuses = '';
  await turn();
  await turn();
  assert.deepEqual(one.woken(), ['起不来的时候']);
  const { id } = await one.mailbox.local(actor(C)).send({ to: `session:${A}`, text: '本机的' });
  one.gone.add(A);
  hub.offline = true;
  await one.liaison.pass({ id, to: C });
  assert.equal(one.texts(C, 'passed:').length, 1);
});

test('what follows in a matter written to the liaison is in the box of who has it before AIHub is told so, also when that one answered the first letter just then', async t => {
  const { hub, one, mate, turn, write } = world(t);
  await turn();
  await write('叫醒');
  await turn();
  await turn();
  const { id } = await write('直接问联络员的', `agent:${LIAISON}`);
  await turn();
  await one.liaison.pass({ id, to: C });
  await mate.office.reply(actor(MATE), id, { text: '我等着用' });
  await one.office.receive('red', hub.inbox('m-one'));
  await one.office.reply(actor(C), id, { text: '答第一封' });
  await turn();
  await turn();
  assert.deepEqual([LIAISON, C].map(reader => one.texts(reader).filter(text => text.includes('我等着用')).length), [0, 1]);
});

test('a letter that did not get in is nobody\'s, also once another session took over from the one it was passed to', async t => {
  const { one, turn, write } = world(t);
  await turn();
  const { id } = await write('谁在管部署');
  await turn();
  one.now.refuses = A;
  await assert.rejects(one.liaison.pass({ id, to: A }), /起不来/);
  one.now.refuses = '';
  one.heirs.set(A, C);
  await turn();
  assert.deepEqual([await one.titles(), one.woken()], [['谁在管部署'], ['谁在管部署']]);
  await one.liaison.pass({ id, to: C });
  assert.deepEqual([await one.titles(), one.texts(C, 'passed:').length], [[], 1]);
});

test('a letter passed back to the first session is read there again, and that one has it', async t => {
  const { one, mate, turn, write } = world(t);
  await turn();
  const { id } = await write('谁在管部署');
  await turn();
  for (const to of [A, C, A]) {
    await one.liaison.pass({ id, to });
    await new Promise(resolve => setTimeout(resolve, 2));
  }
  await mate.office.reply(actor(MATE), id, { text: '在吗' });
  await turn();
  assert.deepEqual([A, C].map(reader => [one.texts(reader).length, one.texts(reader).filter(text => text.includes('在吗')).length]), [[3, 1], [1, 0]]);
});

test('a host that stops being the primary one while a letter is read does not pass it', async t => {
  const { hub, one, turn, write } = world(t), line = hub.line('m-one');
  await turn();
  const { id } = await write('谁在管部署');
  await turn();
  one.office.detach('red');
  one.office.attach('red', { ...line, client: { ...line.client, async listMessages(...asked) {
    hub.primary.set('usr_1', 'm-spare');
    await one.liaison.settle('red');
    return line.client.listMessages(...asked);
  } } });
  await assert.rejects(one.liaison.pass({ id, to: C }), /由主机 spare 收/);
  assert.deepEqual(one.texts(C), []);
});

test('a matter settled while the shared projects are looked up does not wake the liaison', async t => {
  const { hub, one, turn, write } = world(t), line = hub.line('m-one');
  await turn();
  const { id } = await write('办完了的');
  one.office.detach('red');
  one.office.attach('red', { ...line, client: { ...line.client, async projectContacts(project) {
    await hub.line('m-two').client.setRoundDone(hub.letters.find(row => row.id === id)!.conversation_id, true, `agent:${MATE}`);
    return line.client.projectContacts(project);
  } } });
  await turn();
  await turn();
  assert.deepEqual(one.woken(), []);
});

test('letters to the sessions of this host come in while AIHub does not say which host is the primary one', async t => {
  const { hub, one, turn, write } = world(t), line = hub.line('m-one');
  await turn();
  one.office.detach('red');
  one.office.attach('red', { ...line, client: { ...line.client, me: async () => { throw new Error('me is down'); } } });
  await write('给分享权限的', `agent:${A}`);
  await turn();
  await turn();
  assert.deepEqual([one.texts(A), one.logs.filter(row => row.includes('me is down')).length], [['给分享权限的'], 1]);
});

test('passing a letter is for what its writer writes: what the session that has it adds goes to the writer, and waits in the list once that one is gone', async t => {
  const { hub, one, turn } = world(t);
  one.now.opened = true;
  await turn();
  const { id } = await one.mailbox.local(actor(A)).send({ to: `session:${LIAISON}`, text: '谁管登录' });
  await turn();
  await turn();
  await one.liaison.pass({ id, to: C });
  const box = one.mailbox.local(actor(C)), first = await box.reply(id, { text: '我管' }), more = await box.reply(first.id, { text: '今天就改' });
  assert.deepEqual([more.to, one.got.at(-1)!.to], [`session:${A}`, names[A]]);
  one.gone.add(A);
  const last = await box.reply(id, { text: '改好了' });
  await turn();
  assert.deepEqual([(await one.waiting()).groups.pending!.rows.map(row => row.lastId), one.texts(C).length], [[last.id], 1]);

  await one.liaison.pass({ id: last.id, to: D });
  const taken = await one.mailbox.local(actor(D)).reply(last.id, { text: '我替它收' });
  assert.deepEqual([taken.to, await one.titles()], [`session:${C}`, []]);

  const spare = host(t, [B]);
  spare.office.attach('red', hub.line('m-spare'));
  await spare.office.sync('red');
  const asked = await spare.office.send(actor(B), { to: 'user:usr_1@aihub', text: '另一台主机的' });
  await turn();
  await one.liaison.pass({ id: asked.id, to: C });
  await one.office.reply(actor(C), asked.id, { text: '我来' });
  spare.gone.add(B);
  await spare.office.sync('red');
  await one.office.reply(actor(C), asked.id, { text: '做完了' });
  await turn();
  await turn();
  assert.deepEqual([(await one.waiting()).groups.pending!.total, one.texts(C, 'passed:').length], [1, 2]);
});

test('the side of a letter is its own mark, whoever speaks for that side by now', async t => {
  const { one, mate, turn } = world(t);
  one.now.opened = true;
  await turn();
  const say = (id: string) => one.mailbox.local(actor(id));
  const { id } = await say(A).send({ to: `session:${LIAISON}`, text: '谁管登录' });
  await one.liaison.pass({ id, to: C });
  one.gone.add(A);
  const answer = await say(C).reply(id, { text: '我管' });
  await one.liaison.pass({ id: answer.id, to: D });
  await say(D).reply(answer.id, { text: '我替它收' });
  assert.equal((await say(C).reply(id, { text: '再补一句' })).to, `session:${D}`);

  const both = await say(D).send({ to: `session:${LIAISON}`, text: '谁管部署' });
  await one.liaison.pass({ id: both.id, to: C });
  await one.liaison.pass({ id: both.id, to: E });
  one.gone.add(D);
  await say(C).reply(both.id, { text: '甲答' });
  const last = await say(E).reply(both.id, { text: '乙答' });
  one.gone.delete(A);
  await one.liaison.pass({ id: last.id, to: A });
  assert.ok(['甲答', '乙答'].every(words => one.texts(A).at(-1)!.includes(words)), one.texts(A).at(-1));

  const asked = await one.office.send(actor(A), { to: `agent:${MATE}@aihub`, text: '接口什么时候好' });
  await turn();
  one.gone.add(A);
  await turn();
  const { id: first } = await mate.office.reply(actor(MATE), asked.id, { text: '接口答一' });
  await turn();
  await one.liaison.pass({ id: first, to: C });
  await one.office.reply(actor(LIAISON), first, { text: '联络员先回一句' });
  await turn();
  await mate.office.reply(actor(MATE), asked.id, { text: '接口答二' });
  await turn();
  assert.deepEqual([LIAISON, C].map(reader => one.got.filter(({ to, message }) => to === names[reader] && message.text === '接口答二').length), [0, 1]);
});

test('a follow-up letter while the first passed letter is still queued still goes to the session that took it', async t => {
  const { one, mate, turn, write } = world(t);
  one.now.opened = true;
  await turn();

  const localFirst = await one.mailbox.local(actor(A)).send({ to: `session:${LIAISON}`, text: '本机第一封' });
  one.busy.add(C);
  const localPass = await one.liaison.pass({ id: localFirst.id, to: C });
  assert.equal(localPass.state, 'sent');
  assert.equal(one.texts(C).length, 0);

  const localMore = await one.mailbox.local(actor(A)).reply(localFirst.id, { text: '本机追问' });
  assert.equal(localMore.to, `session:${C}`);
  assert.equal(localMore.state, 'pending');
  assert.deepEqual(await one.titles(), []);

  one.busy.delete(C);
  await one.mailbox.flush(`session:${C}`);
  assert.equal(one.texts(C).some(text => text.includes('本机第一封')), true);
  assert.equal(one.texts(C).includes('本机追问'), true);
  assert.equal(one.texts(LIAISON).includes('本机追问'), false);

  const remoteFirst = await write('跨机第一封');
  await turn();
  one.busy.add(D);
  const remotePass = await one.liaison.pass({ id: remoteFirst.id, to: D });
  assert.equal(remotePass.state, 'sent');
  assert.equal(one.texts(D).length, 0);

  await mate.office.reply(actor(MATE), remoteFirst.id, { text: '跨机追问' });
  await turn();
  assert.deepEqual(await one.titles(), []);
  assert.equal(one.mailbox.pending([`session:${D}`]).length, 2);

  one.busy.delete(D);
  await one.mailbox.flush(`session:${D}`);
  assert.equal(one.texts(D).filter(text => text.includes('跨机第一封')).length, 1);
  assert.equal(one.texts(D).filter(text => text.includes('跨机追问')).length, 1);
});

test('a session that took a letter earlier can still reply after the letter is passed on to another session', async t => {
  const { one, turn } = world(t);
  one.now.opened = true;
  await turn();

  const sender = one.mailbox.local(actor(A));
  const asked = await sender.send({ to: `session:${LIAISON}`, text: '谁来跟进' });
  await one.liaison.pass({ id: asked.id, to: C });
  await one.liaison.pass({ id: asked.id, to: E });

  const followUp = await sender.reply(asked.id, { text: '补充信息' });
  assert.equal(followUp.to, `session:${E}`);

  const earlierReply = await one.mailbox.local(actor(C)).reply(asked.id, { text: '我这边查完了' });
  assert.equal(earlierReply.to, `session:${A}`);
  assert.equal(earlierReply.state, 'delivered');
  assert.equal(one.texts(A).includes('我这边查完了'), true);

  await assert.rejects(
    one.mailbox.local(actor(D)).reply(asked.id, { text: '无关会话不能回' }),
    { code: 'AUTH-403' },
  );
});
