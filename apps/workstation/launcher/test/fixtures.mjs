// Shared fixtures of the launcher tests: the fakes of a dev.29 release (bin/pf, the AIHub, the station with its engine,
// the hub-key library call) and of tailscaled, release trees that carry this launcher as their station/launcher/, signed channels in the new format (CONTRACT
// §I6.2; Bundle envelopes with per-component ZIPs as bundle/package.mjs publishes them), and a temporary image whose
// stage 0 is the stand-in test/stage0.mjs (or the real Go bootloader, boot/test/build.mjs).
import { execFileSync, spawn } from 'node:child_process';
import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { chmod, copyFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createEnvelope, keyIdFor } from '../../channel/envelope.mjs';
import { releaseTrees as referenceTrees } from '../../boot/test/vectors/tree-digest.mjs';
import { bootloaderBinary } from '../../boot/test/build.mjs';
import { proxyVariables } from './proxy.mjs';
import { hostFreeEnv, needRoot } from '../../test-host.mjs';

export const here = dirname(fileURLToPath(import.meta.url));
export const launcherDir = join(here, '..');
/** The placeholder every dev.29 Bundle carries as station/src.ts (bundle/package.mjs). */
const stationPlaceholder = readFileSync(join(here, '..', '..', 'bundle', 'station-src.ts'), 'utf8');
export const stage0 = join(here, 'stage0.mjs');
/** The real stage 0 (the Go binary), built on first use. */
export const bootloader = () => bootloaderBinary();
/** The image level the real stage 0 has (internal/bootloader Level): every Bundle here requires it. */
export const LEVEL = 5;
export const arch = { x64: 'amd64', arm64: 'arm64' }[process.arch];

export async function directory(t, prefix = 'pf-launcher-test-') {
  const root = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

/** The launcher's shipped files ({'station/launcher/<name>': [text, mode]}); `broken` replaces supervise.mjs; `dir` another launcher's. */
export async function launcherFiles({ broken, dir = launcherDir } = {}) {
  const files = {};
  for (const name of await readdir(dir)) {
    if (name.endsWith('.mjs') || name.endsWith('.md')) files[`station/launcher/${name}`] = [await readFile(join(dir, name), 'utf8'), 0o100644];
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
const roots = { pf: 'bin', runtime: 'runtime', station: 'station', web: 'web', workflows: 'workflows' };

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
 * Publishes the release `files` ({path: [text, mode]}) as `version`: the five component ZIPs (each only its root's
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
    published: '2026-12-03T00:00:00Z', requires: { base: LEVEL }, components, ...(origins && { origins }) };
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

// ---- the dev.29 release shape (boot/CONTRACT.md 附录 D): fakes of bin/pf (the TS pf, which hands `pf aihub` to the
// Go AIHub by execve), station/aihub/aihub (the AIHub: the dev.25 fake's aihub half, unchanged), station/station.mjs
// (the station: its page and login, and its engine's pf socket with the dev.28 daemon's routes and keys) and
// station/hub-key.mjs (the pf library call that binds the default Cell to the built-in AIHub, O-a). Like the real
// build, which stamps one version into bin/pf and the station, the fake components read their parameters from the
// release's bin/pf (its `// fixture-pf {...}` line). The dev.28 shape is fixtures-dev28.mjs. ----

/** The release's fixture parameters ({version, statusVersion, embedded}), from bin/pf next to `from` (a station/ file). */
const fixtureParams = String.raw`JSON.parse(/^\/\/ fixture-pf (.*)$/m.exec(readFileSync(new URL('../bin/pf', import.meta.url), 'utf8'))[1])`;

export const fixturePf = (version = 'v0.2.4', statusVersion = version, embedded = ['v0.3.0']) => String.raw`#!/usr/bin/env node
// fixture-pf ${JSON.stringify({ version, statusVersion, embedded })}
const { readFileSync } = require('node:fs');
const { dirname, join } = require('node:path');
const args = process.argv.slice(2);
const config = join(process.env.XDG_CONFIG_HOME, 'polyforge/cli.toml');
const readConfig = () => Object.fromEntries(readFileSync(config, 'utf8').split('\n').map(line => /^(\w+) = "(.*)"$/.exec(line))
  .filter(Boolean).map(match => [match[1], match[2]]));
if (args[0] === 'aihub') {
  // CONTRACT 附录 D2: the AIHub beside this pf, same pid, the arguments after "aihub".
  const aihub = join(dirname(dirname(__filename)), 'station/aihub/aihub');
  process.execve(aihub, [aihub, ...args.slice(1)], process.env);
} else if (args.join(' ') === '--json version') {
  process.stdout.write('{"version":"${version}"}\n');
} else if (args.join(' ') === '--json config list') {
  const values = readConfig();
  process.stdout.write(JSON.stringify({ items: [{ key: 'server', value: values.server ?? 'http://localhost:8420', source: values.server ? 'file' : 'default' },
    { key: 'api_key', source: values.api_key ? 'file' : 'default' }] }) + '\n');
} else {
  process.exit(2);
}
`;

export const fixtureAihub = String.raw`#!/usr/bin/env node
import { appendFileSync, cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { basename, dirname, join } from 'node:path';
const { version, embedded } = JSON.parse(/^\/\/ fixture-pf (.*)$/m.exec(readFileSync(join(dirname(process.argv[1]), '../../bin/pf'), 'utf8'))[1]);
// As pf saw them: "aihub" and what followed it.
const args = ['aihub', ...process.argv.slice(2)];
const log = entry => appendFileSync(process.env.FIXTURE_LOG, JSON.stringify({ from: 'pf', version, ...entry }) + '\n');
const mode = () => { try { return JSON.parse(readFileSync(join(process.env.PF_STATION_STATE, 'fixture.json'), 'utf8')); } catch { return {}; } };
const flag = name => { const at = args.indexOf(name); return at < 0 ? args.find(arg => arg.startsWith(name + '='))?.slice(name.length + 1) : args[at + 1]; };
const fail = (text, code = 1) => { process.stderr.write(text + '\n'); process.exit(code); };
const data = flag('--data-dir');
const db = data && join(data, 'aihub.db');
const record = () => JSON.parse(readFileSync(join(data, 'schema.json'), 'utf8'));
const versions = () => record().versions;
const hang = point => {
  if (mode().hang !== point) return;
  writeFileSync(join(process.env.PF_STATION_STATE, 'hung'), point);
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
};
if (data && args[1] !== 'restore' && args[1] !== 'snapshot' && !existsSync(data) && existsSync(data + '.restore')) {
  log({ refused: 'aihub-restore-interrupted' });
  fail('pf aihub: aihub-restore-interrupted: ' + data + ' is missing and ' + data + '.restore exists');
}
if (args[1] === '--data-dir') {
  log({ serve: flag('--listen') });
  if (mode().hub === 'crash') process.exit(1);
  setTimeout(() => createServer((req, res) => res.writeHead(401, { 'content-type': 'application/json' })
    .end('{"code":"AUTH-401","detail":"missing api key"}')).listen(8420, '127.0.0.1'), mode().hubDelay ?? 0);
  process.once('SIGTERM', () => process.exit(0));
} else if (args[1] === 'init') {
  log({ init: args.slice(2).filter(arg => arg.startsWith('--') && arg.includes('=')) });
  mkdirSync(data, { recursive: true });
  // The store's user (data/user): created with --user-id when given (dev.31), else usr_fixture1; a recorded user with
  // another id refuses the init (aihub-identity-mismatch), as the real init.
  const user = existsSync(join(data, 'user')) ? readFileSync(join(data, 'user'), 'utf8').trim() : undefined;
  const wanted = flag('--user-id');
  if (user && wanted && user !== wanted) fail('pf aihub init: aihub-identity-mismatch: ' + user + ' is not ' + wanted + ' — nothing was written');
  if (mode().init === 'fail') fail('pf aihub init: the identity transaction failed');
  if (!existsSync(db)) {
    writeFileSync(db, 'store\n');
    writeFileSync(join(data, 'schema.json'), JSON.stringify({ versions: embedded }));
  }
  if (!user) writeFileSync(join(data, 'user'), (wanted ?? 'usr_fixture1') + '\n');
  // committed, the key not yet written: a kill here loses the plaintext (a rerun reissues)
  hang('init-committed');
  writeFileSync(flag('--key-out'), 'fixture-issued-key-0123456789\n', { mode: 0o600 });
  process.stdout.write('aihub init: created the user ' + (user ?? wanted ?? 'usr_fixture1') + ' (admin) and no project; the key is in ' + flag('--key-out') + ' (0600)\n');
} else if (args[1] === 'check') {
  // dev.31: quick_check of a stopped store; "corrupt" in the database (or fixture check: corrupt) answers 4.
  log({ quickcheck: 'run' });
  hang('quick-check');
  if (!existsSync(db)) fail('pf aihub check: no store at ' + data);
  if (mode().check === 'slow') Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60000);
  if (mode().check === 'corrupt' || readFileSync(db, 'utf8').includes('corrupt')) {
    fail('pf aihub check: aihub-integrity-failed: quick_check of ' + db + ' answered: *** in database main ***', 4);
  }
  process.stdout.write('aihub check: ' + db + ' ok (quick_check)\n');
} else if (args[1] === 'migrate') {
  const check = args.includes('--check');
  log({ migrate: check ? 'check' : 'apply' });
  if (check) hang('check');
  if (!existsSync(db)) process.exit(0);
  if (mode().migrate === 'unreadable') fail('pf aihub migrate: the schema record is unreadable');
  if (versions().some(item => !embedded.includes(item))) fail('pf aihub migrate: aihub-schema-newer: the store carries newer schema');
  const pending = embedded.filter(item => !versions().includes(item) || item === record().applying);
  if (check) { if (pending.length) { process.stdout.write(pending.map(item => 'pending ' + item + '\n').join('')); process.exit(3); } process.exit(0); }
  if (mode().migrate === 'fail') fail('pf aihub migrate: upgrade.sql failed');
  appendFileSync(db, 'migrated ' + pending.join(' ') + '\n');
  writeFileSync(join(data, 'schema.json'), JSON.stringify({ versions: embedded }));
} else if (args[1] === 'snapshot') {
  log({ snapshot: basename(flag('--out')) });
  if (readFileSync(db, 'utf8').includes('corrupt')) fail('pf aihub snapshot: aihub-integrity-failed: integrity_check answered "malformed"');
  cpSync(data, flag('--out'), { recursive: true });
  writeFileSync(join(flag('--out'), 'manifest.json'), JSON.stringify({ schema: existsSync(join(data, 'schema.json')) ? versions() : null }));
} else if (args[1] === 'restore') {
  log({ restore: basename(flag('--from')), aside: basename(flag('--aside')) });
  hang('restore-precheck');
  if (mode().restore === 'fail') fail('pf aihub restore: aihub-snapshot-invalid: digest mismatch');
  // dev.31: a snapshot of a schema this pf does not embed is refused before the data dir is touched.
  const manifest = JSON.parse(readFileSync(join(flag('--from'), 'manifest.json'), 'utf8'));
  const newer = (manifest.schema ?? []).filter(item => !embedded.includes(item));
  if (existsSync(data) && newer.length) fail('pf aihub restore: aihub-schema-newer: the snapshot records schema version(s) ' + newer.join(' ') + ' this binary does not embed — nothing changed');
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
} else {
  process.exit(2);
}
`;

export const fixtureStation = (label, healthy = true) => String.raw`import { appendFileSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
const { statusVersion } = ${fixtureParams};
const origin = new URL(process.env.PF_STATION_ORIGIN);
const token = '${label}'.padEnd(43, 'x');
const index = readFileSync(join(process.env.PF_STATION_WEB, 'index.html'));
const log = entry => appendFileSync(process.env.FIXTURE_LOG, JSON.stringify({ from: '${label}', ...entry }) + '\n');
const mode = () => { try { return JSON.parse(readFileSync(join(process.env.PF_STATION_STATE, 'fixture.json'), 'utf8')); } catch { return {}; } };
const json = (res, code, value, headers = {}) =>
  res.writeHead(code, { 'content-type': 'application/json', 'x-fixture-station': '${label}', ...headers }).end(JSON.stringify(value));
const body = req => new Promise(resolve => { let text = ''; req.on('data', chunk => { text += chunk; }).on('end', () => resolve(text)); });
const web = createServer(async (req, res) => {
  const text = await body(req);
  if (req.headers.host !== origin.host) return json(res, 403, { error: 'host' });
  if (req.url === '/app/') return res.writeHead(200, { 'content-length': index.length }).end(req.method === 'HEAD' ? undefined : index);
  if (req.headers.origin !== undefined && req.headers.origin !== origin.origin) return json(res, 403, { error: 'origin' });
  const signedIn = req.headers.cookie === 'pi_web_session=' + token;
  if (req.url === '/api/web-auth' && req.method === 'GET') return ${healthy} ? json(res, 200, { enabled: true, authenticated: signedIn }) : json(res, 503, {});
  if (req.url === '/api/web-auth' && req.method === 'POST') {
    if (JSON.parse(text).password !== process.env.PF_STATION_PASSWORD) return json(res, 401, { error: 'password' });
    log({ path: req.url, host: req.headers.host, origin: req.headers.origin });
    const secure = origin.protocol === 'https:' ? '; Secure' : '';
    return json(res, 200, { ok: true }, { 'set-cookie': 'pi_web_session=' + token + '; HttpOnly; SameSite=Strict; Path=/' + secure });
  }
  if (req.url === '/api/web-auth' && req.method === 'DELETE') {
    log({ path: req.url, method: 'DELETE', signedIn });
    return json(res, 200, { ok: true });
  }
  if (req.url === '/api/host/dev-channel-eligibility' && req.method === 'GET') {
    log({ path: req.url, signedIn });
    return signedIn ? json(res, 200, { eligible: mode().devEligible === true }) : json(res, 401, { error: 'login' });
  }
  if (req.url === '/api/workstation/maintenance' && req.method === 'POST') {
    const { action } = JSON.parse(text);
    log({ path: req.url, action, host: req.headers.host, origin: req.headers.origin, signedIn });
    if (!signedIn) return json(res, 401, { error: 'login' });
    if (req.headers.origin !== origin.origin) return json(res, 403, { error: 'origin required' });
    if (action === 'enter' && mode().maintenanceBusy) return json(res, 409, { error: 'Workstation is busy.', busy: mode().maintenanceBusy });
    return json(res, 200, { maintenance: action === 'enter' });
  }
  json(res, 404, { error: 'not found' });
});
// The engine inside the station: the launch flags (--config, --data-dir, --workflows-dir) and the pf socket.
const argv = process.argv.slice(2);
const flag = name => argv[argv.indexOf(name) + 1];
const dataDir = flag('--data-dir');
const socket = process.env.PF_DAEMON_SOCKET;
// The runtime records it found in the data dir (a dev.28 daemon left them; fixture-jobs.json stands for runtime-state.json).
const jobsFile = join(dataDir, 'fixture-jobs.json');
const jobs = () => { try { return JSON.parse(readFileSync(jobsFile, 'utf8')); } catch { return []; } };
const engine = createServer(async (req, res) => {
  const text = await body(req);
  let reply = { version: statusVersion, shutting_down: false, jobs: jobs(), queue: { pending: 0, running: 0 }, tasks: { running: 0 },
    background_model_calls: { running: 0 }, cells: [{ profile: 'default', pending: 0, running: 0, ...mode().work }] };
  let code = 200;
  if (req.url === '/ops/drain') {
    log({ engine: req.url, body: JSON.parse(text) });
    [code, reply] = process.env.FIXTURE_DRAIN === 'busy' ? [409, { error: 'busy' }] : [200, { upgrading: true, forced: false }];
  } else if (req.url === '/profiles/default/verify-key') {
    log({ engine: req.url });
    reply = { profile: 'default', user: 'usr_fixture1' };
  } else if (req.url === '/aihub/api/v1/me') {
    // dev.31's 401 probe through the proxy: the default Cell's key (the Host file) against the key init issues.
    const key = /^api_key = "(.*)"$/m.exec(readFileSync(flag('--config'), 'utf8'))?.[1];
    log({ engine: req.url, profile: req.headers['x-pf-profile'] ?? null });
    [code, reply] = key === 'fixture-issued-key-0123456789' ? [200, { id: 'usr_fixture1' }] : [401, { code: 'AUTH-401', detail: 'invalid api key' }];
  } else if (/^\/jobs\/[\w-]+\/resume-paused$/.test(req.url) && req.method === 'POST') {
    // pf resume under the TS engine: the paused record goes on.
    const id = req.url.split('/')[2];
    log({ engine: req.url });
    writeFileSync(jobsFile, JSON.stringify(jobs().map(job => job.id === id ? { id, status: 'running', resumed_by: '${label}' } : job)));
    reply = { id, status: 'running' };
  }
  res.writeHead(code, { 'content-type': 'application/json' }).end(JSON.stringify(reply));
});
const { stationDelay = 0, stationTermDelay = 0 } = mode();
// What the station started with: its argv, PATH's first entry, mise's variables, PF_STATION_LAUNCHER, stage 0's, its umask.
writeFileSync(join(dataDir, 'station-launch.json'), JSON.stringify({ argv, cwd: process.cwd(), path: process.env.PATH,
  umask: /^Umask:\s*(\d+)$/m.exec(readFileSync('/proc/self/status', 'utf8'))[1],
  launcher: process.env.PF_STATION_LAUNCHER ?? null,
  boot: Object.keys(process.env).filter(key => key.startsWith('PF_BOOT_')), socket, password: !!process.env.PF_STATION_PASSWORD }));
// One stop per SIGTERM; a second SIGTERM kills (the engine's one-shot handler restores the default disposition).
let stopping = false;
process.on('SIGTERM', () => {
  if (stopping) { log({ event: 'second-sigterm' }); process.exit(143); }
  stopping = true;
  setTimeout(() => { rmSync(socket, { force: true }); process.exit(0); }, stationTermDelay);
});
if (stationDelay) writeFileSync(join(dataDir, 'station.waiting'), '');
// engineRefuse names the labels whose engine refuses its start (F1: the pages serve on, no pf socket); the station
// tries its engine again (here every 300 ms) and serves it once the label is gone from the list.
const refusing = () => (mode().engineRefuse ?? []).includes('${label}');
const refused = refusing();
log({ event: 'start', engine: refused ? 'refused' : 'serving' });
setTimeout(() => {
  rmSync(socket, { force: true });
  web.listen(Number(process.env.PF_STATION_PORT), process.env.PF_STATION_HOST);
  if (!refused) return engine.listen(socket);
  const retry = setInterval(() => {
    if (refusing()) return;
    clearInterval(retry);
    log({ event: 'engine-up' });
    engine.listen(socket);
  }, 300);
}, stationDelay);
`;

export const fixtureHubKey = String.raw`import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
const { version } = ${fixtureParams};
const log = entry => appendFileSync(process.env.FIXTURE_LOG, JSON.stringify({ from: 'pf', version, ...entry }) + '\n');
const post = (socketPath, path, value) => new Promise((resolve, reject) => request({ socketPath, path, method: 'POST',
  headers: { 'content-type': 'application/json' } }, res => { res.resume(); res.once('end', () => resolve(res.statusCode)); }).once('error', reject).end(JSON.stringify(value)));
// As service/hub-key.ts: config set server, config set user_id, then the key verified by the station and written.
// As service/hub-key.ts probeHubKey: GET /api/v1/me through the proxy, the default Cell's key added by the station.
export async function probeHubKey({ socket }) {
  const answer = await new Promise(resolve => request({ socketPath: socket, path: '/aihub/api/v1/me', headers: { 'x-pf-profile': 'default' } },
    res => { let text = ''; res.on('data', chunk => { text += chunk; }).once('end', () => resolve([res.statusCode, text])); }).once('error', () => resolve([0, ''])).end());
  let code;
  try { code = JSON.parse(answer[1]).code; } catch { /* Not an envelope. */ }
  const result = answer[0] === 200 ? 'ok' : /^[A-Z]+-401$/.test(code ?? '') ? 'rejected' : 'unknown';
  log({ probe: result });
  return result;
}
export async function bindHubKey({ config, socket, server, userId, apiKey }) {
  const read = () => { try { return Object.fromEntries(readFileSync(config, 'utf8').split('\n').map(line => /^(\w+) = "(.*)"$/.exec(line)).filter(Boolean).map(m => [m[1], m[2]])); } catch { return {}; } };
  const write = values => writeFileSync(config, Object.entries(values).map(([key, value]) => key + ' = "' + value + '"\n').join(''));
  log({ config: 'server' });
  write({ ...read(), server });
  log({ config: 'user_id' });
  write({ ...read(), user_id: userId });
  if (await post(socket, '/profiles/default/verify-key', { api_key: apiKey }) !== 200) throw new Error('verify-key refused');
  log({ rotate: apiKey.length });
  write({ ...read(), api_key: apiKey });
  return { profile: 'default', path: config, hub_user: 'usr_fixture1', status: 'applied', outcomes: [] };
}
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


// Kiri (container-engine.mjs), started by the real engine gate (bootloader engine-gate): a fake `kiri daemon` that serves
// GET /_ping on KIRI_SOCKET, logs to <state>/containers/events.jsonl and reads <state>/containers/fixture.json
// ({"<version>": {crash, delay}}).
export const fixtureKiri = version => String.raw`#!${process.execPath}
const { appendFileSync, readFileSync, rmSync } = require('node:fs');
const { createServer } = require('node:http');
const { dirname, join } = require('node:path');
const containers = dirname(process.env.HOME);
let mode = {};
try { mode = JSON.parse(readFileSync(join(containers, 'fixture.json'), 'utf8'))['${version}'] ?? {}; } catch {}
const log = entry => appendFileSync(join(containers, 'events.jsonl'), JSON.stringify({ version: '${version}', pid: process.pid, ...entry }) + '\n');
log({ event: 'start', args: process.argv.slice(2), env: Object.keys(process.env).sort(), home: process.env.HOME, socket: process.env.KIRI_SOCKET });
process.stderr.write('fake kiri ${version} starting\n');
if (mode.crash) process.exit(1);
const socket = process.env.KIRI_SOCKET;
process.once('SIGTERM', () => {
  log({ event: 'term' });
  rmSync(socket, { force: true });
  process.exit(0);
});
setTimeout(() => {
  rmSync(socket, { force: true });
  createServer((req, res) => res.end(req.url === '/_ping' ? 'OK' : '')).listen(socket);
}, mode.delay ?? 0);
`;

/** Kiri's installed versions under <state>/containers (what service/container-engine-install.ts leaves), its switch. */
export async function installEngine(state, { versions = [], current, enabled, fixture }) {
  const root = join(state, 'containers');
  for (const version of versions) {
    const dir = join(root, 'bin', version);
    await mkdir(dir, { recursive: true, mode: 0o755 });
    for (const [name, text] of [['kiri', fixtureKiri(version)], ['kiri-init', '#!/bin/sh\n']]) {
      await writeFile(join(dir, name), text);
      await chmod(join(dir, name), 0o755);
    }
  }
  await mkdir(root, { recursive: true });
  if (current) await writeFile(join(root, 'current'), `${current}\n`);
  if (enabled !== undefined) await writeFile(join(root, 'engine.json'), JSON.stringify({ enabled }));
  if (fixture) await writeFile(join(root, 'fixture.json'), JSON.stringify(fixture));
}

/** The release's Node: this test's, through a wrapper (the real stage 0 runs <release>/runtime/bin/node). */
export const runtimeNode = `#!/bin/sh\nexec '${process.execPath}' "$@"\n`;

/** A release's files but stage 1: the fakes above (their parameters from `pf`), its Node, web, workflows, the placeholder. */
export function fixtureTree(label, pf = fixturePf(), healthy = true) {
  return {
    'bin/pf': [pf, 0o100755],
    'bin/pf.mjs': ['// the TS pf: bin/pf is the fake\n', 0o100644],
    'runtime/bin/node': [runtimeNode, 0o100755],
    'station/package.json': ['{"type":"module"}\n', 0o100644],
    'station/station.mjs': [fixtureStation(label, healthy), 0o100644],
    'station/hub-key.mjs': [fixtureHubKey, 0o100644],
    'station/aihub/aihub': [fixtureAihub, 0o100755],
    'station/src.ts': [stationPlaceholder, 0o100644],
    'web/index.html': [`<title>${label}</title>`, 0o100644],
    'workflows/test/workflow.yaml': ['name: test', 0o100644],
  };
}

/** A release tree with this launcher (or `launcher` overrides) as station/launcher/. */
export async function releaseTree(label, pf, healthy, launcher = {}) {
  return { ...fixtureTree(label, pf, healthy), ...await launcherFiles(launcher) };
}

/**
 * A temporary image: bootstrap/{bootloader (the real Go stage 0 when `stage0File` is a binary; with the stand-in, a
 * wrapper that runs stage0.mjs beside it), seed/ (files; only the stand-in reads it: the real stage 0 is seedless),
 * seed-version, base.json} and an empty state directory.
 */
export async function makeImage(root, { seedFiles, seedVersion, level = LEVEL, stage0File = stage0 }) {
  const bootstrap = join(root, 'bootstrap');
  const state = join(root, 'state');
  await mkdir(bootstrap, { recursive: true });
  await mkdir(state, { recursive: true });
  if (stage0File.endsWith('.mjs')) {
    await copyFile(stage0File, join(bootstrap, 'stage0.mjs'));
    await writeFile(join(bootstrap, 'bootloader'), `#!/bin/sh\nexec '${process.execPath}' "$(dirname "$0")/stage0.mjs" "$@"\n`, { mode: 0o755 });
  } else {
    await copyFile(stage0File, join(bootstrap, 'bootloader'));
    await chmod(join(bootstrap, 'bootloader'), 0o755);
  }
  await writeFiles(join(bootstrap, 'seed'), seedFiles);
  await writeFile(join(bootstrap, 'seed-version'), `${seedVersion}\n`);
  await writeFile(join(bootstrap, 'base.json'), JSON.stringify({ level, version: seedVersion, platform: `linux/${arch}`, stage0: 3 }));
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

/**
 * Runs a driver script, as root, inside a private network (and mount) namespace; resolves its JSON stdout. With the
 * mount namespace /run is an empty tmpfs: a machine that is a polyforge host has its own engine gate
 * (/run/polyforge/engine.sock) and Kiri (/run/kiri/docker.sock) there, which the launcher under test would find.
 */
export async function inNamespace(script, args, env, { mount = false } = {}) {
  needRoot('the launcher driver');
  const inherited = hostFreeEnv(process.env);
  for (const name of proxyVariables) delete inherited[name]; // a run that wants a proxy says so (driver.mjs FIXTURE_PROXY)
  const child = spawn('unshare', ['--net', ...(mount ? ['--mount'] : []), 'sh', '-c',
    `ip link set lo up${mount ? ' && mount -t tmpfs -o mode=755 launcher-run /run' : ''} && exec "$0" "$@"`, process.execPath, script, ...args],
  { env: { ...inherited, ...env }, stdio: ['ignore', 'pipe', 'inherit'] });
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
 * file as root under `unshare --net --mount` (lo up) and returns true (define nothing else); inside, false.
 */
export async function reexecInNamespace(url, test) {
  if (process.env.LAUNCHER_TEST_NETNS === '1') return false;
  const file = fileURLToPath(url);
  test(`${file.split('/').pop()} in a private network and mount namespace`, async t => {
    needRoot(file.split('/').pop());
    const env = { ...hostFreeEnv(process.env), LAUNCHER_TEST_NETNS: '1' };
    delete env.NODE_TEST_CONTEXT;
    for (const name of proxyVariables) delete env[name]; // a case that wants a proxy sets its own
    const child = spawn('unshare', ['--net', '--mount', 'sh', '-c', 'ip link set lo up && exec "$0" "$@"',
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
