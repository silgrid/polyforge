import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import { chmod, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { zstdCompressSync } from 'node:zlib';
import { handArgs, handScript, homeArgs, homeScript, legacyImages, offlineArgs } from './start.mjs';
import { hostFreeEnv } from '../test-host.mjs';

const exec = promisify(execFile);
const launcher = new URL('./start.mjs', import.meta.url);
const dockerFixture = fileURLToPath(new URL('./fixtures/docker.mjs', import.meta.url));
const NEW = `sha256:${'a'.repeat(64)}`;
const OLD = `sha256:${'c'.repeat(64)}`;
const OLDER = `sha256:${'d'.repeat(64)}`;
const USER = `sha256:${'e'.repeat(64)}`;
const [LEGACY, LEGACY_OLDER] = legacyImages;
const container = 'b'.repeat(64);
const second = 'f'.repeat(64);
const platform = 'linux/arm64';
const password = 'fixture secret with spaces';
const C0 = { version: '0.3.0-dev.25', id: '0b1c2d3e-4f50-4a6b-8c7d-9e0f1a2b3c4d' };
const C1 = { version: '0.3.0-dev.26', id: '5f0c6a2e-1b7d-4c3e-9a51-0d8e2f4b6c71' };
const raw = Buffer.from('synthetic docker save tar bytes\n'.repeat(64));
const archiveBytes = zstdCompressSync(raw);
const rawSha = createHash('sha256').update(raw).digest('hex');
const overrides = ['DOCKER_HOST', 'DOCKER_CONTEXT', 'DOCKER_TLS', 'DOCKER_TLS_VERIFY', 'DOCKER_API_VERSION', 'DOCKER_DEFAULT_PLATFORM'];
const fast = { healthTimeoutMs: 1200, trialTimeoutMs: 4000, statusIntervalMs: 100 };
const status = (state, current, extra = {}) => ({ abi: 1, live: state !== 'stopped', state,
  running: state === 'running' ? { ready: true } : null, selection: current && { current, previous: null, pending: null },
  lastOutcome: null, ...extra });
const offlineStatus = current => ({ status: { code: 0, stdout: status('stopped', current) } });
const recorded = (current, previous = null, extra = {}) => ({ schema: 1, current, previous, trial: null, rejected: null, ...extra });

/**
 * A fake Kiri (fixtures/docker.mjs in stateful mode) and a loopback web-auth that answers for the images in `healthy`
 * only. `hostImage` seeds userData/host-image.json (a string is written as is).
 */
async function fixture(t, { baseChanges, archive: archiveOverride, hostImage, healthy: initiallyHealthy = [NEW, OLD, OLDER, LEGACY],
  response, env: extraEnv = {}, ...changes } = {}) {
  const healthy = [...initiallyHealthy];
  const dir = await mkdtemp(join(tmpdir(), 'polyforge-kiri-test-'));
  const userData = join(dir, 'user data');
  await (await import('node:fs/promises')).mkdir(userData, { mode: 0o700 });
  const docker = join(dir, 'docker');
  const base = join(dir, 'trusted base.json');
  const archive = join(dir, 'base archive.tar.zst');
  const hostImagePath = join(userData, 'host-image.json');
  const calls = join(dir, 'calls.jsonl');
  const config = join(dir, 'docker.json');
  const requests = [];
  const runningImage = () => {
    if (!existsSync(`${calls}.state`)) return undefined;
    return Object.values(JSON.parse(readFileSync(`${calls}.state`, 'utf8')).containers).find(c => c.running)?.image;
  };
  const server = createServer((req, res) => {
    requests.push({ url: req.url, host: req.headers.host, image: runningImage() });
    if (response && response(req, res, requests.length)) return;
    if (!healthy.includes(runningImage())) {
      res.writeHead(503);
      return res.end();
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ enabled: true, authenticated: false }));
  });
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await rm(dir, { recursive: true, force: true });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  await writeFile(docker, '#!/bin/sh\nexec "$KIRI_FIXTURE_NODE" "$KIRI_FIXTURE_DOCKER" "$@"\n');
  await chmod(docker, 0o700);
  const bytes = archiveOverride ?? archiveBytes;
  await Promise.all([
    writeFile(base, JSON.stringify({ schema: 1, platform, version: '0.3.0-dev.26', level: 1, imageId: NEW,
      sha256: createHash('sha256').update(archiveBytes).digest('hex'), size: archiveBytes.length, rawSize: raw.length,
      ...baseChanges })),
    writeFile(archive, bytes),
    writeFile(calls, ''),
    hostImage === undefined ? undefined
      : writeFile(hostImagePath, typeof hostImage === 'string' ? hostImage : JSON.stringify(hostImage), { mode: 0o600 }),
    writeFile(config, JSON.stringify({
      calls, password, overrides, platform, imageId: NEW, container, images: [],
      endpoint: 'unix:///fixture/kiri.sock',
      ports: { '30141/tcp': [{ HostIp: '127.0.0.1', HostPort: String(port) }, { HostIp: '127.0.0.1', HostPort: String(port + 1) }] },
      ...changes,
    })),
  ]);
  const env = {
    ...hostFreeEnv(process.env),
    ...Object.fromEntries(overrides.map(key => [key, 'fixture-override'])),
    PATH: `${dir}${delimiter}${process.env.PATH}`,
    PF_STATION_PASSWORD: password,
    KIRI_FIXTURE: config,
    KIRI_FIXTURE_NODE: process.execPath,
    KIRI_FIXTURE_DOCKER: dockerFixture,
    ...extraEnv,
  };
  const origin = `http://127.0.0.1:${port}`;
  return {
    archive, port, origin, requests, userData, hostImagePath, calls, healthy,
    config: async change => {
      const value = JSON.parse(await readFile(config, 'utf8'));
      await writeFile(config, JSON.stringify(change(value)));
    },
    // The CLI, as the README documents it.
    cli: (...args) => exec(process.execPath, [fileURLToPath(launcher), ...args], { env }),
    run: () => exec(process.execPath, [fileURLToPath(launcher), base, archive, hostImagePath, String(port)], { env }),
    // startLocal(options) as the app calls it (client/src/main/local-workstation.ts), with short gates.
    start: (options = {}) => exec(process.execPath, ['--input-type=module', '-e', `
      import { startLocal } from ${JSON.stringify(launcher.href)};
      try {
        const options = JSON.parse(process.argv[1]);
        console.log(JSON.stringify(await startLocal({ ...options, password: process.env.PF_STATION_PASSWORD })));
      } catch (error) {
        console.error(error.message);
        process.exitCode = 1;
      }
    `, JSON.stringify({ base, archive, hostImage: hostImagePath, port, ...fast, ...options })], { env }),
    log: async () => (await readFile(calls, 'utf8')).split('\n').filter(Boolean).map(JSON.parse),
    state: async () => JSON.parse(await readFile(`${calls}.state`, 'utf8')),
    // The app stopped its container (`docker stop`, as at quit: the container stays, stopped).
    stopAll: async () => {
      const value = JSON.parse(await readFile(`${calls}.state`, 'utf8'));
      for (const c of Object.values(value.containers)) c.running = false;
      await writeFile(`${calls}.state`, JSON.stringify(value));
    },
    hostImage: async () => JSON.parse(await readFile(hostImagePath, 'utf8')),
  };
}

// The handover's one-shot runs (start.mjs handScript): `hand check`, `hand hand`.
const isHand = c => c.args[0] === 'run' && c.args.includes('/bin/sh') && c.args.at(-4) === 'hand';
// HOME's one-shot run (homeScript) and the state volume's `volume create`, `volume inspect` (stateHome): asserted on
// their own, left out of `commands`.
const isHome = c => c.args[0] === 'run' && c.args.includes('/bin/sh') && c.args.at(-2) === 'home';
const isVolume = c => c.args[0] === 'volume';
// `container find`: start.mjs looking up the host container by name (its ID, whether it runs, its configuration label).
const isFind = c => c.args[0] === 'container' && c.args[1] === 'inspect' && c.args.at(-1) === 'polyforge-kiri-workstation';
const commands = log => log.filter(c => !isHome(c) && !isVolume(c)).map(c => c.args[0] === 'context' ? 'context' : isHand(c) ? `hand ${c.args.at(-1)}` :
  isFind(c) ? 'container find' :
  c.args[1] === 'inspect' || c.args[1] === 'ls' || c.args[1] === 'rm' ||
  c.args[1] === 'stop' || c.args[1] === 'start' ? c.args.slice(0, 2).join(' ') : c.args[0]).filter((c, i, all) => c !== 'exec' || all[i - 1] !== 'exec');
const runs = log => log.filter(c => c.args[0] === 'run' && c.args[1] === '--detach').map(c => c.args.at(-1));
const offline = log => log.filter(c => c.args[0] === 'run' && c.args[1] === '--rm' && !isHand(c) && !isHome(c)).map(c => c.args);
const homes = log => log.filter(isHome).length;
// Whether a host container's run carries HOME=/root and the state volume's home bound there. The previous image a
// failed upgrade goes back to (reverted, held) runs without both: it may be dev.31's, which flags such a HOME.
const homeBound = log => log.filter(c => c.args[0] === 'run' && c.args[1] === '--detach')
  .map(c => c.args.includes('HOME=/root') || c.args.some(arg => /,dst=\/root$/.test(arg)));
const hands = log => log.filter(isHand).map(c => c.args.at(-1));
const removed = log => log.filter(c => c.args[0] === 'image' && c.args[1] === 'rm').map(c => c.args[2]);

async function expectFailure(run, message) {
  await assert.rejects(run, error => {
    assert.equal(error.code, 1);
    assert.equal(error.stdout, '');
    assert.match(error.stderr, message);
    assert.ok(!error.stderr.includes(password));
    return true;
  });
}

async function assertNoTemporaries(dir) {
  assert.deepEqual((await readdir(dir)).filter(name => name !== 'host-image.json'), []);
}

test('first start: verifies and loads the base archive, runs it, and records it in host-image.json', async t => {
  const f = await fixture(t, { offline: { [NEW]: offlineStatus(null) }, live: { [NEW]: [status('starting', null), status('running', C1)] } });
  const result = await f.run();
  assert.deepEqual(JSON.parse(result.stdout), { container, origin: f.origin, url: `${f.origin}/app/`, image: 'installed' });
  assert.equal(result.stderr, '');
  const log = await f.log();
  assert.ok(log.every(c => c.contextFlag === '--context' && c.context === 'kiri' && !c.overridesPresent));
  assert.deepEqual(commands(log), ['context', 'image ls', 'image inspect', 'load', 'image inspect', 'run', 'container find',
    'hand check', 'run', 'container inspect', 'exec', 'image ls', 'image ls']);
  assert.deepEqual(log.find(isFind).args, ['container', 'inspect', '--format',
    '{{.Id}} {{.State.Running}} {{index .Config.Labels "ai.silgrid.polyforge.config"}}', 'polyforge-kiri-workstation']);
  assert.deepEqual(log.map(c => c.passwordPresent), log.map(c => c.args[0] === 'run' && c.args[1] === '--detach'));
  const load = log.find(c => c.args[0] === 'load');
  assert.deepEqual(load.args.slice(0, 2), ['load', '--input']);
  assert.deepEqual([load.hash, load.fileMode, load.dirMode], [rawSha, 0o600, 0o700]);
  await assert.rejects(stat(load.args[2]), { code: 'ENOENT' });
  // The volume's Bundle before the trial, read by the new image's stage 0 with only the state volume and no network.
  assert.deepEqual(offline(log), [offlineArgs(NEW, ['status'])]);
  // As the host user, root (0:0): the volume holds root's 0600 files; not privileged, so no engine gate.
  assert.deepEqual(offlineArgs(NEW, ['status']), ['run', '--rm', '--network', 'none', '--init', '--user', '0:0',
    '--platform', platform, '--pull', 'never', '--mount', 'type=volume,src=polyforge-kiri-state,dst=/var/lib/polyforge/station',
    '--env', 'PF_STATION_USER=0:0', '--entrypoint', '/opt/polyforge/bootstrap/enter-station.sh', NEW,
    '/opt/polyforge/bootstrap/bootloader', 'status']);
  // Before the container, a one-shot root container with both volumes checks that they are root's (handScript).
  assert.deepEqual(log.find(isHand).args, ['run', '--rm', '--network', 'none', '--init', '--user', '0:0',
    '--platform', platform, '--pull', 'never',
    '--mount', 'type=volume,src=polyforge-kiri-state,dst=/var/lib/polyforge/station',
    '--mount', 'type=volume,src=polyforge-kiri-workspace,dst=/workspace',
    '--entrypoint', '/bin/sh', NEW, '-c', handScript, 'hand', '/var/lib/polyforge/station', '/workspace', 'check']);
  assert.deepEqual(handArgs(NEW, 'hand').slice(0, -1), handArgs(NEW, 'check').slice(0, -1));
  // HOME: the state volume (created when missing) and its directory in Kiri, read only once a new container is needed
  // (after the lookup); its home made by a one-shot root container with the state volume after the handover check,
  // before the container.
  const at = predicate => log.findIndex(predicate);
  assert.deepEqual(log.filter(isVolume).map(c => c.args), [['volume', 'create', 'polyforge-kiri-state'],
    ['volume', 'inspect', '--format', '{{.Mountpoint}}', 'polyforge-kiri-state']]);
  assert.ok(at(isFind) < at(isVolume) && at(isVolume) < at(isHand) && at(isHand) < at(isHome) && at(isHome) < at(c => c.args[1] === '--detach'));
  assert.deepEqual(log.find(isHome).args, homeArgs(NEW));
  assert.deepEqual(homeArgs(NEW), ['run', '--rm', '--network', 'none', '--init', '--user', '0:0',
    '--platform', platform, '--pull', 'never', '--mount', 'type=volume,src=polyforge-kiri-state,dst=/var/lib/polyforge/station',
    '--entrypoint', '/bin/sh', NEW, '-c', homeScript, 'home', '/var/lib/polyforge/station']);
  // Privileged and entered as root: enter-station.sh starts the engine gate and stays root, the host user (0:0, as an
  // SSH-installed Linux host), with IS_SANDBOX=1 for Claude Code's root check, HOME /root: the state volume's home
  // bound there. Kept when it stops (no --rm), restarted by Kiri unless stopped, as Compose runs a Linux host; its
  // configuration label is a SHA-256.
  const detach = log.find(c => c.args[1] === '--detach').args;
  const config = detach[detach.indexOf('ai.silgrid.polyforge.host=1') + 2];
  assert.match(config, /^ai\.silgrid\.polyforge\.config=[0-9a-f]{64}$/);
  assert.deepEqual(detach, ['run', '--detach', '--restart', 'unless-stopped', '--init',
    '--privileged', '--user', '0:0',
    '--name', 'polyforge-kiri-workstation', '--label', 'ai.silgrid.polyforge.host=1', '--label', config,
    '--platform', platform, '--pull', 'never', '--publish', `127.0.0.1:${f.port}:30141/tcp`, '--publish', `127.0.0.1:${f.port + 1}:30141/tcp`,
    '--mount', 'type=volume,src=polyforge-kiri-state,dst=/var/lib/polyforge/station',
    '--mount', 'type=volume,src=polyforge-kiri-workspace,dst=/workspace',
    '--mount', 'type=bind,src=/var/lib/kiri/volumes/polyforge-kiri-state/_data/home,dst=/root',
    '--env', `PF_STATION_ORIGIN=${f.origin}`, '--env', `PF_STATION_PREVIEW_ORIGIN=http://127.0.0.1:${f.port + 1}`,
    '--env', 'PF_STATION_USER=0:0', '--env', 'IS_SANDBOX=1', '--env', 'HOME=/root',
    '--env', 'PF_STATION_PASSWORD', NEW]);
  assert.deepEqual(log.find(c => c.args[0] === 'exec').args,
    ['exec', container, '/opt/polyforge/bootstrap/bootloader', 'status']);
  assert.deepEqual(await f.hostImage(), recorded(NEW));
  assert.equal((await stat(f.hostImagePath)).mode & 0o777, 0o600);
  await assertNoTemporaries(f.userData);
});

test('a later start of the same image skips the load and the trial', async t => {
  const f = await fixture(t, { hostImage: recorded(NEW, OLD), images: [{ id: NEW }, { id: OLD }] });
  const before = await readFile(f.hostImagePath, 'utf8');
  const result = await f.run();
  assert.equal(JSON.parse(result.stdout).image, 'current');
  const log = await f.log();
  assert.ok(!log.some(c => c.args[0] === 'load'));
  assert.deepEqual(offline(log), []);
  assert.deepEqual(runs(log), [NEW]);
  assert.equal(await readFile(f.hostImagePath, 'utf8'), before);
  // Only the staged archive's absence matters: the archive itself is not read when Kiri has the image.
  await rm(f.archive);
  await f.stopAll();
  assert.equal(JSON.parse((await f.run()).stdout).image, 'current');
});

test('volumes not yet root\'s are handed over once, before the container, saying so on stderr', async t => {
  const f = await fixture(t, { hostImage: recorded(NEW), images: [{ id: NEW }], handed: false });
  const result = await f.run();
  assert.equal(JSON.parse(result.stdout).image, 'current');
  assert.equal(result.stderr, 'kiri-start hand-volumes\n');
  assert.deepEqual(commands(await f.log()).slice(0, 6), ['context', 'image inspect', 'container find', 'hand check', 'hand hand', 'run']);
  // The next start of the kept container checks nothing; a new container finds the volumes root's: one check.
  await f.stopAll();
  assert.equal((await f.run()).stderr, '');
  assert.deepEqual(hands(await f.log()), ['check', 'hand']);
  await f.start({ owner: { login: 'alice', name: 'Alice' } });
  assert.deepEqual(hands(await f.log()), ['check', 'hand', 'check']);
});

test('a handover that fails stops the start before any container runs on the volumes; the next start goes on', async t => {
  const f = await fixture(t, { hostImage: recorded(NEW), images: [{ id: NEW }], handed: false, handFail: true });
  const before = await readFile(f.hostImagePath, 'utf8');
  await assert.rejects(f.run(), error => {
    assert.equal(error.code, 1);
    assert.equal(error.stdout, '');
    assert.equal(error.stderr, 'kiri-start hand-volumes\nkiri-start hand-volumes-failed\n' +
      'Could not hand the volumes to the host user (root); start again to go on with it.\n');
    return true;
  });
  assert.deepEqual(runs(await f.log()), []);
  assert.deepEqual(f.requests, []);
  assert.equal(await readFile(f.hostImagePath, 'utf8'), before);
  await f.config(value => ({ ...value, handFail: false }));
  assert.equal(JSON.parse((await f.run()).stdout).image, 'current');
  assert.deepEqual(hands(await f.log()), ['check', 'hand', 'check', 'hand']);
});

test('HOME: a host container of an older configuration (no /root) is replaced by one with the state volume\'s home at /root', async t => {
  const f = await fixture(t, { hostImage: recorded(NEW), images: [{ id: NEW }] });
  // dev.31's container: the same name, its own configuration label (its arguments had no /root bind and no HOME).
  const state = { images: { [NEW]: platform }, runs: 1, live: {},
    containers: { [second]: { image: NEW, name: 'polyforge-kiri-workstation', config: 'f'.repeat(64), running: false } } };
  await writeFile(`${f.calls}.state`, JSON.stringify(state));
  assert.equal(JSON.parse((await f.run()).stdout).image, 'current');
  const log = await f.log();
  assert.ok(log.some(c => c.args[0] === 'container' && c.args[1] === 'rm' && c.args.at(-1) === second));
  const run = log.find(c => c.args[1] === '--detach').args;
  assert.ok(run.includes('type=bind,src=/var/lib/kiri/volumes/polyforge-kiri-state/_data/home,dst=/root') && run.includes('HOME=/root'));
  assert.equal(homes(log), 1);
  // Its next start keeps it: same configuration, no new home run.
  await f.stopAll();
  const before = (await f.log()).length;
  await f.run();
  const again = (await f.log()).slice(before);
  assert.deepEqual([runs(again), homes(again)], [[], 0]);
});

test('HOME: a home that cannot be made, or a state volume Kiri gives no usable directory for, stops the start before any container', async t => {
  const f = await fixture(t, { hostImage: recorded(NEW), images: [{ id: NEW }], homeFail: true });
  await expectFailure(() => f.run(), /^Could not make the host's HOME in the state volume; start again\.\n$/);
  assert.deepEqual(runs(await f.log()), []);
  for (const stateMountpoint of ['relative/_data', '/var/lib/kiri/volumes/a,b/_data', '/var/lib/kiri/../x/_data', '/']) {
    await f.config(value => ({ ...value, homeFail: false, stateMountpoint }));
    await expectFailure(() => f.run(), /^Kiri did not report the state volume's directory\.\n$/);
  }
  assert.deepEqual(runs(await f.log()), []);
});

test('homeScript makes the state volume\'s home 0700 once, keeps one that is there, and refuses a symbolic link', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'polyforge-kiri-home-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const home = (state) => new Promise(resolve => execFile('/bin/sh', ['-c', homeScript, 'home', state],
    { env: { PATH: '/usr/bin:/bin' } }, error => resolve(error ? error.code : 0)));
  const { lstat, mkdir, symlink } = await import('node:fs/promises');
  const state = join(dir, 'state');
  await mkdir(state);
  assert.equal(await home(state), 0);
  assert.equal((await lstat(join(state, 'home'))).mode & 0o7777, 0o700);
  await writeFile(join(state, 'home', 'kept'), 'x');
  await chmod(join(state, 'home'), 0o750);
  assert.equal(await home(state), 0);
  assert.equal((await lstat(join(state, 'home'))).mode & 0o7777, 0o750);
  assert.equal(await readFile(join(state, 'home', 'kept'), 'utf8'), 'x');
  const linked = join(dir, 'linked');
  await mkdir(linked);
  await symlink(dir, join(linked, 'home'));
  assert.equal(await home(linked), 3);
});

// ---- the container is kept: started again while its configuration holds, replaced when it changes ----

test('a quit app leaves its container stopped; a start of the same configuration starts it again, with no new container', async t => {
  const f = await fixture(t, { hostImage: recorded(NEW), images: [{ id: NEW }] });
  const first = JSON.parse((await f.run()).stdout);
  await f.stopAll();
  const before = (await f.log()).length;
  const again = JSON.parse((await f.run()).stdout);
  assert.deepEqual([again.container, again.image], [first.container, 'current']);
  const log = (await f.log()).slice(before);
  assert.deepEqual(log.filter(c => c.args[1] === 'start').map(c => c.args), [['container', 'start', container]]);
  assert.deepEqual([runs(log), hands(log)], [[], []]);
  assert.ok(!log.some(c => c.args[1] === 'rm' || c.args[1] === 'stop'));
  // Keeping the container reads no state volume directory: only a new container needs its home's path.
  assert.deepEqual([log.filter(isVolume).length, homes(log)], [0, 0]);
});

test('a running container of the same configuration is taken over through the same health gate', async t => {
  const f = await fixture(t, { hostImage: recorded(NEW), images: [{ id: NEW }] });
  await f.run();
  const before = (await f.log()).length;
  assert.equal(JSON.parse((await f.run()).stdout).image, 'current');
  const log = (await f.log()).slice(before);
  assert.deepEqual([runs(log), hands(log)], [[], []]);
  assert.ok(!log.some(c => ['start', 'stop', 'rm'].includes(c.args[1])));
  assert.equal(log.filter(isVolume).length, 0);
  assert.ok(f.requests.length > 1);
});

test('a started or taken-over container that fails the gate is stopped and removed; the next start makes a new one', async t => {
  const f = await fixture(t, { hostImage: recorded(NEW), images: [{ id: NEW }] });
  await f.run();
  for (const stopped of [true, false]) {
    if (stopped) await f.stopAll();
    f.healthy.length = 0;
    const before = (await f.log()).length;
    await expectFailure(() => f.start({ healthTimeoutMs: 400 }), /did not become healthy/);
    const log = (await f.log()).slice(before);
    assert.deepEqual(log.filter(c => ['start', 'stop', 'rm'].includes(c.args[1])).map(c => c.args),
      [...stopped ? [['container', 'start', container]] : [], ['container', 'stop', '--time', '90', container], ['container', 'rm', container]]);
    f.healthy.push(NEW);
    const next = (await f.log()).length;
    assert.equal(JSON.parse((await f.run()).stdout).image, 'current');
    assert.deepEqual([runs((await f.log()).slice(next)), hands((await f.log()).slice(next))], [[NEW], ['check']]);
  }
});

test('a kept container that cannot start is stopped, removed and replaced', async t => {
  const f = await fixture(t, { hostImage: recorded(NEW), images: [{ id: NEW }] });
  await f.run();
  await f.stopAll();
  await f.config(value => ({ ...value, startFail: true }));
  const before = (await f.log()).length;
  assert.equal(JSON.parse((await f.run()).stdout).image, 'current');
  assert.deepEqual(commands((await f.log()).slice(before)).filter(c => /^(container (find|stop|rm|start)|hand|run)/.test(c)),
    ['container find', 'container start', 'container stop', 'container rm', 'hand check', 'run']);
});

test('another configuration (here the owner\'s name) replaces the container: stop, remove, check the volumes, run', async t => {
  const f = await fixture(t, { hostImage: recorded(NEW), images: [{ id: NEW }] });
  const label = c => c.args[c.args.indexOf('ai.silgrid.polyforge.host=1') + 2];
  await f.start({ owner: { login: 'alice', name: 'Alice' } });
  const before = (await f.log()).length;
  assert.equal(JSON.parse((await f.start({ owner: { login: 'alice', name: 'Alice Liddell' } })).stdout).image, 'current');
  const log = (await f.log()).slice(before);
  assert.deepEqual(commands(log).filter(c => /^(container (find|stop|rm|start)|hand|run)/.test(c)),
    ['container find', 'container stop', 'container rm', 'hand check', 'run']);
  const [one, two] = (await f.log()).filter(c => c.args[1] === '--detach').map(label);
  assert.notEqual(one, two);
  // The same configuration again: taken over.
  const again = (await f.log()).length;
  await f.start({ owner: { login: 'alice', name: 'Alice Liddell' } });
  assert.deepEqual(runs((await f.log()).slice(again)), []);
});

// A host left running (the Mac app's background mode, or a crash) is what a new app version finds: start.mjs says on
// stderr whether it takes that container over or must replace it, so the app can say the host restarts. A stopped
// container interrupts nothing and says nothing.
test('a running container: taken over saying kiri-start adopt, replaced saying kiri-start replace-running; a stopped one says nothing', async t => {
  const f = await fixture(t, { hostImage: recorded(NEW), images: [{ id: NEW }] });
  const alice = { login: 'alice', name: 'Alice' };
  const renamed = { login: 'alice', name: 'Alice Liddell' };
  assert.equal((await f.start({ owner: alice })).stderr, '');
  assert.equal((await f.start({ owner: alice })).stderr, 'kiri-start adopt\n');
  const before = (await f.log()).length;
  assert.equal((await f.start({ owner: renamed })).stderr, 'kiri-start replace-running\n');
  assert.deepEqual(commands((await f.log()).slice(before)).filter(c => /^(container (find|stop|rm|start)|hand|run)/.test(c)),
    ['container find', 'container stop', 'container rm', 'hand check', 'run']);
  await f.stopAll();
  assert.equal((await f.start({ owner: renamed })).stderr, '');
  await f.stopAll();
  assert.equal((await f.start({ owner: alice })).stderr, '');
});

// handScript itself on real files: as root here (it owns files as uid 1000 and hands them to 0), with a chown that is
// killed at the state directory's own chown — the mark — the way an app quit or a power loss cuts a handover short.
test('handScript hands node\'s files to root, the state directory last, and a run cut short before the mark converges on the next',
  { skip: process.getuid?.() !== 0 && 'needs root to own files as uid 1000', timeout: 30_000 }, async t => {
    const { chown, lstat, mkdir, symlink } = await import('node:fs/promises');
    const dir = await mkdtemp(join(tmpdir(), 'polyforge-kiri-hand-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const [state, workspace, bin] = ['state', 'workspace', 'bin'].map(name => join(dir, name));
    const node = [
      state, join(state, 'home'), join(state, 'home', '.ssh'), join(state, 'home', '.ssh', 'config'),
      join(state, 'containers'), join(state, 'containers', 'bin'),
      workspace, join(workspace, 'repo'), join(workspace, 'repo', '.git'), join(workspace, 'repo', '.git', 'HEAD'),
      join(workspace, 'link'),
    ];
    // Image layers in the engine's data keep their owners, node's (1000) included; another user's file stays its.
    const kept = [join(state, 'containers', 'lib'), join(state, 'containers', 'lib', 'layer'),
      join(state, 'containers', 'home'), join(state, 'containers', 'home', 'file')];
    const other = join(workspace, 'postgres');
    for (const path of [...node, ...kept, other]) {
      if (path.endsWith('link')) await symlink('repo', path);
      else if (/config$|HEAD$|layer$|file$|postgres$/.test(path)) await writeFile(path, 'x');
      else await mkdir(path, { recursive: true });
    }
    for (const path of [...node, ...kept]) await chown(path, 1000, 1000).catch(() => {}); // a link: lchown below
    await (await import('node:fs/promises')).lchown(join(workspace, 'link'), 1000, 1000);
    await chown(other, 999, 999);
    await mkdir(bin);
    // chown, killed (with its shell) when it is asked for the state directory itself.
    await writeFile(join(bin, 'chown'), `#!/bin/sh\nfor arg; do [ "$arg" != "$CUT" ] || kill -9 $PPID $$; done\nexec /bin/chown "$@"\n`);
    await chmod(join(bin, 'chown'), 0o755);
    const hand = (mode, env = {}) => new Promise(resolve => execFile('/bin/sh', ['-c', handScript, 'hand', state, workspace, mode],
      { env: { PATH: `${bin}${delimiter}/usr/bin:/bin`, ...env } }, (error, stdout) => resolve({ code: error ? error.code ?? error.signal : 0, stdout })));
    const owner = async path => { const info = await lstat(path); return `${info.uid}:${info.gid}`; };
    const owners = paths => Promise.all(paths.map(owner));

    assert.deepEqual(await hand('check'), { code: 0, stdout: 'unhanded\n' });
    assert.deepEqual(await owners(node), node.map(() => '1000:1000'));
    // Never under a running host: its stage 0 holds the supervisor lock (here flock(1) on the same file).
    await mkdir(join(state, 'components'));
    await chown(join(state, 'components'), 1000, 1000);
    // flock keeps the lock itself (--close: not in its child), in its own process group, killed whole.
    const holder = (await import('node:child_process')).spawn('flock', ['--nonblock', '--close',
      join(state, 'components', 'supervisor.lock'), 'sh', '-c', 'echo locked; exec sleep 30'],
    { stdio: ['ignore', 'pipe', 'ignore'], detached: true });
    const release = () => { try { process.kill(-holder.pid, 'SIGKILL'); } catch { /* gone */ } };
    t.after(release);
    assert.equal(String((await once(holder.stdout, 'data'))[0]), 'locked\n');
    assert.deepEqual(await hand('hand'), { code: 0, stdout: 'busy\n' });
    assert.deepEqual(await owners(node), node.map(() => '1000:1000'));
    const exited = once(holder, 'exit');
    release();
    await exited;
    node.push(join(state, 'components'));
    // Cut short at the mark: the workspace and the state's content are root's, the state directory still node's.
    assert.equal((await hand('hand', { CUT: state })).code, 'SIGKILL');
    assert.deepEqual(await owners(node.slice(1)), node.slice(1).map(() => '0:0'));
    assert.equal(await owner(state), '1000:1000');
    assert.deepEqual(await hand('check'), { code: 0, stdout: 'unhanded\n' });
    // The next start redoes it whole and sets the mark.
    assert.deepEqual(await hand('hand'), { code: 0, stdout: 'handed\n' });
    assert.deepEqual(await owners(node), node.map(() => '0:0'));
    assert.deepEqual(await owners(kept), kept.map(() => '1000:1000'));
    assert.equal(await owner(other), '999:999');
    // Done: both modes answer at once, nothing changes.
    await chown(join(workspace, 'repo', '.git', 'HEAD'), 1000, 1000);
    assert.deepEqual(await hand('check'), { code: 0, stdout: 'handed\n' });
    assert.deepEqual(await hand('hand'), { code: 0, stdout: 'handed\n' });
    assert.equal(await owner(join(workspace, 'repo', '.git', 'HEAD')), '1000:1000');
  });

test('reloads the recorded image when Kiri no longer has it', async t => {
  const f = await fixture(t, { hostImage: recorded(NEW), images: [] });
  assert.equal(JSON.parse((await f.run()).stdout).image, 'current');
  assert.ok((await f.log()).some(c => c.args[0] === 'load'));
});

test('upgrading from an older image: commits after the gate, keeps it as previous, collects only labelled and known old images', async t => {
  const f = await fixture(t, { hostImage: recorded(OLD, OLDER),
    images: [{ id: OLD }, { id: OLDER }, { id: USER }, { id: LEGACY_OLDER }, { id: `sha256:${'9'.repeat(64)}` }],
    labelled: [NEW, OLD, OLDER, `sha256:${'9'.repeat(64)}`], offline: { [NEW]: offlineStatus(C0) } });
  const result = await f.run();
  assert.equal(JSON.parse(result.stdout).image, 'upgraded');
  assert.deepEqual(await f.hostImage(), recorded(NEW, OLD));
  const log = await f.log();
  assert.deepEqual(removed(log).sort(), [OLDER, `sha256:${'9'.repeat(64)}`, LEGACY_OLDER].sort());
  assert.deepEqual(Object.keys((await f.state()).images).sort(), [NEW, OLD, USER].sort());
  assert.ok(log.filter(c => c.args[1] === 'ls').every(c => c.args.includes('--no-trunc')));
});

test('a volume from before host-image.json takes the newest known seed image as previous', async t => {
  const f = await fixture(t, { images: [{ id: LEGACY }, { id: LEGACY_OLDER }], offline: { [NEW]: offlineStatus(C0) } });
  assert.equal(JSON.parse((await f.run()).stdout).image, 'upgraded');
  assert.deepEqual(await f.hostImage(), recorded(NEW, LEGACY));
  assert.deepEqual(removed(await f.log()), [LEGACY_OLDER]);
});

test('an unreadable host-image.json counts as missing', async t => {
  const f = await fixture(t, { hostImage: '{"schema":1,"current":"latest"}', images: [{ id: LEGACY }],
    offline: { [NEW]: offlineStatus(C0) } });
  assert.equal(JSON.parse((await f.run()).stdout).image, 'upgraded');
  assert.deepEqual(await f.hostImage(), recorded(NEW, LEGACY));
});

test('the gate waits while stage 0 reports a Bundle trial, then commits', async t => {
  const trial = status('trial', C0);
  const f = await fixture(t, { hostImage: recorded(OLD), images: [{ id: OLD }], offline: { [NEW]: offlineStatus(C0) },
    // Six trial reports, one per gate round (about 0.3 s each): longer than the 1.2 s gate.
    live: { [NEW]: [...Array(6).fill(trial), status('running', C1)] } });
  const started = performance.now();
  assert.equal(JSON.parse((await f.start()).stdout).image, 'upgraded');
  assert.ok(performance.now() - started > fast.healthTimeoutMs, 'the gate slid past its 300 s equivalent');
  assert.deepEqual(await f.hostImage(), recorded(NEW, OLD));
});

test('the first start of an empty volume: the gate waits while stage 0 downloads the channel Bundle (installing), then installs', async t => {
  const installing = status('installing', null);
  const f = await fixture(t, { offline: { [NEW]: offlineStatus(null) },
    // Six installing reports (seedless stage 0, boot/CONTRACT.md 附录 B2): longer than the 1.2 s gate.
    live: { [NEW]: [...Array(6).fill(installing), status('running', C1)] } });
  const started = performance.now();
  assert.equal(JSON.parse((await f.start()).stdout).image, 'installed');
  assert.ok(performance.now() - started > fast.healthTimeoutMs, 'the gate slid past its 300 s equivalent');
});

test('an offline first start (stage 0 in backoff without a selection) fails at the gate: the first start needs the network', async t => {
  const f = await fixture(t, { healthy: [], offline: { [NEW]: offlineStatus(null) },
    live: { [NEW]: [status('backoff', null, { install: { reason: 'download-network', attempts: 3 } })] } });
  await expectFailure(f.start(), /^The first start needs the network: stage 0 could not download the channel's Bundle \(download-network\)\.$/m);
});

test('the app base.json may carry the image\'s stage 0 version (export-base.mjs, 附录 B1)', async t => {
  const f = await fixture(t, { baseChanges: { stage0: 2 }, offline: { [NEW]: offlineStatus(null) }, live: { [NEW]: [status('running', C1)] } });
  assert.equal(JSON.parse((await f.start()).stdout).image, 'installed');
  const bad = await fixture(t, { baseChanges: { stage0: 0 } });
  await expectFailure(bad.start(), /trusted base manifest/);
});

test('a trial that never settles fails at the 2000 s cap and the previous image runs', async t => {
  const f = await fixture(t, { hostImage: recorded(OLD), images: [{ id: OLD }],
    offline: { [NEW]: offlineStatus(C0) }, live: { [NEW]: [status('trial', C0)] } });
  const started = performance.now();
  const result = await f.start({ trialTimeoutMs: 2500 });
  const elapsed = performance.now() - started;
  assert.equal(JSON.parse(result.stdout).image, 'reverted');
  assert.ok(elapsed > 2500 && elapsed < 2500 + 3 * fast.healthTimeoutMs, `${elapsed}`);
});

test('a failed new image: stops it, reverts the committed seed offline, runs the previous image and remembers the failure', async t => {
  // The volume read C0 before the new image ran and C1 after it (its seed was committed).
  const f = await fixture(t, { hostImage: recorded(OLD, OLDER), images: [{ id: OLD }, { id: OLDER }], healthy: [OLD],
    containers: [container, second],
    offline: { [NEW]: { status: [{ code: 0, stdout: status('stopped', C0) }, { code: 0, stdout: status('stopped', C1) }],
      revert: { code: 0, stdout: { status: 'reverted', mode: 'offline', reason: null, current: C0 } } } } });
  const result = await f.start();
  assert.deepEqual(JSON.parse(result.stdout), { container: second, origin: f.origin, url: `${f.origin}/app/`, image: 'reverted' });
  assert.equal(result.stderr, '');
  const log = await f.log();
  assert.deepEqual(runs(log), [NEW, OLD]);
  assert.deepEqual(homeBound(log), [true, false]);
  assert.equal(homes(log), 1);
  const back = log.filter(c => c.args[0] === 'run' && c.args[1] === '--detach')[1].args;
  assert.ok(back.includes('PF_STATION_USER=0:0') && back.includes('IS_SANDBOX=1'), back.join(' '));
  assert.deepEqual(log.find(c => c.args[1] === 'stop').args, ['container', 'stop', '--time', '90', container]);
  assert.deepEqual(offline(log), [offlineArgs(NEW, ['status']), offlineArgs(NEW, ['status']),
    offlineArgs(NEW, ['revert', '--expect-current', C1.id, '--to', C0.id])]);
  // The revert ran after the new container stopped and before the previous image started.
  const order = log.map(c => c.args[1] === 'stop' ? 'stop' : c.args.includes('revert') ? 'revert' : c.args[1] === '--detach' ? c.args.at(-1) : '').filter(Boolean);
  assert.deepEqual(order, [NEW, 'stop', 'revert', OLD]);
  assert.deepEqual(await f.hostImage(), recorded(OLD, OLDER, { rejected: NEW }));
  // Both images stay: the rejected one is the app's own.
  assert.ok(!removed(log).includes(NEW) && !removed(log).includes(OLD));
});

test('a failed new image whose seed was not committed runs the previous image without a revert', async t => {
  const f = await fixture(t, { hostImage: recorded(OLD), images: [{ id: OLD }], healthy: [OLD], containers: [container, second],
    offline: { [NEW]: offlineStatus(C0) } });
  assert.equal(JSON.parse((await f.start()).stdout).image, 'reverted');
  assert.deepEqual(offline(await f.log()), [offlineArgs(NEW, ['status']), offlineArgs(NEW, ['status'])]);
  assert.deepEqual(homeBound(await f.log()), [true, false]);
});

for (const [code, stdout, word] of [
  [3, { status: 'refused', mode: 'offline', reason: 'revert-expect-mismatch', current: C1 }, 'refused'],
  [5, { status: 'failed', mode: 'offline', reason: 'revert-settle-failed', current: C1 }, 'failed'],
  [4, '', 'error'],
  [0, { status: 'refused' }, 'error'],
]) {
  test(`an offline revert that exits ${code} (${word}) still brings the previous image back`, async t => {
    const f = await fixture(t, { hostImage: recorded(OLD), images: [{ id: OLD }], healthy: [OLD], containers: [container, second],
      offline: { [NEW]: { status: { code: 0, stdout: status('stopped', C1) }, revert: { code, stdout } } } });
    // The trial recorded C0 before the new image ran (an earlier attempt), so the volume now differs.
    await writeFile(f.hostImagePath, JSON.stringify({ ...recorded(OLD), trial: { image: NEW, bundleBefore: C0, startedAt: '2026-12-03T00:00:00.000Z' } }));
    const result = await f.start();
    assert.equal(JSON.parse(result.stdout).image, 'reverted');
    assert.equal(result.stderr, `kiri-start revert-${word}\n`);
    assert.deepEqual(await f.hostImage(), recorded(OLD, null, { rejected: NEW }));
  });
}

test('the next start after a rejected image runs the previous one without loading or trying the new one again', async t => {
  const f = await fixture(t, { hostImage: recorded(OLD, null, { rejected: NEW }), images: [{ id: OLD }], labelled: [OLD] });
  const before = await readFile(f.hostImagePath, 'utf8');
  assert.equal(JSON.parse((await f.start()).stdout).image, 'held');
  const log = await f.log();
  assert.deepEqual(runs(log), [OLD]);
  assert.deepEqual(homeBound(log), [false]);
  assert.equal(homes(log), 0);
  assert.ok(!log.some(isVolume), 'held reads no state volume directory');
  assert.ok(!log.some(c => c.args[0] === 'load'));
  assert.deepEqual(offline(log), []);
  assert.equal(await readFile(f.hostImagePath, 'utf8'), before);
});

test('a rejected image whose previous image is gone is tried again', async t => {
  const f = await fixture(t, { hostImage: recorded(OLD, null, { rejected: NEW }), images: [], offline: { [NEW]: offlineStatus(C0) } });
  assert.equal(JSON.parse((await f.start()).stdout).image, 'upgraded');
  assert.deepEqual(await f.hostImage(), recorded(NEW, OLD));
});

test('when the previous image fails too, the start fails as recovery-required', async t => {
  const f = await fixture(t, { hostImage: recorded(OLD), images: [{ id: OLD }], healthy: [], containers: [container, second],
    offline: { [NEW]: offlineStatus(C0) } });
  await expectFailure(f.start, /recovery-required/);
  assert.deepEqual(runs(await f.log()), [NEW, OLD]);
  assert.deepEqual((await f.log()).filter(c => c.args[1] === 'stop').map(c => c.args.at(-1)), [container, second]);
  assert.deepEqual(await f.hostImage(), recorded(OLD, null, { rejected: NEW }));
});

test('a failed first image has nothing to fall back to: it fails and the trial stays for the next start', async t => {
  const f = await fixture(t, { healthy: [], offline: { [NEW]: offlineStatus(null) } });
  await expectFailure(f.start, /did not become healthy/);
  const host = await f.hostImage();
  assert.equal(host.trial.image, NEW);
  assert.equal(host.trial.bundleBefore, null);
  assert.deepEqual({ ...host, trial: null }, recorded(null));
  assert.deepEqual(offline(await f.log()), [offlineArgs(NEW, ['status'])]);
});

test('a container that exits at once fails the gate early', async t => {
  const f = await fixture(t, { hostImage: recorded(OLD), images: [{ id: OLD }], exits: [NEW], containers: [container, second],
    offline: { [NEW]: offlineStatus(C0) } });
  const started = performance.now();
  assert.equal(JSON.parse((await f.start({ healthTimeoutMs: 20_000 })).stdout).image, 'reverted');
  assert.ok(performance.now() - started < 15_000);
});

test('a docker run that fails (e.g. a container of that name still runs) neither reverts nor falls back', async t => {
  const f = await fixture(t, { hostImage: recorded(OLD), images: [{ id: OLD }], fail: 'run', offline: { [NEW]: offlineStatus(C0) } });
  await expectFailure(f.start, /run failed/);
  assert.deepEqual(offline(await f.log()), [offlineArgs(NEW, ['status'])]);
  assert.equal((await f.hostImage()).trial.image, NEW);
});

test('no revert while another container holds the volume', async t => {
  const f = await fixture(t, { hostImage: recorded(OLD), images: [{ id: OLD }], healthy: [OLD], containers: [container, second],
    offline: { [NEW]: { status: { code: 0, stdout: status('running', C1, { live: true }) } } } });
  await writeFile(f.hostImagePath, JSON.stringify({ ...recorded(OLD), trial: { image: NEW, bundleBefore: C0, startedAt: '2026-12-03T00:00:00.000Z' } }));
  assert.equal(JSON.parse((await f.start()).stdout).image, 'reverted');
  assert.ok(!offline(await f.log()).some(args => args.includes('revert')));
});

test('an app that quit during a trial redoes it with the Bundle it recorded first', async t => {
  const f = await fixture(t, { hostImage: recorded(OLD), images: [{ id: OLD }], healthy: [], containers: [container, second],
    offline: { [NEW]: offlineStatus(C0) } });
  const child = f.start({ healthTimeoutMs: 60_000 });
  for (let i = 0; i < 400; i++) {
    if ((await readFile(f.calls, 'utf8')).includes('"exec"')) break;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  child.child.kill('SIGKILL');
  await assert.rejects(child);
  const trial = (await f.hostImage()).trial;
  assert.deepEqual([trial.image, trial.bundleBefore], [NEW, C0]);
  await assertNoTemporaries(f.userData);
  // Kiri stopped the orphaned container. The volume now answers C1, which must not replace the recorded C0.
  await f.stopAll();
  await f.config(value => ({ ...value, containers: [container, second, container],
    offline: { [NEW]: { status: { code: 0, stdout: status('stopped', C1) },
      revert: { code: 0, stdout: { status: 'reverted', mode: 'offline', reason: null, current: C0 } } } } }));
  f.healthy.push(OLD);
  await writeFile(f.calls, '');
  const again = await f.start();
  assert.equal(JSON.parse(again.stdout).image, 'reverted');
  assert.deepEqual(offline(await f.log()), [offlineArgs(NEW, ['status']),
    offlineArgs(NEW, ['revert', '--expect-current', C1.id, '--to', C0.id])]);
});

test('passes the host owner and the built-in AIHub default to the container through the Docker CLI environment', async t => {
  const name = 'Alice Example — 张三';
  const f = await fixture(t, { hostImage: recorded(NEW), images: [{ id: NEW }],
    env: { PF_STATION_OWNER_LOGIN: 'alice', PF_STATION_OWNER_NAME: name, PF_STATION_AIHUB_DEFAULT: 'on' } });
  await f.run();
  const log = await f.log();
  const run = log.find(c => c.args[1] === '--detach');
  assert.deepEqual(run.args.slice(run.args.indexOf('--env')), ['--env', `PF_STATION_ORIGIN=${f.origin}`,
    '--env', `PF_STATION_PREVIEW_ORIGIN=http://127.0.0.1:${f.port + 1}`, '--env', 'PF_STATION_USER=0:0', '--env', 'IS_SANDBOX=1', '--env', 'HOME=/root',
    '--env', 'PF_STATION_PASSWORD', '--env', 'PF_STATION_OWNER_LOGIN', '--env', 'PF_STATION_OWNER_NAME',
    '--env', 'PF_STATION_AIHUB_DEFAULT', NEW]);
  assert.deepEqual(run.station, { PF_STATION_OWNER_LOGIN: 'alice', PF_STATION_OWNER_NAME: name, PF_STATION_AIHUB_DEFAULT: 'on' });
  // Only `docker run` sees them, and never on argv.
  assert.ok(log.filter(c => c !== run).every(c => Object.keys(c.station).length === 0));
  assert.ok(log.every(c => !c.args.some(arg => arg.includes('alice') || arg.includes(name))));
});

test('the app\'s startLocal({ owner, aihubDefault: true }) turns the built-in AIHub on', async t => {
  const f = await fixture(t, { hostImage: recorded(NEW), images: [{ id: NEW }] });
  await f.start({ owner: { login: 'alice', name: 'Alice' }, aihubDefault: true });
  const run = (await f.log()).find(c => c.args[1] === '--detach');
  assert.deepEqual(run.station, { PF_STATION_OWNER_LOGIN: 'alice', PF_STATION_OWNER_NAME: 'Alice', PF_STATION_AIHUB_DEFAULT: 'on' });
  assert.ok(run.args.includes('PF_STATION_AIHUB_DEFAULT'));
});

test('a 开发版 app\'s host gets PF_STATION_DEV=1 from the Docker CLI\'s environment (never argv); any other host none', async t => {
  const dev = await fixture(t, { hostImage: recorded(NEW), images: [{ id: NEW }] });
  await dev.start({ owner: { login: 'alice' }, dev: true });
  const run = (await dev.log()).find(c => c.args[1] === '--detach');
  assert.equal(run.station.PF_STATION_DEV, '1');
  assert.ok(run.args.includes('PF_STATION_DEV') && !run.args.includes('PF_STATION_DEV=1'));
  const plain = await fixture(t, { hostImage: recorded(NEW), images: [{ id: NEW }], env: { PF_STATION_DEV: 'yes' } });
  await plain.run();
  const other = (await plain.log()).find(c => c.args[1] === '--detach');
  assert.equal(other.station.PF_STATION_DEV, undefined);
  assert.ok(!other.args.includes('PF_STATION_DEV'));
});

test('leaves out an owner value with a control character and a default other than on', async t => {
  const f = await fixture(t, { hostImage: recorded(NEW), images: [{ id: NEW }],
    env: { PF_STATION_OWNER_LOGIN: 'alice', PF_STATION_OWNER_NAME: 'bad\nname', PF_STATION_AIHUB_DEFAULT: 'yes' } });
  await f.run();
  const run = (await f.log()).find(c => c.args[1] === '--detach');
  assert.deepEqual(run.args.filter((arg, i) => run.args[i - 1] === '--env').slice(5), ['PF_STATION_PASSWORD', 'PF_STATION_OWNER_LOGIN']);
  assert.deepEqual(run.station, { PF_STATION_OWNER_LOGIN: 'alice' });
});

for (const [name, baseChanges] of [
  ['an unsupported platform', { platform: 'linux/amd64' }],
  ['a mutable image reference', { imageId: 'polyforge-base:latest' }],
  ['a short digest', { sha256: 'abc' }],
  ['a missing size', { size: undefined }],
  ['an unknown key', { file: 'base.tar.zst' }],
  ['schema 2', { schema: 2 }],
  ['a bad version', { version: 'latest' }],
]) {
  test(`rejects a base manifest with ${name} before contacting Docker`, async t => {
    const f = await fixture(t, { baseChanges });
    await expectFailure(f.run, /trusted base manifest/);
    assert.deepEqual(await f.log(), []);
    assert.equal(existsSync(f.hostImagePath), false);
  });
}

for (const [name, changes, message] of [
  ['a wrong digest', { baseChanges: { sha256: '0'.repeat(64) } }, /SHA-256 mismatch/],
  ['a wrong size', { baseChanges: { size: archiveBytes.length + 1 } }, /size mismatch/],
  ['a wrong expanded size', { baseChanges: { rawSize: raw.length - 1 } }, /expands beyond/],
  ['a larger expanded size', { baseChanges: { rawSize: raw.length + 1 } }, /expands to another size/],
  ['bytes that are not zstd', { archive: Buffer.alloc(archiveBytes.length, 7),
    baseChanges: { sha256: createHash('sha256').update(Buffer.alloc(archiveBytes.length, 7)).digest('hex') } }, /Cannot read the base archive/],
]) {
  test(`does not load an archive with ${name}`, async t => {
    const f = await fixture(t, changes);
    await expectFailure(f.run, message);
    assert.deepEqual(commands(await f.log()), ['context', 'image ls', 'image inspect']);
    assert.equal(existsSync(f.hostImagePath), false);
  });
}

for (const [name, changes, message, expected] of [
  ['a remote context', { endpoint: 'ssh://remote' }, /local Unix socket/, ['context']],
  ['a load failure', { fail: 'load' }, /load failed/, ['context', 'image ls', 'image inspect', 'load']],
  ['a loaded image with another ID', { loadImage: `sha256:${'7'.repeat(64)}` }, /image ID or platform/,
    ['context', 'image ls', 'image inspect', 'load', 'image inspect']],
  ['a loaded image of another platform', { loadPlatform: 'linux/amd64' }, /image ID or platform/,
    ['context', 'image ls', 'image inspect', 'load', 'image inspect']],
]) {
  test(`stops on ${name}`, async t => {
    const f = await fixture(t, changes);
    await expectFailure(f.run, message);
    const log = await f.log();
    assert.deepEqual(commands(log), expected);
    const load = log.find(c => c.args[0] === 'load');
    if (load) await assert.rejects(stat(load.args[2]), { code: 'ENOENT' });
    assert.deepEqual(f.requests, []);
  });
}

test('stops the new container when Kiri reports the host\'s port without its preview port, or another one', async t => {
  for (const extra of [[], [{ HostIp: '127.0.0.1', HostPort: '1' }], [{ HostIp: '0.0.0.0', HostPort: 'PREVIEW' }]]) {
    const f = await fixture(t, { hostImage: recorded(NEW), images: [{ id: NEW }] });
    await f.config(value => {
      const [main] = value.ports['30141/tcp'];
      const more = extra.map(binding => ({ ...binding, HostPort: binding.HostPort === 'PREVIEW' ? String(f.port + 1) : binding.HostPort }));
      return { ...value, ports: { '30141/tcp': [main, ...more] } };
    });
    await expectFailure(f.run, /loopback-only port mapping/);
    assert.deepEqual(f.requests, [], JSON.stringify(extra));
  }
});

test('stops the new container when Kiri reports a wildcard mapping', async t => {
  const f = await fixture(t, { hostImage: recorded(NEW), images: [{ id: NEW }],
    ports: { '30141/tcp': [{ HostIp: '0.0.0.0', HostPort: '30143' }] } });
  await expectFailure(f.run, /loopback-only port mapping/);
  assert.deepEqual((await f.log()).filter(c => c.args[1] === 'stop').map(c => c.args), [['container', 'stop', '--time', '90', container]]);
  assert.deepEqual(f.requests, []);
});

test('stops the new container when the loopback HTTP response is not workstation auth', async t => {
  const f = await fixture(t, { hostImage: recorded(NEW), images: [{ id: NEW }], response: (_req, res) => {
    res.writeHead(200);
    res.end('hello from an unrelated listener');
    return true;
  } });
  await expectFailure(() => f.start({ healthTimeoutMs: 400 }), /did not become healthy/);
  assert.ok(f.requests.length > 0);
  assert.deepEqual((await f.log()).filter(c => c.args[1] === 'stop').map(c => c.args.at(-1)), [container]);
});

test('fails when host-image.json cannot be written, before any container runs', async t => {
  const f = await fixture(t, { offline: { [NEW]: offlineStatus(null) } });
  await expectFailure(() => f.start({ hostImage: join(f.userData, 'missing', 'host-image.json') }), /Cannot write host-image.json/);
  assert.deepEqual(runs(await f.log()), []);
});

test('CLI exit codes: 2 for usage, 1 for a failure, 0 with the JSON line', async t => {
  const f = await fixture(t, { hostImage: recorded(NEW), images: [{ id: NEW }] });
  for (const args of [[], ['base.json', 'archive'], ['a', 'b', 'c', 'port'], ['a', 'b', 'c', '30143', 'extra']]) {
    await assert.rejects(f.cli(...args), error => error.code === 2 && /^Usage: node start\.mjs TRUSTED_BASE_JSON/.test(error.stderr));
  }
  await expectFailure(() => f.cli(join(f.userData, 'none.json'), f.archive, f.hostImagePath, String(f.port)), /trusted base manifest/);
  assert.equal(JSON.parse((await f.run()).stdout).image, 'current');
});
