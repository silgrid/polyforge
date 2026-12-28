// carries: packages/session/src/pi-extensions/bg-tasks/* packages/session/src/pi-extensions/common.ts
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { polyforgeDataRoot, procStartTime, wholeCharacters } from '../common.ts';
import { formatOutput, registerBgTasks } from '../bg-tasks/index.ts';
import { BG_OUTPUT_MAX_BYTES, BG_TASK_ENTRY_TYPE, BG_TASK_NOTIFICATION_TYPE } from '../bg-tasks/protocol.ts';
import type { BgSupervisorResult, BgSupervisorSpawnOptions, BgSupervisorTask } from '../bg-tasks/supervisor.ts';
import { fakePi, groupAlive, pollUntil } from './helpers.ts';

type Context = { after(fn: () => unknown): void };

/** The test ends each task when it wants. */
function fakeSupervisor() {
  const spawned: { options: BgSupervisorSpawnOptions; end(result: BgSupervisorResult): void; stops: number }[] = [];
  const spawnTask = (options: BgSupervisorSpawnOptions): BgSupervisorTask => {
    let end: (result: BgSupervisorResult) => void = () => {};
    const done = new Promise<BgSupervisorResult>(resolve => { end = resolve; });
    const entry = { options, end, stops: 0 };
    spawned.push(entry);
    writeFileSync(options.logPath, '');
    return {
      pgid: 900_000 + spawned.length, start: 42, logPath: options.logPath, ready: Promise.resolve(), done,
      stop: async () => { entry.stops += 1; },
    };
  };
  return { spawned, spawnTask };
}

async function setup(t: Context, overrides: Parameters<typeof registerBgTasks>[1] = {}) {
  const root = await mkdtemp(join(tmpdir(), 'pf-bg-runtime-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const fake = fakePi();
  t.after(() => { fake.idle = true; });
  const supervisor = fakeSupervisor();
  const tasks = registerBgTasks(fake.pi, { root, spawnTask: supervisor.spawnTask, wakePollMs: 10, ...overrides });
  const ctx = fake.ctx('session-1', root);
  await fake.emit('session_start', ctx);
  const call = (name: string, params: Record<string, unknown>) => fake.tools.get(name)!.execute('call', params, undefined, undefined, ctx);
  return { root, fake, supervisor, tasks, ctx, call };
}

const flush = async () => { for (let index = 0; index < 5; index += 1) await new Promise(resolve => setImmediate(resolve)); };

test('the data root is ~/.pi/agent/polyforge', () => {
  assert.equal(polyforgeDataRoot('/home/x'), '/home/x/.pi/agent/polyforge');
});

test('the extension registers the four bg tools and handshakes in RPC mode only', async t => {
  const { fake } = await setup(t);
  assert.deepEqual([...fake.tools.keys()], ['bg_run', 'bg_status', 'bg_output', 'bg_stop']);
  assert.deepEqual(JSON.parse(fake.notes[0]), {
    polyforgeExtension: 'bg-tasks', protocol: 2, version: '2.0.0', tools: ['bg_run', 'bg_status', 'bg_output', 'bg_stop'],
  });
  await fake.emit('session_start', fake.ctx('session-1', '/', 'tui'));
  assert.equal(fake.notes.length, 1);
});

test('bg_run persists the record, writes a running entry with the wrapper identity, and a success wakes the idle session once', async t => {
  const { root, fake, supervisor, call } = await setup(t);
  const started = await call('bg_run', { command: 'make build' });
  const task = (started.details as any).task;
  assert.equal(task.logPath, join(root, 'bg-tasks', 'session-1', task.id, 'log'));
  assert.equal(supervisor.spawned[0].options.cwd, root);
  const [running] = fake.entriesOf(BG_TASK_ENTRY_TYPE);
  assert.deepEqual(running, {
    id: task.id, sessionId: 'session-1', toolCallId: 'call', command: 'make build', cwd: root, status: 'running', startedAt: running.startedAt,
    endedAt: null, exitCode: null, signal: null, reason: null, bytesWritten: null, logPath: task.logPath,
    wrapperPid: 900_001, wrapperStart: 42,
  });
  assert.equal(JSON.parse(readFileSync(join(root, 'bg-tasks', 'session-1', task.id, 'task.json'), 'utf8')).status, 'running');

  supervisor.spawned[0].end({ exitCode: 0, signal: null, bytesWritten: 12, reason: null });
  await pollUntil(() => fake.messages.length === 1, 'the wake');
  const ended = fake.entriesOf(BG_TASK_ENTRY_TYPE)[1];
  assert.equal(ended.status, 'succeeded');
  assert.equal(ended.exitCode, 0);
  const { message, options } = fake.messages[0];
  assert.equal(message.customType, BG_TASK_NOTIFICATION_TYPE);
  assert.equal(message.display, true);
  assert.match(message.content, /^Background task `[0-9a-f-]{36}` succeeded\ncommand: make build · exit code 0 · duration/);
  assert.equal(/`([^`]+)`/.exec(message.content)![1], task.id);
  assert.deepEqual(options, { deliverAs: 'followUp', triggerTurn: true });
  const record = JSON.parse(readFileSync(join(root, 'bg-tasks', 'session-1', task.id, 'task.json'), 'utf8'));
  assert.equal(record.status, 'succeeded');
  assert.equal(record.notified, true);
  await delay(50);
  assert.equal(fake.messages.length, 1);
});

test('a busy session gets the notification only once it is idle', async t => {
  const { fake, supervisor, tasks, call } = await setup(t);
  await call('bg_run', { command: 'false' });
  fake.idle = false;
  supervisor.spawned[0].end({ exitCode: 1, signal: null, bytesWritten: 0, reason: null });
  await delay(80);
  assert.equal(fake.messages.length, 0, 'nothing sent mid-turn');
  assert.equal(fake.entriesOf(BG_TASK_ENTRY_TYPE).at(-1).status, 'failed', 'the entry does not wait');
  fake.idle = true;
  await tasks.settled();
  assert.equal(fake.messages.length, 1);
  assert.match(fake.messages[0].message.content, /failed/);
});

test('past the idle deadline the notification is sent anyway, as a follow-up', async t => {
  const { fake, supervisor, tasks, call } = await setup(t, { wakeTimeoutMs: 60 });
  await call('bg_run', { command: 'true' });
  fake.idle = false;
  supervisor.spawned[0].end({ exitCode: 0, signal: null, bytesWritten: 0, reason: null });
  await flush();
  await tasks.settled();
  assert.equal(fake.messages.length, 1);
  assert.equal(fake.messages[0].options?.deliverAs, 'followUp');
});

test('a log-limit end reads as failed and says so', async t => {
  const { fake, supervisor, tasks, call } = await setup(t);
  await call('bg_run', { command: 'yes' });
  supervisor.spawned[0].end({ exitCode: null, signal: null, bytesWritten: 64, reason: 'log-limit' });
  await flush();
  await tasks.settled();
  assert.equal(fake.entriesOf(BG_TASK_ENTRY_TYPE).at(-1).reason, 'log-limit');
  assert.match(fake.messages[0].message.content, /log reached the 64 MiB cap/);
});

test('bg_stop stops the group and records stopped at once without waking the model that asked; a second stop is a no-op', async t => {
  const { fake, supervisor, tasks, call } = await setup(t);
  const task = ((await call('bg_run', { command: 'sleep 9' })).details as any).task;
  const stopped = await call('bg_stop', { task_id: task.id });
  assert.equal((stopped.details as any).task.status, 'stopped');
  assert.equal(supervisor.spawned[0].stops, 1);
  // The wrapper's own report afterwards.
  supervisor.spawned[0].end({ exitCode: null, signal: 'SIGTERM', bytesWritten: 0, reason: 'stopped' });
  await flush();
  await tasks.settled();
  assert.deepEqual(fake.entriesOf(BG_TASK_ENTRY_TYPE).map(entry => entry.status), ['running', 'stopped']);
  await delay(50);
  assert.equal(fake.messages.length, 0, 'the bg_stop result already told the model');
  const again = await call('bg_stop', { task_id: task.id });
  assert.match(again.content[0].text, /already stopped/);
  assert.equal(supervisor.spawned[0].stops, 1);
});

test('a stop from the host (the wrapper reports stopped) ends as stopped with an entry and a wake', async t => {
  const { fake, supervisor, tasks, call } = await setup(t);
  await call('bg_run', { command: 'sleep 9' });
  supervisor.spawned[0].end({ exitCode: null, signal: 'SIGTERM', bytesWritten: 3, reason: 'stopped' });
  await flush();
  await tasks.settled();
  assert.equal(fake.entriesOf(BG_TASK_ENTRY_TYPE).at(-1).status, 'stopped');
  assert.match(fake.messages[0].message.content, /was stopped/);
});

test('at most four tasks run per session', async t => {
  const { call } = await setup(t);
  for (let index = 0; index < 4; index += 1) await call('bg_run', { command: `sleep ${index}` });
  await assert.rejects(call('bg_run', { command: 'sleep 5' }), /already runs 4 background tasks \(limit 4\)/);
});

test('bg_status lists the session tasks; unknown and path-like ids read as not found', async t => {
  const { supervisor, call } = await setup(t);
  await call('bg_run', { command: 'echo one' });
  supervisor.spawned[0].end({ exitCode: 0, signal: null, bytesWritten: 4, reason: null });
  await flush();
  const listed = await call('bg_status', {});
  assert.match(listed.content[0].text, /^1 background task\(s\):\n- [0-9a-f-]{36} succeeded \(exit 0\) [0-9.]+s 4B · echo one$/);
  await assert.rejects(call('bg_status', { task_id: '../session-2' }), /not found/);
  await assert.rejects(call('bg_output', { task_id: 'nope' }), /not found/);
});

test('bg_output returns the log tail within the 8 KiB budget, range and path included', async t => {
  const { supervisor, call } = await setup(t);
  const task = ((await call('bg_run', { command: 'cat big' })).details as any).task;
  writeFileSync(supervisor.spawned[0].options.logPath, `${'a'.repeat(20_000)}TAIL-é`);
  const output = await call('bg_output', { task_id: task.id });
  const text = output.content[0].text;
  assert.ok(Buffer.byteLength(text) <= BG_OUTPUT_MAX_BYTES);
  assert.match(text, /TAIL-é\n--- log: .*\/log \(bytes \d+-20007 of 20007, tail excerpt\)$/);
  const small = await call('bg_output', { task_id: task.id, max_bytes: 10 });
  assert.match(small.content[0].text, /^Output of background task [0-9a-f-]+:\naaaTAIL-é\n/);
  // An oversized excerpt is cut from its front, never losing the newest bytes.
  const formatted = formatOutput('x', { text: 'b'.repeat(9000) + 'END', startByte: 0, endByte: 9003, totalBytes: 9003, logPath: '/l', truncated: false });
  assert.ok(Buffer.byteLength(formatted.content[0].text) <= BG_OUTPUT_MAX_BYTES);
  assert.match(formatted.content[0].text, /END\n--- log: \/l \(bytes \d+-9003 of 9003, tail excerpt\)$/);
});

test('a log window leaves out a character either end cuts and says which bytes it holds', () => {
  const bytes = Buffer.from('é猫🐈');
  assert.deepEqual(wholeCharacters(bytes, 0), { text: 'é猫🐈', startByte: 0, endByte: 9 });
  assert.deepEqual(wholeCharacters(bytes.subarray(1, 8), 1), { text: '猫', startByte: 2, endByte: 5 });
  assert.deepEqual(wholeCharacters(Buffer.alloc(0), 4), { text: '', startByte: 4, endByte: 4 });
});

test('session_start turns this session\'s orphaned running records into interrupted, without a wake; a live wrapper is left alone', async t => {
  const root = await mkdtemp(join(tmpdir(), 'pf-bg-recover-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const record = (id: string, wrapperPid: number, wrapperStart: number | null, sessionId = 'session-1') => {
    const dir = join(root, 'bg-tasks', sessionId, id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'task.json'), JSON.stringify({
      id, sessionId, toolCallId: 't', command: `cmd ${id}`, cwd: '/', status: 'running', startedAt: 1, endedAt: null, exitCode: null,
      signal: null, reason: null, bytesWritten: null, logPath: join(dir, 'log'), wrapperPid, wrapperStart, notified: false,
    }));
  };
  record('dead', 2 ** 22 + 1, 5);
  record('alive', process.pid, procStartTime(process.pid));
  record('other', 2 ** 22 + 2, 5, 'session-2');
  const fake = fakePi();
  registerBgTasks(fake.pi, { root, wakePollMs: 10 });
  await fake.emit('session_start', fake.ctx('session-1', root));
  const entries = fake.entriesOf(BG_TASK_ENTRY_TYPE);
  assert.deepEqual(entries.map(entry => [entry.id, entry.status]), [['dead', 'interrupted']]);
  assert.equal(JSON.parse(readFileSync(join(root, 'bg-tasks', 'session-1', 'dead', 'task.json'), 'utf8')).status, 'interrupted');
  assert.equal(JSON.parse(readFileSync(join(root, 'bg-tasks', 'session-1', 'alive', 'task.json'), 'utf8')).status, 'running');
  assert.equal(JSON.parse(readFileSync(join(root, 'bg-tasks', 'session-2', 'other', 'task.json'), 'utf8')).status, 'running');
  await delay(30);
  assert.equal(fake.messages.length, 0);
});

test('a record that names a log outside its own directory is not read', async t => {
  const { root, call } = await setup(t);
  const dir = join(root, 'bg-tasks', 'session-1', 'forged');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'task.json'), JSON.stringify({
    id: 'forged', sessionId: 'session-1', toolCallId: 't', command: 'x', cwd: '/', status: 'succeeded', startedAt: 1, endedAt: 2, exitCode: 0,
    signal: null, reason: null, bytesWritten: 1, logPath: '/etc/passwd', wrapperPid: 1, wrapperStart: 1, notified: true,
  }));
  await assert.rejects(call('bg_output', { task_id: 'forged' }), /not found/);
});

test('session_shutdown stops every running task with a real wrapper, writes stopped entries and wakes nobody', async t => {
  const root = await mkdtemp(join(tmpdir(), 'pf-bg-shutdown-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const fake = fakePi();
  registerBgTasks(fake.pi, { root, wakePollMs: 10 });
  const ctx = fake.ctx('session-1', root);
  t.after(() => fake.emit('session_shutdown', ctx));
  await fake.emit('session_start', ctx);
  const result = await fake.tools.get('bg_run')!.execute('c', { command: 'sleep 300 & sleep 300' }, undefined, undefined, ctx);
  const task = (result.details as any).task;
  assert.ok(groupAlive(task.wrapperPid));
  assert.equal(procStartTime(task.wrapperPid), task.wrapperStart);
  await fake.emit('session_shutdown', ctx);
  assert.equal(groupAlive(task.wrapperPid), false);
  assert.deepEqual(fake.entriesOf(BG_TASK_ENTRY_TYPE).map(entry => entry.status), ['running', 'stopped']);
  await delay(50);
  assert.equal(fake.messages.length, 0);
  await assert.rejects(fake.tools.get('bg_run')!.execute('c', { command: 'true' }, undefined, undefined, ctx), /shutting down/);
});

test('a real task end to end: output in the log, succeeded entry, notification', async t => {
  const root = await mkdtemp(join(tmpdir(), 'pf-bg-real-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const fake = fakePi();
  const tasks = registerBgTasks(fake.pi, { root, wakePollMs: 10 });
  const ctx = fake.ctx('session-1', root);
  await fake.emit('session_start', ctx);
  const result = await fake.tools.get('bg_run')!.execute('c', { command: 'echo real; exit 0' }, undefined, undefined, ctx);
  const task = (result.details as any).task;
  await pollUntil(() => fake.messages.length === 1, 'the wake');
  await tasks.settled();
  assert.equal(readFileSync(task.logPath, 'utf8'), 'real\n');
  assert.equal(fake.entriesOf(BG_TASK_ENTRY_TYPE).at(-1).status, 'succeeded');
  assert.ok(existsSync(join(root, 'bg-tasks', 'session-1', task.id, 'task.json')));
});
