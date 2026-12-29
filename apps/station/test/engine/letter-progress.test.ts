// carries: packages/messaging/src/progress.ts apps/station/src/services.ts packages/messaging/src/local-mail.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { owner } from '../../src/services.ts';
import { letterWorld } from './letter-world.ts';

const timeout = 30_000;

for (const harness of ['claude', 'codex', 'pi', 'antigravity'] as const) {
  test(`${harness}: a letter is followed from its turn on; what the user adds and a compaction leave it the same turn`, { timeout }, async t => {
    const w = await letterWorld(t), a = await w.session(), b = await w.session(harness, '网关'), letter = await w.write(a, b, '看一下登录'), session = w.latest(b);
    const { state, progress } = await w.standing(a, letter);
    assert.deepEqual([state, progress.state, progress.tools, progress.said, progress.command], ['delivered', 'working', 0, undefined, undefined]);
    session.say('我先看登录的代码。');
    w.runs(session, 'c1');
    const running = (await w.standing(a, letter)).progress;
    assert.deepEqual([running.said, running.tools, running.since], ['我先看登录的代码。', 1, progress.since]);
    assert.ok(Date.parse(running.command) >= Date.parse(progress.since));
    w.ran(session, 'c1');
    session.raw({ type: 'message_end', message: { role: 'user', content: [{ type: 'text', text: '也看注册' }] } });
    session.raw({ type: 'compaction_end', reason: 'threshold', aborted: false });
    session.raw({ type: 'tool_execution_start', toolCallId: 'r1', toolName: 'Read', args: {} });
    const { command, ...later } = (await w.standing(a, letter)).progress;
    assert.deepEqual([later, command], [{ state: 'working', since: progress.since, said: '我先看登录的代码。', tools: 2 }, undefined]);
  });
}

test('a second letter waits its turn', { timeout }, async t => {
  const w = await letterWorld(t), a = await w.session(), b = await w.session('claude', '网关'), first = await w.write(a, b, '一'), c = await w.session('claude', '第三个');
  await w.ask(c, b, '二');
  const { message: second } = w.services.mailbox.pending([`session:${b}`])[0]!;
  assert.deepEqual((await w.standing(c, second.id)).progress, { state: 'queued', since: second.at });
  assert.equal((await w.standing(b, first)).progress, undefined, 'the reader is told nothing');
  w.latest(b).settle();
  await w.eventually(async () => assert.equal((await w.standing(c, second.id)).progress.state, 'working'));
});

test('the last words are cut short and hide a secret', { timeout }, async t => {
  const w = await letterWorld(t), a = await w.session(), b = await w.session('claude', '网关'), letter = await w.write(a, b, '一'), session = w.latest(b);
  const said = async () => (await w.standing(a, letter)).progress.said;
  session.raw({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'thinking', thinking: '想一想' }, { type: 'text', text: `先说一段。\n\n${'很'.repeat(300)}` }] } });
  assert.equal(await said(), `${'很'.repeat(200)}…`);
  const secret = `ghp_${'a1B2'.repeat(9)}`;
  session.say(`前面的话。\n\n用的是 ${secret}\n  这个。`);
  const last = await said();
  assert.ok(!last.includes(secret) && !last.includes('前面的话'), last);
  assert.match(last, /^用的是 \[masked \w+\] 这个。$/u);
  session.raw({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'thinking', thinking: '只是想' }] } });
  assert.equal(await said(), last);
});

test('another turn leaves the last words alone', { timeout }, async t => {
  const w = await letterWorld(t), a = await w.session(), b = await w.session('claude', '网关'), letter = await w.write(a, b, '一'), session = w.latest(b);
  session.background('running');
  session.say('测试在后台跑。');
  session.settle();
  assert.equal((await w.standing(a, letter)).progress.said, '测试在后台跑。');
  await w.services.sessions.deliver(owner, { id: b, text: '我的私事' });
  session.say('私事的回答。');
  w.runs(session, 'c9');
  const { answer, progress } = await w.standing(a, letter);
  assert.equal(answer, 'stopped');
  assert.deepEqual([progress.state, Object.keys(progress)], ['busy', ['state', 'since']]);
  assert.ok(w.notices(a).every(text => !text.includes('私事')) && w.notices(a)[0]!.includes('测试在后台跑。'));
});

test('a turn the harness opens itself still counts', { timeout }, async t => {
  const w = await letterWorld(t), a = await w.session(), b = await w.session('claude', '网关'), letter = await w.write(a, b, '一'), session = w.latest(b);
  session.background('running');
  session.settle();
  session.background('completed');
  session.turn();
  session.say('后台的测试过了。');
  w.runs(session, 'c1');
  const { progress } = await w.standing(a, letter);
  assert.deepEqual([progress.state, progress.said, progress.tools], ['working', '后台的测试过了。', 1]);
});

test('what is said after the user put a word in stays here', { timeout }, async t => {
  const w = await letterWorld(t), a = await w.session(), b = await w.session('claude', '网关'), letter = await w.write(a, b, '一'), session = w.latest(b);
  session.background('running');
  session.say('在看。');
  await w.services.sessions.deliver(owner, { id: b, text: '顺便说下我的工资', mode: 'steer' });
  session.raw({ type: 'message_end', message: { role: 'user', content: [{ type: 'text', text: '顺便说下我的工资' }] } });
  session.say('你的工资是三万。');
  w.runs(session, 'c1');
  const { state, said, tools } = (await w.standing(a, letter)).progress;
  assert.deepEqual([state, said, tools], ['working', '在看。', 1]);
  session.settle();
  session.background('completed');
  session.turn();
  session.say('工资单也发你了。');
  assert.equal((await w.standing(a, letter)).progress.said, '在看。');
  session.settle();
  await w.eventually(() => assert.equal(w.notices(a).length, 1));
  assert.match(w.notices(a)[0]!, /它最后说：「在看。」/);
});

test('work that ran before the letter came is not told as its own', { timeout }, async t => {
  const w = await letterWorld(t), a = await w.session(), b = await w.session('claude', '网关');
  await w.services.sessions.deliver(owner, { id: b, text: '后台跑我的私事' });
  await w.eventually(() => assert.equal(w.latest(b).prompts.length, 1));
  const session = w.latest(b);
  session.background('running');
  session.settle();
  const letter = await w.write(a, b, '一');
  session.say('看过了。');
  session.raw({ type: 'background_task', taskId: 'b2', kind: 'bash', status: 'running', label: 'npm test' });
  session.settle();
  session.background('completed');
  session.turn();
  session.say('你的私事：余额 3 元。');
  assert.equal((await w.standing(a, letter)).answer, 'stopped');
  assert.match(w.notices(a)[0]!, /它转去做别的事了，没有写回信。\n它最后说：「看过了。」/);
});

test('a background command counts as one that runs', { timeout }, async t => {
  const w = await letterWorld(t), a = await w.session(), b = await w.session('claude', '网关'), letter = await w.write(a, b, '一'), session = w.latest(b);
  const startedAt = Date.now() - 6 * 60_000;
  session.raw({ type: 'background_task', taskId: 'b1', kind: 'bash', status: 'running', label: 'npm test', startedAt });
  session.settle();
  const { progress } = await w.standing(a, letter);
  assert.deepEqual([progress.state, progress.command], ['working', new Date(startedAt).toISOString()]);
  session.raw({ type: 'background_task', taskId: 'b1', kind: 'bash', status: 'completed', label: 'npm test' });
  assert.equal((await w.standing(a, letter)).progress.command, undefined);
});

test('waiting for the owner is said', { timeout }, async t => {
  const w = await letterWorld(t), a = await w.session(), b = await w.session('claude', '网关'), letter = await w.write(a, b, '一'), session = w.latest(b);
  const { since } = (await w.standing(a, letter)).progress;
  await new Promise(resolve => setTimeout(resolve, 5));
  session.raw({ type: 'extension_ui_request', id: 'q', method: 'confirm', title: '要运行吗', message: 'npm publish' });
  const { progress } = await w.standing(a, letter);
  assert.equal(progress.state, 'awaiting');
  assert.ok(progress.since > since, 'since it asked');
  session.raw({ type: 'extension_ui_closed', id: 'q' });
  assert.deepEqual([(await w.standing(a, letter)).progress.state, (await w.standing(a, letter)).progress.since], ['working', since]);
  assert.deepEqual(w.notices(a), []);
});

test('a started task is not followed', { timeout }, async t => {
  const w = await letterWorld(t), a = await w.session(), id = await w.start(a, '--harness', 'claude', '--text', '看改动');
  const task = /^\[local message id=(\S+)/.exec(w.latest(id).prompts[0]!)![1]!;
  w.latest(id).say('在看。');
  assert.equal((await w.standing(a, task)).progress, undefined);
  await w.ask(a, id, '再看测试');
  const { message: next } = w.services.mailbox.pending([`session:${id}`])[0]!;
  assert.equal((await w.standing(a, next.id)).progress, undefined, 'nor while it waits');
});
