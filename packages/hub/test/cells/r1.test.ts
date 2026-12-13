import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeLockDir, LockOwnerFile } from '@polyforge/kernel';
import { configFile } from '@polyforge/settings';
import { hubs } from '../../src/index.ts';
import { tempDir } from './harness.ts';

const T = { timeout: 60_000 };
const writer = fileURLToPath(new URL('./fixtures/r1-writer.ts', import.meta.url));

/** The CLI-side writer, a child process with only temp-dir HOME/XDG (it never reads the real config). */
function cliWriter(t: TestContext, dir: string, file: string, tag: string, count: number): { ready: Promise<void>; done: Promise<string> } {
  const child = spawn(process.execPath, ['--conditions=source', writer, file, tag, String(count)], {
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: dir, XDG_CONFIG_HOME: join(dir, 'xdg'), PF_DAEMON_SOCKET: join(dir, 'none.sock') },
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true, // its own process group: the test's end kills the whole group and waits for it
  });
  const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      try {
        process.kill(-child.pid!, 'SIGKILL');
      } catch {
        // already gone
      }
      await exited;
    }
  });
  let out = '';
  let onReady: () => void = () => {};
  const ready = new Promise<void>((resolve) => (onReady = resolve));
  child.stdout.on('data', (d: Buffer) => {
    out += d.toString();
    if (out.includes('ready\n')) onReady();
  });
  child.stderr.on('data', (d: Buffer) => (out += d.toString()));
  const done = new Promise<string>((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (code) => (code === 0 ? resolve(out) : reject(new Error(`writer exited ${code}: ${out}`))));
  });
  return { ready, done };
}

test('a station writer and a second process updating hub sections at once lose no update', T, async (t) => {
  const dir = tempDir(t);
  const file = join(dir, 'config.toml');
  const service = hubs(configFile(file));
  const n = 150;
  const cli = cliWriter(t, dir, file, 'cli', n);
  await Promise.race([cli.ready, cli.done]);
  for (let i = 0; i < n; i++) await service.add(`station-${i}`, { server: `http://station-${i}.test`, api_key: 'dummy' });
  assert.equal((await cli.done).trim(), 'ready\ndone');
  const names = service.list().map(h => h.name);
  for (const tag of ['station', 'cli']) {
    const mine = names.filter(name => name.startsWith(`${tag}-`));
    assert.deepEqual(mine, Array.from({ length: n }, (_, i) => `${tag}-${i}`), `every ${tag} update landed, in order`);
  }
});

test('a lock left by a dead holder is taken over; the write lands and no lock stays behind', T, async (t) => {
  const dir = tempDir(t);
  const file = join(dir, 'config.toml');
  const service = hubs(configFile(file));
  const saved = await service.add('second', { server: 'http://hub.test:8420', api_key: 'k' });
  const lock = writeLockDir(file);
  mkdirSync(lock);
  // a holder record whose pid is gone (pid_max is ≤ 4194304 on Linux)
  writeFileSync(join(lock, LockOwnerFile), '4194303 1 ' + readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim() + '\n');
  const started = Date.now();
  await service.update('second', { max_jobs: 3 }, saved);
  assert.ok(Date.now() - started < 5_000, 'taken over without waiting for the ownerless grace');
  assert.equal(service.read('second').value?.max_jobs, 3);
  assert.throws(() => readFileSync(join(lock, LockOwnerFile)), /ENOENT/, 'the lock dir is gone after the write');
});
