// carries: packages/session/src/service/carry.ts
import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { letterText, type Agent } from '@polyforge/contract';
import { rulesOf, sessionRules } from '../src/adapters/session-rules.ts';
import { carriedText, carry } from '../src/service/carry.ts';
import { SessionStore, type Session, type ToolProjection } from '../src/store.ts';

const carried = (store: SessionStore, old: Session) => carriedText(carry(store, old, 'pi')!);
const bytes = (text: string) => Buffer.byteLength(text);

async function world(t: TestContext) {
  const state = await realpath(await mkdtemp(join(tmpdir(), 'pf-carry-')));
  t.after(() => rm(state, { recursive: true, force: true }));
  const store = new SessionStore(state);
  const say = ({ id }: Session, role: 'user' | 'assistant', text: string) => store.append(id, { role, content: [{ type: 'text', text }] });
  const tool = ({ id }: Session, toolName: string, args: object, more: object = {}) =>
    store.appendTool(id, { type: 'tool', toolKey: crypto.randomUUID(), toolName, args, ended: true, ...more } as ToolProjection);
  const follow = (old: Session, harness: Session['harness']) => {
    const next = store.create(harness, '/work', { taking: old.id });
    store.update(next, { taking: undefined, continues: old.id });
    store.takeOver(next);
    return next;
  };
  return { store, say, tool, follow, first: store.create('claude', '/work') };
}
const order = (text: string, ...words: string[]) => {
  for (const word of words) assert.ok(text.includes(word), word);
  assert.deepEqual([...words].sort((a, b) => text.indexOf(a) - text.indexOf(b)), words);
};

test('a short conversation goes along whole, with the files, the last command and the record of every stretch', async t => {
  const { store, say, tool, follow, first } = await world(t);
  say(first, 'user', '代号是蓝鲸'); say(first, 'assistant', '记住了');
  tool(first, 'Edit', { file_path: '/work/a.ts' }, { diff: { patch: '@@', added: 1 } });
  tool(first, 'Write', { file_path: '/work/new.ts' });
  tool(first, 'Write', { file_path: '/work/refused.ts' }, { isError: true });
  tool(first, 'Read', { file_path: '/work/read.ts' });
  tool(first, 'Bash', { command: 'npm run old' }, { output: '旧的结果' });
  const second = follow(first, 'codex');
  say(second, 'user', letterText({ id: 'm1', from: 'session:x', source: 'agent' }, '同事的信'));
  say(second, 'assistant', '回了信');
  tool(second, 'Bash', { command: 'npm test' }, { output: `42 个通过${'x'.repeat(6000)}` });
  const text = carried(store, second);
  for (const id of [first.id, second.id]) assert.ok(text.includes(store.historyFile(id)));
  order(text, '用户：\n代号是蓝鲸', '回答（Claude Code）：\n记住了', '来信：\n', '同事的信', '回答（Codex）：\n回了信');
  assert.match(text, /改过的文件，最近的在前：\n- \/work\/new\.ts\n- \/work\/a\.ts\n\n/);
  assert.match(text, /npm test\n42 个通过x+\n…（后面略）\n\n/);
  assert.doesNotMatch(text, /旧的结果|没有全带/);
});

test('of a long one the words of its user come first, then the answers from the latest back', async t => {
  const { store, say, first } = await world(t);
  for (let at = 1; at <= 40; at++) { say(first, 'user', `要求 ${at}。`); say(first, 'assistant', `回答 ${at}。${'长'.repeat(1_000)}`); }
  const text = carried(store, first), answers = Array.from({ length: 40 }, (_, at) => at + 1).filter(at => text.includes(`回答 ${at}。`));
  assert.ok(bytes(text) <= 64 * 1024 && bytes(text) > 58 * 1024, `${bytes(text)}`);
  assert.match(text, /没有全带/);
  for (let at = 1; at <= 40; at++) assert.ok(text.includes(`要求 ${at}。`));
  assert.deepEqual(answers, Array.from({ length: answers.length }, (_, at) => 41 - answers.length + at));
  order(text, '要求 1。', '要求 39。', '回答 39。', '要求 40。', '回答 40。');
});

test('when even the words of its user are too long, the first and the latest stay, and one long message is cut', async t => {
  const { store, say, first } = await world(t);
  say(first, 'user', `最早的要求${'甲'.repeat(20_000)}`);
  for (let at = 1; at <= 30; at++) say(first, 'user', `要求 ${at}。${'乙'.repeat(1_500)}`);
  const text = carried(store, first);
  assert.ok(bytes(text) <= 64 * 1024);
  for (const words of ['最早的要求', '…（后面略）', '要求 30。', '要求 29。']) assert.ok(text.includes(words), words);
  assert.ok(!text.includes('要求 1。'));
});

test('a long prompt and a list of agents take their room from it: by the rules of each harness the argument stays under 120 KB', async t => {
  const { store, say } = await world(t), most = 120 * 1024, given: Record<number, string[]> = {}, over: object[] = [];
  const agents = Array.from({ length: 40 }, (_, at) => ({ id: `agent-${at}`, name: `智能体 ${at}`, note: '说明'.repeat(60) })) as Agent[];
  const free = most - bytes(sessionRules(undefined, 'x', rulesOf('pi'), agents));
  for (const to of ['codex', 'antigravity', 'pi', 'claude'] as const) for (const room of [40_000, 1_000, 300, 10]) {
    const prompt = 'x'.repeat(free - room), old = store.create('claude', '/work', { agent: { id: 'a', name: '智能体', prompt } });
    for (let at = 1; at <= 60; at++) { say(old, 'user', `要求 ${at}。`); say(old, 'assistant', 'y'.repeat(997)); }
    const kept = carry(store, old, to, agents), text = kept && carriedText(kept), total = bytes(sessionRules(undefined, prompt, rulesOf(to), agents, text));
    if (total > most) over.push({ to, room, total });
    (given[room] ??= []).push(text ?? '');
  }
  assert.deepEqual(over, []);
  for (const text of given[40_000]!) assert.ok(text.includes('要求 1。') && text.includes('要求 60。') && bytes(text) > 38_000, `${bytes(text)}`);
  assert.deepEqual([...new Set(given[300])], ['这个会话中途换了 Harness，还是同一个会话，由你接着做。之前的对话没有带。']);
  assert.deepEqual([...new Set(given[10])], ['']);
});

test('the files, the command and the records have a share of their own, all counted: long ones do not push out what its user said', async t => {
  const { store, say, tool, first } = await world(t), deep = '长'.repeat(330);
  say(first, 'user', `唯一的要求${'甲'.repeat(10_000)}`);
  for (let at = 1; at <= 60; at++) tool(first, 'Write', { file_path: `/work/${deep}/${at}.ts` });
  tool(first, 'Bash', { command: 'git ls-files -z' }, { output: 'a.ts\0b.ts\0'.repeat(400) });
  say(first, 'assistant', '回答里的\0空字节');
  let at = first;
  for (let n = 0; n < 60; n++) { const next = store.create('codex', '/work', { taking: at.id }); store.update(next, { taking: undefined, continues: at.id }); store.takeOver(next); at = next; }
  const text = carried(store, at);
  assert.ok(bytes(text) <= 64 * 1024, `${bytes(text)}`);
  assert.ok(!text.includes('\0'));
  for (const words of ['唯一的要求', `甲\n\n`, `/${deep}/60.ts`, store.historyFile(at.id), 'a.ts␀b.ts']) assert.ok(text.includes(words), words.slice(0, 80));
});

test('while the whole of it fits, every record and every file is named', async t => {
  const { store, say, tool, follow, first } = await world(t);
  say(first, 'user', '唯一的要求');
  let at = first;
  for (let n = 1; n <= 70; n++) { tool(at, 'Write', { file_path: `/work/${'长'.repeat(20)}/${n}.ts` }); at = follow(at, n % 2 ? 'codex' : 'claude'); }
  const text = carried(store, at);
  for (const id of store.stretches(at.id)) assert.ok(text.includes(store.historyFile(id)));
  for (let n = 1; n <= 70; n++) assert.ok(text.includes(`/${n}.ts`));
  assert.doesNotMatch(text, /没有全带/);
});

test('what a session was begun with goes on to the next harness message by message', async t => {
  const { store, say, first } = await world(t);
  say(first, 'user', '更早的要求：代号是蓝鲸');
  for (let at = 1; at <= 30; at++) { say(first, 'user', `要求 ${at}。`); say(first, 'assistant', `回答 ${at}。${'长'.repeat(600)}`); }
  const forked = store.create('codex', '/work', { carried: carry(store, first, 'codex') });
  for (let at = 1; at <= 20; at++) { say(forked, 'user', `后来 ${at}。`); say(forked, 'assistant', `后答 ${at}。${'长'.repeat(600)}`); }
  const text = carried(store, forked);
  assert.ok(bytes(text) <= 64 * 1024);
  order(text, '更早的要求：代号是蓝鲸', '要求 1。', '要求 30。', '后来 1。', '后来 20。', '后答 20。');
  assert.ok(!text.includes('回答 1。'));
  assert.equal(text.split('这个会话中途换了 Harness').length, 2);
});
