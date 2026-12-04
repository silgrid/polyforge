// cli-lock.test.ts — the brief's red/green slices through a real bin/pf (polyforge#286 dev.29 C4, F16/R1):
// concurrent `pf config set` processes lose no update; a writer waits for a live lock holder and lands on
// top of its write; a lock left by a holder killed with SIGKILL is taken over by the next `pf config set`;
// a stale --expect-hash answers the CORE-409 envelope and writes nothing. C4_PF=<bin> replays the slices
// against another build (the red run used the freeze-state build, whose config verb is not there yet).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { withWriteLock, writeLockDir } from '@polyforge/pf-core/config';

const here = dirname(fileURLToPath(import.meta.url));
const pkg = join(here, '..', '..');
const CHILD = join(here, 'fixtures', 'lockchild.ts');
const dir = mkdtempSync(join(tmpdir(), 'c4-cli-'));
test.after(() => rmSync(dir, { recursive: true, force: true }));

let bin = process.env.C4_PF ?? '';
function pfBin(): string {
  if (bin === '') {
    bin = join(dir, 'pf');
    const r = spawnSync(process.execPath, [join(pkg, 'scripts', 'build.mjs'), '--outfile', bin], { cwd: pkg, encoding: 'utf8', env: { PATH: process.env.PATH! } });
    assert.equal(r.status, 0, r.stderr);
  }
  return bin;
}

/** A hermetic environment: HOME, XDG and the data dir in a temp dir, no station socket. */
function hermetic(): Record<string, string> {
  const root = mkdtempSync(join(dir, 'env-'));
  for (const d of ['home', 'xdg', 'data']) mkdirSync(join(root, d));
  return { PATH: process.env.PATH!, HOME: join(root, 'home'), XDG_CONFIG_HOME: join(root, 'xdg'), POLYFORGE_DATA_DIR: join(root, 'data'), PF_DAEMON_SOCKET: join(root, 'data', 'none.sock') };
}

interface Ran {
  code: number | null;
  stdout: string;
  stderr: string;
}

function pf(args: string[], env: Record<string, string>): { child: ChildProcess; done: Promise<Ran> } {
  const child = spawn(process.execPath, [pfBin(), ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  child.stdout!.on('data', (c: Buffer) => (stdout += c.toString()));
  child.stderr!.on('data', (c: Buffer) => (stderr += c.toString()));
  const done = new Promise<Ran>((resolve) => child.on('close', (code) => resolve({ code, stdout, stderr })));
  return { child, done };
}

const DAEMON_KEYS: [string, string, string][] = [
  ['step_timeout', '1h', 'step_timeout = "1h"'],
  ['stall_window', '2m', 'stall_window = "2m"'],
  ['heartbeat_every', '30s', 'heartbeat_every = "30s"'],
  ['machine_id', 'm-c4', 'machine_id = "m-c4"'],
  ['command_path', '/usr/local/bin', 'command_path = "/usr/local/bin"'],
  ['max_concurrent_jobs', '3', 'max_concurrent_jobs = 3'],
  ['cell_max_concurrent_jobs', '2', 'cell_max_concurrent_jobs = 2'],
  ['slow_model_median_latency', '90s', 'slow_model_median_latency = "90s"'],
];

test('eight `pf config set` processes at once, each a different key: every key lands (no lost update)', { timeout: 120_000 }, async () => {
  for (let round = 0; round < 3; round++) {
    const env = hermetic();
    const file = join(env.XDG_CONFIG_HOME!, 'polyforge', 'cli.toml');
    mkdirSync(dirname(file));
    writeFileSync(file, 'server = "http://hub:1"\n', { mode: 0o600 });
    const runs = DAEMON_KEYS.map(([k, v]) => pf(['config', 'set', k, v], env));
    const results = await Promise.all(runs.map((r) => r.done));
    for (const r of results) assert.equal(r.code, 0, r.stderr);
    const text = readFileSync(file, 'utf8');
    for (const [, , line] of DAEMON_KEYS) assert.ok(text.includes(line + '\n'), `round ${round}: ${line} lost:\n${text}`);
    assert.equal(existsSync(writeLockDir(file)), false);
  }
});

test('`pf config set` waits for a live lock holder and lands on top of the holder\'s write', { timeout: 60_000 }, async () => {
  const env = hermetic();
  const file = join(env.XDG_CONFIG_HOME!, 'polyforge', 'cli.toml');
  mkdirSync(dirname(file));
  writeFileSync(file, 'server = "http://hub:1"\n', { mode: 0o600 });
  let writer!: { child: ChildProcess; done: Promise<Ran> };
  await withWriteLock(file, async () => {
    writer = pf(['config', 'set', 'user_id', 'usr_waiter'], env);
    await new Promise((r) => setTimeout(r, 700));
    assert.equal(writer.child.exitCode, null, 'the writer is still waiting for the lock');
    writeFileSync(file, 'server = "http://held:2"\n', { mode: 0o600 }); // the holder's own write
  });
  const r = await writer.done;
  assert.equal(r.code, 0, r.stderr);
  assert.equal(readFileSync(file, 'utf8'), 'server = "http://held:2"\nuser_id = "usr_waiter"\n');
});

test('a lock left by a holder killed with SIGKILL is taken over by the next `pf config set`', { timeout: 60_000 }, async () => {
  const env = hermetic();
  const file = join(env.XDG_CONFIG_HOME!, 'polyforge', 'cli.toml');
  const holder = spawn(process.execPath, ['--conditions=source', CHILD, 'hold', file], { stdio: ['ignore', 'pipe', 'inherit'] });
  try {
    await new Promise<void>((resolve, reject) => {
      holder.stdout!.on('data', (c: Buffer) => c.toString().includes('held') && resolve());
      holder.on('exit', () => reject(new Error('holder exited early')));
    });
    holder.kill('SIGKILL');
    await new Promise((r) => holder.on('close', r));
  } finally {
    if (holder.exitCode === null && holder.signalCode === null) holder.kill('SIGKILL');
  }
  assert.equal(existsSync(writeLockDir(file)), true, 'kill -9 leaves the lock dir');
  const r = await pf(['config', 'set', 'user_id', 'usr_after'], env).done;
  assert.equal(r.code, 0, r.stderr);
  assert.equal(readFileSync(file, 'utf8'), 'user_id = "usr_after"\n');
  assert.equal(existsSync(writeLockDir(file)), false);
});

test('a stale --expect-hash: the CORE-409 envelope (--json) / line, exit 1, nothing written', { timeout: 60_000 }, async () => {
  const env = hermetic();
  const file = join(env.XDG_CONFIG_HOME!, 'polyforge', 'cli.toml');
  mkdirSync(dirname(file));
  const text = 'server = "http://hub:1"\napi_key = "k"\nuser_id = "usr_1"\n';
  writeFileSync(file, text, { mode: 0o600 });
  const stale = '0'.repeat(64);
  const j = await pf(['--json', 'config', 'set', 'user_id', 'usr_2', '--expect-hash', stale], env).done;
  assert.equal(j.code, 1);
  assert.equal(j.stdout, '');
  const env409 = JSON.parse(j.stderr) as { code: string; detail: string; extra: { diff: { key: string; current?: unknown; changed?: boolean }[] } };
  assert.equal(env409.code, 'CORE-409');
  assert.match(env409.detail, /^the file changed since it was read: /);
  assert.ok(env409.detail.includes('server: current http://hub:1') && env409.detail.includes('user_id: current usr_1') && env409.detail.endsWith('api_key: changed (value redacted)'), env409.detail);
  assert.deepEqual(env409.extra.diff.at(-1), { key: 'api_key', changed: true });
  assert.ok(!j.stderr.includes('"k"'), 'the api key never reaches the refusal');
  const h = await pf(['config', 'set', 'user_id', 'usr_2', '--expect-hash', stale], env).done;
  assert.equal(h.code, 1);
  assert.match(h.stderr, /^pf: CORE-409: the file changed since it was read: /);
  assert.equal(readFileSync(file, 'utf8'), text, 'nothing was written');
  // the current hash lands
  const cur = createHash('sha256').update(readFileSync(file)).digest('hex');
  const ok = await pf(['config', 'set', 'user_id', 'usr_2', '--expect-hash', cur], env).done;
  assert.equal(ok.code, 0, ok.stderr);
  assert.equal(readFileSync(file, 'utf8'), text.replace('usr_1', 'usr_2'));
});
