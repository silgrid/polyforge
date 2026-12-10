// Test harness for the Go stage 0 (cmd/bootloader, internal/bootloader): a temporary image directory (the built
// bootloader binary beside base.json and channel.json; CONTRACT 附录 B, I), a state volume, signed test releases with
// the fake stage 1 of fixtures/ and a release Node that is a small wrapper around this test's Node (FAKE_NODE names
// the wrapper stage 0 ran), a local test channel (img.serve(): the signed Bundle manifest and its component ZIPs over
// HTTP on 127.0.0.1, Range supported) and a running `boot` whose clock the test moves forward (PF_BOOT_TEST_WARP_FD)
// instead of sleeping. Releases are signed with the TEST-ONLY key of test/vectors/make-vectors.mjs; trees come from the
// reference tree-digest.mjs (an independent implementation). The binary: test/build.mjs.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash, createPrivateKey, createPublicKey, randomUUID } from 'node:crypto';
import { chmodSync, closeSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync,
  writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createEnvelope, keyIdFor } from '../../channel/envelope.mjs';
import { TEST_PRIVATE_KEY_PEM, TEST_PUBLIC_KEY_PEM } from './vectors/make-vectors.mjs';
import { releaseTrees } from './vectors/tree-digest.mjs';
import { bootloaderBinary } from './build.mjs';

const here = dirname(fileURLToPath(import.meta.url));
export const FIXTURES = join(here, 'fixtures');
export const PLATFORM = `linux/${{ x64: 'amd64', arm64: 'arm64' }[process.arch]}`;
export const KEY = createPrivateKey(TEST_PRIVATE_KEY_PEM);
export const KEY_ID = keyIdFor(createPublicKey(KEY), 'test');
export const ARCH = { x64: 'amd64', arm64: 'arm64' }[process.arch];
export const IMAGE = '0.3.0-dev.27';   // the image's base.json version (the release that built it), not a Bundle's
export const LEVEL = 5;                // the image level = stage 0's ABI (internal/bootloader Level)
export const STAGE0 = 3;
export const NODE_ARGS = ['--disable-warning=ExperimentalWarning'];

export const BOOTLOADER = bootloaderBinary();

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

/** The release's Node: this test's Node, run through a wrapper that names itself in FAKE_NODE. */
export const nodeWrapper = (exit = null) => exit === null
  ? `#!/bin/sh\nexport FAKE_NODE="$0"\nexec '${process.execPath}' "$@"\n` : `#!/bin/sh\nexit ${exit}\n`;
/** A release tree with the fake stage 1. OMIT drops launcher files; FILES adds/overrides {path: [text, mode]}. */
export function writeTree(dir, { omit = [], files = {} } = {}) {
  const put = (path, text, mode) => {
    mkdirSync(dirname(join(dir, path)), { recursive: true, mode: 0o700 });
    writeFileSync(join(dir, path), text);
    chmodSync(join(dir, path), mode);
  };
  for (const root of ['bin', 'runtime/bin', 'station/launcher', 'web', 'workflows']) mkdirSync(join(dir, root), { recursive: true, mode: 0o700 });
  put('bin/pf', readFileSync(join(FIXTURES, 'pf')), 0o700);
  put('bin/pf.mjs', '// the TS pf\n', 0o600);
  put('runtime/bin/node', nodeWrapper(), 0o700);
  put('station/package.json', '{"type":"module"}\n', 0o600);
  for (const name of ['supervise.mjs', 'cli.mjs', 'settle.mjs']) {
    if (!omit.includes(name)) put(`station/launcher/${name}`, readFileSync(join(FIXTURES, 'launcher', name)), 0o600);
  }
  put('web/index.html', '<!doctype html>\n', 0o600);
  put('workflows/README.md', '# workflows\n', 0o600);
  for (const [path, [text, mode]] of Object.entries(files)) put(path, text, mode ?? 0o600);
}

/** The signed envelope (parsed) of a Bundle payload for VERSION; MUTATE edits the payload; KEY_ may be another key. */
export function envelopeFor(version, components, { mutate, key = KEY, name = 'test' } = {}) {
  const payload = { schema: 2, kind: 'bundle', channel: 'test', version, platform: PLATFORM, published: '2026-12-03T00:00:00Z',
    requires: { base: LEVEL }, components: components.map(c => ({ ...c })) };
  mutate?.(payload);
  return JSON.parse(createEnvelope(Buffer.from(JSON.stringify(payload)), key, name).toString());
}
/** Writes DIR/.release.json for VERSION (see envelopeFor). */
export function sign(dir, version, options = {}) {
  const trees = releaseTrees(dir);
  const envelope = envelopeFor(version, Object.entries(trees).map(([component, tree]) =>
    ({ name: component, sha256: 'a'.repeat(64), size: 1, expanded: 1, tree })), options);
  writeFileSync(join(dir, '.release.json'), `${JSON.stringify({ schema: 1, envelope })}\n`);
  return trees;
}
export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const ROOTS = { pf: 'bin', runtime: 'runtime', station: 'station', web: 'web', workflows: 'workflows' };
// One component ZIP of SRC/ROOT as package.mjs writes them: directory entries, files with their mode bits.
const zipScript = String.raw`
import os, sys, zipfile
src, root, out = sys.argv[1:]
with zipfile.ZipFile(out, 'w', zipfile.ZIP_DEFLATED) as z:
    for base, dirs, files in os.walk(os.path.join(src, root)):
        dirs.sort()
        rel = os.path.relpath(base, src)
        info = zipfile.ZipInfo(rel + '/')
        info.external_attr = 0o40700 << 16
        z.writestr(info, b'')
        for name in sorted(files):
            path = os.path.join(base, name)
            info = zipfile.ZipInfo(os.path.relpath(path, src))
            info.external_attr = (0o100000 | (os.stat(path).st_mode & 0o777)) << 16
            info.compress_type = zipfile.ZIP_DEFLATED
            with open(path, 'rb') as f:
                z.writestr(info, f.read())
`;
/**
 * A channel release of VERSION: the fake-stage-1 tree (TREE as writeTree), its five ZIPs and the signed envelope.
 * AFTER_TREES(dir) may change the tree once its digests were taken (a tree mismatch); ZIPS(name, bytes, work) may
 * swap a ZIP (its sha256 is then the signed one); the rest as envelopeFor.
 */
const plainBundle = { components: null, blobs: null };   // the default tree's ZIPs, made once per process (python3 is slow under QEMU)
export function bundle(version, { tree = {}, afterTrees, zips, ...options } = {}) {
  const plain = !Object.keys(tree).length && !afterTrees && !zips;
  if (plain && plainBundle.components) {
    const envelope = envelopeFor(version, plainBundle.components, options);
    return { version, envelope, raw: Buffer.from(JSON.stringify(envelope)), blobs: plainBundle.blobs, trees: plainBundle.trees };
  }
  const work = mkdtempSync(join(tmpdir(), 'pf-boot-bundle-'));
  try {
    writeTree(join(work, 'tree'), tree);
    const trees = releaseTrees(join(work, 'tree'));
    afterTrees?.(join(work, 'tree'));
    const blobs = new Map();
    const components = Object.entries(ROOTS).map(([name, root]) => {
      const out = join(work, `${name}.zip`);
      const r = spawnSync('python3', ['-I', '-c', zipScript, join(work, 'tree'), root, out], { encoding: 'utf8' });
      assert.equal(r.status, 0, r.stderr);
      let bytes = readFileSync(out);
      bytes = zips?.(name, bytes, work) ?? bytes;
      blobs.set(sha256(bytes), bytes);
      const expanded = readdirSync(join(work, 'tree', root), { recursive: true, withFileTypes: true })
        .filter(e => e.isFile()).reduce((sum, e) => sum + readFileSync(join(e.parentPath, e.name)).length, 0);
      return { name, sha256: sha256(bytes), size: bytes.length, expanded, tree: trees[name] };
    });
    if (plain) Object.assign(plainBundle, { components, blobs, trees });
    const envelope = envelopeFor(version, components, options);
    return { version, envelope, raw: Buffer.from(JSON.stringify(envelope)), blobs, trees };
  } finally { rmSync(work, { recursive: true, force: true }); }
}

let lockers = [];
/** Holds an flock on PATH (another holder of the volume); returns a release function. */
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

/** A temporary seedless image + state volume. */
export function image(t, { version = IMAGE, level = LEVEL, channel, base } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'pf-boot-'));
  const bootstrap = join(root, 'bootstrap');
  const state = join(root, 'state');
  const c = join(state, 'components');
  const fake = join(root, 'fake');
  for (const dir of [bootstrap, join(c, 'releases'), fake]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  copyFileSync(BOOTLOADER, join(bootstrap, 'bootloader'));
  chmodSync(join(bootstrap, 'bootloader'), 0o755);
  const channelJson = origins => ({ channel: 'test', origins, root: '/channels/test', keyId: KEY_ID, publicKeyPem: TEST_PUBLIC_KEY_PEM });
  writeFileSync(join(bootstrap, 'channel.json'), JSON.stringify(channel ?? channelJson(['http://127.0.0.1:9'])));
  writeFileSync(join(bootstrap, 'base.json'), JSON.stringify(base ?? { level, version, platform: PLATFORM, stage0: STAGE0 }));
  const procs = [];
  const servers = [];
  const img = {
    root, bootstrap, state, c, fake, bootloader: join(bootstrap, 'bootloader'), refs: {},
    env: { PATH: process.env.PATH, PF_STATION_STATE: state, FAKE_DIR: fake, PF_STATION_PASSWORD: 'secret-pw' },
    /** A signed (or unsigned) release under releases/<uuid> (STASH: kept aside until the fake stage 1 requests it). */
    release(version, { signed = true, tree = {}, mutate, key, id = randomUUID(), name, stash = false } = {}) {
      const dir = join(stash ? join(fake, 'stash') : join(c, 'releases'), id);
      writeTree(dir, tree);
      if (signed) sign(dir, version, { mutate, ...(key && { key }) });
      const r = { version, id };
      img.refs[name ?? version] = r;
      writeFileSync(join(fake, 'refs.json'), JSON.stringify(img.refs));
      return r;
    },
    /**
     * Starts the local test channel and points channel.json at it. Returns ch: publish(version, options) serves a
     * bundle() (or an object from it) as bundle/<arch>/manifest.json; ch.requests lists {method, path, range};
     * ch.status(path) may return a status code to answer instead (e.g. 404 or 503); ch.close(). ROOT is the directory
     * under /channels/ it serves.
     */
    async serve({ status, root = 'test' } = {}) {
      const ch = { requests: [], blobs: new Map(), raw: null, status: status ?? (() => null) };
      const server = createServer((req, res) => {
        const path = new URL(req.url, 'http://x').pathname;
        ch.requests.push({ method: req.method, path, range: req.headers.range ?? null });
        const forced = ch.status(path, req);
        if (forced === 'hang') return;   // never answers (until the harness closes the connection)
        if (forced) return res.writeHead(forced).end();
        let body;
        if (path === `/channels/${root}/bundle/${ARCH}/manifest.json`) body = ch.raw;
        else if (path.startsWith(`/channels/${root}/blobs/sha256/`)) body = ch.blobs.get(path.split('/').pop());
        if (!body) return res.writeHead(404).end();
        const range = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range ?? '');
        if (range && Number(range[1]) <= Number(range[2]) && Number(range[2]) < body.length) {
          res.writeHead(206, { 'content-range': `bytes ${range[1]}-${range[2]}/${body.length}`, 'content-length': Number(range[2]) - Number(range[1]) + 1 });
          return res.end(body.subarray(Number(range[1]), Number(range[2]) + 1));
        }
        res.writeHead(200, { 'content-length': body.length }).end(body);
      });
      await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
      servers.push(server);
      ch.origin = `http://127.0.0.1:${server.address().port}`;
      writeFileSync(join(bootstrap, 'channel.json'), JSON.stringify(channel ?? channelJson([ch.origin])));
      ch.publish = (version, options) => {
        const b = typeof version === 'string' ? bundle(version, options) : version;
        ch.raw = b.raw;
        for (const [sha, bytes] of b.blobs) ch.blobs.set(sha, bytes);
        ch.current = b;
        return b;
      };
      ch.close = () => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); });
      return ch;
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
      const result = spawnSync(img.bootloader, args, { env: { ...img.env, ...env }, encoding: 'utf8', input, timeout: 60000 });
      const last = result.stderr.trimEnd().split('\n').at(-1);
      let json;
      try { json = JSON.parse(result.stdout); } catch { /* not JSON */ }
      return { status: result.status, signal: result.signal, stdout: result.stdout, stderr: result.stderr, last, json };
    },
    /** Starts `boot`, which takes the volume's lock itself. */
    boot({ env = {}, scale } = {}) {
      const proc = spawn(img.bootloader, ['boot'], { env: { ...img.env, PF_BOOT_TEST_WARP_FD: '5',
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
    for (const server of servers) { server.closeAllConnections(); server.close(); }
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
