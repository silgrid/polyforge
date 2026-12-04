// Shared fixtures of the launcher tests: the fake pf, station and tailscaled of the dev.25 runtime.test.mjs (unchanged),
// release trees that carry this launcher as their station/launcher/, signed channels in the new format (CONTRACT
// §I6.2; Bundle envelopes with per-component ZIPs as bundle/package.mjs publishes them), and a temporary image whose
// bundle.mjs is the stage 0 stand-in test/stage0.mjs (or the real boot/bootloader.mjs).
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto';
import { chmod, copyFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createEnvelope, keyIdFor } from '../../channel/envelope.mjs';
import { releaseTrees as referenceTrees } from '../../boot/test/vectors/tree-digest.mjs';

export const here = dirname(fileURLToPath(import.meta.url));
export const launcherDir = join(here, '..');
export const stage0 = join(here, 'stage0.mjs');
export const bootloader = join(here, '..', '..', 'boot', 'bootloader.mjs');
export const arch = { x64: 'amd64', arm64: 'arm64' }[process.arch];
export const isolated = process.platform === 'linux' && spawnSync('unshare', ['--map-root-user', '--net', 'sh', '-c',
  'ip link set lo up'], { stdio: 'ignore' }).status === 0;
export const isolatedMount = isolated && spawnSync('unshare', ['--map-root-user', '--net', '--mount', 'sh', '-c', 'ip link set lo up'],
  { stdio: 'ignore' }).status === 0;
export const skipIsolation = !isolated && 'needs unshare --map-root-user --net and ip';
export const skipHub = !isolatedMount && 'needs unshare --map-root-user --net --mount and ip';

export async function directory(t, prefix = 'pf-launcher-test-') {
  const root = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

/** The launcher's shipped files ({'station/launcher/<name>': [text, mode]}); `broken` replaces supervise.mjs. */
export async function launcherFiles({ broken } = {}) {
  const files = {};
  for (const name of await readdir(launcherDir)) {
    if (name.endsWith('.mjs') || name.endsWith('.md')) files[`station/launcher/${name}`] = [await readFile(join(launcherDir, name), 'utf8'), 0o100644];
  }
  if (broken) files['station/launcher/supervise.mjs'] = [broken, 0o100644];
  return files;
}

/** Writes {path: [text, mode]} under dir. */
export async function writeFiles(dir, files) {
  for (const [name, [contents, mode]] of Object.entries(files)) {
    await mkdir(join(dir, name, '..'), { recursive: true });
    await writeFile(join(dir, name), contents, { mode: mode & 0o777 });
    await chmod(join(dir, name), mode & 0o777);
  }
}

export async function makeZip(root, entries) {
  const filename = join(root, `${randomUUID()}.zip`);
  execFileSync('python3', ['-I', '-c', `
import json, sys, warnings, zipfile
warnings.filterwarnings('ignore', message='Duplicate name:')
with zipfile.ZipFile(sys.argv[1], 'x') as bundle:
    for name, contents, mode in json.load(sys.stdin):
        entry = zipfile.ZipInfo(name)
        entry.create_system = 3
        entry.external_attr = mode << 16
        bundle.writestr(entry, contents, zipfile.ZIP_DEFLATED)
`, filename], { input: JSON.stringify(entries) });
  return readFile(filename);
}

export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const roots = { pf: 'bin', station: 'station', web: 'web', workflows: 'workflows' };

/**
 * A signing key and channel identity: {key (private), publicKeyPem, keyId, channel: 'test', root: '/channels/test'}.
 * `channelJson(origins)` is the image's channel.json text.
 */
export function channelKey() {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' });
  const keyId = keyIdFor(publicKey, 'test');
  return { key: privateKey, publicKeyPem, keyId, channel: 'test', root: '/channels/test',
    channelJson: origins => JSON.stringify({ channel: 'test', origins, root: '/channels/test', keyId, publicKeyPem }) };
}

/**
 * Publishes the release `files` ({path: [text, mode]}) as `version`: the four component ZIPs (each only its root's
 * members; `extra` adds [name, text, mode] members to a component) and the signed manifest envelope. Returns
 * {files: Map(name → bytes) for a server keyed by the URL's last segment, envelope (bytes), payload, components}.
 * `mutate(payload)` edits the payload before signing.
 */
export async function publish(work, signer, version, files, { extra = {}, mutate, origins } = {}) {
  const tree = join(work, `tree-${randomUUID()}`);
  await writeFiles(tree, files);
  const trees = referenceTrees(tree);
  const out = new Map();
  const components = [];
  for (const [name, root] of Object.entries(roots)) {
    const entries = Object.entries(files).filter(([path]) => path.split('/')[0] === root).map(([path, [text, mode]]) => [path, text, mode]);
    const zip = await makeZip(work, [...entries, ...(extra[name] ?? [])]);
    out.set(sha256(zip), zip);
    components.push({ name, sha256: sha256(zip), size: zip.length, expanded: entries.reduce((sum, [, text]) => sum + Buffer.byteLength(text), 0), tree: trees[name] });
  }
  const payload = { schema: 2, kind: 'bundle', channel: signer.channel, version, platform: `linux/${arch}`,
    published: '2026-12-03T00:00:00Z', requires: { base: 1 }, components, ...(origins && { origins }) };
  mutate?.(payload);
  const envelope = createEnvelope(Buffer.from(JSON.stringify(payload)), signer.key, 'test');
  out.set('manifest.json', envelope);
  await rm(tree, { recursive: true, force: true });
  return { files: out, envelope, payload, components };
}

/** Writes a published release's files into dir (names = the URL's last segment) for the drivers' channel servers. */
export async function writeChannel(dir, published) {
  await mkdir(dir, { recursive: true });
  for (const [name, bytes] of published.files) await writeFile(join(dir, name), bytes);
}

// ---- dev.25 fakes, unchanged ----

export const fixturePf = (version = 'v0.2.4', statusVersion = version, embedded = ['v0.3.0']) => String.raw`#!/usr/bin/env node
const { appendFileSync, cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } = require('node:fs');
const { createServer } = require('node:http');
const { basename, dirname, join } = require('node:path');
const args = process.argv.slice(2);
const embedded = ${JSON.stringify(embedded)};
const log = entry => appendFileSync(process.env.FIXTURE_LOG, JSON.stringify({ from: 'pf', version: '${version}', ...entry }) + '\n');
const mode = () => { try { return JSON.parse(readFileSync(join(process.env.PF_STATION_STATE, 'fixture.json'), 'utf8')); } catch { return {}; } };
const flag = name => { const at = args.indexOf(name); return at < 0 ? args.find(arg => arg.startsWith(name + '='))?.slice(name.length + 1) : args[at + 1]; };
const fail = (text, code = 1) => { process.stderr.write(text + '\n'); process.exit(code); };
const config = join(process.env.XDG_CONFIG_HOME, 'polyforge/cli.toml');
const readConfig = () => Object.fromEntries(readFileSync(config, 'utf8').split('\n').map(line => /^(\w+) = "(.*)"$/.exec(line))
  .filter(Boolean).map(match => [match[1], match[2]]));
const writeConfig = values => writeFileSync(config, Object.entries(values).map(([key, value]) => key + ' = "' + value + '"\n').join(''));
const data = flag('--data-dir');
const db = data && join(data, 'aihub.db');
// schema.json as pf writes it (G internal/aihub/migrate.go): {versions, applying?}. A version written before its
// upgrade.sql commits (applying, AHREV L1) is in versions, and pending again for a pf that embeds it.
const record = () => JSON.parse(readFileSync(join(data, 'schema.json'), 'utf8'));
const versions = () => record().versions;
// hang <point>: says so in <state>/hung and blocks until killed (a power loss there).
const hang = point => {
  if (mode().hang !== point) return;
  writeFileSync(join(process.env.PF_STATION_STATE, 'hung'), point);
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
};
// pf's opener (G 50c1d190): no store beside a staged one is an interrupted restore; nothing opens or creates it.
if (data && args[0] === 'aihub' && args[1] !== 'restore' && args[1] !== 'snapshot' && !existsSync(data) && existsSync(data + '.restore')) {
  log({ refused: 'aihub-restore-interrupted' });
  fail('pf aihub: aihub-restore-interrupted: ' + data + ' is missing and ' + data + '.restore exists');
}
if (args.join(' ') === '--json version') {
  process.stdout.write('{"version":"${version}"}\n');
} else if (args[0] === 'aihub' && args[1] === '--data-dir') {
  log({ serve: flag('--listen') });
  if (mode().hub === 'crash') process.exit(1);
  setTimeout(() => createServer((req, res) => res.writeHead(401, { 'content-type': 'application/json' })
    .end('{"code":"AUTH-401","detail":"missing api key"}')).listen(8420, '127.0.0.1'), mode().hubDelay ?? 0);
  process.once('SIGTERM', () => process.exit(0));
} else if (args[0] === 'aihub' && args[1] === 'init') {
  log({ init: args.slice(2).filter(arg => arg.startsWith('--') && arg.includes('=')) });
  mkdirSync(data, { recursive: true });
  if (!existsSync(db)) {
    writeFileSync(db, 'store\n');
    writeFileSync(join(data, 'schema.json'), JSON.stringify({ versions: embedded }));
  }
  writeFileSync(flag('--key-out'), 'fixture-issued-key-0123456789\n', { mode: 0o600 });
  process.stdout.write('aihub init: created the user usr_fixture1 (admin) and no project; the key is in ' + flag('--key-out') + ' (0600)\n');
} else if (args[0] === 'aihub' && args[1] === 'migrate') {
  const check = args.includes('--check');
  log({ migrate: check ? 'check' : 'apply' });
  if (check) hang('check');
  if (!existsSync(db)) process.exit(0);
  // unreadable: a record pf cannot read (exit 1 without aihub-schema-newer), as without schema.json.
  if (mode().migrate === 'unreadable') fail('pf aihub migrate: the schema record is unreadable');
  if (versions().some(item => !embedded.includes(item))) fail('pf aihub migrate: aihub-schema-newer: the store carries newer schema');
  const pending = embedded.filter(item => !versions().includes(item) || item === record().applying);
  if (check) { if (pending.length) { process.stdout.write(pending.map(item => 'pending ' + item + '\n').join('')); process.exit(3); } process.exit(0); }
  if (mode().migrate === 'fail') fail('pf aihub migrate: upgrade.sql failed');
  appendFileSync(db, 'migrated ' + pending.join(' ') + '\n');
  writeFileSync(join(data, 'schema.json'), JSON.stringify({ versions: embedded }));
} else if (args[0] === 'aihub' && args[1] === 'snapshot') {
  log({ snapshot: basename(flag('--out')) });
  if (readFileSync(db, 'utf8').includes('corrupt')) fail('pf aihub snapshot: aihub-integrity-failed: integrity_check answered "malformed"');
  cpSync(data, flag('--out'), { recursive: true });
  writeFileSync(join(flag('--out'), 'manifest.json'), '{}');
} else if (args[0] === 'aihub' && args[1] === 'restore') {
  log({ restore: basename(flag('--from')), aside: basename(flag('--aside')) });
  if (mode().restore === 'fail') fail('pf aihub restore: aihub-snapshot-invalid: digest mismatch');
  // As pf since G 50c1d190: build <data>.restore, rename data aside, rename <data>.restore in; a rerun of the same
  // command after a kill between the renames finishes it. restore 'interrupt' kills itself between them; hang
  // restore-staged / restore-between / restore-done stops before the first rename, between them, or after both.
  const staged = data + '.restore';
  if (!existsSync(data) && existsSync(staged)) { renameSync(staged, data); process.exit(0); }
  rmSync(staged, { recursive: true, force: true });
  cpSync(flag('--from'), staged, { recursive: true });
  rmSync(join(staged, 'manifest.json'));
  mkdirSync(dirname(flag('--aside')), { recursive: true });
  hang('restore-staged');
  renameSync(data, flag('--aside'));
  if (mode().restore === 'interrupt') process.kill(process.pid, 'SIGKILL');
  hang('restore-between');
  renameSync(staged, data);
  hang('restore-done');
} else if (args.join(' ') === '--json config list') {
  const values = readConfig();
  process.stdout.write(JSON.stringify({ items: [{ key: 'server', value: values.server ?? 'http://localhost:8420', source: values.server ? 'file' : 'default' },
    { key: 'api_key', source: values.api_key ? 'file' : 'default' }] }) + '\n');
} else if (args[0] === 'config' && args[1] === 'set') {
  log({ config: args[2] });
  writeConfig({ ...readConfig(), [args[2]]: args[3] });
} else if (args.join(' ') === '--json cell rotate-key default') {
  let key = '';
  process.stdin.on('data', chunk => { key += chunk; }).on('end', () => {
    log({ rotate: key.length });
    writeConfig({ ...readConfig(), api_key: key });
    process.stdout.write('{"profile":"default","status":"applied"}\n');
  });
} else if (args[0] === 'supervise') {
  const socket = process.env.PF_DAEMON_SOCKET;
  const status = { version: '${statusVersion}', shutting_down: false, jobs: [], queue: { pending: 0, running: 0 },
    tasks: { running: 0 }, background_model_calls: { running: 0 }, cells: [{ profile: 'default', pending: 0, running: 0 }] };
  rmSync(socket, { force: true });
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      let reply = { ...status, cells: [{ profile: 'default', pending: 0, running: 0, ...mode().work }] };
      let code = 200;
      if (req.url === '/ops/drain') {
        appendFileSync(process.env.FIXTURE_LOG, JSON.stringify({ from: 'daemon', path: req.url, body: JSON.parse(body) }) + '\n');
        [code, reply] = process.env.FIXTURE_DRAIN === 'busy' ? [409, { error: 'busy' }] : [200, { upgrading: true, forced: false }];
      }
      res.writeHead(code, { 'content-type': 'application/json' }).end(JSON.stringify(reply));
    });
  });
  const { daemonDelay = 0, daemonTermDelay = 0 } = mode();
  const dataDir = args[args.indexOf('--data-dir') + 1];
  // One stop however often it is asked for, as pf supervise.
  let stopping = false;
  process.on('SIGTERM', () => {
    if (stopping) return;
    stopping = true;
    setTimeout(() => { rmSync(socket, { force: true }); process.exit(0); }, daemonTermDelay);
  });
  // What the daemon's environment gives the agents it runs: PATH's first entry, mise's directories, stage 0's variables.
  writeFileSync(join(dataDir, 'daemon-env.json'), JSON.stringify({ path0: process.env.PATH.split(':')[0],
    mise: Object.fromEntries(Object.entries(process.env).filter(([key]) => key.startsWith('MISE_'))),
    launcher: process.env.PF_STATION_LAUNCHER ?? null, boot: Object.keys(process.env).filter(key => key.startsWith('PF_BOOT_')) }));
  // A delayed daemon says when it is up and waiting (its SIGTERM handler set) before it listens.
  if (daemonDelay) writeFileSync(join(dataDir, 'daemon.waiting'), '');
  setTimeout(() => server.listen(socket, () => writeFileSync(join(dataDir, 'daemon.lock'), process.pid + '\n')), daemonDelay);
} else {
  process.exit(2);
}
`;

export const fixtureStation = (label, healthy = true) => String.raw`import { appendFileSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
const origin = new URL(process.env.PF_STATION_ORIGIN);
const token = '${label}'.padEnd(43, 'x');
const index = readFileSync(join(process.env.PF_STATION_WEB, 'index.html'));
const log = entry => appendFileSync(process.env.FIXTURE_LOG, JSON.stringify({ from: '${label}', ...entry }) + '\n');
const json = (res, code, value, headers = {}) =>
  res.writeHead(code, { 'content-type': 'application/json', 'x-fixture-station': '${label}', ...headers }).end(JSON.stringify(value));
createServer((req, res) => {
  let body = '';
  req.on('data', chunk => { body += chunk; });
  req.on('end', () => {
    if (req.headers.host !== origin.host) return json(res, 403, { error: 'host' });
    if (req.url === '/app/') return res.writeHead(200, { 'content-length': index.length }).end(req.method === 'HEAD' ? undefined : index);
    if (req.headers.origin !== undefined && req.headers.origin !== origin.origin) return json(res, 403, { error: 'origin' });
    const signedIn = req.headers.cookie === 'pi_web_session=' + token;
    if (req.url === '/api/web-auth' && req.method === 'GET') return ${healthy} ? json(res, 200, { enabled: true, authenticated: signedIn }) : json(res, 503, {});
    if (req.url === '/api/web-auth' && req.method === 'POST') {
      if (JSON.parse(body).password !== process.env.PF_STATION_PASSWORD) return json(res, 401, { error: 'password' });
      log({ path: req.url, host: req.headers.host, origin: req.headers.origin });
      const secure = origin.protocol === 'https:' ? '; Secure' : '';
      return json(res, 200, { ok: true }, { 'set-cookie': 'pi_web_session=' + token + '; HttpOnly; SameSite=Strict; Path=/' + secure });
    }
    if (req.url === '/api/workstation/maintenance' && req.method === 'POST') {
      const { action } = JSON.parse(body);
      log({ path: req.url, action, host: req.headers.host, origin: req.headers.origin, signedIn });
      if (!signedIn) return json(res, 401, { error: 'login' });
      if (req.headers.origin !== origin.origin) return json(res, 403, { error: 'origin required' });
      return json(res, 200, { maintenance: action === 'enter' });
    }
    json(res, 404, { error: 'not found' });
  });
}).listen(Number(process.env.PF_STATION_PORT), process.env.PF_STATION_HOST);
process.once('SIGTERM', () => process.exit(0));
`;

export const fixtureTailscaled = version => String.raw`#!/usr/bin/env node
const { appendFileSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { createServer } = require('node:http');
const { dirname, join } = require('node:path');
const args = process.argv.slice(2);
const flag = name => args.find(arg => arg.startsWith(name + '='))?.slice(name.length + 1);
const statedir = flag('--statedir');
const root = dirname(statedir);
let mode = {};
try { mode = JSON.parse(readFileSync(join(root, 'fixture.json'), 'utf8'))['${version}'] ?? {}; } catch {}
const log = entry => appendFileSync(join(root, 'events.jsonl'), JSON.stringify({ version: '${version}', pid: process.pid, ...entry }) + '\n');
log({ event: 'start', args, cwd: process.cwd(), env: Object.keys(process.env).sort(), home: process.env.HOME, logs: process.env.TS_LOGS_DIR });
process.stderr.write('fake tailscaled ${version} starting\n');
for (let i = 0; i < (mode.spam ?? 0); i++) process.stderr.write('y'.repeat(1023) + '\n');
if (mode.crash) {
  process.stderr.write('fake tailscaled ${version}: crash\n');
  process.exit(1);
}
const socket = flag('--socket');
setTimeout(() => {
  rmSync(socket, { force: true });
  createServer((req, res) => res.writeHead(200, { 'content-type': 'application/json' })
    .end(JSON.stringify({ Version: '${version}', BackendState: mode.backend ?? 'NeedsLogin' })))
    .listen(socket, () => writeFileSync(join(statedir, 'tailscaled.state'), '{}'));
}, mode.delay ?? 0);
process.once('SIGTERM', () => {
  log({ event: 'term' });
  rmSync(socket, { force: true });
  process.exit(0);
});
`;

export const fixtureTailscaleCli = String.raw`#!/usr/bin/env node
const { request } = require('node:http');
const [socket, ...rest] = process.argv.slice(2);
if (!socket.startsWith('--socket=') || rest.join(' ') !== 'status --json --peers=false') process.exit(2);
request({ socketPath: socket.slice('--socket='.length), path: '/localapi/v0/status' }, res => {
  let body = '';
  res.on('data', chunk => { body += chunk; }).on('end', () => process.stdout.write(body + '\n'));
}).once('error', () => {
  process.stderr.write("failed to connect to local tailscaled; it doesn't appear to be running\n");
  process.exit(1);
}).end();
`;

export async function installTailscale(state, { versions, current, remote, fixture, real }) {
  const root = join(state, 'tailscale');
  for (const version of versions) {
    const dir = join(root, 'bin', version);
    await mkdir(dir, { recursive: true, mode: 0o755 });
    for (const [name, text] of [['tailscaled', fixtureTailscaled(version)], ['tailscale', fixtureTailscaleCli]]) {
      if (real) await copyFile(join(real, name), join(dir, name));
      else await writeFile(join(dir, name), text);
      await chmod(join(dir, name), 0o755);
    }
  }
  if (current) await writeFile(join(root, 'current'), `${current}\n`);
  if (remote) await writeFile(join(root, 'remote.json'), JSON.stringify(remote));
  if (fixture) await writeFile(join(root, 'fixture.json'), JSON.stringify(fixture));
  await chmod(root, 0o755);
}


export function fixtureTree(label, pf = fixturePf(), healthy = true) {
  return {
    'bin/pf': [pf, 0o100755],
    'station/package.json': ['{"type":"module"}\n', 0o100644],
    'station/src.ts': [fixtureStation(label, healthy), 0o100644],
    'web/index.html': [`<title>${label}</title>`, 0o100644],
    'workflows/test/workflow.yaml': ['name: test', 0o100644],
  };
}

/** A release tree with this launcher (or `launcher` overrides) as station/launcher/. */
export async function releaseTree(label, pf, healthy, launcher = {}) {
  return { ...fixtureTree(label, pf, healthy), ...await launcherFiles(launcher) };
}

/**
 * A temporary image: bootstrap/{bundle.mjs (the stage 0 stand-in, or `boot` = the real bootloader), segfetch.mjs, seed/
 * (files; only the stand-in reads it: the real stage 0 is seedless, boot/CONTRACT.md 附录 B), seed-version, base.json}
 * and an empty state directory.
 */
export async function makeImage(root, { seedFiles, seedVersion, level = 1, stage0File = stage0 }) {
  const bootstrap = join(root, 'bootstrap');
  const state = join(root, 'state');
  await mkdir(bootstrap, { recursive: true });
  await mkdir(state, { recursive: true });
  await copyFile(stage0File, join(bootstrap, 'bundle.mjs'));
  await copyFile(join(here, '..', '..', 'boot', 'segfetch.mjs'), join(bootstrap, 'segfetch.mjs'));   // the real stage 0's downloader
  await writeFiles(join(bootstrap, 'seed'), seedFiles);
  await writeFile(join(bootstrap, 'seed-version'), `${seedVersion}\n`);
  await writeFile(join(bootstrap, 'base.json'), JSON.stringify({ level, version: seedVersion, platform: `linux/${arch}`, node: process.versions.node, mise: 'test', stage0: 2 }));
  return { bootstrap, state };
}

/** An existing volume whose committed release is `files` as `version` (what dev.22–25 or an earlier M left). */
export async function committedVolume(state, version, files) {
  const c = join(state, 'components');
  const current = { version, id: randomUUID() };
  await writeFiles(join(c, 'releases', current.id), files);
  await writeFile(join(c, 'selection.json'), JSON.stringify({ current, previous: null, pending: null }));
  return current;
}

/** Runs a driver script inside a private network (and mount) namespace; resolves its JSON stdout. */
export async function inNamespace(script, args, env, { mount = false } = {}) {
  const child = spawn('unshare', ['--map-root-user', '--net', ...(mount ? ['--mount'] : []), 'sh', '-c',
    'ip link set lo up && exec "$0" "$@"', process.execPath, script, ...args],
  { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'inherit'] });
  let output = '';
  child.stdout.on('data', chunk => { output += chunk; });
  const code = await new Promise(resolve => child.once('exit', resolve));
  if (code !== 0) throw new Error(`driver exit ${code}: ${output}`);
  return JSON.parse(output);
}

export const jsonl = async file => (await readFile(file, 'utf8').catch(() => '')).split('\n').filter(Boolean).map(line => JSON.parse(line));
export const readSelection = async state => JSON.parse(await readFile(join(state, 'components/selection.json'), 'utf8'));

/**
 * For a test file whose cases open local servers or mounts: outside a namespace, defines one test that re-runs the
 * file under `unshare --map-root-user --net --mount` (lo up) and returns true (define nothing else); inside, false.
 */
export async function reexecInNamespace(url, test) {
  if (process.env.LAUNCHER_TEST_NETNS === '1') return false;
  const file = fileURLToPath(url);
  test(`${file.split('/').pop()} in a private network and mount namespace`, { skip: skipHub }, async t => {
    const env = { ...process.env, LAUNCHER_TEST_NETNS: '1' };
    delete env.NODE_TEST_CONTEXT;
    const child = spawn('unshare', ['--map-root-user', '--net', '--mount', 'sh', '-c', 'ip link set lo up && exec "$0" "$@"',
      process.execPath, '--test-reporter=spec', file], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    child.stdout.on('data', chunk => { output += chunk; });
    child.stderr.on('data', chunk => { output += chunk; });
    const code = await new Promise(resolve => child.once('exit', resolve));
    for (const line of output.trimEnd().split('\n')) t.diagnostic(line);
    if (code !== 0) throw new Error(`inner suite exit ${code}\n${output}`);
  });
  return true;
}
