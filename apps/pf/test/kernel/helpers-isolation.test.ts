// helpers-isolation.test.ts — every in-process pf runner of this package's tests is isolated (polyforge#286
// dev.29 T0FIX; the E3 incident). home.test.ts pins that the kernel's run() reads the env it is handed; this
// file pins the RUNNERS — the helpers that hand it one:
//
//   1. the inventory: a test file that imports the kernel's run is one of RUNNERS (or home.test.ts, which
//      calls run() against a sentinel by design), and each runner calls assertIsolated (../isolation.ts) on
//      the run's env, after swapping process.env and before run();
//   2. the check itself: a run env at the machine's home, a socket under it, an unswapped process.env, a
//      missing HOME are refused; a temp env and a dead socket path pass;
//   3. each runner, as its callers call it, under a sentinel process environment (HOME, XDG_CONFIG_HOME,
//      XDG_DATA_HOME, POLYFORGE_DATA_DIR and PF_DAEMON_SOCKET at a sentinel dir with a poisoned config.toml and a
//      listening socket at every default path): a local listing and a host status request touch nothing of
//      the sentinel, read no config path under the machine's home (os.userInfo().homedir), dial no sentinel
//      socket, and name a daemon socket inside the temp root.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createServer, type Server } from 'node:net';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir, userInfo } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isolationDefects } from '../isolation.ts';
import { runPf as kernelRun } from './helpers.ts';
import { runPf as adminRun } from '../verbs-admin/helpers.ts';
import { runPf as stepRun } from '../verbs-step/station.ts';
import { runPf as doctorRun } from '../../../../conformance/doctor-runner.mts';
import { runPf as fileRun, scratch } from '../verbs-file/helpers.ts';

const T = { timeout: 60_000 };
const testDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');

type Ran = { code: number; stdout: string; stderr: string };
interface Runner {
  /** the module (relative to apps/pf/test) */
  file: string;
  /** one run as the runner's callers make it: the env their fixtures build */
  call(argv: string[]): Promise<Ran>;
}

const tmp = (p: string) => fs.mkdtempSync(join(tmpdir(), p));

/** The in-process runners: every test that runs pf in process goes through one of these. */
const RUNNERS: Runner[] = [
  { file: 'kernel/helpers.ts', call: (argv) => kernelRun(argv, {}) },
  { file: 'verbs-admin/helpers.ts', call: (argv) => adminRun(argv, {}) },
  { file: 'verbs-step/station.ts', call: (argv) => stepRun(argv, {}) },
  {
    file: '../../../conformance/doctor-runner.mts',
    call: async (argv) => {
      // the doctor tests' machine(): HOME, XDG_CONFIG_HOME and the data dir in one temp root
      const root = tmp('t0fix-iso-doctor-');
      try {
        for (const d of ['home', 'xdg', 'data']) fs.mkdirSync(join(root, d));
        return await doctorRun(argv, { HOME: join(root, 'home'), XDG_CONFIG_HOME: join(root, 'xdg'), POLYFORGE_DATA_DIR: join(root, 'data') });
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    },
  },
  {
    file: 'verbs-file/helpers.ts',
    call: async (argv) => {
      const s = await scratch();
      try {
        return await fileRun(argv, s.env, { cwd: s.ws });
      } finally {
        s.cleanup();
      }
    },
  },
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
  assert.deepEqual(found, [...RUNNERS.map((r) => r.file), 'kernel/home.test.ts'].sort(), 'a new in-process runner must be added to RUNNERS (and assert isolation)');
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
    const dead = { ...good, PF_DAEMON_SOCKET: '/nonexistent/polyforge.sock' };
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

for (const r of RUNNERS) {
  test(`${r.file} runPf: under a sentinel process environment the run touches no sentinel or machine-home config, dials no sentinel socket, and names a temp socket`, T, async () => {
    const machineHome = resolve(userInfo().homedir);
    const s = fs.realpathSync(tmp('t0fix-iso-sentinel-'));
    const poison = 'server = "http://sentinel.invalid"\n[[[ this file must never be read\n';
    for (const d of ['home/.config/polyforge', 'xdg/polyforge', 'data', 'xdg-data/polyforge', 'home/.local/share/polyforge']) fs.mkdirSync(join(s, d), { recursive: true });
    fs.writeFileSync(join(s, 'home', '.config', 'polyforge', 'config.toml'), poison);
    fs.writeFileSync(join(s, 'xdg', 'polyforge', 'config.toml'), poison);
    const socks = await Promise.all(
      [join(s, 'pf.sock'), join(s, 'data', 'daemon.sock'), join(s, 'home', '.local', 'share', 'polyforge', 'daemon.sock'), join(s, 'xdg-data', 'polyforge', 'daemon.sock')].map(listener),
    );
    const saved = { ...process.env };
    Object.assign(process.env, {
      HOME: join(s, 'home'), XDG_CONFIG_HOME: join(s, 'xdg'), XDG_DATA_HOME: join(s, 'xdg-data'), POLYFORGE_DATA_DIR: join(s, 'data'), PF_DAEMON_SOCKET: join(s, 'pf.sock'),
    });
    const roots = [{ root: s, configOnly: false }];
    if (machineHome !== '/') roots.push({ root: machineHome, configOnly: true });
    let watch: ReturnType<typeof watchFs> | undefined;
    const runs: (Ran & { argv: string[] })[] = [];
    try {
      watch = watchFs(roots);
      for (const argv of [['workflows', 'list'], ['--json', 'watch', '--host']]) runs.push({ argv, ...(await r.call(argv)) });
    } finally {
      watch?.restore();
      for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
      Object.assign(process.env, saved);
      await Promise.all(socks.map((x) => new Promise((res) => x.server.close(res))));
      fs.rmSync(s, { recursive: true, force: true });
    }
    // the watch is not blind: the run read its own config, inside the temp root
    const tmpRoots = [resolve(tmpdir()), fs.realpathSync(tmpdir())];
    assert.ok(watch!.seen.some((p) => p.endsWith('/polyforge/config.toml') && tmpRoots.some((t) => p.startsWith(t + '/'))), `no config read observed: ${watch!.seen.join(', ')}`);
    assert.deepEqual(watch!.hits, [], 'no fs call under the sentinel, no config path under the machine\'s home');
    assert.deepEqual(socks.map((x) => x.dials()), [0, 0, 0, 0], 'no dial of a sentinel socket');
    for (const run of runs) assert.ok(!(run.stdout + run.stderr).includes(s), `${run.argv.join(' ')} names the sentinel: ${run.stdout}${run.stderr}`);
    const list = runs[0]!;
    assert.equal(list.code, 0, list.stderr);
    assert.equal(JSON.parse(list.stdout).daemon_reachable, false);
    const status = runs[1]!;
    assert.equal(status.code, 1, status.stderr);
    assert.match(status.stderr, /^pf: Get "http:\/\/daemon\/status": dial unix /);
    const sock = /dial unix (.*?): connect:/.exec(status.stderr)?.[1] ?? '';
    const tmpRoot = fs.realpathSync(tmpdir());
    assert.ok(sock !== '' && (resolve(sock).startsWith(resolve(tmpdir()) + '/') || resolve(sock).startsWith(tmpRoot + '/')), `socket ${sock} is not inside the temp root:\n${status.stderr}`);
    assert.ok(machineHome === '/' || !resolve(sock).startsWith(machineHome + '/'), `socket ${sock} is under the machine's home`);
  });
}
