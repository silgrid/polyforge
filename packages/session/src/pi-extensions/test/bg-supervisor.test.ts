// carries: packages/session/src/pi-extensions/bg-tasks/supervisor.ts packages/session/src/pi-extensions/common.ts
// The wrapper with a real /bin/sh: process groups, stop, the log cap, the host's death. Ported from pi-web
// lib/bg-supervisor.test.mjs (MIT, see ../SOURCE.md).
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { procStartTime } from '../common.ts';
import { BG_LOG_MAX_BYTES } from '../bg-tasks/protocol.ts';
import { spawnBgSupervisedTask } from '../bg-tasks/supervisor.ts';
import { later, stop } from '../../../../../apps/workstation/service/test/fixtures/teardown.ts';
import { groupAlive, pollUntil } from './helpers.ts';

async function spawnTask(t: { after(fn: () => unknown): void }, command: string, logMaxBytes?: number) {
  const dir = await mkdtemp(join(tmpdir(), 'pf-bg-supervisor-'));
  const logPath = join(dir, 'log');
  const task = spawnBgSupervisedTask({ command, cwd: dir, env: process.env, logPath, ...(logMaxBytes ? { logMaxBytes } : {}) });
  t.after(async () => {
    await task.stop().catch(() => undefined);
    await rm(dir, { recursive: true, force: true });
  });
  return task;
}

test('the default log cap is 64 MiB', () => {
  assert.equal(BG_LOG_MAX_BYTES, 64 * 1024 * 1024);
});

test('a task runs in its own process group, records the wrapper start time and logs its output', async t => {
  const task = await spawnTask(t, 'echo hello');
  assert.ok(task.pgid > 0 && task.pgid !== process.pid);
  assert.equal(typeof task.start, 'number');
  const result = await task.done;
  assert.deepEqual(result, { exitCode: 0, signal: null, bytesWritten: 6, reason: null });
  assert.equal(await readFile(task.logPath, 'utf8'), 'hello\n');
  await pollUntil(() => !groupAlive(task.pgid), 'the ended group to disappear');
});

test('the done promise reports the shell exit code', async t => {
  const task = await spawnTask(t, 'exit 7');
  const result = await task.done;
  assert.equal(result.exitCode, 7);
  assert.equal(result.reason, null);
});

test('stop() kills the whole group, grandchildren included, reports stopped and is idempotent', async t => {
  const task = await spawnTask(t, 'sleep 300 & sleep 300');
  await task.ready;
  assert.equal(procStartTime(task.pgid), task.start);
  await task.stop();
  await pollUntil(() => !groupAlive(task.pgid), 'the stopped group to disappear');
  assert.equal((await task.done).reason, 'stopped');
  await task.stop();
});

test('a SIGTERM from outside (the host) once the wrapper is ready reports stopped', async t => {
  const task = await spawnTask(t, 'sleep 300');
  await task.ready;
  process.kill(task.pgid, 'SIGTERM');
  const result = await task.done;
  assert.equal(result.reason, 'stopped');
  await pollUntil(() => !groupAlive(task.pgid), 'the group to disappear');
});

test('a SIGTERM that lands while the wrapper still boots still reads as stopped', async t => {
  const task = await spawnTask(t, 'sleep 300');
  process.kill(task.pgid, 'SIGTERM');
  const result = await task.done;
  assert.equal(result.reason, 'stopped');
});

test('stop() leaves a recycled pid alone: it signals the wrapper only while the start time matches', async t => {
  const task = await spawnTask(t, 'true');
  await task.done;
  await pollUntil(() => procStartTime(task.pgid) === null, 'the wrapper to be reaped');
  // Nothing to signal and nothing thrown: the group and the wrapper are gone.
  await task.stop();
});

test('the wrapper kills the whole group when its host process is SIGKILLed', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'pf-bg-supervisor-host-'));
  later(t, () => rm(dir, { recursive: true, force: true }));
  const hostPath = join(dir, 'host.mts');
  const lib = fileURLToPath(new URL('../bg-tasks/supervisor.ts', import.meta.url));
  await mkdir(join(dir, 'task'));
  // A stand-in for the Pi process: it starts the task and lives until the test kills it.
  await writeFile(hostPath, `import { spawnBgSupervisedTask } from ${JSON.stringify(lib)};
const task = spawnBgSupervisedTask({ command: 'sleep 300 & sleep 300', cwd: ${JSON.stringify(join(dir, 'task'))}, env: process.env, logPath: ${JSON.stringify(join(dir, 'task', 'log'))} });
await task.ready;
process.stdout.write('READY ' + task.pgid + '\\n');
setInterval(() => {}, 1000);
`);
  const host = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', hostPath], { stdio: ['ignore', 'pipe', 'inherit'] });
  later(t, () => stop(host));
  let output = '';
  host.stdout.setEncoding('utf8').on('data', (chunk: string) => { output += chunk; });
  await pollUntil(() => /READY \d+/.test(output), 'the host to report its task');
  const pgid = Number(/READY (\d+)/.exec(output)![1]);
  assert.ok(groupAlive(pgid));
  process.kill(host.pid!, 'SIGKILL');
  await pollUntil(() => !groupAlive(pgid), 'the group to die with its host');
});

test('a log past its byte cap stops the group with a log-limit reason, filled to the byte', async t => {
  const task = await spawnTask(t, 'while :; do echo abcdefgh; done', 8 * 1024);
  const result = await task.done;
  assert.equal(result.reason, 'log-limit');
  assert.equal((await stat(task.logPath)).size, 8 * 1024);
  await pollUntil(() => !groupAlive(task.pgid), 'the capped group to disappear');
});

test('the wrapper drains the pipes before the group kill, so the log keeps the last bytes', async t => {
  const total = 1_048_576;
  const task = await spawnTask(t, `head -c ${total} /dev/zero | tr '\\0' x`);
  const result = await task.done;
  assert.equal(result.exitCode, 0);
  assert.equal(result.bytesWritten, total);
  assert.equal((await stat(task.logPath)).size, total);
});
