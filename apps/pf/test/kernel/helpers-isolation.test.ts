// Every in-process pf run of these tests stays off the machine's own config and host:
//
//   1. a test file that imports the kernel's run() is one of RUNNERS (or this one), and each runner calls
//      assertIsolated (../isolation.ts) on the run's env, after swapping process.env and before run();
//   2. that check refuses a run env at the machine's home, a socket under it, an unswapped process.env and a
//      missing HOME;
//   3. run() derives every path from the env it is handed, and each runner hands it a clean one: with the process
//      environment at a sentinel home (a config.toml that does not parse, a listening socket at every default
//      path), a run touches no file and no socket of it.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createServer, type Server } from 'node:net';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir, userInfo } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deadSocketPath, isolationDefects } from '../isolation.ts';
import { run } from '../../src/kernel/index.ts';
import { runPf, Sink } from '../helpers.ts';
import { runPf as doctorRun } from '../../../../conformance/doctor-runner.mts';

const T = { timeout: 60_000 };
const testDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');

type Ran = { code: number; stdout: string; stderr: string };
interface Runner {
  /** the module (relative to apps/pf/test) */
  file: string;
  call(argv: string[]): Promise<Ran>;
}

const tmp = (p: string) => fs.mkdtempSync(join(tmpdir(), p));

/** The in-process runners: every test that runs pf in process goes through one of these. */
const RUNNERS: Runner[] = [
  { file: 'helpers.ts', call: (argv) => runPf(argv, {}) },
  { file: '../../../conformance/doctor-runner.mts', call: (argv) => doctorRun(argv, {}) },
];

/** The files under dir (recursively) that are TypeScript. */
function tsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...tsFiles(p));
    else if (/\.m?ts$/.test(e.name)) out.push(p);
  }
  return out;
}

test('inventory: every in-process run of the kernel goes through a listed runner, and each runner asserts isolation before run()', T, () => {
  const importsRun = /^import\s*\{[^}]*\brun\b[^}]*\}\s*from\s*'[^']*src\/kernel(?:\/index\.ts|\/run\.ts)?'/m;
  const found = [testDir, resolve(testDir, '../../../packages/host/test'), resolve(testDir, '../../../conformance')].flatMap(tsFiles)
    .filter((f) => importsRun.test(fs.readFileSync(f, 'utf8'))).map((f) => relative(testDir, f)).sort();
  assert.deepEqual(found, [...RUNNERS.map((r) => r.file), 'kernel/helpers-isolation.test.ts'].sort(), 'a new in-process runner must be added to RUNNERS (and assert isolation)');
  for (const r of RUNNERS) {
    const src = fs.readFileSync(join(testDir, r.file), 'utf8');
    const body = src.slice(src.indexOf('export async function runPf('));
    const swap = body.indexOf('Object.assign(process.env,');
    const check = body.indexOf('assertIsolated(');
    const call = body.indexOf('await run(');
    assert.ok(swap >= 0 && check > swap && call > check, `${r.file}: runPf must swap process.env, then assertIsolated(env), then run()`);
  }
});

test('the check: the machine\'s home, a socket under it, an unswapped process.env and a missing HOME are refused; a temp env and a dead socket pass', T, () => {
  const home = resolve(userInfo().homedir);
  const t = tmp('t0fix-iso-check-');
  const saved = { ...process.env };
  const swap = (env: Record<string, string>) => {
    for (const k of Object.keys(process.env)) delete process.env[k];
    Object.assign(process.env, env);
  };
  try {
    const good = { PATH: '/usr/bin', HOME: join(t, 'home'), XDG_CONFIG_HOME: join(t, 'xdg') };
    swap(good);
    assert.deepEqual(isolationDefects(good, 'good'), []);
    const dead = { ...good, PF_DAEMON_SOCKET: deadSocketPath() };
    swap(dead);
    assert.deepEqual(isolationDefects(dead, 'dead socket'), []);
    const cases: [string, Record<string, string>, RegExp][] = [
      ['HOME at the machine\'s home', { ...good, HOME: home }, /HOME=.* is (outside the temp root|under the machine's home)/],
      ['config under the machine\'s home', { ...good, XDG_CONFIG_HOME: join(home, '.config') }, /XDG_CONFIG_HOME=.* is (outside the temp root|under the machine's home)/],
      ['data under the machine\'s home', { ...good, XDG_DATA_HOME: join(home, '.local', 'share') }, /XDG_DATA_HOME=.* is (outside the temp root|under the machine's home)/],
      ['the machine\'s default socket', { ...good, PF_DAEMON_SOCKET: join(home, '.local', 'share', 'polyforge', 'daemon.sock') }, /PF_DAEMON_SOCKET=.* is under the machine's home/],
      ['no HOME', { PATH: '/usr/bin' }, /HOME is unset/],
    ];
    for (const [name, env, want] of cases) {
      swap(env);
      const d = isolationDefects(env, name);
      assert.ok(d.some((l) => want.test(l)), `${name}: ${d.join('; ')}`);
    }
    // the run's env is temp, but process.env still carries another HOME: os.homedir() would answer it
    swap({ ...good, HOME: join(t, 'other') });
    const d = isolationDefects(good, 'unswapped');
    assert.ok(d.some((l) => /process\.env\.HOME=.* differs from the run's/.test(l)), d.join('; '));
  } finally {
    for (const k of Object.keys(process.env)) delete process.env[k];
    Object.assign(process.env, saved);
    fs.rmSync(t, { recursive: true, force: true });
  }
});

const WATCHED_SYNC = ['readFileSync', 'openSync', 'statSync', 'lstatSync', 'readdirSync', 'existsSync', 'accessSync', 'realpathSync', 'mkdirSync', 'writeFileSync', 'rmSync'] as const;
const WATCHED_ASYNC = ['readFile', 'open', 'stat', 'lstat', 'readdir', 'access', 'realpath', 'mkdir', 'writeFile', 'rm'] as const;

/** A config path: a polyforge config or data dir, a Host/Cell file, a socket. */
const configPath = (p: string) => /\/\.config(\/|$)|\/\.local\/share(\/|$)|\/polyforge\/config\.toml$|\.sock$/.test(p);

/** Records every fs path (sync and promises API) under one of roots (configOnly: only config paths); seen: every config path at all. */
function watchFs(roots: { root: string; configOnly: boolean }[]): { hits: string[]; seen: string[]; restore(): void } {
  const hits: string[] = [];
  const seen: string[] = [];
  const pathOf = (p: unknown) => (typeof p === 'string' ? p : p instanceof URL ? p.pathname : Buffer.isBuffer(p) ? p.toString() : '');
  const note = (name: string, p: unknown) => {
    const s = pathOf(p);
    if (s === '') return;
    const abs = resolve(s);
    if (configPath(abs)) seen.push(abs);
    for (const r of roots) if ((abs === r.root || abs.startsWith(r.root + '/')) && (!r.configOnly || configPath(abs))) hits.push(`${name} ${abs}`);
  };
  const restores: (() => void)[] = [];
  const patch = (mod: Record<string, unknown>, name: string, label: string) => {
    const orig = mod[name] as (...a: unknown[]) => unknown;
    mod[name] = function (this: unknown, ...a: unknown[]) {
      note(label, a[0]);
      return orig.apply(this, a);
    };
    restores.push(() => (mod[name] = orig));
  };
  for (const n of WATCHED_SYNC) patch(fs as unknown as Record<string, unknown>, n, n);
  for (const n of WATCHED_ASYNC) patch(fs.promises as unknown as Record<string, unknown>, n, 'promises.' + n);
  syncBuiltinESMExports();
  return {
    hits,
    seen,
    restore() {
      for (const r of restores) r();
      syncBuiltinESMExports();
    },
  };
}

/** A unix socket at path counting its dials (each closed at once). */
async function listener(path: string): Promise<{ server: Server; dials: () => number }> {
  let n = 0;
  const server = createServer((c) => {
    n++;
    c.destroy();
  });
  await new Promise<void>((res, rej) => server.once('error', rej).listen(path, () => res()));
  return { server, dials: () => n };
}

/** Runs each argv while the process environment points at the sentinel home, then checks that nothing of it was touched. */
async function underSentinel(argvs: string[][], call: (argv: string[]) => Promise<Ran>): Promise<{ runs: Ran[]; seen: string[] }> {
  const machineHome = resolve(userInfo().homedir);
  const s = fs.realpathSync(tmp('t0fix-iso-sentinel-'));
  for (const d of ['home/.config/polyforge', 'xdg/polyforge', 'data', 'xdg-data/polyforge', 'home/.local/share/polyforge']) fs.mkdirSync(join(s, d), { recursive: true });
  for (const d of ['home/.config', 'xdg']) fs.writeFileSync(join(s, d, 'polyforge', 'config.toml'), 'server = "http://sentinel.invalid"\n[[[ this file must never be read\n');
  const socks = await Promise.all(['pf.sock', 'data/daemon.sock', 'home/.local/share/polyforge/daemon.sock', 'xdg-data/polyforge/daemon.sock'].map((p) => listener(join(s, p))));
  const saved = { ...process.env };
  Object.assign(process.env, {
    HOME: join(s, 'home'), XDG_CONFIG_HOME: join(s, 'xdg'), XDG_DATA_HOME: join(s, 'xdg-data'), POLYFORGE_DATA_DIR: join(s, 'data'), PF_DAEMON_SOCKET: join(s, 'pf.sock'), PF_USER_ID: 'sentinel-user',
  });
  const roots = [{ root: s, configOnly: false }];
  if (machineHome !== '/') roots.push({ root: machineHome, configOnly: true });
  const watch = watchFs(roots);
  const runs: Ran[] = [];
  try {
    for (const argv of argvs) runs.push(await call(argv));
  } finally {
    watch.restore();
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
    await Promise.all(socks.map((x) => new Promise((res) => x.server.close(res))));
    fs.rmSync(s, { recursive: true, force: true });
  }
  assert.deepEqual(watch.hits, [], 'no fs call under the sentinel, no config path under the machine\'s home');
  assert.deepEqual(socks.map((x) => x.dials()), [0, 0, 0, 0], 'no dial of a sentinel socket');
  runs.forEach((r, i) => assert.doesNotMatch(r.stdout + r.stderr, /sentinel/, argvs[i]!.join(' ')));
  return { runs, seen: watch.seen };
}

test('run() reads the HOME, config and socket of the env it is handed, not of the process', T, async () => {
  const good = tmp('t0fix-iso-good-');
  const ws = join(good, 'ws');
  const path = join(good, '.config', 'polyforge', 'config.toml');
  for (const d of [ws, dirname(path)]) fs.mkdirSync(d, { recursive: true });
  // the workspace as an owner may write it: under ~
  fs.writeFileSync(path, '[hub.blue]\nserver = "http://127.0.0.1:9"\n[workspace."~/ws"]\nname = "test"\n[workspace."~/ws".project.alpha]\nhub = "blue"\n', { mode: 0o600 });
  try {
    const { runs: [list, ...sent] } = await underSentinel([['workflows', 'list'], ['--json', 'watch', '--host'], ['queue', '--project', 'alpha']], async (argv) => {
      const [out, err] = [new Sink(), new Sink()];
      const code = await run(argv, { stdin: { readAll: () => Buffer.alloc(0) }, stdout: out, stderr: err, env: { PATH: process.env.PATH ?? '', HOME: good }, cwd: ws });
      return { code, stdout: out.text(), stderr: err.text() };
    });
    assert.equal(list!.code, 0, list!.stderr);
    assert.equal(JSON.parse(list!.stdout).daemon_reachable, false);
    for (const r of sent) {
      assert.equal(r.code, 1, r.stderr);
      assert.ok(r.stderr.includes(join(good, '.local', 'share', 'polyforge', 'daemon.sock')), r.stderr);
    }
  } finally {
    fs.rmSync(good, { recursive: true, force: true });
  }
});

for (const r of RUNNERS) {
  test(`${r.file} runPf: under a sentinel process environment the run touches no sentinel or machine-home config, dials no sentinel socket, and names a temp socket`, T, async () => {
    const { runs: [list, status], seen } = await underSentinel([['workflows', 'list'], ['--json', 'watch', '--host']], r.call);
    // the watch is not blind: the run read its own config, inside the temp root
    const inTemp = (p: string) => [resolve(tmpdir()), fs.realpathSync(tmpdir())].some((t) => p.startsWith(t + '/'));
    assert.ok(seen.some((p) => p.endsWith('/polyforge/config.toml') && inTemp(p)), `no config read observed: ${seen.join(', ')}`);
    assert.equal(list!.code, 0, list!.stderr);
    assert.equal(JSON.parse(list!.stdout).daemon_reachable, false);
    assert.equal(status!.code, 1, status!.stderr);
    const sock = /^pf: Get "http:\/\/daemon\/status": dial unix (.*?): connect:/.exec(status!.stderr)?.[1] ?? '';
    assert.ok(sock !== '' && inTemp(resolve(sock)), `socket ${sock} is not inside the temp root:\n${status!.stderr}`);
  });
}
