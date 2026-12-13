// home.test.ts — an in-process run() derives every path from the env it is
// handed, never from the test process's own (polyforge#286 dev.29 CDEDUP
// item 7, the E3 incident: a test calling run() with a temporary HOME read
// the machine's real configuration and reached its real station).
//
// The process environment points at a sentinel home (an unparseable
// config.toml under $HOME/.config and $XDG_CONFIG_HOME, a listening socket at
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
import { configFile } from '@polyforge/settings';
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
  fs.writeFileSync(join(sentinel, '.config', 'polyforge', 'config.toml'), poison);
  fs.writeFileSync(join(sentinel, 'xdg', 'polyforge', 'config.toml'), poison);
  const socks = await Promise.all([join(sentinel, '.local', 'share', 'polyforge', 'daemon.sock'), join(sentinel, 'data', 'daemon.sock'), join(sentinel, 'pf.sock')].map(listener));
  fs.mkdirSync(join(good, '.config', 'polyforge'), { recursive: true });
  fs.mkdirSync(join(good, 'ws'));
  const path = join(good, '.config', 'polyforge', 'config.toml');
  const file = configFile(path);
  const hub = { hub: 'blue' };
  const ws = { workspace: join(good, 'ws') };
  await file.update(hub, { server: 'http://127.0.0.1:9' }, file.read(hub));
  await file.update(ws, { name: 'test', project: { alpha: hub } }, file.read(ws));
  // The writer canonicalizes keys; exercise home expansion on an operator-edited file.
  fs.writeFileSync(path, fs.readFileSync(path, 'utf8').replaceAll(ws.workspace, '~/ws'));
  const env = { PATH: process.env.PATH ?? '', HOME: good };

  const saved = { ...process.env };
  Object.assign(process.env, {
    HOME: sentinel, XDG_CONFIG_HOME: join(sentinel, 'xdg'), POLYFORGE_DATA_DIR: join(sentinel, 'data'), PF_DAEMON_SOCKET: join(sentinel, 'pf.sock'), PF_USER_ID: 'sentinel-user',
  });
  const runs: { argv: string[]; code: number; stdout: string; stderr: string }[] = [];
  let watch: ReturnType<typeof watchFs> | undefined;
  try {
    watch = watchFs(sentinel);
    for (const argv of [['workflows', 'list'], ['--json', 'watch', '--host'], ['queue', '--project', 'alpha']]) {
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
    assert.equal(runs[0]!.code, 0, runs[0]!.stderr);
    const listing = JSON.parse(runs[0]!.stdout);
    assert.equal(listing.workspace, ws.workspace);
    assert.deepEqual(listing.projects, ['alpha']);
    for (const r of runs.slice(1)) {
      assert.equal(r.code, 1, r.stderr);
      assert.ok(r.stderr.includes(join(good, '.local', 'share', 'polyforge', 'daemon.sock')), r.stderr);
    }
  } finally {
    fs.rmSync(sentinel, { recursive: true, force: true });
    fs.rmSync(good, { recursive: true, force: true });
  }
});
