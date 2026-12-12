// host-smoke's driver: the client's own headless start and query code (nativeUIFlow over the client's SSH login) runs one
// account's lifecycle against host-smoke.sh's throwaway systemd container. Test only: the account's key and password
// are this run's, the container is deleted after it.
//   node --conditions=source host-smoke.ts CONFIG.json
// CONFIG: {host, port, user, hostKey (the server's raw public key, base64), privateKey (path), password (path, sudo
// account only), container, clientVersion, versions: {a, b, c}, local (dir of the three tars, sudo account only), work}.
// a < b are good builds of the release commit, c is b's commit with a station that never becomes ready. Exit 0 when
// every phase passed; each phase prints one line.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { login } from '../../../../apps/client/src/main/ssh-session.ts';
import { nativeUIFlow } from '../../../../apps/client/src/main/remote-install-native.ts';
import { readLocalDevBuild } from '../../../../apps/client/src/main/native-local-build.ts';
import type { NativeProgress, NativeStart } from '../../../../apps/client/src/shared/native-remote.ts';

const config = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const { host, port, user, container, clientVersion, versions, work } = config;
const root = user === 'root';
const target = Object.freeze({ host, port, user });
const known = Buffer.from(config.hostKey, 'base64');
const privateKey = readFileSync(config.privateKey, 'utf8');
const password = root ? '' : readFileSync(config.password, 'utf8').trim();
const home = root ? '/root' : `/home/${user}`;
const install = root ? '/opt/polyforge' : `${home}/.local/lib/polyforge`;
const state = root ? '/var/lib/polyforge/station' : `${home}/.local/state/polyforge/station`;
const terminal = new Set(['committed', 'rolled-back', 'failed']);
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const fail = (message: string): never => { throw new Error(message); };

function inContainer(...argv: string[]): string {
  return execFileSync('docker', ['exec', container, ...argv], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}
const current = () => inContainer('readlink', '--', `${install}/current`).replace(/^releases\//, '');
const marker = () => inContainer('sqlite3', `${state}/aihub/data/aihub.db`, 'SELECT v FROM pf_smoke_marker');

type Session = Awaited<ReturnType<typeof open>>;
async function open(userData: string) {
  await mkdir(userData, { recursive: true, mode: 0o700 });
  const result = await login(target, { privateKey }, { known });
  if (!result.ok) fail(`SSH login failed: ${result.code}`);
  const { connection, hostKey } = result as Extract<typeof result, { ok: true }>;
  const live = () => connection.alive;
  const answer = async () => ({ kind: 'password' as const, bytes: Buffer.from(password) });
  const unused = async (): Promise<never> => fail('outside the headless smoke');
  const flow = nativeUIFlow({
    target, hostKey, connection, userData, open: unused,
    desktop: { clientVersion, version: unused, confirm: unused, confirmRequest: unused },
    ...(!root && { ordinaryApproval: { signal: new AbortController().signal, live, allowInput: () => live(), prompt: answer } }),
  });
  const management = root ? undefined : await flow.ordinaryManagement();
  return {
    connection, flow, live, answer,
    preflight: () => root ? flow.root.preflight() : management!.preflight(),
    start: (input: NativeStart) => root ? flow.root.start(input) : management!.start(input),
    poll: async (): Promise<NativeProgress | null> => root ? flow.root.poll() : (await flow.ordinaryProgress()) ?? null,
    retry: () => root ? flow.root.poll().then(() => true) : management!.retry(async () => true),
    close: () => { connection.end(); return connection.closed; },
  };
}

// Polls until the operation ends; the root client resumes an interrupted one itself, the sudo account retries it.
async function settle(session: Session, limit = 600_000): Promise<NativeProgress> {
  const deadline = Date.now() + limit;
  while (Date.now() < deadline) {
    const progress = await session.poll();
    if (progress && terminal.has(progress.status)) return progress;
    if (progress?.status === 'blocked') {
      if (!progress.retryOperation) fail(`operation blocked: ${progress.reason ?? '?'}`);
      await session.retry();
    }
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
const kill9 = () => execFileSync('docker', ['exec', container, 'pkill', '-9', '-f', 'hostop/hostop.mjs'], { stdio: 'ignore' });

// Waits until the operation has recorded a step, so a kill lands inside it.
async function underway(session: Session) {
  for (let i = 0; i < 60; i++) {
    const progress = await session.poll();
    if (progress?.events.length) return;
    await sleep(500);
  }
  fail('the operation recorded no step');
}

async function previous(session: Session): Promise<Extract<NativeStart, { kind: 'rollback' }>> {
  const found = (await session.preflight()).previous;
  return { kind: 'rollback', previous: found ?? fail('no previous release to roll back to') };
}

async function main() {
  let session = await open(join(work, 'profile'));
  // The sudo account's first-install checks run inside its install flow; root's are the preflight's.
  const blocking = root ? (await session.preflight()).checks.filter(check => check.status === 'fail') : [];
  if (blocking.length) fail(`preflight: ${JSON.stringify(blocking)}`);

  // 1. first install of N-1 (the sudo account: the one-time sudo approval)
  if (root) await session.flow.root.start({ kind: 'install', version: versions.a });
  else await session.flow.ordinary!.startDev(await readLocalDevBuild(join(config.local, `polyforge-host-${versions.a}-linux-amd64.tar`)));
  expect(await settle(session), 'committed', 'install N-1');
  if (current() !== versions.a) fail(`after install current is ${current()}`);
  const token = `pf-smoke-${Date.now()}`;
  inContainer('sqlite3', `${state}/aihub/data/aihub.db`, `CREATE TABLE pf_smoke_marker(v TEXT); INSERT INTO pf_smoke_marker VALUES ('${token}')`);
  say(`installed ${versions.a}, AIHub marker written`);

  // 2. upgrade to N
  await session.start({ kind: 'upgrade', version: versions.b });
  expect(await settle(session), 'committed', 'upgrade to N');
  if (current() !== versions.b || marker() !== token) fail('upgrade to N: wrong release or AIHub data lost');
  say(`upgraded to ${versions.b}`);

  // 3. a bad candidate rolls back by itself
  await session.start({ kind: 'upgrade', version: versions.c });
  expect(await settle(session), 'rolled-back', 'bad candidate');
  if (current() !== versions.b || marker() !== token) fail('bad candidate: not back on N or AIHub data lost');
  say(`bad candidate ${versions.c} rolled back to ${versions.b}`);

  // 4. manual rollback, with SSH dropped and the operation killed -9 at every step it reaches
  await session.start(await previous(session));
  const killed = new Set<string>();
  for (;;) {
    const progress = await session.poll();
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
    } else if (progress?.status === 'blocked') {
      if (!progress.retryOperation) fail(`interrupted rollback blocked: ${progress.reason ?? ''}`);
      await session.retry();
    }
    await sleep(1_000);
  }
  const rolled = current();
  if (marker() !== token) fail('interrupted rollback lost the AIHub data');
  say(`manual rollback, killed at ${killed.size} step(s) (${[...killed].join(', ')}), ended on ${rolled}`);

  // 5. two clients rerun the same interrupted operation at once: one attempt runs it
  const upTo = rolled === versions.a ? versions.b : versions.a;
  await session.start(upTo === versions.b ? { kind: 'upgrade', version: upTo } : await previous(session));
  await underway(session);
  kill9();
  session.connection.destroy();
  const twin = join(work, 'twin');
  execFileSync('cp', ['-a', join(work, 'profile'), twin]);
  const [one, two] = await Promise.all([open(join(work, 'profile')), open(twin)]);
  // Both decide to rerun; the host lets one attempt claim the operation, the other's launch is refused or finds it taken.
  const reruns = await Promise.allSettled([one.retry(), two.retry()]);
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
  if (root) {
    if (!await session.flow.root.uninstall(version, async () => true)) fail('uninstall not started');
  } else {
    const scope = { parent: undefined as never, signal: new AbortController().signal, live: session.live };
    if (!await session.flow.ordinaryUninstall!.uninstall(version, scope, session.answer, async () => true)) fail('uninstall not started');
  }
  expect(await settle(session), 'committed', 'uninstall');
  inContainer('test', '-f', `${state}/aihub/data/aihub.db`);
  await session.close();
  session = await open(join(work, 'reinstall'));
  if (root) await session.flow.root.start({ kind: 'install', version: versions.a });
  else await session.flow.ordinary!.startDev(await readLocalDevBuild(join(config.local, `polyforge-host-${versions.a}-linux-amd64.tar`)));
  expect(await settle(session), 'committed', 'reinstall');
  if (marker() !== token) fail('reinstall: the built-in AIHub lost its data');
  say(`uninstalled ${version} keeping data, reinstalled ${versions.a}: AIHub marker intact`);
  await session.close();
}

try { await main(); }
catch (error) {
  console.error(`${user}: FAIL ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
// Logins a failed phase left open would keep the process alive.
process.exit();
