// The dev.28 release shape for the launcher tests (polyforge#286 dev.29 F2): the Go-era pf (`pf supervise` runs the
// daemon on <data>/daemon.sock, `pf aihub` in the same binary, `pf config set`, `pf cell rotate-key`) and the station run
// from station/src.ts — the dev.25 fakes (only the daemon's /status now lists the runtime records of <data>/fixture-jobs.json) — and the dev.28 stage 1 (fixtures/dev28-launcher/, the
// station/launcher/ of v0.3.0-dev.28 byte for byte, SHA256SUMS beside it). A dev.28 release is what upgrades to dev.29
// (its stage 1 stages, quiesces and snapshots) and what a dev.29 release reverts or falls back to; a dev.22–25 legacy
// release has the same pf and station. Transition fixture: delete it with bundle/station-src.ts.
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { here } from './fixtures.mjs';

export const dev28LauncherDir = join(here, 'fixtures', 'dev28-launcher');

export const fixturePf28 = (version = 'v0.2.4', statusVersion = version, embedded = ['v0.3.0']) => String.raw`#!/usr/bin/env node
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
      // The runtime records (fixture-jobs.json stands for runtime-state.json): a settled pause reads as paused.
      let jobs = [];
      try { jobs = JSON.parse(readFileSync(join(dataDir, 'fixture-jobs.json'), 'utf8')); } catch {}
      let reply = { ...status, jobs, cells: [{ profile: 'default', pending: 0, running: 0, ...mode().work }] };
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

export const fixtureStation28 = (label, healthy = true) => String.raw`import { appendFileSync, readFileSync } from 'node:fs';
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

/** A dev.28 release's bin/pf, station/src.ts, web and workflows (fixtures.mjs fixtureTree's dev.28 shape). */
export function fixtureTree28(label, pf = fixturePf28(), healthy = true) {
  return {
    'bin/pf': [pf, 0o100755],
    'station/package.json': ['{"type":"module"}\n', 0o100644],
    'station/src.ts': [fixtureStation28(label, healthy), 0o100644],
    'web/index.html': [`<title>${label}</title>`, 0o100644],
    'workflows/test/workflow.yaml': ['name: test', 0o100644],
  };
}

/** The dev.28 stage 1 as station/launcher/ ({'station/launcher/<name>': [text, mode]}). */
export async function dev28LauncherFiles() {
  const files = {};
  for (const name of await readdir(dev28LauncherDir)) {
    if (name.endsWith('.mjs')) files[`station/launcher/${name}`] = [await readFile(join(dev28LauncherDir, name), 'utf8'), 0o100644];
  }
  return files;
}

/** A whole dev.28 release: fixtureTree28 with the dev.28 stage 1. */
export async function releaseTree28(label, pf, healthy) {
  return { ...fixtureTree28(label, pf, healthy), ...await dev28LauncherFiles() };
}
