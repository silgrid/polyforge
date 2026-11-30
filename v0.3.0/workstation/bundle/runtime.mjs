import { execFile, spawn } from 'node:child_process';
import { createHash, createPublicKey, randomUUID, verify } from 'node:crypto';
import { createWriteStream, readFileSync } from 'node:fs';
import { chmod, cp, lstat, mkdir, mkdtemp, open, readFile, readdir, rename, rm } from 'node:fs/promises';
import { request } from 'node:http';
import { createConnection, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const bootstrap = dirname(fileURLToPath(import.meta.url));
const embeddedSeed = join(bootstrap, 'seed');
const defaultSeedVersion = '0.3.0-dev.1';
const internalHost = '127.0.0.1';
const stationPort = 30142;
const ingressPort = 30141;
const maxArchive = 256 * 1024 * 1024;
const maxExpanded = 512 * 1024 * 1024;
const versionPattern = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

class Failure extends Error {}

function diagnostic(code) {
  process.stderr.write(`bundle bootstrap ${code}\n`);
}

function versionParts(version) {
  if (typeof version !== 'string' || version.length > 128) return;
  const match = versionPattern.exec(version);
  if (!match || match[0] !== version) return;
  const prerelease = match[4]?.split('.');
  if (prerelease?.some(part => /^0\d+$/.test(part))) return;
  return { core: match.slice(1, 4).map(BigInt), prerelease };
}

export function newer(latest, current) {
  const a = versionParts(latest);
  const b = versionParts(current);
  for (let i = 0; i < 3; i++) {
    if (a.core[i] !== b.core[i]) return a.core[i] > b.core[i];
  }
  if (!a.prerelease || !b.prerelease) return !a.prerelease && !!b.prerelease;
  for (let i = 0; i < Math.min(a.prerelease.length, b.prerelease.length); i++) {
    const left = a.prerelease[i];
    const right = b.prerelease[i];
    if (left === right) continue;
    const x = /^\d+$/.test(left);
    const y = /^\d+$/.test(right);
    if (x && y) return BigInt(left) > BigInt(right);
    return x === y ? left > right : y;
  }
  return a.prerelease.length > b.prerelease.length;
}

function paths() {
  const state = process.env.PF_STATION_STATE ?? '/var/lib/polyforge/station';
  const root = join(state, 'components');
  return { root, releases: join(root, 'releases'), selection: join(root, 'selection.json'),
    control: join(root, 'control.sock'), data: process.env.POLYFORGE_DATA_DIR ?? join(state, 'polyforge-data'),
    config: join(process.env.XDG_CONFIG_HOME ?? join(state, 'polyforge-config'), 'polyforge', 'cli.toml') };
}

export function readChannel() {
  try {
    const { origin, path, publicKeyPem } = JSON.parse(readFileSync(join(bootstrap, 'channel.json'), 'utf8'));
    const url = new URL(origin);
    const arch = { x64: 'amd64', arm64: 'arm64' }[process.arch];
    if (typeof publicKeyPem !== 'string' ||
        !/^-----BEGIN PUBLIC KEY-----\r?\n[A-Za-z0-9+/=\r\n]+-----END PUBLIC KEY-----$/.test(publicKeyPem.trim())) throw new Error();
    const key = createPublicKey(publicKeyPem);
    if (!arch || process.platform !== 'linux' || !['http:', 'https:'].includes(url.protocol) || url.origin !== origin ||
        typeof path !== 'string' || !/^\/(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_-]+$/.test(path) ||
        key.asymmetricKeyType !== 'ed25519') throw new Error();
    return { url: `${url.origin}${path}/${arch}/`, key, arch };
  } catch { throw new Failure('channel-invalid'); }
}

async function get(url, signal) {
  const response = await fetch(url, { redirect: 'error', signal });
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new Failure('channel-unavailable');
  }
  return response.body;
}

async function readSmall(url, limit) {
  const chunks = [];
  let length = 0;
  for await (const chunk of await get(url, AbortSignal.timeout(10_000))) {
    length += chunk.length;
    if (length > limit) throw new Failure('manifest-invalid');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export async function manifest(channel) {
  let raw, signature;
  try {
    [raw, signature] = await Promise.all([readSmall(`${channel.url}manifest.json`, 8192),
      readSmall(`${channel.url}manifest.sig`, 64)]);
  } catch (error) { throw error instanceof Failure ? error : new Failure('channel-unavailable'); }
  if (signature.length !== 64 || !verify(null, raw, channel.key, signature)) throw new Failure('signature-invalid');
  try {
    const info = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw));
    if (!versionParts(info.version) || info.platform !== `linux/${channel.arch}` ||
        info.archive !== `bundle-${info.version}-${channel.arch}.zip` || typeof info.sha256 !== 'string' ||
        info.sha256.length !== 64 || !/^[0-9a-f]+$/.test(info.sha256) ||
        !Number.isSafeInteger(info.size) || info.size < 1 || info.size > maxArchive ||
        Object.keys(info).length !== 5) throw new Error();
    return info;
  } catch { throw new Failure('manifest-invalid'); }
}

async function download(url, info, file) {
  const hash = createHash('sha256');
  let size = 0;
  const signal = AbortSignal.timeout(180_000);
  try {
    await pipeline(Readable.fromWeb(await get(url, signal)), new Transform({
      transform(chunk, encoding, callback) {
        size += chunk.length;
        if (size > info.size) return callback(new Failure('archive-size-mismatch'));
        hash.update(chunk);
        callback(null, chunk);
      },
    }), createWriteStream(file, { flags: 'wx', mode: 0o600 }), { signal });
  } catch (error) { throw error instanceof Failure ? error : new Failure('archive-download-failed'); }
  if (size !== info.size) throw new Failure('archive-size-mismatch');
  if (hash.digest('hex') !== info.sha256) throw new Failure('archive-digest-mismatch');
}

// Use one parser for both validating ZIP names and writing them. Never give an
// archive permission to create a symlink, device, or file outside staging.
const extractZip = String.raw`
import os, shutil, stat, sys, zipfile
archive, root, limit = sys.argv[1:]
with zipfile.ZipFile(archive) as bundle:
    entries = bundle.infolist()
    if len(entries) > 20000 or sum(item.file_size for item in entries) > int(limit):
        raise ValueError('archive limits')
    seen = set()
    for item in entries:
        name = item.orig_filename
        directory = item.is_dir()
        parts = name.removesuffix('/').split('/')
        mode = item.external_attr >> 16
        if (len(name.encode()) > 512 or len(parts) > 32 or any(p in ('', '.', '..') for p in parts)
                or any(ord(c) < 32 or ord(c) == 127 or c in '\\:' for c in name)
                or parts[0] not in ('bin', 'station', 'web', 'workflows')
                or len(parts) == 1 and not directory
                or parts[0] == 'bin' and len(parts) > 1 and (parts != ['bin', 'pf'] or directory)
                or stat.S_IFMT(mode) not in (0, stat.S_IFDIR if directory else stat.S_IFREG)
                or item.flag_bits & 1 or item.compress_type not in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED)
                or directory and item.file_size != 0 or tuple(parts) in seen):
            raise ValueError('invalid member')
        seen.add(tuple(parts))
        dest = os.path.join(root, *parts)
        if directory:
            os.makedirs(dest, mode=0o700, exist_ok=True)
        else:
            os.makedirs(os.path.dirname(dest), mode=0o700, exist_ok=True)
        with bundle.open(item) as src:
            if not directory:
                with open(dest, 'xb') as out:
                    shutil.copyfileobj(src, out)
                    if out.tell() != item.file_size:
                        raise ValueError('invalid member size')
                os.chmod(dest, 0o700 if name == 'bin/pf' or mode & 0o111 else 0o600)
`;

async function syncPath(path) {
  const file = await open(path, 'r');
  try { await file.sync(); } finally { await file.close(); }
}

async function syncTree(path) {
  // BuildKit may create seed parents with mode 0555. The state-volume copy
  // must let its owner rename and later prune the directory without root.
  await chmod(path, 0o700);
  for (const entry of await readdir(path, { withFileTypes: true })) {
    const item = join(path, entry.name);
    if (entry.isDirectory()) await syncTree(item);
    else if (entry.isFile()) await syncPath(item);
    else throw new Failure('archive-layout-invalid');
  }
  await syncPath(path);
}

async function verifyLayout(path) {
  for (const member of ['bin/pf', 'station/src.ts', 'web/index.html']) {
    const info = await lstat(join(path, member));
    if (!info.isFile() || info.size === 0) throw new Failure('archive-layout-invalid');
  }
  if (!(await lstat(join(path, 'workflows'))).isDirectory()) throw new Failure('archive-layout-invalid');
}

async function install(location, version, fill) {
  const id = randomUUID();
  const work = await mkdtemp(join(location.root, '.stage-'));
  const tree = join(work, 'tree');
  try {
    await fill(tree, work);
    try { await verifyLayout(tree); } catch { throw new Failure('archive-layout-invalid'); }
    await syncTree(tree);
    await rename(tree, join(location.releases, id));
    await syncPath(location.releases);
    return { version, id };
  } finally { await rm(work, { recursive: true, force: true }).catch(() => {}); }
}

export async function stage(location, channel, info) {
  return install(location, info.version, async (tree, work) => {
    const file = join(work, 'bundle.zip');
    await download(`${channel.url}${info.archive}`, info, file);
    try {
      // The parser rejects non-product entries before execution. Info-ZIP's
      // read-only check also rejects inconsistent ZIP headers or bad CRCs.
      const env = { ...process.env };
      delete env.PF_STATION_PASSWORD;
      delete env.UNZIP;
      delete env.UNZIPOPT;
      await run('python3', ['-I', '-c', extractZip, file, tree, String(maxExpanded)], { env, timeout: 90_000 });
      await run('unzip', ['-tq', file], { env, timeout: 30_000 });
    } catch { throw new Failure('archive-layout-invalid'); }
  });
}

function release(value) {
  return value && versionParts(value.version) && typeof value.id === 'string' && uuidPattern.test(value.id);
}

function readSelection(location) {
  const item = JSON.parse(readFileSync(location.selection, 'utf8'));
  if (!release(item.current) || item.previous !== null && !release(item.previous) ||
      item.pending !== null && !release(item.pending)) throw new Failure('selection-invalid');
  return item;
}

async function saveSelection(location, selection) {
  const temp = join(location.root, `.selection-${randomUUID()}`);
  const file = await open(temp, 'wx', 0o600);
  try {
    await file.writeFile(`${JSON.stringify(selection)}\n`);
    await file.sync();
  } finally { await file.close(); }
  await rename(temp, location.selection);
  await syncPath(location.root);
}

async function prune(location, selection) {
  const retained = new Set([selection.current.id, selection.previous?.id, selection.pending?.id]);
  for (const name of await readdir(location.releases)) {
    if (uuidPattern.test(name) && !retained.has(name)) await rm(join(location.releases, name), { recursive: true, force: true });
  }
  for (const name of await readdir(location.root)) {
    if (name.startsWith('.stage-') || name.startsWith('.selection-')) await rm(join(location.root, name), { recursive: true, force: true });
  }
}

function seedVersion(seed) {
  let version;
  try { version = readFileSync(join(seed, 'bundle-version'), 'utf8').trim(); }
  catch (error) { if (error.code === 'ENOENT') return; throw error; }
  if (!versionParts(version)) throw new Failure('seed-version-invalid');
  return version;
}

function installSeed(location, seed, version) {
  return install(location, version, tree => cp(seed, tree, { recursive: true, dereference: true }));
}

export async function repair(location, seed = embeddedSeed) {
  await mkdir(location.releases, { mode: 0o700, recursive: true });
  await mkdir(dirname(location.config), { mode: 0o700, recursive: true });
  await mkdir(location.data, { mode: 0o700, recursive: true });
  try { await (await open(location.config, 'wx', 0o600)).close(); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  let selection;
  let trySeed = false;
  try {
    selection = readSelection(location);
    trySeed = selection.pending === null;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    diagnostic('seed-install');
    const current = await installSeed(location, seed, seedVersion(seed) ?? defaultSeedVersion);
    selection = { current, previous: null, pending: null };
    await saveSelection(location, selection);
  }
  if (selection.pending) {
    diagnostic('interrupted-upgrade-repair');
    // The candidate never committed. After a container restart, always boot
    // the last healthy selection. Do not touch config, daemon data or sessions.
    selection.pending = null;
    await saveSelection(location, selection);
  }
  await prune(location, selection).catch(() => {});
  return { selection, trySeed };
}

async function stageNewerSeed(location, current, seed) {
  try {
    const version = seedVersion(seed);
    if (!version || !newer(version, current.version)) return;
    // The seed's pf may differ from the committed one. tryBootSeed starts the
    // candidate only under the health check and restores the committed release
    // on failure. The seed's station must read the existing sessions.
    return await installSeed(location, seed, version);
  } catch (error) {
    diagnostic(error instanceof Failure ? error.message : 'seed-stage-failed');
  }
}

async function commitCandidate(location, selection, candidate) {
  const next = { current: candidate, previous: selection.current, pending: null };
  await saveSelection(location, next);
  return next;
}

export async function tryBootSeed(location, selection, boot, stop, seed = embeddedSeed) {
  const candidate = await stageNewerSeed(location, selection.current, seed);
  if (!candidate) return;
  await saveSelection(location, { ...selection, pending: candidate });
  try { await boot(candidate); }
  catch (error) {
    if (error instanceof Failure && error.message === 'supervisor-stopping') throw error;
    await stop();
    await saveSelection(location, selection);
    await prune(location, selection).catch(() => {});
    diagnostic('seed-rolled-back');
    return;
  }
  // A failed selection write may already have renamed the pointer. Let the
  // next bootstrap repair from disk instead of starting either release here.
  const next = await commitCandidate(location, selection, candidate);
  await prune(location, next).catch(() => {});
  diagnostic('seed-adopted');
  return next;
}

function localRequest(options, body, ms = 3000, limit = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const raw = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    const headers = { ...options.headers };
    if (raw) {
      headers['content-type'] = 'application/json';
      headers['content-length'] = raw.length;
    }
    const req = request({ ...options, headers, agent: false, signal: AbortSignal.timeout(ms),
      method: raw ? 'POST' : options.method ?? 'GET' }, async response => {
      try {
        const chunks = [];
        let length = 0;
        for await (const chunk of response) {
          length += chunk.length;
          if (length > limit) throw new Error('response too large');
          chunks.push(chunk);
        }
        const bytes = Buffer.concat(chunks);
        const data = response.headers['content-type']?.startsWith('application/json') ? JSON.parse(bytes) : undefined;
        resolve({ status: response.statusCode, headers: response.headers, data, bytes: length });
      } catch (error) { reject(error); }
    });
    req.on('error', reject);
    req.end(raw);
  });
}

// The station accepts only its configured origin (PF_STATION_ORIGIN), HTTP or
// HTTPS alike. Reach it on loopback with that origin's normalized Host and Origin.
function stationRequest(origin, path, body, cookie, method) {
  const url = new URL(origin);
  return localRequest({ host: internalHost, port: stationPort, path, method,
    headers: { host: url.host, origin: url.origin, ...(cookie ? { cookie } : {}) } }, body);
}

function daemonRequest(socketPath, path, body) {
  return localRequest({ socketPath, path }, body);
}

async function daemonIdentity(location) {
  const socket = join(location.data, 'daemon.sock');
  const info = await lstat(socket, { bigint: true });
  if (!info.isSocket()) throw new Failure('daemon-unconfirmed');
  const pid = (await readFile(join(location.data, 'daemon.lock'), 'utf8')).trim();
  if (!/^[1-9]\d*$/.test(pid)) throw new Failure('daemon-unconfirmed');
  process.kill(Number(pid), 0);
  return { socket, identity: `${pid}:${info.dev}:${info.ino}` };
}

function statusReady(response, pfVersion) {
  return response.status === 200 && response.data?.version === pfVersion && response.data.shutting_down === false &&
    Array.isArray(response.data.jobs) && Array.isArray(response.data.cells);
}

export function idleStatus(data) {
  const counts = [data.queue?.pending, data.queue?.running, data.tasks?.running, data.background_model_calls?.running];
  if (!counts.every(count => Number.isSafeInteger(count) && count >= 0) || !data.cells.length ||
      data.cells.some(cell => !Number.isSafeInteger(cell.pending) || !Number.isSafeInteger(cell.running))) {
    throw new Failure('daemon-idle-unconfirmed');
  }
  return data.jobs.length === 0 && counts.every(count => count === 0) &&
    data.cells.every(cell => cell.pending === 0 && cell.running === 0);
}

function child(executable, args, options) {
  // Product processes can include user-supplied data in output. Keep upgrade
  // CLI responses and bootstrap logs to fixed diagnostic codes.
  const proc = spawn(executable, args, { ...options, stdio: 'ignore' });
  const task = { proc, exited: false };
  task.done = new Promise(resolve => {
    const done = () => { task.exited = true; resolve(); };
    proc.once('exit', done);
    proc.once('error', done);
  });
  return task;
}

function terminate(task) {
  if (task && !task.exited) task.proc.kill('SIGTERM');
}

async function untilReady(test, alive, deadline) {
  while (alive() && performance.now() < deadline) {
    try { if (await test() && alive() && performance.now() < deadline) return; }
    catch { /* The listener does not exist until startup reaches it. */ }
    await delay(200);
  }
  throw new Failure('component-health-failed');
}

async function startPair(pair, location, selected, origin) {
  const source = join(location.releases, selected.id);
  const pf = join(source, 'bin/pf');
  const env = { ...process.env, PATH: `${dirname(pf)}:${process.env.PATH}`, XDG_CONFIG_HOME: dirname(dirname(location.config)),
    POLYFORGE_DATA_DIR: location.data, PF_DAEMON_SOCKET: join(location.data, 'daemon.sock') };
  delete env.PF_STATION_PASSWORD;
  pair.phase = 'pf-version';
  const { stdout } = await run(pf, ['--json', 'version'], { env, timeout: 4000, maxBuffer: 16_384 });
  pair.pfVersion = JSON.parse(stdout).version;
  if (typeof pair.pfVersion !== 'string' || !pair.pfVersion) throw new Failure('component-health-failed');
  // readConfig requires the Web root to be disjoint from the original session
  // state root. Project the selected Web files into a private ephemeral tree.
  pair.phase = 'web-stage';
  pair.web = await mkdtemp(join(tmpdir(), 'polyforge-web-'));
  await cp(join(source, 'web'), pair.web, { recursive: true });
  const deadline = performance.now() + 20_000;
  pair.phase = 'daemon-readiness';
  pair.daemon = child(pf, ['supervise', '--config', location.config, '--data-dir', location.data,
    '--workflows-dir', join(source, 'workflows'), '--pi-web-dir', join(bootstrap, 'unbundled-pi-web')], { env });
  await untilReady(async () => {
    const daemon = await daemonIdentity(location);
    const ready = statusReady(await daemonRequest(daemon.socket, '/status'), pair.pfVersion);
    if (ready) pair.identity = daemon.identity;
    return ready;
  }, () => !pair.daemon.exited, deadline);
  pair.phase = 'station-readiness';
  pair.station = child(process.execPath, ['--disable-warning=ExperimentalWarning', join(source, 'station/src.ts')], {
    cwd: join(source, 'station'), env: { ...env, PF_STATION_PASSWORD: process.env.PF_STATION_PASSWORD,
      PF_STATION_HOST: internalHost, PF_STATION_PORT: String(stationPort), PF_STATION_WEB: pair.web, PF_STATION_PF: pf },
  });
  await untilReady(async () => {
    const auth = await stationRequest(origin, '/api/web-auth');
    const web = await stationRequest(origin, '/app/', undefined, undefined, 'HEAD');
    const daemon = await daemonIdentity(location);
    return auth.status === 200 && auth.data?.enabled === true && auth.data.authenticated === false && web.status === 200 &&
      Number(web.headers['content-length']) > 0 && daemon.identity === pair.identity &&
      statusReady(await daemonRequest(daemon.socket, '/status'), pair.pfVersion);
  }, () => !pair.daemon.exited && !pair.station.exited, deadline);
}

async function stopPair(pair, location) {
  if (!pair) return;
  terminate(pair.station);
  terminate(pair.daemon);
  const deadline = performance.now() + 65_000;
  await untilReady(async () => {
    if (pair.station && !pair.station.exited || pair.daemon && !pair.daemon.exited) return false;
    if (!pair.daemon) return true;
    // A supervised daemon should exit with pf supervise. Refuse to start a
    // competing writer if the wrapper died leaving its child alive.
    try { await daemonRequest(join(location.data, 'daemon.sock'), '/status'); return false; }
    catch (error) { return ['ENOENT', 'ECONNREFUSED'].includes(error.code); }
  }, () => true, deadline);
  if (pair.web) await rm(pair.web, { recursive: true, force: true }).catch(() => {});
}

function listen(server, ...args) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(...args, () => { server.off('error', reject); resolve(); });
  });
}

function ingress() {
  const peers = new Set();
  let enabled = false;
  const proxy = createServer(downstream => {
    if (!enabled) return downstream.destroy();
    const upstream = createConnection({ host: internalHost, port: stationPort });
    peers.add(downstream);
    downstream.on('error', () => upstream.destroy());
    upstream.on('error', () => downstream.destroy());
    downstream.once('close', () => { peers.delete(downstream); upstream.destroy(); });
    upstream.once('close', () => downstream.destroy());
    downstream.pipe(upstream).pipe(downstream);
  });
  return { proxy, expose() { enabled = true; }, hide() {
    enabled = false;
    for (const peer of peers) peer.destroy();
  } };
}

async function supervise(location) {
  const origin = process.env.PF_STATION_ORIGIN;
  const frontend = ingress();
  let selection;
  let pair;
  let stopping = false;
  let recovering = false;
  let operation;
  let retry;
  let control;
  const connections = new Set();

  function shutdown() {
    if (stopping) return;
    stopping = true;
    frontend.hide();
    frontend.proxy.close();
    control?.close();
    for (const socket of connections) socket.destroy();
    clearTimeout(retry);
    terminate(pair?.station);
    terminate(pair?.daemon);
    void Promise.resolve(operation).catch(() => {}).then(() => stopPair(pair, location)).finally(() => process.exit(0));
  }
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);

  async function stop() {
    frontend.hide();
    await stopPair(pair, location);
    pair = undefined;
  }

  async function boot(selected) {
    if (stopping) throw new Failure('supervisor-stopping');
    pair = {};
    try { await startPair(pair, location, selected, origin); }
    catch {
      if (stopping) throw new Failure('supervisor-stopping');
      diagnostic(`${pair.phase}-failed`);
      throw new Failure('component-health-failed');
    }
    if (stopping) throw new Failure('supervisor-stopping');
  }

  function publish() {
    frontend.expose();
    diagnostic('ready');
    const running = pair;
    void Promise.race([running.daemon.done, running.station.done]).then(() => {
      if (pair !== running || stopping || operation) return;
      frontend.hide();
      scheduleRestart();
    });
  }

  function scheduleRestart() {
    if (stopping || recovering || retry) return;
    retry = setTimeout(() => {
      retry = undefined;
      if (stopping || recovering || operation) return;
      operation = (async () => {
        try { await stop(); await boot(selection.current); publish(); }
        catch {
          process.stderr.write('Workstation components are unavailable. See the local daemon log.\n');
          scheduleRestart();
        }
      })().finally(finishOperation);
    }, 1000);
  }

  function finishOperation() {
    operation = undefined;
    if (pair?.daemon?.exited || pair?.station?.exited) {
      frontend.hide();
      scheduleRestart();
    }
  }

  const result = (status, reason) => ({ status, version: selection.current.version, ...(reason && { reason }) });

  async function upgrade(requested) {
    if (recovering) return result('recovery-required', 'restart-required');
    if (!pair?.station || pair.station.exited || pair.daemon.exited) return result('unchanged', 'components-not-ready');
    if (!newer(requested, selection.current.version)) return result('unchanged', 'version-not-newer');
    let candidate;
    let cookie;
    let leasePossible = false;
    let drainAttempted = false;
    let restartStarted = false;
    let committing = false;
    try {
      const channel = readChannel();
      const info = await manifest(channel);
      if (info.version !== requested) return result('unchanged', 'channel-version-changed');
      candidate = await stage(location, channel, info);
      if (stopping) throw new Failure('supervisor-stopping');
      const daemon = await daemonIdentity(location);
      const status = await daemonRequest(daemon.socket, '/status');
      if (!statusReady(status, pair.pfVersion)) throw new Failure('daemon-idle-unconfirmed');
      if (!idleStatus(status.data)) throw new Failure('daemon-busy');

      const login = await stationRequest(origin, '/api/web-auth', { password: process.env.PF_STATION_PASSWORD });
      cookie = login.headers['set-cookie']?.[0]?.split(';', 1)[0];
      if (login.status !== 200 || login.data?.ok !== true || !/^pi_web_session=[a-zA-Z0-9_-]{43}$/.test(cookie ?? '')) {
        throw new Failure('maintenance-auth-failed');
      }
      // A lost response may still have acquired the lease. Release it on every
      // pre-restart failure using the same authenticated session.
      leasePossible = true;
      const lease = await stationRequest(origin, '/api/workstation/maintenance', { action: 'enter' }, cookie);
      if (lease.status === 409) {
        leasePossible = false;
        throw new Failure('maintenance-busy');
      }
      if (lease.status !== 200 || lease.data?.maintenance !== true) throw new Failure('maintenance-unconfirmed');

      // Fence both admissions before touching process state. A read-only
      // snapshot cannot authorize the restart, even if every counter is zero.
      await saveSelection(location, { ...selection, pending: candidate });
      if (stopping || pair.station.exited || pair.daemon.exited || (await daemonIdentity(location)).identity !== daemon.identity) {
        throw new Failure('daemon-changed');
      }
      drainAttempted = true;
      const drained = await daemonRequest(daemon.socket, '/ops/drain', { upgrade: true, force: false });
      if (drained.status !== 200 || drained.data?.upgrading !== true || drained.data.forced !== false) {
        throw new Failure(drained.status === 409 ? 'daemon-drained-busy' : 'daemon-drain-unconfirmed');
      }
      const renewed = await stationRequest(origin, '/api/workstation/maintenance', { action: 'enter' }, cookie);
      if (renewed.status !== 200 || renewed.data?.maintenance !== true || stopping || pair.station.exited ||
          pair.daemon.exited || (await daemonIdentity(location)).identity !== daemon.identity) throw new Failure('maintenance-unconfirmed');

      restartStarted = true;
      await stop();
      await boot(candidate);
      committing = true;
      selection = await commitCandidate(location, selection, candidate);
      publish();
      await prune(location, selection).catch(() => {});
      return result('upgraded');
    } catch (error) {
      const reason = error instanceof Failure ? error.message : 'upgrade-operation-failed';
      if (stopping || committing) {
        recovering = true;
        frontend.hide();
        return result('recovery-required', reason);
      }
      if (restartStarted) {
        try {
          await stop();
          await boot(selection.current);
          await saveSelection(location, selection);
          publish();
          await prune(location, selection).catch(() => {});
          return result('rolled-back', reason);
        } catch {
          recovering = true;
          return result('recovery-required', 'rollback-unavailable');
        }
      }
      let released = !leasePossible;
      if (leasePossible) {
        try {
          const leave = await stationRequest(origin, '/api/workstation/maintenance', { action: 'leave' }, cookie);
          released = leave.status === 200 && leave.data?.maintenance === false;
        } catch { /* The station's bounded maintenance lease expires on its own. */ }
      }
      if (candidate) {
        try { await saveSelection(location, selection); }
        catch { recovering = true; return result('recovery-required', 'selection-repair-required'); }
        await prune(location, selection).catch(() => {});
      }
      // A daemon drain is intentionally sticky. An ambiguous/busy drain can't
      // justify interrupting active work just to clear the latch. Retrying
      // after jobs settle can complete the upgrade; restart also clears it.
      return result(drainAttempted || !released ? 'recovery-required' : 'unchanged', reason);
    }
  }

  async function dispatch(input) {
    if (input.command === 'check') {
      const info = await manifest(readChannel());
      const current = selection.current.version;
      return { current, latest: info.version, upgradable: newer(info.version, current) };
    }
    if (input.command === 'upgrade' && versionParts(input.version)) {
      if (operation) return result('unchanged', 'operation-in-progress');
      operation = upgrade(input.version).finally(finishOperation);
      return operation;
    }
    throw new Failure('invalid-command');
  }

  let trySeed;
  try { ({ selection, trySeed } = await repair(location)); }
  catch (error) {
    throw new Failure(error instanceof Failure ? error.message : 'selection-repair-failed');
  }
  if (stopping) return;
  // 30141 is the container ingress: Kiri publishes it on host loopback, the
  // Linux install on loopback or to its HTTPS front. Only the stable relay
  // needs this container interface.
  await listen(frontend.proxy, ingressPort, '0.0.0.0');
  control = createServer(socket => {
    connections.add(socket);
    socket.once('close', () => connections.delete(socket));
    socket.on('error', () => socket.destroy());
    socket.setTimeout(2000, () => socket.destroy());
    let input = '';
    socket.on('data', function receive(chunk) {
      input += chunk.toString('utf8');
      if (input.length > 512) return socket.destroy();
      if (!input.endsWith('\n')) return;
      socket.off('data', receive);
      socket.setTimeout(0);
      void Promise.resolve().then(() => dispatch(JSON.parse(input))).then(
        value => socket.end(`${JSON.stringify({ value })}\n`),
        error => socket.end(`${JSON.stringify({ error: error instanceof Failure ? error.message : 'operation-failed' })}\n`),
      );
    });
  });
  await rm(location.control, { force: true });
  if (trySeed && !stopping) {
    operation = tryBootSeed(location, selection, boot, stop);
    try { selection = (await operation) ?? selection; }
    catch {
      if (stopping) return;
      frontend.proxy.close();
      await stop().catch(() => {});
      throw new Failure('seed-selection-repair-required');
    } finally { operation = undefined; }
  }
  if (stopping) return;
  try {
    if (!pair) await boot(selection.current);
    publish();
  } catch {
    process.stderr.write('Workstation components are unavailable. See the local daemon log.\n');
    scheduleRestart();
  }
  if (!stopping) await listen(control, location.control);
}

async function cli(location, input) {
  const socket = createConnection(location.control);
  socket.setTimeout(480_000, () => socket.destroy(new Error('no response')));
  try {
    await new Promise((resolve, reject) => { socket.once('connect', resolve); socket.once('error', reject); });
    socket.write(`${JSON.stringify(input)}\n`);
    let raw = '';
    for await (const chunk of socket) {
      raw += chunk.toString('utf8');
      if (raw.length > 2048) throw new Failure('supervisor-response-invalid');
    }
    const answer = JSON.parse(raw);
    if (answer.error) throw new Failure(answer.error);
    if (!answer.value) throw new Failure('supervisor-response-invalid');
    return answer.value;
  } finally { socket.destroy(); }
}

async function main() {
  process.umask(0o077);
  const location = paths();
  const [command, ...args] = process.argv.slice(2);
  if (command === 'supervise' && args.length === 0) return supervise(location);
  if (command === 'run-pf') {
    const { current } = readSelection(location);
    const executable = join(location.releases, current.id, 'bin/pf');
    const env = { ...process.env };
    delete env.PF_STATION_PASSWORD;
    return process.execve(executable, ['pf', ...args], env);
  }
  if (!(command === 'check' && args.length === 0 || command === 'upgrade' && args.length === 1 && versionParts(args[0]))) {
    throw new Failure('usage: bundle.mjs check | upgrade <version>');
  }
  try {
    const value = await cli(location, { command, version: args[0] });
    process.stdout.write(`${JSON.stringify(value)}\n`);
  } catch (error) {
    if (command === 'upgrade') {
      let version = null;
      try { version = readSelection(location).current.version; } catch { /* Selection is unavailable. */ }
      process.stdout.write(`${JSON.stringify({ status: 'recovery-required', version, reason: 'supervisor-unavailable' })}\n`);
    }
    throw error;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    process.stderr.write(`${error instanceof Failure ? error.message : 'bundle-operation-unavailable'}\n`);
    process.exitCode = 1;
  });
}
