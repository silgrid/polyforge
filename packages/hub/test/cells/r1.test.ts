// r1 (polyforge#286 dev.29 E5, BRIEF R1): the Cell files the station's Cell face applies are written under pf-core's
// cross-process write lock (C4 F16) by every writer — the station process (C4's cell ops, the workstation service)
// and a CLI process alike. Two writers racing on one Cell file lose no update; a lock left by a dead holder is taken
// over. The Cell face itself writes neither cli.toml nor .polyforge.yaml (Go's daemon does not either).
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeLockDir, LockOwnerFile } from '@polyforge/kernel';
import { editConfigFile } from '../../../settings/src/index.ts';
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

test('R1: a station writer and a CLI process writing one Cell file at once lose no update', T, async (t) => {
  const dir = tempDir(t);
  const file = join(dir, 'cli-second.toml');
  writeFileSync(file, 'server = "http://second.test:8420"\napi_key = "k-second"\n');
  const n = 150;
  const cli = cliWriter(t, dir, file, 'cli', n);
  await Promise.race([cli.ready, cli.done]);
  for (let i = 0; i < n; i++) await editConfigFile(file, (text) => text + `# station ${i}\n`);
  assert.equal((await cli.done).trim(), 'ready\ndone');
  const lines = readFileSync(file, 'utf8').split('\n');
  for (const tag of ['station', 'cli']) {
    const mine = lines.filter((l) => l.startsWith(`# ${tag} `));
    assert.deepEqual(mine, Array.from({ length: n }, (_, i) => `# ${tag} ${i}`), `every ${tag} update landed, in order`);
  }
});

test('R1: a lock left by a dead holder is taken over; the write lands and no lock stays behind', T, async (t) => {
  const dir = tempDir(t);
  const file = join(dir, 'cli.toml');
  writeFileSync(file, 'server = "http://hub.test:8420"\napi_key = "k"\n');
  const lock = writeLockDir(file);
  mkdirSync(lock);
  // a holder record whose pid is gone (pid_max is ≤ 4194304 on Linux)
  writeFileSync(join(lock, LockOwnerFile), '4194303 1 ' + readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim() + '\n');
  const started = Date.now();
  await editConfigFile(file, (text) => text + '# after a crash\n');
  assert.ok(Date.now() - started < 5_000, 'taken over without waiting for the ownerless grace');
  assert.match(readFileSync(file, 'utf8'), /# after a crash\n$/);
  assert.throws(() => readFileSync(join(lock, LockOwnerFile)), /ENOENT/, 'the lock dir is gone after the write');
});
