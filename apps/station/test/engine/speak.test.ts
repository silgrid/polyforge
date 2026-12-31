// carries: packages/workflow/src/engine/{butler-session,run,runs,speak}.ts, packages/execution/src/station/{answers,projects,ticket-mail}.ts, packages/session/src/service/{pages,turns}.ts, apps/station/src/{event-stream,services}.ts, apps/station/src/faces/{butler,sessions}.ts
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { test, type TestContext } from 'node:test';
import { movesRun } from '@polyforge/workflow/host';
import { eventually } from '../../../../test/fixtures/teardown.ts';
import { owner } from '../../src/services.ts';
import { decide, dispatch, T, world, type World } from './run-world.ts';

const quiet = () => new Promise(resolve => setTimeout(resolve, 600));
const kinds: Record<string, { open(w: World, opener: string): Promise<string>; stop(w: World, opener: string, wi: string): Promise<unknown>; goOn(w: World, opener: string, wi: string): Promise<unknown> }> = {
  run: {
    async open(w: World, opener: string) { await w.ok(opener, 'workflow', 'start', 'note'); return 'run_1'; },
    stop: (w: World, opener: string, wi: string) => w.ok(opener, 'workflow', 'stop', wi),
    goOn: (w: World, opener: string, wi: string) => w.ok(opener, 'workflow', 'continue', wi),
  },
  ticket: {
    async open(w: World, opener: string) { const wi = w.ticket(); await w.ok(opener, 'submit', wi, '--allow-no-acceptance'); return wi; },
    stop: (w: World, _: string, wi: string) => w.hub.pause(wi),
    goOn: (w: World, _: string, wi: string) => w.hub.resumePaused(wi),
  },
  'ticket paused by an older host': {
    async open(w: World, opener: string) { return kinds.ticket!.open(w, opener); },
    stop: (w: World, _: string, wi: string) => w.hub.guard.apply(wi, { kind: 'decision', action: 'park', why: 'owner 暂停' }, w.hub.guard.get(wi)),
    goOn: (w: World, _: string, wi: string) => w.hub.resumePaused(wi),
  },
};
const row = (w: World, wi: string) => (wi === 'run_1' ? w.runs.rows.get(wi) : w.hub.projects.rowFor('note', wi))!;

for (const [kind, { open, stop, goOn }] of Object.entries(kinds)) for (const restarts of [false, true]) {
  test(`a ${kind} that stands still hears no letter until it goes on${restarts ? ', a restart in between' : ''}`, T, async t => {
    const w = await world(t), opener = await w.session(), wi = await open(w, opener);
    await w.turn(wi, 'run.opened', async () => {});
    const own = row(w, wi).view().sessionId!, executor = w.cell(wi).guard.members(wi).butler;
    const letters = () => w.heard(own).filter(prompt => prompt.includes('停着时的信')).length;
    await stop(w, opener, wi);
    if (restarts) { await w.restart(); await w.services.sessions.resume(owner, { id: opener }); }
    await w.ok(opener, 'msg', 'send', '--to', `agent:${executor}@localhost`, '--text', '停着时的信');
    await quiet();
    assert.equal(letters(), 0);
    await goOn(w, opener, wi);
    await eventually(() => assert.equal(letters(), 1));
    await quiet();
    assert.equal(letters(), 1);
  });
}

type Page = Awaited<ReturnType<World['page']>>;
const own = (w: World, wi: string) => row(w, wi).view().sessionId!;
const ledger = (w: World, wi: string) => w.cell(wi).guard.ledger(wi).filter(({ change }) => movesRun(change)).length;
const count = (w: World, id: string, words: string) => w.heard(id).filter(prompt => prompt.includes(words)).length;
const refused = (reply: { status: number; accepted?: boolean; reason?: string; error?: string }) => [reply.status, reply.accepted, reply.reason, reply.error];
const late = [409, false, 'asked-since', '它已经停下来了，这句是之前写的，没有当成答复'], answered = [409, false, 'answered', '已经答过了，这句没有发出'];
const idle = (w: World, id: string) => eventually(() => assert.equal(w.services.sessions.hosts.has(id), false));

async function paged(t: TestContext, kind: string) {
  const w = await world(t, undefined, undefined, undefined, { pages: true }), opener = await w.session(), wi = await kinds[kind]!.open(w, opener);
  return { w, opener, wi, page: await w.page() };
}
async function waiting(t: TestContext, kind: string, restarts = false) {
  const it = await paged(t, kind), { w, wi } = it;
  await w.turn(wi, 'run.opened', decide(w, wi, '--park', '--question', '写给谁看', '--why', '不清楚'));
  const id = own(w, wi);
  await idle(w, id);
  if (!restarts) return { ...it, id };
  await w.restart();
  return { ...it, id, page: await w.page() };
}
const resumed = (w: World, wi: string, act: Parameters<World['turn']>[2] = async () => {}) => w.turn(wi, wi === 'run_1' ? 'run.resumed' : 'run\\.(resumed|opened)', act);

for (const waits of ['paused', 'asking']) for (const restarts of [false, true]) test(`two \`pf answer\` at once on a ticket ${waits}${restarts ? ', the host restarted before' : ''}: one is the answer, the other hears it was answered`, T, async t => {
  const w = await world(t), wi = await kinds.ticket!.open(w, await w.session());
  await w.turn(wi, 'run.opened', waits === 'asking' ? decide(w, wi, '--park', '--question', '写给谁看', '--why', '不清楚') : async () => {});
  if (waits === 'paused') await w.hub.pause(wi);
  if (restarts) await w.restart();
  const said = await Promise.all(['一', '二'].map(n => w.pf(undefined, 'answer', wi, '--text', `答复${n}`)));
  assert.deepEqual(said.map(({ code }) => code).sort(), [0, 1], JSON.stringify(said));
  assert.match(said.find(({ code }) => code)!.stderr, /已经答过了，这句没有发出/);
  await resumed(w, wi);
  await quiet();
  assert.equal(count(w, own(w, wi), '答复一') + count(w, own(w, wi), '答复二'), 1);
});

for (const kind of ['run', 'ticket']) {
  test(`a ${kind} asks, the host restarts: its session opens without a process, the words are the answer, the reply comes on the same channel`, T, async t => {
    const { w, wi, page, id } = await waiting(t, kind, true), upload = `/api/sessions/${id}/uploads?name=a.txt`;
    assert.equal(w.services.sessions.hosts.has(id), false);
    for (const path of [`/api/sessions/${id}`, `/api/sessions/${id}/permissions`]) assert.equal((await page.call(path)).status, 200, path);
    const lease = await page.call(`/api/agent/${id}/lease`, {});
    assert.deepEqual([lease.status, lease.running], [200, false]);
    assert.equal((await page.call(upload, {}, { 'content-type': 'application/octet-stream' })).status, 200);
    const { status, heard } = await page.watch(id);
    assert.equal(status, 200);
    await eventually(() => assert.deepEqual([heard[0]?.type, heard[0]?.isStreaming], ['connected', false]));
    assert.equal(w.services.sessions.hosts.has(id), false);

    const { status: said, success, taken } = await page.say(id, '写给新人看');
    assert.deepEqual([said, success, taken], [200, true, 'answer']);
    await resumed(w, wi, async it => {
      const text = it.prompts.at(-1)!, answer = /正式答复 [^\n]*?(?:— |id=)([^\s—]+)\n写给新人看/.exec(text)?.[1];
      assert.ok(answer, text);
      it.say('知道了，写给新人。');
      await decide(w, wi, '--rework', 'write', '--per-owner', answer, '--why', '他说重写')(it);
    });
    await eventually(() => assert.ok(heard.some(event => event.type === 'message_end' && JSON.stringify(event).includes('知道了，写给新人。'))));
    const again = heard.filter(event => event.type === 'connected');
    assert.deepEqual([again.length, again[1]!.resumed, again[1]!.epoch === again[0]!.epoch], [2, false, false]);
    assert.equal(count(w, id, '写给新人看'), 1);
  });

  test(`a ${kind} that stands still goes on with what is said to it, and takes nothing written before`, T, async t => {
    const { w, opener, wi, page } = await paged(t, kind);
    await w.turn(wi, 'run.opened', async () => {});
    const id = own(w, wi), before = ledger(w, wi);
    assert.deepEqual(await page.say(id, '先看看结构'), { status: 200, success: true });
    await eventually(() => assert.equal(count(w, id, '先看看结构'), 1));
    assert.equal(ledger(w, wi), before);
    w.latest(id)!.settle();
    await kinds[kind]!.stop(w, opener, wi);
    const stood = ledger(w, wi);
    for (const more of [{ queued: true }, { streamingBehavior: 'steer' }]) assert.deepEqual(refused(await page.say(id, '顺便改标题', more)), late);
    assert.equal((await page.call(`/api/sessions/${id}/permissions`)).status, 200);
    assert.equal((await page.call(`/api/sessions/${id}/permissions`, { access: 'look' })).status, 409);
    assert.equal(ledger(w, wi), stood);
    assert.equal((await page.say(id, '接着写，写短一点')).taken, 'continue');
    w.latest(id)!.seen = w.latest(id)!.prompts.length;
    await eventually(() => assert.equal(count(w, id, '接着写，写短一点'), 1));
    assert.equal(w.cell(wi).guard.get(wi).status, 'active');
    assert.equal(count(w, id, '顺便改标题'), 0);
  });

  test(`a ${kind} that waits is answered once, by whoever says it first, and not by what was written before it asked`, T, async t => {
    const { w, wi, page, id } = await waiting(t, kind), stood = ledger(w, wi);
    assert.deepEqual(refused(await page.say(id, '顺便改标题', { queued: true })), late);
    const image = { type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgo=' };
    assert.deepEqual(refused(await page.say(id, '看图', { images: [image] })).at(-1), '答复只能写字');
    assert.equal(ledger(w, wi), stood);
    const letter = w.services.mailbox.ownerInbox({ unread: true }).find(({ ref }) => ref?.wi === wi);
    const { sessions } = w.services, session = sessions.store.sessions.get(id)!;
    const here = (message: string) => sessions.command(owner, { session, input: { type: 'prompt', message }, images: [], verify() {}, admitWrite() {} });
    const said = await Promise.allSettled([here('答复一'), here('答复二'), ...(letter ? [w.services.answerQuestion('default', letter.id, '答复三'), w.hub.answerWaiting(wi, '答复四'), w.hub.answerTicket(wi, '答复五', 'pf', String(w.hub.guard.ledger(wi).findLast(({ change }) => movesRun(change))!.seq))] : [w.runs.goOn(wi, { note: '答复三' })])]);
    assert.equal(said.filter(({ status }) => status === 'fulfilled').length, 1);
    for (const it of said) if (it.status === 'rejected') assert.match(it.reason.detail, /已经答过了，这句没有发出|没有停着/);
    await resumed(w, wi);
    await quiet();
    assert.equal(['一', '二', '三', '四', '五'].reduce((sum, n) => sum + w.heard(own(w, wi)).filter(prompt => prompt.includes(`答复${n}`)).length, 0), 1);
  });

  test(`words written for one question of a ${kind} do not answer the next one`, T, async t => {
    const { w, wi, page, id } = await waiting(t, kind), first = w.cell(wi).guard.get(wi).seq, stood = ledger(w, wi);
    assert.deepEqual(refused(await page.say(id, '按人排', { asked: first - 1 })), [409, false, 'answered', '问题已经换了，这句没有发出']);
    assert.equal(ledger(w, wi), stood);
    assert.equal((await page.say(id, '写给新人看', { asked: first })).taken, 'answer');
    await resumed(w, wi);
    assert.deepEqual(refused(await page.say(own(w, wi), '按人排', { asked: first })), answered);
    await quiet();
    assert.equal(count(w, own(w, wi), '按人排'), 0);
  });

  test(`the same words sent twice under one request number answer a ${kind} once`, T, async t => {
    const { w, wi, page, id } = await waiting(t, kind);
    const [first, second] = [await page.say(id, '写给新人看', {}, 'one-send'), await page.say(id, '写给新人看', {}, 'one-send')];
    assert.deepEqual([first.taken, second], ['answer', first]);
    await resumed(w, wi);
    await quiet();
    assert.equal(count(w, own(w, wi), '写给新人看'), 1);
  });

  test(`an ended ${kind} still talks, and what it says moves nothing`, T, async t => {
    const { w, wi, page } = await paged(t, kind);
    let id = '';
    await w.turn(wi, 'run.opened', async it => {
      id = it.id;
      await decide(w, wi, '--fail', '--why', '不写了')(it);
      assert.match((await page.say(id, '为什么不写了')).error, /正在收尾/);
    });
    await idle(w, id);
    const talk = async (at: Page, words: string) => {
      const { status, heard } = await at.watch(id);
      assert.equal(status, 200);
      assert.deepEqual(await at.say(id, words, { queued: true }), { status: 200, success: true });
      await eventually(() => assert.equal(count(w, id, words), 1));
      w.latest(id)!.say('资料不够。');
      await eventually(() => assert.ok(heard.some(event => JSON.stringify(event).includes('资料不够。'))));
      w.latest(id)!.settle();
    };
    await talk(page, '为什么不写了');
    for (const args of [['run', 'decide', wi, '--next', 'write', '--why', '再写', '--expect', '@1'], ['workflow', 'continue', wi], ['run', 'stop', wi]]) assert.match((await w.pf(w.latest(id), ...args)).stderr, /已经结束，它的 pf 用不了了/, args.join(' '));
    assert.equal(w.latest(id)!.env.PF_BUTLER_TOKEN, undefined);
    await w.restart();
    await talk(await w.page(), '还缺什么');
    const run = w.cell(wi).guard.list().find(run => run.wi === wi);
    if (kind === 'run' || run) assert.equal(run?.status, 'fail');
  });

  test(`a ${kind} at work without a process gets one before it is spoken to; its older session is refused`, T, async t => {
    const { w, wi } = await paged(t, kind);
    await w.turn(wi, 'run.opened', dispatch(w, wi, 'write'));
    const id = own(w, wi);
    await w.restart();
    const page = await w.page(), before = ledger(w, wi);
    assert.equal((await page.say(id, '写短一点')).status, 200);
    await eventually(() => assert.equal(count(w, id, '写短一点'), 1));
    assert.equal(ledger(w, wi), before);
    await writeFile(w.config, (await readFile(w.config, 'utf8')).replace('fixture/one', 'fixture/two'), { mode: 0o600 });
    await w.restart();
    const later = await w.page();
    for (let time = 0; time < 2; time++) assert.deepEqual(refused(await later.say(id, '听得到吗')), [409, false, undefined, '启动智能体会话已退役。']);
    const now = own(w, wi);
    assert.notEqual(now, id);
    assert.equal((await later.say(now, '听得到吗')).status, 200);
    await eventually(() => assert.equal(count(w, now, '听得到吗'), 1));
  });

  test(`an answer to a ${kind} the host may not go on with now is refused and lost to nobody`, T, async t => {
    const { w, wi, page, id } = await waiting(t, kind), stood = ledger(w, wi);
    w.services.slots.pause();
    assert.equal((await page.say(id, '写给新人看')).status, 409);
    w.services.slots.resume();
    const config = await readFile(w.config, 'utf8');
    await writeFile(w.config, config.replace('name = "ws"', 'name = "ws"\ndisabled = true'), { mode: 0o600 });
    assert.equal((await page.say(id, '写给新人看')).status, 409);
    await writeFile(w.config, config, { mode: 0o600 });
    const held = await page.call('/api/workstation/maintenance', { action: 'enter' });
    assert.equal(held.status, 200, held.error);
    assert.match((await page.say(id, '写给新人看')).error, /正在维护/);
    await page.call('/api/workstation/maintenance', { action: 'leave' });
    assert.equal(ledger(w, wi), stood);
    assert.equal((await page.say(id, '写给新人看')).taken, 'answer');
  });

  test(`an answer to a ${kind} that is stopped while it starts is heard once when it goes on`, T, async t => {
    const { w, opener, wi, page, id } = await waiting(t, kind);
    const { promise, resolve } = Promise.withResolvers<void>(), started = w.live.length;
    w.slow.start = promise;
    assert.equal((await page.say(id, '写给新人看')).taken, 'answer');
    await eventually(() => assert.ok([...w.services.sessions.hosts].some(([at]) => w.services.sessions.store.sessions.get(at)?.butler?.wi === wi)));
    const stopping = kinds[kind]!.stop(w, opener, wi);
    await eventually(() => assert.equal(w.cell(wi).guard.get(wi).held, true));
    resolve();
    await stopping;
    await quiet();
    assert.equal(w.live.slice(started).flatMap(({ prompts }) => prompts).filter(text => text.includes('写给新人看')).length, 0);
    await kinds[kind]!.goOn(w, opener, wi);
    await resumed(w, wi);
    await quiet();
    assert.equal(w.live.slice(started).flatMap(({ prompts }) => prompts).filter(text => text.includes('写给新人看')).length, 1);
  });

  test(`the page finds the session of a ${kind} and starts it anew`, T, async t => {
    const { w, wi, page } = await paged(t, kind);
    await w.turn(wi, 'run.opened', async () => {});
    const id = own(w, wi), [cell, project] = kind === 'run' ? ['@runs', 'runs'] : ['default', 'note'];
    const { rows } = await page.call(`/api/butler?wi=${wi}`), its = rows.find((at: { cell: string }) => at.cell === cell);
    assert.deepEqual([its.project, its.ticket.sessionId, its.pending], [project, id, []]);
    const first = w.latest(id), { status, row: after } = await page.call(`/api/butler/${encodeURIComponent(cell!)}/${project}/restart`, { wi });
    assert.deepEqual([status, after.ticket.state], [200, 'running']);
    assert.ok(first!.closed);
    assert.notEqual(w.latest(own(w, wi)), first);
  });
}

test('a talk after the end gives its process up at rest, and the next word starts it again', T, async t => {
  const w = await world(t, undefined, undefined, undefined, { idleExit: { after: 300, every: 20 } }), opener = await w.session(), wi = await kinds.run!.open(w, opener);
  let id = '';
  await w.turn(wi, 'run.opened', async it => { id = it.id; await decide(w, wi, '--fail', '--why', '不写了')(it); });
  await idle(w, id);
  const say = (message: string) => w.services.sessions.command(owner, { session: w.services.sessions.store.sessions.get(id)!, input: { type: 'prompt', message }, images: [], verify() {}, admitWrite() {} });
  for (const words of ['这次为什么没写成', '还缺哪份资料']) {
    await say(words);
    await eventually(() => assert.equal(count(w, id, words), 1));
    const it = w.latest(id)!;
    it.settle();
    await eventually(() => assert.ok(it.closed));
  }
});
