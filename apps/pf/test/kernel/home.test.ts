// home.test.ts — an in-process run() derives every path from the env it is
// handed, never from the test process's own (polyforge#286 dev.29 CDEDUP
// item 7, the E3 incident: a test calling run() with a temporary HOME read
// the machine's real cli.toml and reached its real station).
//
// The process environment points at a sentinel home (an unparseable
// cli.toml under $HOME/.config and $XDG_CONFIG_HOME, a listening socket at
// every default and overlay socket path); the env handed to run() points
// at a clean temporary home. Every filesystem call and every socket dial
// is watched: none may touch the sentinel.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createServer, type Server } from 'node:net';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { run } from '../../src/kernel/index.ts';
import { Sink } from './helpers.ts';

const WATCHED = ['readFileSync', 'openSync', 'statSync', 'lstatSync', 'readdirSync', 'existsSync', 'accessSync', 'realpathSync', 'mkdirSync', 'writeFileSync', 'rmSync'] as const;

/** Records every path argument under root that a watched fs function sees; restore() puts the originals back. */
function watchFs(root: string): { hits: string[]; restore(): void } {
  const hits: string[] = [];
  const mod = fs as unknown as Record<string, (...a: unknown[]) => unknown>;
  const saved = new Map<string, (...a: unknown[]) => unknown>();
  for (const name of WATCHED) {
    const orig = mod[name]!;
    saved.set(name, orig);
    mod[name] = function (this: unknown, ...a: unknown[]) {
      const p = a[0];
      const s = typeof p === 'string' ? p : p instanceof URL ? p.pathname : Buffer.isBuffer(p) ? p.toString() : '';
      if (s.startsWith(root)) hits.push(`${name} ${s}`);
      return orig.apply(this, a);
    };
  }
  syncBuiltinESMExports();
  return {
    hits,
    restore() {
      for (const [name, orig] of saved) mod[name] = orig;
      syncBuiltinESMExports();
    },
  };
}

/** A unix socket at path counting the dials it gets (each is closed at once). */
async function listener(path: string): Promise<{ server: Server; dials: () => number }> {
  let n = 0;
  const server = createServer((c) => {
    n++;
    c.destroy();
  });
  await new Promise<void>((res, rej) => server.once('error', rej).listen(path, () => res()));
  return { server, dials: () => n };
}

test('run: an in-process invocation reads the HOME, XDG and socket env it is given, never the process\'s (sentinel home)', { timeout: 30_000 }, async () => {
  const sentinel = fs.mkdtempSync(join(tmpdir(), 'cdedup-sentinel-home-'));
  const good = fs.mkdtempSync(join(tmpdir(), 'cdedup-good-home-'));
  const poison = 'server = "http://sentinel.invalid"\n[[[ this file must never be read\n';
  for (const d of [join(sentinel, '.config', 'polyforge'), join(sentinel, 'xdg', 'polyforge'), join(sentinel, 'data'), join(sentinel, '.local', 'share', 'polyforge')]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(join(sentinel, '.config', 'polyforge', 'cli.toml'), poison);
  fs.writeFileSync(join(sentinel, 'xdg', 'polyforge', 'cli.toml'), poison);
  const socks = await Promise.all([join(sentinel, '.local', 'share', 'polyforge', 'daemon.sock'), join(sentinel, 'data', 'daemon.sock'), join(sentinel, 'pf.sock')].map(listener));
  // the clean home the run is handed: a valid Host file mapping ~/ws (the ~ expands to this home)
  fs.mkdirSync(join(good, '.config', 'polyforge'), { recursive: true });
  fs.mkdirSync(join(good, 'ws'));
  fs.writeFileSync(join(good, '.config', 'polyforge', 'cli.toml'), 'server = "http://127.0.0.1:9"\n\n[workspace."~/ws"]\nprojects = ["alpha"]\n');
  const env = { PATH: process.env.PATH ?? '', HOME: good };

  const saved = { ...process.env };
  Object.assign(process.env, {
    HOME: sentinel, XDG_CONFIG_HOME: join(sentinel, 'xdg'), POLYFORGE_DATA_DIR: join(sentinel, 'data'), PF_DAEMON_SOCKET: join(sentinel, 'pf.sock'), PF_USER_ID: 'sentinel-user',
  });
  const runs: { argv: string[]; code: number; stdout: string; stderr: string }[] = [];
  let watch: ReturnType<typeof watchFs> | undefined;
  try {
    watch = watchFs(sentinel);
    for (const argv of [['config', 'get', 'server'], ['config', 'list'], ['--json', 'ops', 'status'], ['queue', '--project', 'alpha'], ['workflows']]) {
      const out = new Sink();
      const err = new Sink();
      const code = await run(argv, { stdin: { readAll: () => Buffer.alloc(0) }, stdout: out, stderr: err, env, cwd: join(good, 'ws') });
      runs.push({ argv, code, stdout: out.text(), stderr: err.text() });
    }
  } finally {
    watch?.restore();
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
    await Promise.all(socks.map((s) => new Promise((res) => s.server.close(res))));
  }
  try {
    assert.deepEqual(watch!.hits, [], 'no filesystem call under the sentinel home');
    assert.deepEqual(socks.map((s) => s.dials()), [0, 0, 0], 'no dial of a sentinel socket');
    for (const r of runs) assert.ok(!(r.stdout + r.stderr).includes(sentinel) && !(r.stdout + r.stderr).includes('sentinel'), `${r.argv.join(' ')}: ${r.stdout}${r.stderr}`);
    // the given home answers: its Host file, and its default socket (nothing listens there)
    assert.equal(runs[0]!.code, 0, runs[0]!.stderr);
    assert.equal(runs[0]!.stdout, 'server = http://127.0.0.1:9 (source: file)\n');
    // the ~ of a workspace key expands to the given home; the default socket is the given home's
    assert.ok(runs[1]!.stdout.includes(`[workspace."${join(good, 'ws')}"] projects = [alpha] (source: file`), runs[1]!.stdout);
    assert.ok(runs[1]!.stdout.includes(`daemon_socket = ${join(good, '.local', 'share', 'polyforge', 'daemon.sock')} (source: default`), runs[1]!.stdout);
    for (const i of [2, 3, 4]) assert.ok(runs[i]!.stderr.includes(join(good, '.local', 'share', 'polyforge', 'daemon.sock')) || runs[i]!.code === 0, runs[i]!.stderr);
  } finally {
    fs.rmSync(sentinel, { recursive: true, force: true });
    fs.rmSync(good, { recursive: true, force: true });
  }
});
