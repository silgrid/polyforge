import { editWorkspaceYAMLFile } from '@polyforge/workspace';
// writelock.test.ts — F16 / R1: the config files' cross-process writer lock (polyforge#286 dev.29 C4).
// Real processes: two writers bumping one counter lose no update; a holder killed with SIGKILL leaves a
// lock the next writer takes over; a live holder is waited for; a reused pid, another boot, an ownerless
// lock past its grace and a leftover break marker are stale. The lock directory never lingers and the
// workspace layout check never reports it.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { selfHolder, writeLockDir, holderAlive, readLockHolder, LockOwnerFile, withWriteLock } from '@polyforge/kernel';
import { editConfigFile, withConfigWriter } from '../../../../packages/settings/src/index.ts';
import { strayEntries } from '../../../../packages/workspace/src/index.ts';

const CHILD = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'lockchild.ts');

function tmp(t: { after(fn: () => void): void }): string {
  const d = mkdtempSync(join(tmpdir(), 'c4-lock-'));
  t.after(() => rmSync(d, { recursive: true, force: true }));
  return d;
}

/** Starts a lockchild and resolves once it printed want (its stdout so far). */
function child(t: { after(fn: () => void): void }, args: string[], want: string): Promise<ChildProcess> {
  const p = spawn(process.execPath, ['--conditions=source', CHILD, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(() => {
    if (p.exitCode === null && p.signalCode === null) p.kill('SIGKILL');
  });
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

test('writeLockDir: <file>.wlock for a cli.toml, .polyforge.wlock beside a workspace yaml — never Go\'s flock names', { timeout: 5_000 }, () => {
  assert.equal(writeLockDir('/c/polyforge/cli.toml'), '/c/polyforge/cli.toml.wlock');
  assert.equal(writeLockDir('/c/polyforge/cli-alpha.toml'), '/c/polyforge/cli-alpha.toml.wlock');
  assert.equal(writeLockDir('/w/ws/.polyforge.yaml'), '/w/ws/.polyforge.wlock');
  for (const p of ['/c/polyforge/cli.toml', '/w/ws/.polyforge.yaml']) {
    assert.notEqual(writeLockDir(p), p + '.lock');
    assert.notEqual(writeLockDir(p), '/w/ws/.polyforge.lock');
  }
});

test('withWriteLock: the lock dir holds this process\'s record while fn runs and is gone after, fn\'s throw included', { timeout: 10_000 }, async (t) => {
  const d = tmp(t);
  const file = join(d, 'cfg', 'polyforge', 'cli.toml');
  const lock = writeLockDir(file);
  const seen = await withWriteLock(file, () => readLockHolder(lock));
  assert.deepEqual(seen, selfHolder());
  assert.equal(seen!.pid, process.pid);
  assert.equal(existsSync(lock), false, 'the lock dir is removed after the write');
  // the cli.toml's directory is created 0o755 the way Go's lockConfigFile did
  assert.equal(statSync(dirname(file)).isDirectory(), true);
  await assert.rejects(withWriteLock(file, () => {
    throw new Error('boom');
  }), /boom/);
  assert.equal(existsSync(lock), false, 'a throwing fn releases too');
  // a workspace's directory is never created
  await assert.rejects(withWriteLock(join(d, 'nope', '.polyforge.yaml'), () => 1), /mkdir .*\.polyforge\.wlock: no such file or directory/);
  assert.equal(existsSync(join(d, 'nope')), false);
});

test('two processes bumping one cli.toml counter through editConfigFile lose no update', { timeout: 120_000 }, async (t) => {
  const d = tmp(t);
  const file = join(d, 'polyforge', 'cli.toml');
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, 'user_id = "0"\n');
  const N = 80;
  const a = spawn(process.execPath, ['--conditions=source', CHILD, 'count', file, String(N)], { stdio: 'inherit' });
  const b = spawn(process.execPath, ['--conditions=source', CHILD, 'count', file, String(N)], { stdio: 'inherit' });
  t.after(() => {
    for (const p of [a, b]) if (p.exitCode === null) p.kill('SIGKILL');
  });
  assert.deepEqual(await Promise.all([exited(a), exited(b)]), [0, 0]);
  assert.equal(readFileSync(file, 'utf8'), `user_id = "${2 * N}"\n`);
  assert.equal(existsSync(writeLockDir(file)), false);
});

test('a holder killed with SIGKILL leaves its lock behind; the next writer takes it over', { timeout: 30_000 }, async (t) => {
  const d = tmp(t);
  const file = join(d, 'polyforge', 'cli.toml');
  const holder = await child(t, ['hold', file], 'held');
  const lock = writeLockDir(file);
  assert.equal(readLockHolder(lock)!.pid, holder.pid);
  holder.kill('SIGKILL');
  await exited(holder);
  assert.equal(existsSync(lock), true, 'kill -9 leaves the lock dir');
  await editConfigFile(file, (text) => text + 'user_id = "after-crash"\n');
  assert.equal(readFileSync(file, 'utf8'), 'user_id = "after-crash"\n');
  assert.equal(existsSync(lock), false);
});

test('a live holder is waited for (no takeover), and its release lets the waiter in', { timeout: 30_000 }, async (t) => {
  const d = tmp(t);
  const file = join(d, 'polyforge', 'cli.toml');
  const holder = await child(t, ['hold', file], 'held');
  // still held after 400 ms: the waiter gives up through its signal, nothing written
  await assert.rejects(withWriteLock(file, () => 'got it', { signal: AbortSignal.timeout(400) }), { name: /AbortError|TimeoutError/ });
  assert.equal(readLockHolder(writeLockDir(file))!.pid, holder.pid, 'a live holder keeps its lock');
  const waiting = withConfigWriter(file, () => 'got it');
  await new Promise((r) => setTimeout(r, 200));
  holder.kill('SIGKILL');
  assert.equal(await waiting, 'got it');
});

test('stale records: a reused pid (other starttime), another boot, a zombie-free dead pid — each taken over', { timeout: 30_000 }, async (t) => {
  const d = tmp(t);
  const file = join(d, 'cli.toml');
  const lock = writeLockDir(file);
  const me = selfHolder();
  const stranger = await child(t, ['sleep'], 'up');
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
  const file = join(d, 'cli.toml');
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

test('the workspace yaml writer: locked under .polyforge.wlock, never reported by the layout check, gone after', { timeout: 30_000 }, async (t) => {
  const ws = tmp(t);
  const yaml = join(ws, '.polyforge.yaml');
  const holder = await child(t, ['hold', yaml], 'held');
  assert.equal(existsSync(join(ws, '.polyforge.wlock')), true);
  assert.deepEqual(strayEntries(ws), [], 'pf doctor never lists the lock dir');
  const writing = editWorkspaceYAMLFile(ws, (text) => text + 'steps:\n  p:\n    default:\n      models: ["pi:a/b"]\n');
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(existsSync(yaml), false, 'the writer waits for the live holder');
  holder.kill('SIGKILL');
  await writing;
  assert.equal(readFileSync(yaml, 'utf8'), 'steps:\n  p:\n    default:\n      models: ["pi:a/b"]\n');
  assert.equal(statSync(yaml).mode & 0o777, 0o644);
  assert.equal(existsSync(join(ws, '.polyforge.wlock')), false);
});
