import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { selfHolder, writeLockDir, holderAlive, readLockHolder, LockOwnerFile, withWriteLock } from '@polyforge/kernel';
import { configFile, ConfigConflict } from '@polyforge/settings';

const CHILD = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'lockchild.ts');

/** The running test's children: they end before the directory they write in goes. */
const children: ChildProcess[] = [];

function tmp(t: { after(fn: () => unknown): void }): string {
  const d = mkdtempSync(join(tmpdir(), 'c4-lock-'));
  t.after(async () => {
    for (const p of children.splice(0)) {
      p.kill('SIGKILL');
      await exited(p);
    }
    rmSync(d, { recursive: true, force: true });
  });
  return d;
}

/** Starts a lockchild and resolves once it printed want (its stdout so far). */
function child(args: string[], want: string): Promise<ChildProcess> {
  const p = spawn(process.execPath, ['--conditions=source', CHILD, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
  children.push(p);
  return new Promise((resolve, reject) => {
    let out = '';
    let err = '';
    p.stdout!.on('data', (c: Buffer) => {
      out += c.toString();
      if (out.includes(want)) resolve(p);
    });
    p.stderr!.on('data', (c: Buffer) => (err += c.toString()));
    p.on('exit', (code, sig) => reject(new Error(`lockchild ${args.join(' ')} exited ${code ?? sig} before "${want}": ${err}`)));
  });
}

function exited(p: ChildProcess): Promise<number | null> {
  if (p.exitCode !== null || p.signalCode !== null) return Promise.resolve(p.exitCode);
  return new Promise((resolve) => p.on('exit', (code) => resolve(code)));
}

function bootId(): string {
  try {
    return readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
  } catch {
    return '';
  }
}

test('withWriteLock: the lock dir holds this process\'s record while fn runs and is gone after, fn\'s throw included', { timeout: 10_000 }, async (t) => {
  const d = tmp(t);
  const file = join(d, 'cfg', 'polyforge', 'config.toml');
  const lock = writeLockDir(file);
  assert.equal(lock, file + '.wlock');
  const seen = await withWriteLock(file, () => readLockHolder(lock));
  assert.deepEqual(seen, selfHolder());
  assert.equal(seen!.pid, process.pid);
  assert.equal(existsSync(lock), false, 'the lock dir is removed after the write');
  assert.equal(statSync(dirname(file)).isDirectory(), true);
  await assert.rejects(withWriteLock(file, () => {
    throw new Error('boom');
  }), /boom/);
  assert.equal(existsSync(lock), false, 'a throwing fn releases too');
});

test('two processes bumping one config.toml counter through section CAS lose no update', { timeout: 120_000 }, async (t) => {
  const file = join(tmp(t), 'polyforge', 'config.toml');
  const config = configFile(file);
  const initial = config.read('host');
  const N = 80;
  const a = spawn(process.execPath, ['--conditions=source', CHILD, 'count', file, String(N)], { stdio: 'inherit' });
  const b = spawn(process.execPath, ['--conditions=source', CHILD, 'count', file, String(N)], { stdio: 'inherit' });
  children.push(a, b);
  assert.deepEqual(await Promise.all([exited(a), exited(b)]), [0, 0]);
  assert.equal(config.read().host.max_jobs, 2 * N);
  const before = readFileSync(file);
  await assert.rejects(config.update('host', { max_jobs: 1 }, initial), ConfigConflict);
  assert.deepEqual(readFileSync(file), before);
  assert.equal(existsSync(writeLockDir(file)), false);
});

test('a holder killed with SIGKILL leaves its lock behind; the next writer takes it over', { timeout: 30_000 }, async (t) => {
  const d = tmp(t);
  const file = join(d, 'polyforge', 'config.toml');
  const holder = await child(['hold', file], 'held');
  const lock = writeLockDir(file);
  assert.equal(readLockHolder(lock)!.pid, holder.pid);
  holder.kill('SIGKILL');
  await exited(holder);
  assert.equal(existsSync(lock), true, 'kill -9 leaves the lock dir');
  const config = configFile(file);
  await config.update('host', { max_jobs: 2 }, config.read('host'));
  assert.equal(config.read().host.max_jobs, 2);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(existsSync(lock), false);
});

test('a live holder is waited for (no takeover), and its release lets the waiter in', { timeout: 30_000 }, async (t) => {
  const d = tmp(t);
  const file = join(d, 'polyforge', 'config.toml');
  const holder = await child(['hold', file], 'held');
  // still held after 400 ms: the waiter gives up through its signal, nothing written
  await assert.rejects(withWriteLock(file, () => 'got it', { signal: AbortSignal.timeout(400) }), { name: /AbortError|TimeoutError/ });
  assert.equal(readLockHolder(writeLockDir(file))!.pid, holder.pid, 'a live holder keeps its lock');
  const config = configFile(file);
  const waiting = config.update('host', { max_jobs: 3 }, config.read('host'));
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(existsSync(file), false);
  holder.kill('SIGKILL');
  assert.equal((await waiting).value.max_jobs, 3);
});

test('stale records: a reused pid (other starttime), another boot, a zombie-free dead pid — each taken over', { timeout: 30_000 }, async (t) => {
  const d = tmp(t);
  const file = join(d, 'config.toml');
  const lock = writeLockDir(file);
  const me = selfHolder();
  const stranger = await child(['sleep'], 'up');
  const strangerAlive = { pid: stranger.pid!, starttime: '', boot: '' };
  const cases: [string, string][] = [
    ['reused pid', `${me.pid} 1 ${me.boot}\n`],
    ['another boot', `${stranger.pid} ${me.starttime === '' ? '' : readStart(stranger.pid!)} 00000000-0000-0000-0000-000000000000\n`],
    ['dead pid', `${2 ** 22 + 17} 5 ${me.boot}\n`],
  ];
  if (me.boot === '') cases.splice(1, 1);
  for (const [why, record] of cases) {
    mkdirSync(lock);
    writeFileSync(join(lock, LockOwnerFile), record);
    assert.equal(holderAlive(readLockHolder(lock)!), false, why);
    assert.equal(await withWriteLock(file, () => why), why, why);
    assert.equal(existsSync(lock), false, why);
  }
  assert.equal(holderAlive(strangerAlive), true, 'a live pid with no starttime on record is alive');
  assert.equal(holderAlive({ pid: stranger.pid!, starttime: readStart(stranger.pid!), boot: bootId() }), true);
});

function readStart(pid: number): string {
  try {
    const s = readFileSync(`/proc/${pid}/stat`, 'latin1');
    return s.slice(s.lastIndexOf(')') + 2).split(' ')[19]!;
  } catch {
    return '';
  }
}

test('an ownerless lock dir is waited for while young and taken over past its grace; a leftover break marker too', { timeout: 30_000 }, async (t) => {
  const d = tmp(t);
  const file = join(d, 'config.toml');
  const lock = writeLockDir(file);
  mkdirSync(lock);
  await assert.rejects(withWriteLock(file, () => 'young', { signal: AbortSignal.timeout(300) }), { name: /AbortError|TimeoutError/ });
  assert.equal(existsSync(lock), true, 'a young ownerless lock is someone between its mkdir and its record');
  const old = new Date(Date.now() - 60_000);
  utimesSync(lock, old, old);
  assert.equal(await withWriteLock(file, () => 'old'), 'old');
  assert.equal(existsSync(lock), false);
  // a breaker that died mid-takeover left its marker inside a stale lock
  mkdirSync(join(lock, 'break'), { recursive: true });
  writeFileSync(join(lock, LockOwnerFile), `${2 ** 22 + 19} 5 ${selfHolder().boot}\n`);
  utimesSync(join(lock, 'break'), old, old);
  assert.equal(await withWriteLock(file, () => 'marker'), 'marker');
  assert.equal(existsSync(lock), false);
});
