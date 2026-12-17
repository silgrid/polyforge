// host-smoke's driver: the client's own headless start and query code (nativeUIFlow over the client's SSH login) runs one
// account's lifecycle against host-smoke.sh's throwaway Ubuntu container. Test only: the account's key is this run's,
// the container is deleted after it. Before anything installs, the account's home gets a foreign pf (an identity and a
// config of another AIHub): the host must come up on its own state directories and never touch them.
//   node --conditions=source host-smoke.ts CONFIG.json
// CONFIG: {host, port, user, hostKey (the server's raw public key, base64), privateKey (path), container, clientVersion,
// minClient, urlBase, versions: {a, b, c}, hashes: {version: sha256}, work}. The three tars are served by the host's
// local dev channel at urlBase. a < b are good builds of the release commit, c is b's commit with a station that never
// becomes ready. Exit 0 when every phase passed; each phase prints one line.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { HostStartResult, HostStatus } from '@polyforge/host';
import { login } from '../../../../apps/desktop/src/main/ssh-session.ts';
import { nativeUIFlow } from '../../../../apps/desktop/src/main/remote-install-native.ts';
import type { NativeProgress, NativeStart } from '../../../../apps/desktop/src/shared/native-remote.ts';
import type { NativeHostCandidate } from '../../../../apps/desktop/src/main/native-host-catalogue.ts';

const config = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const { host, port, user, container, clientVersion, minClient, urlBase, versions, hashes, work } = config;
const root = user === 'root';
let target = { host, port, user };
const known = Buffer.from(config.hostKey, 'base64');
const privateKey = readFileSync(config.privateKey, 'utf8');
const install = root ? '/opt/polyforge' : `/home/${user}/.local/lib/polyforge`;
const state = root ? '/var/lib/polyforge/station' : `/home/${user}/.local/state/polyforge/station`;
const terminal = new Set(['committed', 'rolled-back', 'failed']);
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const fail = (message: string): never => { throw new Error(message); };

function inContainer(...argv: string[]): string {
  return execFileSync('docker', ['exec', container, ...argv], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}
function publishedPort(): number {
  const out = execFileSync('docker', ['port', container, '22/tcp'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const number = Number(out.split('\n')[0]?.split(':').pop());
  if (!Number.isInteger(number) || number < 1 || number > 65535) fail(`container ${container}: no published SSH port (${out})`);
  return number;
}
const current = () => inContainer('readlink', '--', `${install}/current`).replace(/^releases\//, '');
const marker = () => inContainer('sqlite3', `${state}/aihub/data/aihub.db`, 'SELECT v FROM pf_smoke_marker');

type Session = Awaited<ReturnType<typeof open>>;
let catalogueVersion = versions.a;
async function start(session: Session, input: NativeStart): Promise<void> {
  if (input.kind === 'install' || input.kind === 'upgrade') catalogueVersion = input.version;
  await session.remote.start(input);
}
async function open(userData: string, retryUntil = 0) {
  await mkdir(userData, { recursive: true, mode: 0o700 });
  let result = await login(target, { privateKey }, { known }, retryUntil ? { readyTimeout: 5_000 } : {});
  while (!result.ok && Date.now() < retryUntil) {
    await sleep(1_000);
    result = await login(target, { privateKey }, { known }, { readyTimeout: 5_000 });
  }
  if (!result.ok) fail(`SSH login failed: ${result.code}`);
  const { connection, hostKey } = result as Extract<typeof result, { ok: true }>;
  const unused = async (): Promise<never> => fail('outside the headless smoke');
  const { remote } = await nativeUIFlow({
    target, hostKey, connection, userData, open: unused,
    desktop: { clientVersion, version: unused, confirm: unused, confirmRequest: unused, catalogue: async platform => {
      if (platform !== 'linux/amd64' || !hashes[catalogueVersion]) return null;
      return { channel: { name: 'dev' }, selection: { version: catalogueVersion, platform: 'linux/amd64', minClient },
        sha256: hashes[catalogueVersion], url: `${urlBase}/polyforge-host-${catalogueVersion}-linux-amd64.tar` } as unknown as NativeHostCandidate;
    } },
  });
  return { connection, remote, close: () => { connection.end(); return connection.closed; } };
}

// Polls until the operation ends: a poll resumes an interrupted operation itself.
async function settle(session: Session, limit = 600_000): Promise<NativeProgress> {
  const deadline = Date.now() + limit;
  while (Date.now() < deadline) {
    const progress = await session.remote.poll();
    if (progress && terminal.has(progress.status)) return progress;
    // A blocked card that names the foreign operation holding the host passes by itself once it ends.
    if (progress?.status === 'blocked' && !progress.busy) fail(`operation blocked: ${progress.reason ?? '?'}`);
    await sleep(2_000);
  }
  return fail('operation did not end in time');
}
function expect(progress: NativeProgress, status: string, what: string) {
  if (progress.status !== status) fail(`${what}: ${progress.status} (${progress.reason ?? ''}) ${JSON.stringify(progress.events.slice(-5))}`);
}
const say = (line: string) => console.log(`${user}: ${line}`);
const lastId = () => JSON.parse(inContainer('cat', `${state}/host/host-op.last.json`)).id as string;
const eventsOf = (id: string) => inContainer('cat', `${state}/host/ops/${id}.jsonl`).split('\n').map(line => JSON.parse(line));
// Lifecycle operations run the same hostop bundle as the supervisor: kill only an operation process.
const kill9 = () => execFileSync('docker', ['exec', container, 'pkill', '-9', '-f',
  'hostop/hostop.mjs (install|upgrade|rollback|uninstall|readdress|aihub-)'], { stdio: 'ignore' });

const SUPERVISOR_PATTERN = '[h]ostop/hostop.mjs supervise';
const STATION_PATTERN = '[s]tation/station.mjs';
const AIHUB_PATTERN = '[s]tation/aihub/aihub';
function pids(pattern: string): number[] {
  const out = inContainer('sh', '-c', `pgrep -f '${pattern}' || true`);
  return out ? out.split('\n').map(line => Number(line.trim())).filter(Number.isSafeInteger) : [];
}
const summarize = (s: HostStatus) => JSON.stringify({
  installed: s.installed, current: s.current, hold: s.hold, supervisor: s.supervisor,
  services: s.services, ports: s.ports, ...(s.stationIssue && { stationIssue: s.stationIssue }),
});
async function waitHost(session: Session, what: string, ready: (status: HostStatus) => boolean, timeout = 180_000): Promise<HostStatus> {
  const deadline = Date.now() + timeout;
  let seen = 'no status yet';
  for (;;) {
    try {
      const status = await session.remote.hostStatus();
      seen = summarize(status);
      if (ready(status)) return status;
    } catch (error) {
      seen = error instanceof Error ? error.message : String(error);
    }
    if (Date.now() >= deadline) fail(`${what}: ${seen}`);
    await sleep(1_000);
  }
}
function expectOneProcess(label: string, pattern: string, pid: number | undefined) {
  const found = pids(pattern);
  if (pid === undefined || found.length !== 1 || found[0] !== pid) {
    fail(`${label}: expected one process (status pid ${pid ?? 'missing'}), found [${found.join(', ')}]`);
  }
}
async function waitRunning(session: Session, label: string, timeout = 180_000): Promise<HostStatus> {
  const status = await waitHost(session, `${label}: supervisor, station and AIHub not running or ports closed`,
    s => s.supervisor.running && s.services.station.running && s.services.aihub.running &&
      s.ports.page.listening && s.ports.aihub.listening, timeout);
  expectOneProcess(`${label} supervisor`, SUPERVISOR_PATTERN, status.supervisor.pid);
  expectOneProcess(`${label} station`, STATION_PATTERN, status.services.station.pid);
  expectOneProcess(`${label} aihub`, AIHUB_PATTERN, status.services.aihub.pid);
  return status;
}

async function killStation(session: Session) {
  const before = await waitRunning(session, 'kill station');
  const old = before.services.station.pid;
  if (old === undefined) fail('kill station: status has no station pid');
  inContainer('kill', String(old));
  const after = await waitHost(session, `kill station: supervisor did not restart station ${old}`,
    s => s.supervisor.running && s.services.station.running && s.services.station.pid !== undefined &&
      s.services.station.pid !== old && s.services.aihub.running && s.ports.page.listening);
  expectOneProcess('kill station supervisor', SUPERVISOR_PATTERN, after.supervisor.pid);
  expectOneProcess('kill station station', STATION_PATTERN, after.services.station.pid);
  expectOneProcess('kill station aihub', AIHUB_PATTERN, after.services.aihub.pid);
  say(`killed station ${old}: supervisor restarted it as ${after.services.station.pid}, page listening`);
}

async function killSupervisor(session: Session) {
  const before = await waitRunning(session, 'kill -9 supervisor');
  const oldSupervisor = before.supervisor.pid, oldStation = before.services.station.pid, oldHub = before.services.aihub.pid;
  inContainer('pkill', '-9', '-f', SUPERVISOR_PATTERN);
  await waitHost(session, 'kill -9 supervisor: supervisor still alive or station stopped',
    s => !s.supervisor.running && s.services.station.running && s.services.station.pid === oldStation &&
      s.services.aihub.running && s.ports.page.listening, 30_000);
  const stragglers = pids(SUPERVISOR_PATTERN);
  if (stragglers.length) fail(`kill -9 supervisor: supervisor process still present [${stragglers.join(', ')}]`);
  const started = await session.remote.startHost();
  if (!started.started) fail(`kill -9 supervisor: start-host returned ${JSON.stringify(started)}`);
  const after = await waitRunning(session, 'kill -9 supervisor takeover');
  if (after.supervisor.pid === oldSupervisor || after.services.station.pid === oldStation || after.services.aihub.pid === oldHub) {
    fail(`kill -9 supervisor: services were not replaced (supervisor ${oldSupervisor}->${after.supervisor.pid}, ` +
      `station ${oldStation}->${after.services.station.pid}, aihub ${oldHub}->${after.services.aihub.pid})`);
  }
  say(`killed -9 supervisor ${oldSupervisor}: station ${oldStation} kept serving; start-host replaced the set with ` +
    `supervisor ${after.supervisor.pid}, station ${after.services.station.pid}, aihub ${after.services.aihub.pid}`);
}

async function concurrentStartHost(session: Session, userData: string) {
  const before = await waitRunning(session, 'concurrent start-host');
  const oldStation = before.services.station.pid, oldHub = before.services.aihub.pid;
  inContainer('pkill', '-9', '-f', SUPERVISOR_PATTERN);
  await waitHost(session, 'concurrent start-host: supervisor still alive', s => !s.supervisor.running, 30_000);
  const twin = await open(userData);
  let results: HostStartResult[];
  try {
    results = await Promise.all([session.remote.startHost(), twin.remote.startHost()]);
  } finally {
    await twin.close();
  }
  for (const result of results) {
    if (!(result.started || result.reason === 'already-running')) fail(`concurrent start-host: unexpected result ${JSON.stringify(result)}`);
  }
  if (!results.some(result => result.started)) fail(`concurrent start-host: neither call started a supervisor (${JSON.stringify(results)})`);
  const after = await waitRunning(session, 'concurrent start-host');
  const supervisors = pids(SUPERVISOR_PATTERN);
  if (supervisors.length !== 1) fail(`concurrent start-host: found ${supervisors.length} supervisors [${supervisors.join(', ')}]`);
  if (after.services.station.pid === oldStation || after.services.aihub.pid === oldHub) {
    fail(`concurrent start-host: old services were reused (station ${oldStation}, aihub ${oldHub})`);
  }
  say(`two concurrent start-host calls (${JSON.stringify(results)}): one supervisor ${supervisors[0]}, ` +
    `one station ${after.services.station.pid}, one aihub ${after.services.aihub.pid}`);
}

async function restartContainer(session: Session, userData: string): Promise<Session> {
  await waitRunning(session, 'container restart');
  session.connection.destroy();
  await session.close();
  execFileSync('docker', ['restart', container], { stdio: ['ignore', 'ignore', 'pipe'] });
  target.port = publishedPort();
  const reopened = await open(userData, Date.now() + 60_000);
  const stopped = await waitHost(reopened, 'container restart: services still present after restart',
    s => !s.supervisor.running && !s.services.station.running && !s.services.aihub.running &&
      !s.ports.page.listening && !s.ports.aihub.listening, 60_000);
  if (!stopped.installed) fail('container restart: host no longer reports installed');
  const started = await reopened.remote.startHost();
  if (!started.started) fail(`container restart: start-host returned ${JSON.stringify(started)}`);
  const after = await waitRunning(reopened, 'container restart recovery');
  say(`container restart: status showed everything stopped; start-host restored supervisor ${after.supervisor.pid}, ` +
    `station ${after.services.station.pid}, aihub ${after.services.aihub.pid}`);
  return reopened;
}

// The account's own pf: a foreign AIHub identity and configuration in the account's home directories,
// planted before anything installs, with a digest that must never change. Planted as the account itself:
// the directories belong to it, the way a pf it runs would leave them.
const accountHome = root ? '/root' : `/home/${user}`;
const accountDirs = [`${accountHome}/.local/share/polyforge`, `${accountHome}/.config/polyforge`];
const inContainerAs = (as: string, ...argv: string[]) =>
  execFileSync('docker', ['exec', '-u', as, container, ...argv], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const accountDigests = () => accountDirs.map(dir => inContainer('sh', '-c',
  `cd '${dir}' && find . -type f -print0 | sort -z | xargs -0 sha256sum | sha256sum | cut -d' ' -f1`));
function plantAccountPf() {
  const identity = JSON.stringify({ v: 1, server: 'http://127.0.0.1:1', user_id: 'usr_foreign', api_key: 'foreign' });
  const config = '[hub.default]\nserver = "http://127.0.0.1:1"\napi_key = "foreign"\n';
  inContainerAs(user, 'sh', '-c', `mkdir -p '${accountDirs[0]}/cells/default' '${accountDirs[1]}' && ` +
    `printf '%s' '${identity}' > '${accountDirs[0]}/cells/default/identity.json' && ` +
    `printf '%s' '${config}' > '${accountDirs[1]}/config.toml'`);
}

// The engine's socket in the host's own state directory: it appears once the station's engine assembled.
async function engineSocket(tries = 180): Promise<boolean> {
  for (let i = 0; i < tries; i++) {
    try { inContainer('test', '-S', `${state}/engine/daemon.sock`); return true; } catch { /* not yet */ }
    await sleep(1_000);
  }
  return false;
}

// Waits until the operation has recorded a step, so a kill lands inside it.
async function underway(session: Session) {
  for (let i = 0; i < 60; i++) {
    const progress = await session.remote.poll();
    if (progress?.events.length) return;
    await sleep(500);
  }
  fail('the operation recorded no step');
}

async function previous(session: Session): Promise<Extract<NativeStart, { kind: 'rollback' }>> {
  const found = (await session.remote.preflight(undefined, { full: true })).previous;
  return { kind: 'rollback', previous: found ?? fail('no previous release to roll back to') };
}

async function main() {
  let session = await open(join(work, 'profile'));
  const blocking = (await session.remote.preflight()).checks.filter(check => check.status === 'fail');
  if (blocking.length) fail(`preflight: ${JSON.stringify(blocking)}`);

  // 0. the account already runs its own pf: its directories survive the whole lifecycle byte for byte
  plantAccountPf();
  const foreignBefore = accountDigests();

  // 1. first install of N-1
  await start(session, { kind: 'install', version: versions.a, address: 'pf-smoke' });
  expect(await settle(session), 'committed', 'install N-1');
  if (current() !== versions.a) fail(`after install current is ${current()}`);
  // The engine came up on the host's own directories while the account's pf stayed untouched.
  if (!await engineSocket()) fail('install N-1: the engine socket never appeared in the state directory');
  if (JSON.stringify(accountDigests()) !== JSON.stringify(foreignBefore)) fail('install N-1: the account pf directories changed');
  say('installed beside the account\'s own pf: engine socket in the state directory, account directories unchanged');
  const token = `pf-smoke-${Date.now()}`;
  inContainer('sqlite3', `${state}/aihub/data/aihub.db`, `CREATE TABLE pf_smoke_marker(v TEXT); INSERT INTO pf_smoke_marker VALUES ('${token}')`);
  say(`installed ${versions.a}, AIHub marker written`);

  // 2. upgrade to N
  await start(session, { kind: 'upgrade', version: versions.b });
  expect(await settle(session), 'committed', 'upgrade to N');
  if (current() !== versions.b || marker() !== token) fail('upgrade to N: wrong release or AIHub data lost');
  say(`upgraded to ${versions.b}`);

  // 3. a bad candidate rolls back by itself
  await start(session, { kind: 'upgrade', version: versions.c });
  expect(await settle(session), 'rolled-back', 'bad candidate');
  if (current() !== versions.b || marker() !== token) fail('bad candidate: not back on N or AIHub data lost');
  say(`bad candidate ${versions.c} rolled back to ${versions.b}`);

  // 4. manual rollback, with SSH dropped and the operation killed -9 at every step it reaches
  await start(session, await previous(session));
  const killed = new Set<string>();
  for (;;) {
    const progress = await session.remote.poll();
    if (progress && terminal.has(progress.status)) {
      if (progress.status === 'failed') fail(`interrupted rollback failed: ${progress.reason ?? ''}`);
      break;
    }
    const step = progress?.events.at(-1)?.step;
    if (step && !killed.has(step)) {
      killed.add(step);
      try { kill9(); } catch { /* the step may have ended between the poll and the kill */ }
      session.connection.destroy();
      session = await open(join(work, 'profile'));
    } else if (progress?.status === 'blocked' && !progress.busy) {
      fail(`interrupted rollback blocked: ${progress.reason ?? ''}`);
    }
    await sleep(1_000);
  }
  const rolled = current();
  if (marker() !== token) fail('interrupted rollback lost the AIHub data');
  say(`manual rollback, killed at ${killed.size} step(s) (${[...killed].join(', ')}), ended on ${rolled}`);

  // 5. two clients rerun the same interrupted operation at once: one attempt runs it
  const upTo = rolled === versions.a ? versions.b : versions.a;
  await start(session, upTo === versions.b ? { kind: 'upgrade', version: upTo } : await previous(session));
  await underway(session);
  kill9();
  session.connection.destroy();
  const twin = join(work, 'twin');
  execFileSync('cp', ['-a', join(work, 'profile'), twin]);
  const [one, two] = await Promise.all([open(join(work, 'profile')), open(twin)]);
  // Both polls decide to rerun; the host lets one attempt claim the operation, the other's launch is refused or finds it taken.
  const reruns = await Promise.allSettled([one.remote.poll(), two.remote.poll()]);
  if (!reruns.some(rerun => rerun.status === 'fulfilled')) fail('concurrent rerun: neither client could rerun');
  const outcome = await settle(one);
  if (outcome.status === 'failed') fail(`concurrent rerun failed: ${outcome.reason ?? ''}`);
  await two.close();
  // A rerun repeats the killed step in the same attempt; two owners at once would finish some step twice.
  const log = eventsOf(lastId());
  const done = new Map<string, number>();
  for (const event of log) if (event.ev === 'done') done.set(event.step, (done.get(event.step) ?? 0) + 1);
  const twice = [...done].filter(([, count]) => count > 1).map(([step]) => step);
  if (twice.length) fail(`concurrent rerun: step(s) ${twice.join(', ')} finished twice`);
  const busy = log.filter(event => event.step === 'claim' && event.code === 'busy').length;
  session = one;
  say(`concurrent rerun: one owner ran it (${outcome.status}; ${busy} rerun(s) refused as busy, ${reruns.filter(r => r.status === 'rejected').length} launch(es) refused), ended on ${current()}`);

  // 6. uninstall keeping the data, then install again: the built-in AIHub's data is still there
  const version = current();
  if (!await session.remote.uninstall(version, async () => true)) fail('uninstall not started');
  expect(await settle(session), 'committed', 'uninstall');
  inContainer('test', '-f', `${state}/aihub/data/aihub.db`);
  await session.close();
  session = await open(join(work, 'reinstall'));
  await start(session, { kind: 'install', version: versions.a, address: 'pf-smoke' });
  expect(await settle(session), 'committed', 'reinstall');
  if (marker() !== token) fail('reinstall: the built-in AIHub lost its data');
  if (JSON.stringify(accountDigests()) !== JSON.stringify(foreignBefore)) fail('reinstall: the account pf directories changed');
  say(`uninstalled ${version} keeping data, reinstalled ${versions.a}: AIHub marker intact`);

  // 7. supervision and recovery across process kills and a container restart
  await killStation(session);
  await killSupervisor(session);
  await concurrentStartHost(session, join(work, 'start-twin'));
  session = await restartContainer(session, join(work, 'restart'));
  await session.close();
}

try { await main(); }
catch (error) {
  console.error(`${user}: FAIL ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
// Logins a failed phase left open would keep the process alive.
process.exit();
