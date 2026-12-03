// Test harness for bootloader.mjs: a temporary image (bootstrap dir with bundle.mjs, channel.json, base.json, seed/),
// a state volume, signed test releases with the fake stage 1 of fixtures/, and a running `boot` whose clock the test
// moves forward (PF_BOOT_TEST_WARP_FD) instead of sleeping. Releases are signed with the TEST-ONLY key of
// test/vectors/make-vectors.mjs; trees come from the reference tree-digest.mjs (an independent implementation).
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createPrivateKey, createPublicKey, randomUUID } from 'node:crypto';
import { chmodSync, closeSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync,
  writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createEnvelope, keyIdFor } from '../../channel/envelope.mjs';
import { TEST_PRIVATE_KEY_PEM, TEST_PUBLIC_KEY_PEM } from './vectors/make-vectors.mjs';
import { releaseTrees } from './vectors/tree-digest.mjs';

const here = dirname(fileURLToPath(import.meta.url));
export const BOOTLOADER = join(here, '..', 'bootloader.mjs');
export const FIXTURES = join(here, 'fixtures');
export const PLATFORM = `linux/${{ x64: 'amd64', arm64: 'arm64' }[process.arch]}`;
export const KEY = createPrivateKey(TEST_PRIVATE_KEY_PEM);
export const KEY_ID = keyIdFor(createPublicKey(KEY), 'test');
export const SEED = '0.3.0-dev.26';
export const NODE_ARGS = ['--disable-warning=ExperimentalWarning'];

export const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
export async function waitFor(test, what = 'condition', ms = 20000) {
  const end = Date.now() + ms;
  for (;;) {
    const value = test();
    if (value) return value;
    if (Date.now() > end) throw new Error(`timed out waiting for ${typeof what === 'function' ? what() : what}`);
    await delay(5);
  }
}
export const lines = file => existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean) : [];
export const jsonl = file => lines(file).map(line => JSON.parse(line));

/** A release tree with the fake stage 1. OMIT drops launcher files; FILES adds/overrides {path: [text, mode]}. */
export function writeTree(dir, { omit = [], files = {} } = {}) {
  const put = (path, text, mode) => {
    mkdirSync(dirname(join(dir, path)), { recursive: true, mode: 0o700 });
    writeFileSync(join(dir, path), text);
    chmodSync(join(dir, path), mode);
  };
  for (const root of ['bin', 'station/launcher', 'web', 'workflows']) mkdirSync(join(dir, root), { recursive: true, mode: 0o700 });
  put('bin/pf', readFileSync(join(FIXTURES, 'pf')), 0o700);
  put('station/package.json', '{"type":"module"}\n', 0o600);
  for (const name of ['supervise.mjs', 'cli.mjs', 'settle.mjs']) {
    if (!omit.includes(name)) put(`station/launcher/${name}`, readFileSync(join(FIXTURES, 'launcher', name)), 0o600);
  }
  put('web/index.html', '<!doctype html>\n', 0o600);
  put('workflows/README.md', '# workflows\n', 0o600);
  for (const [path, [text, mode]] of Object.entries(files)) put(path, text, mode ?? 0o600);
}

/** Writes DIR/.release.json for VERSION; MUTATE edits the payload before signing; KEY_ may be another key. */
export function sign(dir, version, { mutate, key = KEY, name = 'test' } = {}) {
  const trees = releaseTrees(dir);
  const payload = { schema: 2, kind: 'bundle', channel: 'test', version, platform: PLATFORM, published: '2026-12-03T00:00:00Z',
    requires: { base: 1 }, components: Object.entries(trees).map(([component, tree]) =>
      ({ name: component, sha256: 'a'.repeat(64), size: 1, expanded: 1, tree })) };
  mutate?.(payload);
  const envelope = JSON.parse(createEnvelope(Buffer.from(JSON.stringify(payload)), key, name).toString());
  writeFileSync(join(dir, '.release.json'), `${JSON.stringify({ schema: 1, envelope })}\n`);
  return trees;
}

let lockers = [];
/** Holds an flock on PATH the way boot-station.sh's fd 9 does; returns a release function. */
export function holdLock(path) {
  const fd = openSync(path, 'a');
  const result = spawnSync('/usr/bin/flock', ['--nonblock', '0'], { stdio: [fd, 'ignore', 'ignore'] });
  assert.equal(result.status, 0, 'test could not take the lock');
  lockers.push(fd);
  return () => { closeSync(fd); lockers = lockers.filter(x => x !== fd); };
}

const eventPattern = /^(\S+) bootloader ([a-z0-9-]+)((?: [a-z]+=\S*)*)$/;
export function events(text) {
  return text.split('\n').map(line => eventPattern.exec(line)).filter(Boolean)
    .map(([, at, event, kv]) => ({ ...Object.fromEntries(kv.trim().split(' ').filter(Boolean).map(p => p.split('='))), at, event }));
}

/** A temporary image + state volume. */
export function image(t, { seed = SEED, level = 1, seedFiles, channel, base } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'pf-boot-'));
  const bootstrap = join(root, 'bootstrap');
  const state = join(root, 'state');
  const c = join(state, 'components');
  const fake = join(root, 'fake');
  for (const dir of [bootstrap, join(c, 'releases'), fake]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  copyFileSync(BOOTLOADER, join(bootstrap, 'bundle.mjs'));
  writeFileSync(join(bootstrap, 'channel.json'), JSON.stringify(channel ?? { channel: 'test', origins: ['https://dl.example.test'],
    root: '/channels/test', keyId: KEY_ID, publicKeyPem: TEST_PUBLIC_KEY_PEM }));
  writeFileSync(join(bootstrap, 'base.json'), JSON.stringify(base ?? { level, version: seed, platform: PLATFORM, node: '24.22.2', mise: 'x' }));
  writeTree(join(bootstrap, 'seed'), { files: seedFiles });
  sign(join(bootstrap, 'seed'), seed);
  const procs = [];
  const img = {
    root, bootstrap, state, c, fake, bundle: join(bootstrap, 'bundle.mjs'), refs: {},
    env: { PATH: process.env.PATH, PF_STATION_STATE: state, FAKE_DIR: fake, PF_STATION_PASSWORD: 'secret-pw' },
    /** A signed (or unsigned) release under releases/<uuid> (STASH: kept aside until the fake stage 1 requests it). */
    release(version, { signed = true, tree = {}, mutate, id = randomUUID(), name, stash = false } = {}) {
      const dir = join(stash ? join(fake, 'stash') : join(c, 'releases'), id);
      writeTree(dir, tree);
      if (signed) sign(dir, version, { mutate });
      const r = { version, id };
      img.refs[name ?? version] = r;
      writeFileSync(join(fake, 'refs.json'), JSON.stringify(img.refs));
      return r;
    },
    plan(version, steps, { mode, onTerm } = {}) {
      writeFileSync(join(fake, `plan-${version}${mode ? `-${mode}` : ''}.json`), JSON.stringify({ steps, onTerm }));
    },
    write(name, value) { writeFileSync(join(c, name), typeof value === 'string' ? value : `${JSON.stringify(value)}\n`); },
    read(name) { try { return JSON.parse(readFileSync(join(c, name), 'utf8')); } catch { return undefined; } },
    exists: name => existsSync(join(c, name)),
    runs: () => jsonl(join(fake, 'runs.jsonl')),
    recv: () => jsonl(join(fake, 'recv.jsonl')),
    file: name => join(fake, name),
    /** One-shot subcommand: {status, stdout, stderr, last (last stderr line), json}. */
    run(args, { env = {}, input } = {}) {
      const result = spawnSync(process.execPath, [img.bundle, ...args], { env: { ...img.env, ...env }, encoding: 'utf8', input, timeout: 60000 });
      const last = result.stderr.trimEnd().split('\n').at(-1);
      let json;
      try { json = JSON.parse(result.stdout); } catch { /* not JSON */ }
      return { status: result.status, signal: result.signal, stdout: result.stdout, stderr: result.stderr, last, json };
    },
    /** Starts `boot` (the test holds the lock unless LOCK is false). */
    boot({ env = {}, scale, lock = true } = {}) {
      if (lock && !img.unlock) img.unlock = holdLock(join(c, 'supervisor.lock'));
      const proc = spawn(process.execPath, [img.bundle, 'boot'], { env: { ...img.env, PF_BOOT_TEST_WARP_FD: '5',
        ...(scale ? { PF_BOOT_TEST_SCALE: String(scale) } : {}), ...env }, stdio: ['ignore', 'pipe', 'pipe', 'ignore', 'ignore', 'pipe'] });
      procs.push(proc);
      const h = { proc, stderr: '', stdout: '' };
      proc.stderr.on('data', d => { h.stderr += d; });
      proc.stdout.on('data', d => { h.stdout += d; });
      proc.stdio[5].on('error', () => {});
      h.exited = new Promise(resolve => proc.on('exit', (code, sig) => resolve({ code, signal: sig })));
      h.events = (event, match = {}) => events(h.stderr).filter(e => (!event || e.event === event) &&
        Object.entries(match).every(([k, v]) => e[k] === String(v)));
      h.until = (event, match = {}, n = 1) => waitFor(() => h.events(event, match).length >= n && h.events(event, match).at(n - 1),
        () => `${event} ${JSON.stringify(match)} x${n}\n${h.stderr}`);
      h.warp = ms => proc.stdio[5].write(`${ms}\n`);
      /** Moves the clock forward MS in steps of STEP while real heartbeats keep arriving. */
      h.walk = async (ms, step = 10000) => { for (let done = 0; done < ms; done += step) { h.warp(Math.min(step, ms - done)); await delay(30); } };
      h.state = () => img.read('boot-state.json');
      h.stop = async () => { proc.kill('SIGTERM'); return h.exited; };
      return h;
    },
    /** SIGKILLs every process of this image (stage 0, every stage 1 group, grandchildren): what a power loss does. */
    killAll() {
      for (const pid of readdirSync('/proc').filter(n => /^\d+$/.test(n) && Number(n) !== process.pid)) {
        let cmdline = '';
        try { cmdline = readFileSync(`/proc/${pid}/cmdline`, 'utf8'); } catch { continue; }
        if (!cmdline.includes(root)) continue;
        try { process.kill(-Number(pid), 'SIGKILL'); } catch { /* not a group leader */ }
        try { process.kill(Number(pid), 'SIGKILL'); } catch { /* gone */ }
      }
      for (const run of [...img.runs(), ...jsonl(join(fake, 'children.jsonl')), ...jsonl(join(fake, 'settle.jsonl'))]) {
        try { process.kill(-(run.pgid ?? run.pid), 'SIGKILL'); } catch { /* gone */ }
        try { process.kill(run.pid, 'SIGKILL'); } catch { /* gone */ }
      }
    },
  };
  t.after(async () => {
    for (const proc of procs) proc.kill('SIGKILL');
    img.killAll();
    img.unlock?.();
    rmSync(root, { recursive: true, force: true });
  });
  return img;
}

/** Copies a release directory (for seed-equal adoption tests). */
export const copyTree = (from, to) => cpSync(from, to, { recursive: true });
export { randomUUID };
