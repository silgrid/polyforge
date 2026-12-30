// carries: packages/session/src/store.ts packages/session/src/fork.ts packages/contract/src/wire/client/wire.ts apps/station/src/faces/sessions.ts
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { message } from '@polyforge/contract';
import type { Harness } from '@polyforge/session/host';
import { owner } from '../../src/services.ts';
import { switchWorld } from './switch-world.ts';

const T = { timeout: 30_000 };
const said = (role: string, text: string) => ({ role, content: [{ type: 'text', text }] });
const wordsOf = (row: any) => row.content?.[0]?.text as string;

async function world(t: TestContext) {
  const w = await switchWorld(t), { store, row, heard } = w, ask = async (...given: Parameters<typeof w.page>) => (await w.page(...given)).value as any;
  const rounds = (id: string, name: string, count: number) => {
    for (let at = 1; at <= count; at++) {
      store().append(id, said('user', `${name} 问 ${at}`), `${name}-u${at}`, `${name}-r${at}`);
      store().append(id, said('assistant', `${name} 答 ${at}`), `${name}-a${at}`);
    }
  };
  const follow = (old: string, harness: Harness, name: string, count: number) => {
    const next = store().create(harness, w.root, { taking: old, carried: { records: [], files: [], said: [{ own: false, text: `${name} 带的历史` }] } });
    rounds(next.id, name, count);
    store().update(next, { taking: undefined, continues: old, switchedBy: `switch-${name}` });
    store().takeOver(next);
    return next.id;
  };
  const first = await w.session('claude');
  rounds(first, 'one', 7);
  const second = follow(first, 'codex', 'two', 5), third = follow(second, 'claude', 'three', 6);
  return { w, store, row, heard, rounds, follow, first, second, third, ask };
}

const rowsOf = (name: string, count: number) => Array.from({ length: count }, (_, at) => [`${name}-u${at + 1}`, `${name}-a${at + 1}`]).flat();

test('from the latest page back to the first, every row comes once and in order, with a line where a harness began', T, async t => {
  const { store, row, first, second, third } = await world(t);
  const whole = [...rowsOf('one', 7), `from-${second}`, ...rowsOf('two', 5), `from-${third}`, ...rowsOf('three', 6)];
  for (let tail = 1; tail <= 50; tail++) {
    const seen: string[] = [], lines: string[] = [];
    for (let before: string | undefined, more = true; more;) {
      const page = store().history(third, tail, before);
      assert.ok(page.entryIds.length && !page.oldestEntryId!.startsWith('from-'), `a page of ${tail} before ${before}`);
      seen.unshift(...page.entryIds);
      lines.unshift(...page.messages.flatMap(row => 'source' in row ? [wordsOf(row)] : []));
      [before, more] = [page.oldestEntryId, page.hasMore];
    }
    assert.deepEqual(seen, whole, `pages of ${tail}`);
    assert.deepEqual(lines, ['从这里起用 Codex', '从这里起用 Claude Code']);
  }
  const { messages, entryIds } = store().history(third, 100);
  assert.deepEqual(messages.flatMap(row => 'source' in row ? [row.timestamp] : []), [second, third].map(id => row(id).createdAt));
  assert.deepEqual(messages.flatMap((row, at) => 'source' in row ? [] : [[entryIds[at]!.split('-')[0], message(row)!.harness]]).filter((pair, at, all) => String(pair) !== String(all[at - 1])),
    [['one', 'claude'], ['two', 'codex'], ['three', undefined]]);
  assert.deepEqual(store().turns(third).map(({ entryId }) => entryId), whole.filter(id => /-u\d/.test(id)));
  const { entryIds: jumped, hasMore } = store().history(third, 1, 'three-u2', 'one-u3');
  assert.deepEqual([jumped, hasMore], [whole.slice(whole.indexOf('one-u3'), whole.indexOf('three-u2')), true]);
  assert.throws(() => store().history(third, 5, 'absent'), /History cursor was not found/);
  assert.throws(() => store().history(third, 5, 'three-u2', 'absent'), /History cursor was not found/);
  assert.deepEqual(store().history(first, 100).entryIds, rowsOf('one', 7));
  store().appendTool(first, { type: 'tool', toolKey: 'k1', toolName: 'Bash' });
  store().appendTool(first, { type: 'tool', toolKey: 'k1', toolName: 'Bash', ended: true, isError: false });
  store().appendTool(third, { type: 'tool', toolKey: 'k2', toolName: 'Bash' });
  assert.deepEqual(store().history(third, 100).messages.flatMap(row => 'toolKey' in row ? [[row.toolKey, 'harness' in row ? row.harness : undefined]] : []),
    [['k1', 'claude'], ['k1', 'claude'], ['k2', undefined]]);
});

test('an image and a sub-agent of an earlier stretch are still found', T, async t => {
  const { w, store, first, third, ask } = await world(t);
  const bytes = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'), image = store().saveImage(first, { mimeType: 'image/png', data: bytes.toString('base64') });
  assert.ok('sha256' in image);
  assert.deepEqual(readFileSync(store().imagePath(third, `${image.sha256}.png`)!), bytes);
  store().appendTool(first, { type: 'tool', toolKey: 'k1', toolName: 'Agent', agent: { status: 'completed', toolCount: 0, tools: [], agentId: 'a1' }, ended: true });
  const project = join(w.root, '.claude', 'projects', 'p');
  mkdirSync(join(project, first, 'subagents'), { recursive: true });
  writeFileSync(join(project, `${first}.jsonl`), '');
  writeFileSync(join(project, first, 'subagents', 'agent-a1.jsonl'), `${JSON.stringify({ type: 'assistant', message: said('assistant', '查完了') })}\n`);
  assert.match(JSON.stringify(await ask('GET', '/api/sessions/{id}/background/{task}/transcript', { id: third, task: 'a1' })), /查完了/);
});

test('a sub-agent of the stretch on Antigravity is read from the one that took over', T, async t => {
  const { w, store, ask, rounds, follow } = await world(t), agy = await w.session('antigravity'), task = 'aaaaaaaa-0000-4000-8000-000000000000';
  rounds(agy, 'agy', 1);
  store().appendTool(agy, { type: 'tool', toolKey: 'k1', toolName: 'Agent', agent: { status: 'completed', toolCount: 0, tools: [], agentId: task }, ended: true });
  const logs = join(w.root, '.gemini', 'antigravity-cli', 'brain', task, '.system_generated', 'logs');
  mkdirSync(logs, { recursive: true });
  writeFileSync(join(logs, 'transcript.jsonl'), `${JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-30T14:19:10Z', content: '查完了' })}\n`);
  const next = follow(agy, 'claude', 'claude', 1);
  assert.match(JSON.stringify(await ask('GET', '/api/sessions/{id}/background/{task}/transcript', { id: next, task })), /查完了/);
});

test('whatever is changed by an earlier address is changed in the stretch at hand; what is read by it ends with it', T, async t => {
  const { w, store, row, heard, first, second, third, ask } = await world(t);
  const change = (body: object) => ask('PATCH', '/api/sessions/{id}', { id: first, body });
  assert.equal((await change({ name: '新名字' })).sessionId, third);
  await change({ public: true });
  await change({ pinned: true });
  assert.deepEqual([row(third).title, row(third).public, Boolean(row(third).pinnedAt), row(first).title], ['新名字', true, true, '修登录超时']);
  await change({ archived: true });
  assert.equal(row(third).archived, true);
  await change({ archived: false });
  assert.equal(row(third).archived, undefined);
  assert.deepEqual([row(first), row(second)].map(({ archived, handedTo }) => [archived, handedTo]), [[true, second], [true, third]]);
  await ask('POST', '/api/agent/{id}', { id: first, body: { type: 'prompt', message: '接着做' } });
  await heard(third, /^接着做$/);
  w.latest(third).settle();
  await w.ask(await w.session('pi', '同事'), first, '看一眼登录页');
  await heard(third, /看一眼登录页/);
  const read = await ask('GET', '/api/sessions/{id}', { id: second });
  assert.equal(read.sessionId, second);
  assert.deepEqual(read.context.entryIds, [...rowsOf('one', 7), `from-${second}`, ...rowsOf('two', 5)]);
});

test('a restart removes a stretch that never took over and finishes one that had', T, async t => {
  const { w, store, row, third } = await world(t);
  const helper = await w.session('pi', '做完的');
  store().update(row(helper), { startedBy: third });
  const lost = store().create('codex', w.root, { taking: third });
  store().append(lost.id, said('user', '接着做'));
  const next = store().create('codex', w.root, { taking: third });
  store().update(next, { taking: undefined, continues: third, switchedBy: 'r1' });
  assert.equal(store().latestStretch(third), third);
  await w.restart();
  assert.equal(row(lost.id), undefined);
  assert.deepEqual([row(third).archived, row(third).handedTo, row(helper).startedBy], [true, next.id, next.id]);
  assert.equal(store().latestStretch(third), next.id);
});

test('a started session left with an early stretch goes to the last one, in whatever order a restart reads them', T, async t => {
  const { w, store, row } = await world(t), id = (first: string, at: number) => `${first.repeat(8)}-0000-4000-8000-00000000000${at}`;
  const helpers = [];
  for (const [at, order] of ['abc', 'acb', 'bac', 'bca', 'cab', 'cba'].entries()) {
    const line = [...order].map(first => id(first, at)), helper = await w.session('pi', order);
    line.forEach((id, at) => {
      mkdirSync(join(w.root, 'state', 'sessions', id));
      writeFileSync(join(w.root, 'state', 'sessions', id, 'meta.json'), JSON.stringify({ id, harness: 'claude', cwd: w.root, createdAt: at, inFlight: false, ...(at && { continues: line[at - 1] }) }));
    });
    store().update(row(helper), { startedBy: line[0] });
    helpers.push({ helper, last: line[2] });
  }
  await w.restart();
  assert.deepEqual(helpers.map(({ helper }) => row(helper).startedBy), helpers.map(({ last }) => last));
});

test('a session begun from a message after the line knows what was carried and stands by itself', T, async t => {
  const { w, store, row, heard, first, second, third, rounds, follow } = await world(t);
  const pi = follow(third, 'pi', 'pi', 2), timestamp = '2026-12-29T00:00:00.000Z';
  const native = rowsOf('pi', 2).map((id, at, all) => ({ type: 'message', id, parentId: all[at - 1] ?? null, timestamp,
    message: said(at % 2 ? 'assistant' : 'user', `pi ${at % 2 ? '答' : '问'} ${Math.floor(at / 2) + 1}`) }));
  writeFileSync(join(store().runtimeDir(pi), 'pi.jsonl'), [{ type: 'session', version: 3, id: pi, timestamp, cwd: w.root }, ...native].map(line => `${JSON.stringify(line)}\n`).join(''));
  const { sessionId: child } = await w.services.sessions.command(owner, { session: row(pi), input: { type: 'fork', entryId: 'pi-u2' }, images: [], verify() {}, admitWrite() {} }) as { sessionId: string };
  assert.deepEqual([row(child).carried?.said[0]!.text, row(child).continues, row(child).switchedBy], ['pi 带的历史', undefined, undefined]);
  assert.deepEqual(store().history(child, 50).messages.map(wordsOf), ['pi 问 1', 'pi 答 1']);
  await w.restart();
  assert.equal(store().latestStretch(first), pi);
  await w.ask(await w.session('codex', '同事'), first, '还在吗');
  await heard(pi, /还在吗/);
  assert.equal(w.latest(child), undefined);
  w.latest(pi).settle();

  store().remove(child);
  assert.equal(store().history(pi, 50).entryIds[0], 'one-u1');
  const { sessionId: other } = await w.services.sessions.command(owner, { session: row(pi), input: { type: 'fork', entryId: 'pi-u2' }, images: [], verify() {}, admitWrite() {} }) as { sessionId: string };
  for (const id of [pi, third, second, first]) store().remove(id);
  rounds(other, 'more', 1);
  assert.equal(row(other).carried!.said[0]!.text, 'pi 带的历史');
  assert.deepEqual(store().history(other, 50).messages.map(wordsOf), ['pi 问 1', 'pi 答 1', 'more 问 1', 'more 答 1']);
});
