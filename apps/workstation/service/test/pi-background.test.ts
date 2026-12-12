// carries: apps/workstation/service/pi-background.ts
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { historyNotice } from '../../../../packages/contract/src/wire/client/wire.ts';
import { piBackgroundOutput, piBackgroundTranscript, removePiBackground, stopPiBackground } from '../pi-background.ts';
import { projectNotice, SessionStore } from '../store.ts';

/** A station HOME holding the Pi extensions' data root for one session. */
async function home(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'pi-background-'));
  const old = process.env.HOME;
  process.env.HOME = dir;
  t.after(async () => {
    if (old === undefined) delete process.env.HOME;
    else process.env.HOME = old;
    await rm(dir, { recursive: true, force: true });
  });
  const sessionId = randomUUID();
  const root = join(dir, '.pi', 'agent', 'polyforge');
  const work = async (kind: 'bg-tasks' | 'subagents', id: string) => {
    const path = join(root, kind, sessionId, id);
    await mkdir(path, { recursive: true });
    return path;
  };
  return { dir, root, sessionId, work };
}

test('a command log is read as whole UTF-8 characters from its tail backwards, never outside the data root', async t => {
  const { dir, root, sessionId, work } = await home(t);
  const taskId = randomUUID();
  // 3-byte characters around the window edges.
  const log = `head\n${'界'.repeat(5000)}\ntail ✓\n`;
  await writeFile(join(await work('bg-tasks', taskId), 'log'), log);
  const total = Buffer.byteLength(log);
  const last = await piBackgroundOutput(sessionId, taskId);
  assert.deepEqual(Object.keys(last), ['text', 'startByte', 'endByte', 'totalBytes']);
  assert.equal(last.totalBytes, total);
  assert.equal(last.endByte, total);
  assert.ok(last.endByte - last.startByte <= 8192 && last.endByte - last.startByte > 8189);
  assert.ok(last.text.endsWith('\ntail ✓\n') && !last.text.includes('�'));
  // Paging back from the window's start ends where the next one began.
  const earlier = await piBackgroundOutput(sessionId, taskId, 100, last.startByte);
  assert.equal(earlier.endByte, last.startByte);
  assert.ok(!earlier.text.includes('�') && earlier.text.length > 0);
  const first = await piBackgroundOutput(sessionId, taskId, 8192, 7);
  assert.deepEqual(first, { text: 'head\n', startByte: 0, endByte: 5, totalBytes: total });
  // A window ending inside a character leaves it out; one ending after it keeps it whole.
  assert.deepEqual(await piBackgroundOutput(sessionId, taskId, 8192, 9), { text: 'head\n界', startByte: 0, endByte: 8, totalBytes: total });
  // A window starting inside a character starts after it.
  assert.deepEqual(await piBackgroundOutput(sessionId, taskId, 4, 11), { text: '界', startByte: 8, endByte: 11, totalBytes: total });

  // No log yet: nothing written.
  const fresh = randomUUID();
  await work('bg-tasks', fresh);
  assert.deepEqual(await piBackgroundOutput(sessionId, fresh), { text: '', startByte: 0, endByte: 0, totalBytes: 0 });
  // Unknown work, ids that are no path segment, and a link out of the root are not found.
  const outside = join(dir, 'outside');
  await mkdir(outside);
  await writeFile(join(outside, 'log'), 'secret');
  await symlink(outside, join(root, 'bg-tasks', sessionId, 'linked'));
  for (const [session, task] of [[sessionId, randomUUID()], [sessionId, '..'], [sessionId, '.hidden'], ['../x', taskId], [sessionId, 'linked']]) {
    await assert.rejects(piBackgroundOutput(session, task), { status: 404 });
  }
});

test('a stop signals only the recorded running process of this session, checked by its start time', async t => {
  const { sessionId, work } = await home(t);
  const taskId = randomUUID();
  const dir = await work('bg-tasks', taskId);
  const child = spawn('/bin/sleep', ['30'], { stdio: 'ignore' });
  child.unref();
  t.after(() => child.kill('SIGKILL'));
  await once(child, 'spawn');
  const stat = await readFile(`/proc/${child.pid}/stat`, 'utf8');
  const start = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]);
  const task = { id: taskId, sessionId, status: 'running', wrapperPid: child.pid, wrapperStart: start };
  const save = (value: object) => writeFile(join(dir, 'task.json'), JSON.stringify(value));
  for (const [record, reason] of [
    [{ ...task, wrapperStart: start + 1 }, /进程已不在或无法核对/],
    [{ ...task, wrapperStart: null }, /进程已不在或无法核对/],
    [{ ...task, status: 'succeeded' }, /已经结束/],
    [{ ...task, sessionId: randomUUID() }, /已经结束/],
    [{ ...task, id: randomUUID() }, /已经结束/],
    [{ ...task, wrapperPid: 1, wrapperStart: 0 }, /进程已不在或无法核对/],
  ] as const) {
    await save(record);
    await assert.rejects(stopPiBackground(sessionId, taskId, 'bash'), error =>
      (error as { status: number }).status === 409 && reason.test((error as Error).message) &&
      (error as { extra: object }).extra && JSON.stringify((error as { extra: object }).extra) === '{"ok":false,"outcome":"refused"}');
    assert.equal(child.exitCode, null);
  }
  // The task's own record is in the other directory for a sub-agent.
  await save(task);
  await assert.rejects(stopPiBackground(sessionId, taskId, 'agent'), { status: 404 });
  const exited = once(child, 'exit');
  await stopPiBackground(sessionId, taskId, 'bash');
  assert.deepEqual(await exited, [null, 'SIGTERM']);

  // A background sub-agent's guard is named in agent.json.
  const agentId = randomUUID();
  const guard = spawn('/bin/sleep', ['30'], { stdio: 'ignore' });
  guard.unref();
  t.after(() => guard.kill('SIGKILL'));
  await once(guard, 'spawn');
  const guardStat = await readFile(`/proc/${guard.pid}/stat`, 'utf8');
  await writeFile(join(await work('subagents', agentId), 'agent.json'), JSON.stringify({ agentId, sessionId, status: 'running',
    childPid: guard.pid, childStart: Number(guardStat.slice(guardStat.lastIndexOf(')') + 2).split(' ')[19]) }));
  const guardExit = once(guard, 'exit');
  await stopPiBackground(sessionId, agentId, 'agent');
  assert.deepEqual(await guardExit, [null, 'SIGTERM']);
});

// A child Pi's own session as Pi 1.4.0 and 1.7.0 write it (a system prompt row, a prompt, a reply with a tool call,
// the tool's result and the final reply).
const transcript = (agentId: string) => [
  { type: 'session', version: 3, id: agentId, timestamp: '2026-12-01T10:54:35.755Z', cwd: '/work' },
  { type: 'model_change', id: 'a', parentId: null, provider: 'f', modelId: 'm' },
  { type: 'message', id: 'b', parentId: 'a', message: { role: 'system', content: '', sections: { preamble: 'You are pi' } } },
  { type: 'message', id: 'c', parentId: 'b', message: { role: 'user', content: [{ type: 'text', text: 'list the dir' }], timestamp: 1796122475781 } },
  { type: 'message', id: 'd', parentId: 'c', message: { role: 'assistant', content: [{ type: 'text', text: 'checking' },
    { type: 'toolCall', id: 'call-1', name: 'ls', arguments: { path: '.', token: 'secret-value' } }], provider: 'f', model: 'm', timestamp: 1796122475788 } },
  { type: 'message', id: 'e', parentId: 'd', message: { role: 'toolResult', toolCallId: 'call-1', toolName: 'ls', content: [{ type: 'text', text: 'a\nb' }], isError: false } },
  { type: 'message', id: 'f', parentId: 'e', message: { role: 'assistant', content: [{ type: 'text', text: 'done listing' }], provider: 'f', model: 'm' } },
  { type: 'message', id: 'g', parentId: 'f', message: { role: 'assistant', content: [{ type: 'toolCall', id: 'call-2', name: 'read', arguments: { path: 'x' } }] } },
].map(line => JSON.stringify(line)).join('\n') + '\n';

test('a background sub-agent\'s own session reads as the history projects it: prompts, replies and its tool calls', async t => {
  const { sessionId, work } = await home(t);
  const agentId = randomUUID();
  const dir = await work('subagents', agentId);
  // Before the child has written its session there is nothing to show.
  const empty = await piBackgroundTranscript(sessionId, agentId);
  assert.deepEqual(empty, { agentId, context: { messages: [], hasMore: false } });
  await writeFile(join(dir, `2026-12-01T10-54-35-755Z_${agentId}.jsonl`), transcript(agentId));
  await writeFile(join(dir, 'agent.json'), JSON.stringify({ agentId, sessionId, subagentType: 'explore', status: 'completed' }));
  const all = await piBackgroundTranscript(sessionId, agentId);
  assert.equal(JSON.stringify(all).includes('secret-value'), false);
  // The rows are the history's own (`GET /api/sessions/<id>`): messages, and tool rows with `ended`/`isError`.
  assert.deepEqual(all, { agentId, subagentType: 'explore', context: { hasMore: false, messages: [
    { role: 'user', content: [{ type: 'text', text: 'list the dir' }], timestamp: 1796122475781 },
    { role: 'assistant', content: [{ type: 'text', text: 'checking' }], model: 'm', provider: 'f', timestamp: 1796122475788 },
    { type: 'tool', toolName: 'ls', args: { path: '.' }, ended: true, isError: false },
    { role: 'assistant', content: [{ type: 'text', text: 'done listing' }], model: 'm', provider: 'f' },
    { type: 'tool', toolName: 'read', args: { path: 'x' } },
  ] } });
  const tail = await piBackgroundTranscript(sessionId, agentId, 2);
  assert.deepEqual(tail.context.messages.map(row => 'type' in row ? row.type : row.role), ['assistant', 'tool']);
  assert.equal(tail.context.hasMore, true);
  await assert.rejects(piBackgroundTranscript(sessionId, randomUUID()), { status: 404 });
});

test('removing a session\'s background work deletes its two directories and nothing else', async t => {
  const { dir, root, sessionId, work } = await home(t);
  const task = await work('bg-tasks', randomUUID());
  await writeFile(join(task, 'log'), 'output');
  await writeFile(join(await work('subagents', randomUUID()), 'agent.json'), '{}');
  const other = join(root, 'bg-tasks', randomUUID(), 'task');
  await mkdir(other, { recursive: true });
  // A link inside the session's work goes with it; what it points at stays.
  const outside = join(dir, 'outside');
  await mkdir(outside);
  await writeFile(join(outside, 'keep'), 'keep');
  await symlink(outside, join(task, 'linked'));
  await removePiBackground(sessionId);
  assert.equal(existsSync(join(root, 'bg-tasks', sessionId)), false);
  assert.equal(existsSync(join(root, 'subagents', sessionId)), false);
  assert.ok(existsSync(other));
  assert.equal(await readFile(join(outside, 'keep'), 'utf8'), 'keep');
  // Nothing left, or nothing ever written, is fine; an id that is no path segment removes nothing.
  await removePiBackground(sessionId);
  await removePiBackground(randomUUID());
  for (const id of ['', '.', '..', '../x', 'a/b', '.hidden']) await removePiBackground(id);
  assert.ok(existsSync(other));
});

test('removing background work never follows a link out of the data root', async t => {
  const { dir, root, sessionId } = await home(t);
  const outside = join(dir, 'outside');
  // The kind directory is a link: the session directory it leads to is not the data root's.
  await mkdir(join(outside, 'agents', sessionId), { recursive: true });
  await writeFile(join(outside, 'agents', sessionId, 'keep'), 'keep');
  await mkdir(join(root, 'bg-tasks'), { recursive: true });
  await symlink(join(outside, 'agents'), join(root, 'subagents'));
  // The session directory is a link.
  await mkdir(join(outside, 'tasks'));
  await writeFile(join(outside, 'tasks', 'keep'), 'keep');
  await symlink(join(outside, 'tasks'), join(root, 'bg-tasks', sessionId));
  await removePiBackground(sessionId);
  assert.equal(await readFile(join(outside, 'agents', sessionId, 'keep'), 'utf8'), 'keep');
  assert.equal(await readFile(join(outside, 'tasks', 'keep'), 'utf8'), 'keep');
});

test('a Pi extension\'s wake-up message is kept as a notice row of the history', async t => {
  const state = await mkdtemp(join(tmpdir(), 'pi-notice-'));
  t.after(() => rm(state, { recursive: true, force: true }));
  const store = new SessionStore(state);
  const session = store.create('pi', state, {});
  const wake = (customType: string, content: unknown) => ({ role: 'custom', customType, content, display: true, timestamp: 1796122475781 });
  store.append(session.id, { role: 'user', content: 'start a build', timestamp: 1796122475000 });
  store.append(session.id, wake('polyforge.bg-task-notification', 'Background task `1a2b3c4d` succeeded\ncommand: make'));
  store.append(session.id, wake('polyforge.subagent-notification', [{ type: 'text', text: 'Background agent `5e6f` completed' }]));
  // Other custom messages, and a notice without text, stay out.
  store.append(session.id, wake('pi-web:bg-task-notification', 'not ours'));
  store.append(session.id, wake('polyforge.bg-task-notification', [{ type: 'image' }]));
  const history = store.history(session.id, 50);
  assert.equal(history.messages.length, 3);
  const notices = history.messages.slice(1).map((row, index) => historyNotice(row, history.entryIds[index + 1]));
  assert.deepEqual(notices, [
    { entryId: history.entryIds[1], source: 'background_task', text: 'Background task `1a2b3c4d` succeeded\ncommand: make', timestamp: 1796122475781 },
    { entryId: history.entryIds[2], source: 'subagent', text: 'Background agent `5e6f` completed', timestamp: 1796122475781 },
  ]);
  assert.equal(projectNotice(wake('polyforge.subagent-notification', 'x'.repeat(5000)))?.content[0].text.length, 4001);
  // A notice is no prompt: the user rows and the fork's native prefix (prompts and replies only) skip it.
  store.append(session.id, { role: 'user', content: 'next' });
  const next = store.history(session.id, 50).entryIds.at(-1)!;
  const prompt = (text: string) => ({ role: 'user' as const, content: [{ type: 'text' as const, text }] });
  assert.deepEqual(store.userRows(session.id, next), [prompt('start a build'), prompt('next')]);
  assert.deepEqual(store.forkHistory(session.id, [prompt('start a build')], message => message.content[0]?.type === 'text' &&
    message.content[0].text === 'next').map(row => 'message' in row && row.message.role), ['user', 'notice', 'notice']);
});
