import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { handoverPrompt, readHandover } from '@polyforge/contract';
import { presets } from '@polyforge/session/host';
import { owner } from '../../src/services.ts';
import { letterWorld } from './letter-world.ts';

async function world(t: TestContext) {
  const w = await letterWorld(t); w.lines.messages = 6; w.lines.megabytes = 0;
  const s = () => w.services.sessions, row = (id: string) => s().store.sessions.get(id)!;
  const agent = await w.makeAgent({ name: '代审', prompt: '旧提示词', models: [{ harness: 'claude' }] });
  const set = (change: object, id = agent) => s().agents.change(owner, { action: 'change', id, change } as never);
  const start = async (cwd = w.root) => await s().ensure(owner, { agent, cwd }) as { sessionId: string; existing?: true };
  const say = async (id: string) => { await s().resume(owner, { id }).catch(() => {}); await s().deliver(owner, { id, text: '看' }); w.latest(id).say('好'); w.latest(id).settle(); };
  const texts = (id: string) => w.live.filter(x => x.id === id).flatMap(x => x.prompts);
  const asked = (id: string) => texts(id).filter(x => x.startsWith(handoverPrompt)).length;
  const listed = () => s().rows(owner).sessions.filter(x => 'onDuty' in x).map(x => x.id);
  const shown = (id: string) => (s().rows(owner).sessions.find(x => x.id === id) as { handover?: object }).handover;
  const archived = (id: string, archived: boolean) => s().patch(owner, { id, archived });
  /** Past the line, and handed over. */
  const passOver = async (id: string) => {
    for (let n = asked(id), at = 0; at < 4 && asked(id) === n; at++) { await say(id); await sleep(at < 2 ? 20 : 3300); }
    w.latest(id).say('做到一半'); w.latest(id).settle();
    await w.eventually(() => assert.ok(row(id).handedTo));
    return row(id).handedTo!;
  };
  return { w, s, row, agent, set, start, say, texts, asked, listed, shown, archived, passOver };
}
const T = { timeout: 90_000 };

test('one session on duty in each workspace, whatever is archived, restored or deleted', T, async t => {
  const { w, s, row, agent, set, start, say, listed, archived } = await world(t);
  const a = (await start()).sessionId, b = (await start()).sessionId; assert.notEqual(a, b);
  await say(b); await sleep(20); await say(a); await sleep(20);
  const parent = await w.session('claude', '别的'); await w.start(parent, '--agent', '代审', '--text', '审');
  await set({ onDuty: true });
  assert.deepEqual(listed(), [a]);
  assert.deepEqual(await start().then(x => [x.sessionId, x.existing]), [a, true]);
  await set({ public: true }); assert.deepEqual(listed(), [a]);
  const other = join(w.root, 'b'); mkdirSync(other); w.places.push(other);
  const there = (await start(other)).sessionId; assert.deepEqual(listed().sort(), [a, there].sort()); assert.equal((await start(other)).sessionId, there);
  await archived(there, true);
  w.gone.at = 'web-app'; assert.deepEqual(listed(), []); delete w.gone.at;
  await archived(a, true); assert.deepEqual(listed(), []);
  const [x, y] = await Promise.all([start(), start()]); assert.equal(x.sessionId, y.sessionId); assert.equal(row(x.sessionId).title, '代审');
  await archived(a, false); assert.deepEqual(listed(), [x.sessionId]);
  await archived(x.sessionId, true); assert.deepEqual(listed(), []);
  await archived(x.sessionId, false); assert.deepEqual(listed(), [x.sessionId]);
  await w.restart({ stop: true }); assert.deepEqual(listed(), [x.sessionId]);
  await set({ onDuty: false }); assert.deepEqual(listed(), []);
  await s().agents.change(owner, { action: 'draft', id: agent } as never);
  await s().agents.change(owner, { action: 'draft-change', id: agent, change: { onDuty: true } } as never);
  await s().agents.change(owner, { action: 'draft-save', id: agent } as never);
  assert.equal(listed().length, 1);
  await s().agents.change(owner, { action: 'delete', id: agent } as never); assert.deepEqual(listed(), []);
});

test('an empty one that changes its Harness stays the only one, though the old is not deleted', T, async t => {
  const { w, s, set, start, listed } = await world(t); await set({ onDuty: true });
  const { sessionId } = await start();
  const swap = () => s().ensure(owner, { harness: 'pi', cwd: w.root, replaces: sessionId }) as Promise<{ sessionId: string }>;
  const both = await Promise.all([swap(), swap()]);
  assert.equal(listed().length, 1); assert.ok(both.some(x => x.sessionId === listed()[0]));
  assert.equal((await start()).sessionId, listed()[0]);
});

test('it is handed over by itself with the present prompt, timers or not, and the old one restored is an ordinary session', T, async t => {
  const { w, s, row, agent, set, start, say, texts, asked, listed, archived } = await world(t);
  w.lines.auto = false; await set({ handover: { auto: false } }); await set({ onDuty: true }); await set({ public: true });
  const { sessionId: a } = await start(); await say(a); await say(a);
  const kept = { title: '盯着主干', access: { ...presets.look, network: 'off' as const }, public: false }; s().store.update(row(a), kept);
  w.latest(a).raw({ type: 'background_task', taskId: 'c1', kind: 'cron', status: 'running', label: '看一下 PR' });
  w.lines.since = 5; await say(a);
  await w.eventually(() => assert.equal(asked(a), 1));
  await s().command(owner, { session: row(a), input: { type: 'cancel_handover' }, images: [], verify() {}, admitWrite() {} } as never);
  await sleep(4500); assert.equal(asked(a), 1);
  await s().agents.change(owner, { action: 'draft', id: agent } as never);
  await s().agents.change(owner, { action: 'draft-change', id: agent, change: { prompt: '新提示词' } } as never);
  await s().agents.change(owner, { action: 'draft-save', id: agent } as never);
  await set({ picks: { models: [{ harness: 'pi' }] } });
  await say(a); await w.eventually(() => assert.equal(asked(a), 2));
  assert.deepEqual(listed(), [a]);
  w.latest(a).say('做到一半'); w.latest(a).settle();
  await w.eventually(() => assert.ok(row(a).handedTo));
  const b = row(a).handedTo!;
  assert.deepEqual(listed(), [b]); assert.equal(w.latest(b).agentPrompt, '新提示词'); assert.equal(row(b).harness, 'pi');
  assert.equal(readHandover(texts(b)[0]!)!.note, '做到一半');
  assert.deepEqual({ title: row(b).title, access: row(b).access, public: row(b).public }, kept);
  w.latest(b).settle();
  await archived(a, false);
  assert.deepEqual([listed(), row(a).archived, row(b).archived], [[b], undefined, undefined]);
  await archived(b, true); assert.deepEqual(listed(), []);
  const c = (await start()).sessionId; assert.deepEqual(listed(), [c]);
  await archived(b, false); assert.deepEqual(listed(), [c]);
});

test('a session of the line that is deleted takes nothing from the rest', T, async t => {
  const { w, s, set, start, passOver, listed, archived } = await world(t); await set({ onDuty: true });
  const erase = (id: string) => s().erase(owner, { id, removeWorktrees: false });
  const { sessionId: a } = await start(), b = await passOver(a); w.latest(b).settle();
  const c = await passOver(b); w.latest(c).settle();
  await erase(a); assert.deepEqual(listed(), [c]); assert.equal((await start()).sessionId, c);
  await w.restart({ stop: true }); assert.deepEqual(listed(), [c]);
  await archived(c, true); await erase(c); assert.deepEqual(listed(), []);
  await archived(b, false); assert.deepEqual(listed(), [b]);
});

test('with both lines at 0 it stays', T, async t => {
  const { w, set, start, say, asked } = await world(t); await set({ onDuty: true }); await set({ handover: { messages: 0, megabytes: 0 } });
  const { sessionId: id } = await start(); for (let i = 0; i < 4; i++) await say(id);
  await sleep(3500); assert.equal(asked(id), 0);
});

test('a handover that came to nothing says why and waits for the next round that ends well', T, async t => {
  for (const [end, why] of [
    [(w: any, id: string) => w.latest(id).settle(), '什么都没写'],
    [(w: any, id: string) => { w.broken.add('claude'); w.latest(id).say('说明'); w.latest(id).settle(); }, '会话进程没起来'],
    [(w: any, id: string) => { w.latest(id).raw({ type: 'prompt_error', errorMessage: 'hit your limit', resetsAt: Date.now() + 3_600_000 }); w.latest(id).settle(); }, 'hit your limit'],
  ] as const) await t.test(why, T, async t => {
    const { w, s, set, start, say, asked, shown } = await world(t); await set({ onDuty: true });
    const { sessionId: id } = await start(); for (let i = 0; i < 3; i++) await say(id);
    await w.eventually(() => assert.equal(asked(id), 1));
    end(w, id);
    await w.eventually(() => assert.equal((shown(id) as { failed?: string }).failed, why));
    assert.equal(s().quotaUntil(id), undefined);
    await sleep(7000); assert.equal(asked(id), 1); assert.deepEqual((shown(id) as { failed?: string }).failed, why);
    w.broken.clear(); await say(id);
    await w.eventually(() => assert.ok(asked(id) === 2 || s().store.sessions.get(id)!.handedTo));
  });
});

test('a letter wakes the one on duty, and one to the old address reaches the one that took over, once', T, async t => {
  const { w, s, set, start, passOver, texts } = await world(t); await set({ onDuty: true });
  const { sessionId: a } = await start(), from = await w.session('claude', '别的');
  assert.equal(s().hosts.get(a), undefined);
  await w.ask(from, a, '请审一'); await w.eventually(() => assert.match(texts(a).at(-1)!, /请审一/)); w.latest(a).say('好'); w.latest(a).settle();
  const b = await passOver(a); w.latest(b).settle();
  await w.ask(from, a, '请审二'); await w.eventually(() => assert.match(texts(b).at(-1)!, /请审二/));
  assert.equal([...texts(a), ...texts(b)].filter(x => x.includes('请审二')).length, 1);
});

test('out of its allowance it stops and says why, and the next letter wakes it', T, async t => {
  const { w, s, set, start, texts } = await world(t); await set({ onDuty: true });
  const { sessionId: id } = await start(), from = await w.session('claude', '别的');
  for (const resetsAt of [undefined, Date.now() + 3_600_000]) {
    await w.ask(from, id, '请审一'); await w.eventually(() => assert.match(texts(id).at(-1)!, /请审一/));
    const before = texts(id).length;
    const why = resetsAt ? 'hit your limit, resets in 1 hour' : 'hit your limit';
    w.latest(id).raw({ type: 'message_end', message: { role: 'custom', customType: 'polyforge.turn-error-notification', content: [{ type: 'text', text: why }], display: true } });
    w.latest(id).raw({ type: 'prompt_error', errorMessage: why, recorded: true, ...(resetsAt && { resetsAt }) }); w.latest(id).settle();
    await sleep(200); assert.equal(s().quotaUntil(id), undefined); assert.equal(s().busy(id), false);
    assert.ok(JSON.stringify(s().store.history(id, 1).messages).includes(`"${why}"`), 'its page says why');
    assert.ok(w.notices(from).at(-1)!.includes(`对方没有回：出错停下了：${why}\n`), 'and the one who wrote is told');
    await w.ask(from, id, '请审二'); await w.eventually(() => assert.match(texts(id).at(-1)!, /请审二/));
    assert.equal(texts(id).length, before + 1);
    w.latest(id).say('好'); w.latest(id).settle();
  }
});

test('too long and out of its allowance, no note is asked of it, though its harness ends the round twice', T, async t => {
  const { w, s, set, start, say, asked } = await world(t); await set({ picks: { models: [{ harness: 'pi' }] } }); await set({ onDuty: true });
  const { sessionId: id } = await start(); for (let n = 0; n < 3; n++) await say(id);
  await s().deliver(owner, { id, text: '看' });
  w.latest(id).raw({ type: 'prompt_error', errorMessage: 'hit your limit' }); w.latest(id).settle(); w.latest(id).raw({ type: 'prompt_done' });
  await sleep(3500); assert.equal(asked(id), 0);
  await say(id); await w.eventually(() => assert.equal(asked(id), 1));
});

test('switched on for one already too long and at rest, it is handed over', T, async t => {
  for (const by of ['a click', 'a draft']) {
    const { w, s, agent, set, start, say, asked, shown } = await world(t); w.lines.auto = false;
    const { sessionId: id } = await start(); for (let n = 0; n < 3; n++) await say(id);
    await sleep(3500); assert.equal(asked(id), 0);
    if (by === 'a click') await set({ onDuty: true });
    else for (const step of [{ action: 'draft' }, { action: 'draft-change', change: { onDuty: true } }, { action: 'draft-save' }]) await s().agents.change(owner, { ...step, id: agent } as never);
    assert.equal((shown(id) as { step?: string }).step, 'waiting');
    await w.eventually(() => assert.equal(asked(id), 1, by));
  }
});

test('a handover goes on with the first model that may do what the old one may, and says on which', T, async t => {
  const { w, s, row, set, start, say, passOver } = await world(t); await set({ onDuty: true });
  const { sessionId: a } = await start(); s().store.update(row(a), { access: { ...presets.look, network: 'off' } });
  await set({ picks: { models: [{ harness: 'antigravity' }, { harness: 'pi', model: { provider: 'z', id: 'glm' } }] } });
  const b = await passOver(a); assert.equal(row(b).harness, 'pi', 'Antigravity cannot be kept off the network');
  w.latest(b).settle(); await set({ picks: { models: [{ harness: 'codex' }] } });
  const reply = await s().command(owner, { session: row(b), input: { type: 'handover', text: '接着做' }, images: [], verify() {}, admitWrite() {} } as never) as { sessionId: string; harness: string };
  assert.deepEqual([reply.harness, row(reply.sessionId).harness], ['codex', 'codex']);
  w.latest(reply.sessionId).settle(); await set({ picks: {} }); w.absent.add('pi').add('claude');
  const c = await passOver(reply.sessionId); assert.equal(row(c).harness, 'codex', 'also for an agent without a model');
});

const big = { harness: 'claude', model: { id: 'big' } }, small = { harness: 'claude', model: { id: 'small' } }, pi = { harness: 'pi', model: { provider: 'z', id: 'glm' } }, limit = '402: usage limit';

/** On duty with these models, at work on a letter. */
async function atWork(t: TestContext, ...models: object[]) {
  const all = await world(t), { w, s, set, start, texts } = all; await set({ picks: { models } }); await set({ onDuty: true });
  const { sessionId: a } = await start(), from = await w.session('claude', '别的');
  await w.ask(from, a, '请审一'); await w.eventually(() => assert.match(texts(a).at(-1)!, /请审一/));
  return { ...all, a, from, out: (id: string) => s().rows(owner).sessions.find(x => x.id === id)!.modelOut, on: (id: string) => [w.latest(id).harness, w.latest(id).requested?.model?.id],
    fail(id: string, error = limit) { const live = w.latest(id); live.raw({ type: 'prompt_error', errorMessage: error }); live.settle(); live.raw({ type: 'prompt_done' }); } };
}

test('on duty it changes its model by itself', T, async t => {
  const { w, s, row, agent, a, from, passOver, texts, listed, out, on, fail } = await atWork(t, big, small, pi);
  await w.ask(from, a, '请审二');
  fail(a);
  assert.deepEqual([s().busy(a), out(a)], [true, undefined], 'nobody is asked');
  await w.eventually(() => assert.match(texts(a).at(-1)!, /^换了模型[\s\S]*没做完的来信：\n\n[\s\S]*请审一/));
  assert.deepEqual([listed(), on(a)], [[a], ['claude', 'small']]);
  await s().agents.change(owner, { action: 'draft', id: agent } as never);
  await s().agents.change(owner, { action: 'draft-change', id: agent, change: { prompt: '新提示词' } } as never);
  await s().agents.change(owner, { action: 'draft-save', id: agent } as never);
  fail(a, '503: overloaded');
  await w.eventually(() => assert.ok(row(a).handedTo));
  const b = row(a).handedTo!;
  assert.deepEqual([listed(), on(b), w.latest(b).agentPrompt], [[b], ['pi', 'glm'], '新提示词']);
  assert.match(texts(b)[0]!, /503: overloaded[\s\S]*请审一/);
  w.latest(b).say('好'); w.latest(b).settle();
  await w.eventually(() => assert.match(texts(b).at(-1)!, /请审二/));
  assert.equal([...texts(a), ...texts(b)].filter(x => x.includes('请审二')).length, 1);
  w.latest(b).say('好'); w.latest(b).settle();

  const c = await passOver(b); assert.deepEqual([listed(), on(c)], [[c], ['claude', 'big']], 'a handover begins with the first again');
  w.broken.add('small').add('pi');
  w.latest(c).settle(); await w.ask(from, c, '请审三'); await w.eventually(() => assert.match(texts(c).at(-1)!, /请审三/));
  fail(c);
  await w.eventually(() => assert.equal(out(c)?.tried.length, 3));
  assert.deepEqual([out(c)!.next, out(c)!.tried[0]!.why, listed(), s().busy(c)], [undefined, limit, [c], false], 'none is left: it stops and says why');
  w.broken.clear();
  await w.ask(from, c, '请审四'); await w.eventually(() => assert.match(texts(c).at(-1)!, /请审四/));
});

test('a backup that does not start is passed over; what a session it started still does comes first', T, async t => {
  const { w, s, row, a, texts, listed, out, on, fail } = await atWork(t, big, small, pi);
  const child = await w.start(a, '--harness', 'codex', '--text', '查'); await w.eventually(() => assert.equal(texts(child).length, 1));
  w.broken.add('small');
  fail(a);
  await w.eventually(() => assert.equal(out(a)?.tried.length, 2)); await sleep(100);
  assert.deepEqual([out(a)!.next, s().busy(a), listed()], [pi, false, [a]], 'it waits: the answer would find no one');
  w.latest(child).say('查好了'); w.latest(child).settle();
  await w.eventually(() => assert.ok(row(a).handedTo));
  const b = row(a).handedTo!;
  assert.deepEqual([listed(), on(b)], [[b], ['pi', 'glm']]);
  assert.match(texts(b)[0]!, /没做完的来信：[\s\S]*查好了/);

  const two = await atWork(t, big, pi, { harness: 'codex' });
  two.w.broken.add('pi');
  two.fail(two.a);
  await two.w.eventually(() => assert.ok(two.row(two.a).handedTo));
  assert.equal(two.on(two.row(two.a).handedTo!)[0], 'codex', 'one of another harness is passed over too');
});

test('stopped while it changes its model, the one that took over stops', T, async t => {
  const { w, s, row, a, listed, out, fail } = await atWork(t, big, pi);
  fail(a);
  await s().command(owner, { session: row(a), input: { type: 'abort' }, images: [], verify() {}, admitWrite() {} } as never);
  const b = row(a).handedTo!; await sleep(200);
  assert.deepEqual([listed(), s().busy(b), out(b), w.live.filter(x => x.id === b).length], [[b], false, undefined, 1]);
});
