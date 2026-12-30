// carries: packages/session/src/service/handover.ts packages/session/src/service/pages.ts packages/session/src/store.ts packages/session/src/adapters/codex-threads.ts packages/contract/src/session-busy.ts
import assert from 'node:assert/strict';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { presets, type Harness } from '@polyforge/session/host';
import { owner } from '../../src/services.ts';
import { later } from '../../../../test/fixtures/teardown.ts';
import { switchWorld, type Answer } from './switch-world.ts';

const T = { timeout: 60_000 };

async function world(t: TestContext, options?: Parameters<typeof switchWorld>[1]) {
  const w = await switchWorld(t, options), old = await w.session();
  await w.round(old, '先看', '好');
  /** Until it is let go, the harness is looked for, or starts; `there` once it has come to that. */
  const held = (map: Map<Harness, Promise<void>>, harness: Harness) => {
    const wait = Promise.withResolvers<void>(), there = Promise.withResolvers<void>();
    map.set(harness, { then(...given: Parameters<Promise<void>['then']>) { there.resolve(); return wait.promise.then(...given); } } as Promise<void>);
    return Object.assign(() => { map.delete(harness); wait.resolve(); }, { there: there.promise });
  };
  const refused = ({ status, value }: Answer, why: RegExp, reason = 'not-switched') => {
    assert.deepEqual([status, value.accepted, value.reason], [409, false, reason], JSON.stringify(value));
    assert.match(String(value.error), why);
  };
  /** The old one is the only one, at rest, and takes the next words. */
  const stays = async (id = old) => {
    assert.deepEqual([w.listed().filter(row => row.id === id && !row.archived).length, w.listed().some(row => 'continued' in row || row.harness === 'codex')], [1, false]);
    assert.equal((await w.send(id, '还在吗')).status, 200);
    await w.heard(id, /^还在吗$/);
    w.latest(id).settle();
  };
  const task = (id: string, taskId: string, kind: 'bash' | 'cron', label: string, status: 'running' | 'completed' = 'running') =>
    w.latest(id).raw({ type: 'background_task', taskId, kind, status, label });
  return { w, old, held, refused, stays, task };
}

test('a letter that comes meanwhile goes to the new harness after the words, and a stop ends its round', T, async t => {
  const { w, old, held } = await world(t), friend = await w.session('pi', '同事'), go = held(w.slow, 'codex');
  const pending = w.switched(old, '接着做', 'codex');
  await w.eventually(() => assert.equal(w.live.at(-1)!.harness, 'codex'));
  assert.equal(w.listed().some(row => row.harness === 'codex'), false);
  assert.ok(w.services.sessions.rows(owner).runningSessionIds.includes(old));
  await w.ask(friend, old, '看一眼登录页');
  let aborted = 0;
  const stop = w.command(old, { type: 'abort' }).then(answer => { aborted = answer.status; });
  await new Promise(setImmediate);
  assert.equal(aborted, 0);
  go();
  const next = await pending;
  await stop;
  assert.equal(aborted, 200);
  await w.heard(next, /看一眼登录页/);
  assert.equal(w.latest(next).prompts[0], '接着做');
  assert.equal(w.latest(old).prompts.length, 1);
});

test('a harness that does not start leaves the session with the one it had', T, async t => {
  const { w, old, refused, stays } = await world(t);
  w.broken.add('codex');
  refused(await w.send(old, '接着做', 'codex', {}, 'r1'), /Codex 没接上/);
  assert.equal(w.store().sessions.size, 1);
  await stays();
  w.broken.delete('codex');
  const next = await w.switched(old, '接着做', 'codex', {}, 'r1');
  assert.deepEqual(w.latest(next).prompts, ['接着做']);
});

test('the host dies while the new harness starts: one session is left, and the same words change it once', T, async t => {
  const { w, old, held } = await world(t);
  const go = held(w.slow, 'codex'), dead = w.send(old, '接着做', 'codex', {}, 'r1');
  await w.eventually(() => assert.equal(w.store().sessions.size, 2));
  w.slow.clear();
  await w.restart();
  later(t, async () => { go(); await dead; });
  assert.deepEqual([...w.store().sessions.keys()], [old]);
  const next = await w.switched(old, '接着做', 'codex', {}, 'r1');
  assert.deepEqual([w.store().sessions.size, w.latest(next).prompts], [2, ['接着做']]);
});

test('the host dies right after the change: one session is left, and the same words are not sent again', T, async t => {
  const { w, old } = await world(t);
  w.store().takeOver = () => { throw new Error('killed'); };
  await w.send(old, '接着做', 'codex', {}, 'r1');
  const next = w.live.at(-1)!;
  await w.restart();
  assert.deepEqual(w.listed().filter(row => !('continued' in row)).map(({ id, archived }) => [id, archived]), [[next.id, false]]);
  assert.equal((await w.send(old, '接着做', 'codex', {}, 'r1')).value.sessionId, next.id);
  assert.deepEqual([w.store().sessions.size, next.prompts, w.live.at(-1)], [2, ['接着做'], next]);
});

test('what is at work is told apart: a started session first, then the tasks, which stop only when asked to', T, async t => {
  const { w, old, refused, stays, task } = await world(t), child = await w.start(old, '--harness', 'pi', '--text', '看改动');
  await w.heard(child, /看改动/);
  task(old, 'b1', 'bash', 'npm test');
  task(old, 'c1', 'cron', '每小时看一次');
  refused(await w.send(old, '接着做', 'codex', { stops: true }), /「看改动」还没做完.*换 Harness/);
  w.latest(child).say('看完了');
  w.latest(child).settle();
  await w.eventually(() => assert.equal(w.latest(old).prompts.length, 2));
  w.latest(old).settle();
  const answer = await w.send(old, '接着做', 'codex');
  refused(answer, /npm test、每小时看一次/, 'background-tasks');
  assert.deepEqual(answer.value.tasks, [{ kind: 'bash', label: 'npm test' }, { kind: 'cron', label: '每小时看一次' }]);
  assert.equal(w.services.sessions.hosts.get(old)!.backgroundTasks().length, 2);

  w.broken.add('codex');
  refused(await w.send(old, '接着做', 'codex', { stops: true }), /Codex 没接上.*已经停掉的任务不会自己回来：npm test、每小时看一次/);
  await stays();
  w.broken.delete('codex');
  task(old, 'c1', 'cron', '每小时看一次');
  const before = w.latest(old), next = await w.switched(old, '接着做', 'codex', { stops: true });
  assert.equal(before.prompts.at(-1), '还在吗');
  assert.equal(w.row(child).startedBy, next);
});

test('a harness that does not stop is not left', { timeout: 30_000 }, async t => {
  const { w, old, refused } = await world(t);
  w.stuck.add(old);
  refused(await w.send(old, '接着做', 'codex'), /10 秒内停止/);
  assert.deepEqual([w.store().sessions.size, w.row(old).archived], [1, undefined]);
});

test('what begins while the harness is looked for refuses the change', T, async t => {
  const { w, old, held, refused, stays, task } = await world(t);
  task(old, 'c1', 'cron', '每小时看一次');
  let go = held(w.checking, 'codex'), pending = w.send(old, '接着做', 'codex', { stops: true });
  await go.there;
  w.latest(old).turn();
  go();
  refused(await pending, /这一轮还在运行/);
  w.latest(old).settle();
  go = held(w.checking, 'codex'); pending = w.send(old, '接着做', 'codex', { stops: true });
  await go.there;
  task(old, 'b2', 'bash', '新开的');
  go();
  refused(await pending, /新开的/, 'background-tasks');
  assert.equal(w.latest(old).prompts.length, 1);
  await stays();
});

test('two devices at once change it once', T, async t => {
  const { w, old, held, refused } = await world(t), go = held(w.checking, 'codex');
  const both = [w.send(old, '一', 'codex', {}, 'r1'), w.send(old, '二', 'codex', {}, 'r2')];
  await go.there;
  go();
  const [first, second] = await Promise.all(both);
  assert.equal(first!.status, 200);
  refused(second!, /正在换/);
  assert.deepEqual([w.store().sessions.size, w.latest(first!.value.sessionId as string).prompts], [2, ['一']]);
});

test('a session that cannot change says why', T, async t => {
  const { w, old, refused } = await world(t), row = w.row(old);
  await w.send(old, '跑着');
  refused(await w.send(old, '接着做', 'codex'), /这一轮还在运行/);
  w.latest(old).settle();
  refused(await w.send(old, '改过的', 'codex', { editOf: w.store().turns(old)[0]!.entryId }), /正在编辑旧消息/);
  w.absent.add('codex');
  refused(await w.send(old, '接着做', 'codex'), /Codex 尚未就绪/);
  w.absent.clear();
  w.store().update(row, { access: { ...presets.look, network: 'off' } });
  refused(await w.send(old, '接着做', 'antigravity'), /不能联网/);
  const helper = await w.start(old, '--harness', 'pi', '--text', '看改动');
  refused(await w.send(helper, '接着做', 'codex'), /只有你自己开的会话/);
  w.latest(helper).settle();
  for (const own of [{ dispatch: 'step' as const }, { kind: 'workflow' as const, workflow: { id: 'wf' } }, { kind: 'butler' as const, butler: { cell: 'c', project: 'p', generation: 1, wi: 'w' } }]) {
    const other = await w.session('claude', '别的');
    Object.assign(w.row(other), own);
    refused(await w.send(other, '接着做', 'codex'), /只有你自己开的会话/);
  }
  await w.services.sessions.patch(owner, { id: old, archived: true });
  refused(await w.send(old, '接着做', 'codex'), /已归档/);
  assert.equal(w.live.some(({ harness }) => harness === 'codex'), false);
});

test('a delete takes every stretch and what each harness kept of it; one that fails midway can be done again', T, async t => {
  const bin = mkdtempSync(join(tmpdir(), 'pf-codex-')), codexBinary = join(bin, 'codex.mjs');
  t.after(() => rmSync(bin, { recursive: true, force: true }));
  copyFileSync(new URL('../../../../packages/session/src/adapters/fixtures/codex.mjs', import.meta.url), codexBinary);
  chmodSync(codexBinary, 0o755);
  const { w, old } = await world(t, { codexBinary }), home = join(w.root, '.codex'), project = join(w.root, '.claude', 'projects', 'p');
  const second = await w.switched(old, '二', 'codex');
  w.latest(second).settle();
  const third = await w.switched(old, '三', 'pi');
  w.latest(third).settle();
  mkdirSync(project, { recursive: true });
  mkdirSync(home, { recursive: true });
  writeFileSync(join(project, `${old}.jsonl`), '{}\n');
  writeFileSync(join(home, 'threads.json'), JSON.stringify({ t1: {} }));
  const thread = join(w.store().runtimeDir(second), 'codex-session.json'), erase = () => w.page('POST', '/api/sessions/{id}/delete', { id: old });
  writeFileSync(thread, 'broken');
  assert.equal((await erase()).status, 500);
  assert.deepEqual(w.listed().filter(row => !('continued' in row)).map(({ id, archived }) => [id, archived]), [[second, true]]);
  writeFileSync(thread, JSON.stringify({ version: 1, threadId: 't1' }));
  assert.equal((await erase()).status, 200);
  assert.deepEqual([w.store().sessions.size, existsSync(join(project, `${old}.jsonl`)), readFileSync(join(home, 'threads.json'), 'utf8')], [0, false, '{}']);
});
