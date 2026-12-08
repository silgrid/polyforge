// carries: apps/workstation/service/host-memory.ts apps/workstation/service/event-stream.ts
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { sse } from '../../../client/src/shared/wire.ts';
import { createEventStreams } from '../event-stream.ts';
import { memoryLimitMiB, oomKillCount, watchHostMemory } from '../host-memory.ts';
import type { HostMemoryFrame } from '../host-memory.ts';
import type { WorkspaceShell } from '../workspace-shell.ts';

const events = (kills: number) => `low 0\nhigh 0\nmax 12\noom 3\noom_kill ${kills}\noom_group_kill 0\n`;

async function cgroup(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'host-memory-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

/** A watch that never polls by itself: the test reads with `check()`. */
function watch(t: TestContext, dir: string) {
  const frames: HostMemoryFrame[] = [];
  const watcher = watchHostMemory(frame => frames.push(frame), { cgroup: dir, intervalMs: 3_600_000 });
  t.after(() => watcher.stop());
  return { frames, ...watcher };
}

test('reads the oom_kill count and the limit in MiB', () => {
  assert.equal(oomKillCount(events(7)), 7);
  assert.equal(oomKillCount('oom 1\noom_group_kill 2\n'), undefined);
  assert.equal(oomKillCount(''), undefined);
  assert.equal(memoryLimitMiB('8589934592\n'), 8192);
  assert.equal(memoryLimitMiB('max\n'), null);
  assert.equal(memoryLimitMiB(''), null);
});

test('a grown oom_kill count notifies once; the count at start and an unchanged count do not', async t => {
  const dir = await cgroup(t);
  await writeFile(join(dir, 'memory.events'), events(3));
  await writeFile(join(dir, 'memory.max'), '536870912\n');
  const watcher = watch(t, dir);
  assert.equal(await watcher.ready, true);
  await watcher.check();
  assert.deepEqual(watcher.frames, []);

  // Two kills between two reads are one notice with the new count.
  await writeFile(join(dir, 'memory.events'), events(5));
  await Promise.all([watcher.check(), watcher.check()]);
  await watcher.check();
  assert.deepEqual(watcher.frames, [{ type: 'host-memory', oomKills: 5, limitMiB: 512 }]);

  await writeFile(join(dir, 'memory.events'), events(6));
  await writeFile(join(dir, 'memory.max'), 'max\n');
  await watcher.check();
  assert.deepEqual(watcher.frames.at(-1), { type: 'host-memory', oomKills: 6, limitMiB: null });
  assert.equal(watcher.frames.length, 2);
});

test('cgroup v1 or no memory.events: nothing is watched and nothing notifies', async t => {
  const v1 = await cgroup(t);
  // cgroup v1 keeps the memory controller in its own hierarchy, without memory.events.
  await mkdir(join(v1, 'memory'));
  await writeFile(join(v1, 'memory', 'memory.oom_control'), 'oom_kill_disable 0\nunder_oom 0\noom_kill 4\n');
  const missing = join(await cgroup(t), 'absent');
  for (const dir of [v1, missing]) {
    const watcher = watch(t, dir);
    assert.equal(await watcher.ready, false);
    await writeFile(join(v1, 'memory', 'memory.oom_control'), 'oom_kill_disable 0\nunder_oom 0\noom_kill 9\n');
    await watcher.check();
    assert.deepEqual(watcher.frames, []);
  }
});

test('the interval reads by itself and a stopped watch reads no more', async t => {
  const dir = await cgroup(t);
  await writeFile(join(dir, 'memory.events'), events(0));
  const notified = Promise.withResolvers<HostMemoryFrame>();
  const watcher = watchHostMemory(notified.resolve, { cgroup: dir, intervalMs: 20 });
  t.after(() => watcher.stop());
  assert.equal(await watcher.ready, true);
  await writeFile(join(dir, 'memory.events'), events(1));
  assert.deepEqual(await notified.promise, { type: 'host-memory', oomKills: 1, limitMiB: null });

  const frames: HostMemoryFrame[] = [];
  const stopped = watchHostMemory(frame => frames.push(frame), { cgroup: dir, intervalMs: 3_600_000 });
  assert.equal(await stopped.ready, true);
  stopped.stop();
  await writeFile(join(dir, 'memory.events'), events(2));
  await stopped.check();
  assert.deepEqual(frames, []);
});

test('a grown count reaches every open stream of an active login as one frame without a channel', async t => {
  const dir = await cgroup(t);
  await writeFile(join(dir, 'memory.events'), events(1));
  const logins = new Set(['alive', 'ended']);
  const streams = createEventStreams({ active: token => logins.has(token), session: () => undefined,
    host: () => { throw new Error('no sessions'); }, shells: {} as WorkspaceShell, backgrounds: () => [] });
  const server = createServer((req, res) => streams.open(res, String(req.headers.authorization)));
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  t.after(() => new Promise<void>(resolve => { streams.close(); server.closeAllConnections(); server.close(() => resolve()); }));
  const watcher = watchHostMemory(frame => streams.broadcast(frame), { cgroup: dir, intervalMs: 3_600_000 });
  t.after(() => watcher.stop());
  assert.equal(await watcher.ready, true);

  const open = async (token: string) => {
    const response = await fetch(`http://127.0.0.1:${address.port}/`, { headers: { authorization: token } });
    const frames = sse(response.body!);
    assert.equal(((await frames.next()).value as { type?: string }).type, 'stream');
    assert.deepEqual((await frames.next()).value, { type: 'backgrounds', tasks: [] });
    return frames;
  };
  const [first, second, ended] = await Promise.all([open('alive'), open('alive'), open('ended')]);
  logins.delete('ended');
  await writeFile(join(dir, 'memory.events'), events(2));
  await watcher.check();
  const frame = { type: 'host-memory', oomKills: 2, limitMiB: null };
  assert.deepEqual((await first.next()).value, frame);
  assert.deepEqual((await second.next()).value, frame);
  // An ended login's stream closes at its next frame instead of carrying it.
  assert.equal((await ended.next()).done, true);
});
