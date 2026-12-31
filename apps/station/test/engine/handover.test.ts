// carries: packages/session/src/service/handover.ts packages/session/src/service/pages.ts packages/session/src/service/sharing.ts apps/station/src/services.ts packages/messaging/src/mailbox/index.ts packages/messaging/src/progress.ts
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { readHandover } from '@polyforge/contract';
import { presets } from '@polyforge/session/host';
import { owner } from '../../src/services.ts';
import { letterWorld } from './letter-world.ts';

const T = { timeout: 30_000 };

async function world(t: TestContext) {
  const w = await letterWorld(t), old = await w.session();
  const sessions = () => w.services.sessions, row = (id: string) => sessions().store.sessions.get(id)!;
  return { w, old, row,
    count: () => sessions().store.sessions.size,
    set: (id: string, patch: object) => sessions().store.update(row(id), patch),
    async handOver(id: string, text = '说明', harness?: string): Promise<string> {
      const answer = await sessions().command(owner, { session: row(id), input: { type: 'handover', text, ...(harness && { harness }) }, images: [], verify() {}, admitWrite() {} });
      return (answer as { sessionId: string }).sessionId;
    },
    settle: (id: string) => w.latest(id).settle(),
    /** Its prompts so far, once one of them has these words. */
    heard: (id: string, words: string) => w.eventually(() => assert.ok(w.latest(id)?.prompts.some(prompt => prompt.includes(words)), `${words} in ${JSON.stringify(w.latest(id)?.prompts)}`)) };
}

test('the settings go along with the note, the old address and its history', T, async t => {
  const { w, old, row, set, handOver } = await world(t);
  set(old, { access: presets.look, pinnedAt: 5, requested: { model: { id: 'opus' }, effort: 'high' }, public: true });
  const next = await handOver(old, '先修手机宽度。\n\n再跑测试。');
  const { title, cwd, access, pinnedAt, requested, public: shared, harness } = row(next);
  assert.deepEqual({ title, cwd, access, pinnedAt, requested, shared, harness },
    { title: '修登录超时', cwd: row(old).cwd, access: presets.look, pinnedAt: 5, requested: { model: { id: 'opus' }, effort: 'high' }, shared: true, harness: 'claude' });
  const [first] = w.latest(next).prompts;
  assert.deepEqual(readHandover(first!), { from: old, name: '修登录超时', note: '先修手机宽度。\n\n再跑测试。', rest: '' });
  assert.ok(first!.includes(`agent:${old}@localhost`) && first!.includes(w.services.sessions.store.historyFile(old)), first);
  assert.deepEqual([row(old).archived, row(old).handedTo], [true, next]);
  assert.equal(w.services.sessions.hosts.get(old)?.gone, true);

  const agent = await w.makeAgent({ name: '审查', prompt: '只看不改' });
  const { sessionId } = await w.services.sessions.ensure(owner, { agent, project: 'default/polyforge', cwd: w.root });
  await w.services.sessions.resume(owner, { id: sessionId });
  await w.services.sessions.deliver(owner, { id: sessionId, text: '看看这个\n改动' });
  w.latest(sessionId).settle();
  const reviewer = await handOver(sessionId);
  assert.deepEqual([row(reviewer).agent, row(reviewer).title], [row(sessionId).agent, '看看这个 改动']);
  assert.equal(row(reviewer).agent!.project, 'default/polyforge');
});

test('another harness keeps a look-only session look-only', T, async t => {
  const { old, row, set, handOver } = await world(t);
  set(old, { access: presets.look, requested: { model: { id: 'opus' }, effort: 'high' } });
  const next = await handOver(old, '说明', 'codex');
  assert.deepEqual([row(next).harness, row(next).access, row(next).requested], ['codex', presets.look, undefined]);
});

test('two at once open one session', T, async t => {
  const { old, count, handOver } = await world(t);
  const both = await Promise.allSettled([handOver(old, '一'), handOver(old, '二')]);
  assert.deepEqual(both.map(({ status }) => status), ['fulfilled', 'rejected']);
  assert.match(String((both[1] as PromiseRejectedResult).reason), /会话正在处理另一条命令，请稍后再试。/);
  await assert.rejects(handOver(old, '晚了一步'), /会话已归档，不能交接。/);
  assert.equal(count(), 2);
});

test('a session at work refuses and says why', T, async t => {
  const { w, old, count, settle, handOver } = await world(t);
  await w.services.sessions.deliver(owner, { id: old, text: '改一下' });
  await assert.rejects(handOver(old), /这一轮还在运行：等它结束或先停止，再交接。/);
  w.latest(old).raw({ type: 'extension_ui_request', id: 'one', method: 'confirm', title: '可以吗', message: '改文件' });
  await assert.rejects(handOver(old), /会话在等你答复：答复后再交接。/);
  w.latest(old).raw({ type: 'extension_ui_closed', id: 'one' });
  w.latest(old).busy = true;
  settle(old);
  await assert.rejects(handOver(old), /后台任务还在运行，交接会结束它们：等它们结束或先停止，再交接。/);
  w.latest(old).busy = false;
  const child = w.latest(await w.start(old, '--harness', 'claude', '--text', '看登录超时的改动')), unfinished = /派出去的「看登录超时的改动」还没做完，等它交回结论再交接。/;
  await assert.rejects(handOver(old), unfinished);
  child.raw({ type: 'extension_ui_request', id: 'two', method: 'confirm', title: '可以吗', message: '改文件' });
  await assert.rejects(handOver(old), unfinished);
  child.raw({ type: 'extension_ui_closed', id: 'two' });
  child.background('running');
  child.settle();
  await assert.rejects(handOver(old), unfinished);
  assert.equal(count(), 2);
});

test('only an ordinary session is handed over by hand', T, async t => {
  const { w, count, handOver } = await world(t), { sessions } = w.services;
  const butler = await sessions.start(owner, { cwd: w.root, harness: 'pi', profile: { kind: 'interactive', env: { PF_BUTLER_TOKEN: 't' } },
    butler: { cell: 'demo', project: 'fixture', wi: 'wi_1', generation: 1 } });
  const workflow = sessions.store.create('pi', w.root, undefined, { kind: 'workflow', workflow: { id: 'wf_1' } }), step = sessions.store.stage('pi', w.root, undefined, undefined, 'step').publish();
  const before = count();
  for (const { id } of [butler, workflow]) await assert.rejects(handOver(id), /此会话不能交接。/);
  await assert.rejects(handOver(step.id), /Session profile required/);
  assert.equal(count(), before);
});

test('a new session that does not start leaves the old one as it was', T, async t => {
  const { w, old, row, count, settle, handOver, heard } = await world(t), other = await w.session('pi', '别的事');
  w.broken.add('codex');
  const failing = handOver(old, '说明', 'codex'), letter = w.ask(other, old, '这封留下');
  await assert.rejects(failing, /Could not start/);
  assert.equal(count(), 2);
  assert.deepEqual([row(old).archived, row(old).handedTo, row(old).title], [undefined, undefined, '修登录超时']);
  await letter;
  await heard(old, '这封留下');
  settle(old);
  w.broken.clear();
  await handOver(old, '说明', 'codex');
});

test('a restart before the archive leaves the old one ready for another try', T, async t => {
  const { w, old, row, handOver } = await world(t), { promise, resolve } = Promise.withResolvers<void>();
  w.slow.set('codex', promise);
  const cut = handOver(old, '说明', 'codex');
  await w.eventually(() => assert.equal(w.live.filter(({ harness }) => harness === 'codex').length, 1));
  await w.restart();
  assert.deepEqual([row(old).archived, row(old).handedTo], [undefined, undefined]);
  const next = await handOver(old);
  assert.equal(row(old).handedTo, next);
  resolve();
  await cut;
});

test('a letter that comes meanwhile goes to the new session', T, async t => {
  const { w, old, settle, handOver, heard } = await world(t), other = await w.session('pi', '别的事'), { promise, resolve } = Promise.withResolvers<void>();
  w.slow.set('claude', promise);
  const going = handOver(old);
  await w.ask(other, old, '这封带走');
  assert.equal(w.services.mailbox.pending([`session:${old}`]).length, 1);
  resolve();
  const next = await going;
  settle(next);
  await heard(next, '这封带走');
  assert.equal(w.latest(old)?.prompts.some(prompt => prompt.includes('这封带走')) ?? false, false);
  assert.deepEqual(w.services.mailbox.lettersIn('user:owner@localhost'), []);
});

test('a letter that comes at any moment of a handover is heard once, by the new session', T, async t => {
  const { w, old, settle, handOver, heard } = await world(t), other = await w.session('pi', '别的事');
  let from = old;
  for (let moment = 0; moment < 40; moment++) {
    const going = handOver(from);
    for (let i = 0; i < moment; i++) await null;
    const letter = w.services.mailbox.local({ kind: 'agent', address: `session:${other}` }).send({ to: `session:${from}`, text: `第 ${moment} 封。` });
    const next = await going;
    await letter;
    settle(next);
    await heard(next, `第 ${moment} 封。`);
    assert.deepEqual(w.live.filter(({ prompts }) => prompts.some(prompt => prompt.includes(`第 ${moment} 封。`))).map(({ id }) => id), [next]);
    settle(next);
    from = next;
  }
});

test('a round the old session runs meanwhile calls the handover off, and its letters stay', T, async t => {
  const { w, old, row, count, settle, handOver, heard } = await world(t), other = await w.session('pi', '别的事'), { promise, resolve } = Promise.withResolvers<void>();
  await w.services.sessions.deliver(owner, { id: old, text: '改一下' });
  settle(old);
  w.slow.set('claude', promise);
  const going = handOver(old);
  await w.ask(other, old, '这封留下');
  w.latest(old).turn();
  w.latest(old).say('定时任务跑了一轮。');
  resolve();
  await assert.rejects(going, /会话正在处理另一条命令，请稍后再试。/);
  assert.deepEqual([count(), row(old).archived], [2, undefined]);
  settle(old);
  await heard(old, '这封留下');
});

test('a started session answers the new one with this answer alone', T, async t => {
  const { w, old, row, settle, handOver } = await world(t), child = await w.start(old, '--harness', 'claude', '--text', '看改动');
  w.latest(child).say('旧结论。');
  settle(child);
  await w.eventually(() => assert.deepEqual(w.results(old), ['旧结论。']));
  settle(old);
  const next = await handOver(old);
  settle(next);
  assert.equal(row(child).startedBy, next);
  await w.ask(next, child, '再看一遍');
  await w.eventually(() => assert.match(w.latest(child).prompts.at(-1)!, /再看一遍/));
  w.latest(child).say('新结论。');
  settle(child);
  await w.eventually(() => assert.deepEqual(w.results(next), ['新结论。']));
});

test('the first address leads to the last session, past one deleted in the middle', T, async t => {
  const { w, old, row, settle, handOver, heard } = await world(t), other = await w.session('pi', '别的事');
  const middle = await handOver(old);
  settle(middle);
  const last = await handOver(middle);
  settle(last);
  await w.ask(other, old, '写给最早的');
  await heard(last, '写给最早的');
  settle(last);
  await w.services.sessions.erase(owner, { id: middle, removeWorktrees: false });
  await w.ask(other, old, '中间的删了');
  await heard(last, '中间的删了');
  settle(last);
  await w.services.sessions.erase(owner, { id: last, removeWorktrees: false });
  assert.equal(row(old).handedTo, undefined);
});

test('a system notice for the old one reaches the new one', T, async t => {
  const { w, old, settle, handOver, heard } = await world(t), reader = await w.session('pi', '数据库');
  const asked = await w.write(old, reader, '看一下迁移');
  const next = await handOver(old);
  settle(next);
  assert.equal((await w.standing(next, asked)).progress.state, 'working');
  settle(reader);
  await heard(next, '你写的信「看一下迁移」对方没有回');
  assert.equal(w.notices(next).length, 1);
  assert.equal((await w.standing(next, asked)).answer, 'stopped');
});

test('a letter that opens a matter of its own still answers what the old one asked', T, async t => {
  const { w, old, settle, handOver, heard } = await world(t), reader = await w.session('pi', '数据库');
  const asked = await w.write(old, reader, '看一下迁移');
  const next = await handOver(old);
  settle(next);
  await w.ask(reader, old, '迁移没问题');
  await heard(next, '迁移没问题');
  settle(reader);
  assert.deepEqual([w.notices(old), w.notices(next)], [[], []]);
  assert.equal((await w.standing(next, asked)).answer, undefined);
});

test('a follow-up of the new one takes the place of what the old one asked', T, async t => {
  const { w, old, settle, handOver, heard } = await world(t), reader = await w.session('pi', '数据库');
  const asked = await w.write(old, reader, '看一下迁移');
  const next = await handOver(old);
  settle(next);
  await w.pf(next, ['msg', 'reply', asked, '--text', '连注释一起看']);
  settle(reader);
  await heard(reader, '连注释一起看');
  assert.deepEqual([w.notices(old), w.notices(next)], [[], []]);
  await w.ask(next, reader, '另一件：看一下索引');
  settle(reader);
  await heard(reader, '另一件：看一下索引');
  assert.deepEqual([w.notices(old).length, w.notices(next).length], [0, 1]);
});

test('a letter still in the old box reaches the new one after a restart', T, async t => {
  const { w, old, set, heard } = await world(t), other = await w.session('pi', '别的事');
  await w.services.sessions.deliver(owner, { id: old, text: '忙着' });
  await w.ask(other, old, '排着的信');
  const next = w.services.sessions.store.create('claude', w.root, {});
  set(old, { archived: true, handedTo: next.id });
  await w.restart({ stop: true });
  await heard(next.id, '排着的信');
  assert.deepEqual(w.services.mailbox.lettersIn('user:owner@localhost'), []);
});

test('unarchived, the old one gets its letters again', T, async t => {
  const { w, old, row, settle, handOver, heard } = await world(t), other = await w.session('pi', '别的事');
  const next = await handOver(old);
  settle(next);
  await w.services.sessions.patch(owner, { id: old, archived: false });
  assert.equal(row(old).handedTo, undefined);
  await w.ask(other, old, '还是写给你');
  await heard(old, '还是写给你');
});

test('teammates do not see a handed over session', T, async t => {
  const { w, old, settle, set, handOver } = await world(t);
  const reports: { id: string; name?: string; public?: boolean }[][] = [];
  w.services.hubs.set('demo', { projectOf: () => undefined, projectsAt: () => ['fixture'], directory: () => ({}), reconcile: async () => {},
    guard: { list: () => [], ledger: () => [], members: () => ({ agents: {}, woken: {} }) } } as never);
  w.services.office.attach('demo', { version: () => 2, machine: 'm-one', user: () => 'usr_me', builtin: false, client: {
    async reportAgents({ agents }: { agents: typeof reports[number] }) { reports.push(agents); return { refused: [] }; } } } as never);
  t.after(() => w.services.office.detach('demo'));
  await w.services.sessions.deliver(owner, { id: old, text: '改一下' });
  settle(old);
  set(old, { public: true });
  const next = await handOver(old);
  settle(next);
  await w.services.office.sync('demo');
  assert.deepEqual(reports.at(-1)!.map(row => [row.id, row.name, row.public]).sort(), [[next, '修登录超时', true], [old, '修登录超时（已交接）', undefined]].sort());
  await w.services.sessions.patch(owner, { id: next, archived: true });
  await w.services.office.sync('demo');
  assert.deepEqual(reports.at(-1), []);
});

test('handover carries turn authority to the new session, including a private session working for a teammate', T, async t => {
  const { w, settle, set, handOver, heard } = await world(t), { sessions, mailbox } = w.services;
  const start = async (from: string) => {
    const id = await w.start(from, '--agent', 'review', '--text', '看改动');
    return { head: w.latest(id).prompts[0]!.split('\n', 1)[0]!, task: mailbox.lettersIn(`session:${id}`)[0]! };
  };

  const pubOwn = await w.session('claude', '公开自己的');
  set(pubOwn, { public: true });
  await sessions.deliver(owner, { id: pubOwn, text: '先干自己的活' });
  settle(pubOwn);
  const nextOwn = await handOver(pubOwn, '接着做');
  assert.match((await start(nextOwn)).head, / task=yes /);

  const pubMate = await w.session('claude', '公开队友的');
  set(pubMate, { public: true });
  await sessions.deliver(owner, { id: pubMate, text: '先开一轮' });
  mailbox.accept({ id: 'msg_ho_pub', from: 'agent:0b7e2f3c-9d54-4c1e-8a35-6f0d1b2c3d4e@aihub', to: `session:${pubMate}`, text: '队友请帮忙',
    at: new Date().toISOString(), source: 'agent', sender: { own: false, name: '李四' } });
  settle(pubMate);
  await heard(pubMate, '队友请帮忙');
  settle(pubMate);
  const nextMate = await handOver(pubMate, '接着做');
  const fromPubMate = await start(nextMate);
  assert.doesNotMatch(fromPubMate.head, / task=yes /);
  assert.equal(fromPubMate.task.forMate, true);

  const privMate = await w.session('claude', '私有队友的');
  await sessions.deliver(owner, { id: privMate, text: '先开一轮' });
  mailbox.accept({ id: 'msg_ho_priv', from: 'agent:0b7e2f3c-9d54-4c1e-8a35-6f0d1b2c3d4e@aihub', to: `session:${privMate}`, text: '队友请帮忙',
    at: new Date().toISOString(), source: 'agent', sender: { own: false, name: '李四' } });
  settle(privMate);
  await heard(privMate, '队友请帮忙');
  settle(privMate);
  const nextPriv = await handOver(privMate, '接着做');
  const fromPrivMate = await start(nextPriv);
  assert.doesNotMatch(fromPrivMate.head, / task=yes /);
  assert.equal(fromPrivMate.task.forMate, true);
});
