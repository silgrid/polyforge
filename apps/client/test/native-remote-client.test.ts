import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildHostOpArgv, readIdleRootHistory, type HostOpResume, type HostOpState } from '../src/main/hostop-transport.ts';
import * as desktopNative from '../src/main/remote-install-native.ts';
import { nativeProgress, nativeUIFlow } from '../src/main/remote-install-native.ts';
import { RemoteInstaller } from '../src/main/remote-install.ts';
import type { SshConnection } from '../src/main/ssh-session.ts';
import { NativeRemote, type NativeDeps, type NativeIntent } from '../src/shared/native-remote.ts';

const hostDir = '/var/lib/polyforge/station/host';
const releases = '/opt/polyforge/releases';
const origin = 'https://box.test-tail.ts.net';
const sha256 = 'b'.repeat(64);
const version = '0.3.0-rc.5-local.20261211T0930';
const archive = `polyforge-host-${version}-linux-amd64.tar`;
const status = JSON.stringify({ BackendState: 'Running', Self: { DNSName: 'box.test-tail.ts.net.' }, CertDomains: ['box.test-tail.ts.net'] });
const previous = { version: '0.3.0-rc.4', current: '0.3.0-rc.5', snapshot: '20261211T093210Z-0.3.0-rc.4-to-0.3.0-rc.5' };

function fixture() {
  let saved: NativeIntent | null = null;
  const calls: string[][] = [];
  const order: string[] = [];
  const deps: NativeDeps = {
    async exec(argv) {
      calls.push([...argv]);
      const stdout = ({
        'uname -sm': 'Linux x86_64', 'id -u': '0', 'uname -r': '6.8.0-linux',
        'getconf GNU_LIBC_VERSION': 'glibc 2.28', 'systemctl --version': 'systemd 255',
        'ps -p 1 -o comm=': 'systemd', 'systemctl show --property=LoadState,User -- polyforge-station.service': 'LoadState=not-found\nUser=',
        'tailscale status --json': status, 'tailscale serve status --json': '{}',
        'ss -H -ltn sport = :30141 or sport = :30142 or sport = :8420': '',
        'df -Pk -- /opt /var/lib': 'Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/a 9000000 1 8000000 0% /\n/dev/a 9000000 1 8000000 0% /',
        'getent passwd 0': 'root:x:0:0:root:/root:/bin/bash',
        [`find /root/.polyforge/dev-builds/host -maxdepth 1 -type f -name polyforge-host-*-linux-amd64.tar -printf %f\\n`]: archive,
        [`cat -- /root/.polyforge/dev-builds/host/${archive}.sha256`]: `${sha256}  ${archive}\n`,
        [`cat -- ${hostDir}/previous.json`]: JSON.stringify(previous),
        'readlink -- /opt/polyforge/current': `releases/${previous.current}`,
        [`test -f /var/lib/polyforge/station/aihub/snapshots/${previous.snapshot}/manifest.json`]: '',
        [`cat -- ${releases}/${version}/.release.json`]: JSON.stringify({ version, minClient: '0.3.0-rc.4', source: { type: 'dev', sha256 } }),
        [`cat -- ${releases}/${previous.current}/.release.json`]: JSON.stringify({ version: previous.current, source: { type: 'dev', sha256 } }),
        [`cat -- ${releases}/${previous.version}/.release.json`]: JSON.stringify({ version: previous.version, source: { type: 'channel', sha256 } }),
        [`cat -- ${hostDir}/host-key`]: 'a-fixture-value\n',
      } as Record<string, string>)[argv.join(' ')];
      return { code: stdout !== undefined || argv[0] === 'sh' ? 0 : 1, stdout: stdout ?? '', stderr: '' };
    },
    async localTailnet() { return 'test-tail.ts.net'; },
    async prepare(dir, artifact) { assert.equal(dir, releases); assert.equal(artifact.platform, 'linux/amd64'); assert.equal(artifact.sha256, sha256); order.push('prepare'); return `${dir}/${artifact.version}`; },
    async start(op, beforeDispatch) { assert.deepEqual(op, saved?.op); beforeDispatch?.(); order.push('start'); },
    async poll(dir, op) { assert.equal(dir, hostDir); assert.deepEqual(op, saved?.op); return { status: 'committed', events: [{ step: 'install', ev: 'committed' }] }; },
    async readIntent() { return saved; },
    async writeIntent(intent) { saved = structuredClone(intent); order.push('persist'); },
    async restoreUndispatchedIntent(op, previous) { assert.equal(saved?.op.id, op.id); saved = previous; order.push('restore'); },
    async version(got) { assert.equal(got, origin); return { version, minClient: '0.3.0-rc.4' }; },
    async ping() { return true; },
    async open(got, _name, key) { assert.equal(got, origin); assert.equal(key, 'a-fixture-value'); order.push('open'); },
    newId: () => 'op_20261211T093000Z_ab12',
    clientVersion: '0.3.0-rc.5',
    minHost: '0.3.0-rc.4',
  };
  return { deps, calls, order, get intent() { return saved; } };
}

test('a trusted root install prepares before launch and retains its intent across client objects', async () => {
  const f = fixture();
  const flow = new NativeRemote(f.deps);
  const check = await flow.preflight();
  assert.equal(check.checks.some(row => row.status === 'fail'), false);
  assert.deepEqual(check.versions, [version]);
  await flow.start({ kind: 'install', version });
  assert.deepEqual(f.order, ['prepare', 'persist', 'start']);
  assert.deepEqual(f.intent?.op, {
    id: 'op_20261211T093000Z_ab12', kind: 'install', releaseDir: `${releases}/${version}`, to: version,
    client: 'desktop', remote: true, releaseSource: { type: 'dev', sha256 },
  });
  assert.equal((await new NativeRemote(f.deps).poll())?.status, 'committed');
});

test('native catalog follows shared release order and filters invalid UTC minute stamps', async () => {
  const f = fixture();
  const exec = f.deps.exec;
  const versions = ['0.3.0-rc.5-local.20261211T0945', '0.3.0-rc.5-local.20260230T0930',
    '0.3.0-rc.6-local.20261201T0000', version];
  f.deps.exec = (argv, stdin) => argv[0] === 'find' ? Promise.resolve({ code: 0, stderr: '',
    stdout: versions.map(value => `polyforge-host-${value}-linux-amd64.tar`).join('\n') }) : exec(argv, stdin);
  assert.deepEqual((await new NativeRemote(f.deps).preflight()).versions, [versions[2], versions[0], version]);
});

test('a lost launch reply keeps its intent; polling persists the transport recovery decision before resuming', async () => {
  const f = fixture();
  f.deps.start = async () => { throw new Error('lost reply'); };
  await assert.rejects(new NativeRemote(f.deps).start({ kind: 'install', version }));
  assert.ok(f.intent);
  const recovery = { id: 'op_20261211T093000Z_ab12', attempt: 1, step: 'migrate', attempts: 1 };
  f.deps.poll = async () => ({ status: 'running', events: [{ step: 'migrate', ev: 'start' }], resume: {
    recovery, async run() { assert.deepEqual(f.intent?.recovery, recovery); f.order.push('resume'); },
  } });
  await new NativeRemote(f.deps).poll();
  assert.deepEqual(f.order, ['prepare', 'persist', 'persist', 'resume']);
});

test('upgrade selects the prepared candidate; rollback uses current and checks the confirmed previous snapshot', async () => {
  const f = fixture();
  await new NativeRemote(f.deps).start({ kind: 'upgrade', version });
  assert.equal(f.intent?.op.releaseDir, `${releases}/${version}`);
  await assert.rejects(new NativeRemote(f.deps).start({ kind: 'rollback', previous: { ...previous, snapshot: 'wrong' } }), /快照/);
  await new NativeRemote(f.deps).start({ kind: 'rollback', previous });
  assert.equal(f.intent?.op.releaseDir, `${releases}/${previous.current}`);
  assert.deepEqual(f.intent?.op, { id: 'op_20261211T093000Z_ab12', kind: 'rollback', releaseDir: `${releases}/${previous.current}`,
    to: previous.version, client: 'desktop', snapshot: previous.snapshot, releaseSource: { type: 'dev', sha256 }, targetSource: { type: 'channel', sha256 } });
  assert.equal(f.order.filter(item => item === 'prepare').length, 1);
});

test('ordinary manual operations reuse account paths and require the selected archive and snapshot', async () => {
  const f = fixture();
  const account = { user: 'fixture', uid: '1000', home: '/home/fixture' };
  const install = `${account.home}/.local/lib/polyforge`;
  const state = `${account.home}/.local/state/polyforge/station`;
  const exec = f.deps.exec;
  let snapshot = true;
  f.deps.exec = async (argv, stdin) => {
    assert.equal(stdin, null);
    assert(!argv.includes('sudo') && !argv.includes('/usr/bin/sudo') && !argv.includes('systemd-run'));
    assert(!argv.includes('check-dev-artifact'));
    if (argv[0] === 'id') return { code: 0, stdout: '1000', stderr: '' };
    if (argv[0] === 'systemctl' && argv[1] === 'show') return { code: 0, stdout: 'LoadState=loaded\nUser=fixture', stderr: '' };
    if (argv[0] === 'df') return exec(['df', '-Pk', '--', '/opt', '/var/lib'], stdin);
    if (argv[0] === '/usr/bin/busctl') return { code: 0, stdout: 'b false', stderr: '' };
    if (argv[0] === 'cat' && argv.at(-1) === `${install}/releases/${previous.version}/.release.json`) {
      return { code: 0, stdout: JSON.stringify({ version: previous.version, minClient: '0.3.0-rc.4', source: { type: 'dev', sha256 } }), stderr: '' };
    }
    if (argv[0] === 'test' && !snapshot) return { code: 1, stdout: '', stderr: '' };
    return exec(argv.map(arg => arg.replace(install, '/opt/polyforge').replace(state, '/var/lib/polyforge/station').replace('/home/fixture/', '/root/')), stdin);
  };
  f.deps.prepare = async (dir, artifact) => {
    assert.equal(dir, `${install}/releases`);
    assert.deepEqual(artifact, { version, platform: 'linux/amd64', sha256, source: { type: 'dev', path: `${account.home}/.polyforge/dev-builds/host/${archive}` } });
    f.order.push('prepare');
    return `${dir}/${version}`;
  };
  const flow = new NativeRemote(f.deps, account);
  assert.deepEqual((await flow.preflight()).versions, [version]);
  await assert.rejects(flow.start({ kind: 'install', version }));
  await assert.rejects(flow.start({ kind: 'upgrade', version: previous.version }), /找不到/);
  assert.equal(await flow.start({ kind: 'upgrade', version }, async () => false), false);
  assert.deepEqual(f.order, []);
  await flow.start({ kind: 'upgrade', version }, async () => true);
  assert.equal(f.intent?.op.releaseDir, `${install}/releases/${version}`);
  f.deps.poll = async dir => { assert.equal(dir, `${state}/host`); return { status: 'committed', events: [] }; };
  snapshot = false;
  await assert.rejects(flow.start({ kind: 'rollback', previous }), /快照/);
  snapshot = true;
  await assert.rejects(flow.start({ kind: 'rollback', previous }, async () => { snapshot = false; return true; }), /快照/);
  snapshot = true;
  await flow.start({ kind: 'rollback', previous });
  assert.equal(f.intent?.op.releaseDir, `${install}/releases/${previous.current}`);
  assert.deepEqual(f.order, ['prepare', 'persist', 'start', 'persist', 'start']);
});

test('ordinary desktop transport retries a persisted dead rollback only on request', async t => {
  const userData = await mkdtemp(join(tmpdir(), 'ordinary-upgrade-'));
  t.after(() => rm(userData, { recursive: true, force: true }));
  const target = { host: 'fixture.invalid', user: 'fixture', port: 22 };
  const hostKey = { algorithm: 'ssh-ed25519', fingerprint: 'SHA256:fixture' };
  const base = '/home/fixture/.local/lib/polyforge/releases';
  const targetSource = { type: 'dev', sha256 } as const;
  const op = { id: 'fixture', client: 'desktop', kind: 'rollback', releaseDir: `${base}/${previous.current}`,
    to: previous.version, snapshot: previous.snapshot, releaseSource: targetSource, targetSource } as const;
  const cmd = buildHostOpArgv(op);
  const bootId = '10000000-2000-3000-4000-500000000000';
  const interrupted = { v: 1, id: op.id, client: op.client, kind: op.kind, from: previous.current, to: op.to, source: targetSource, cmd,
    pid: 42, pidStart: '100', bootId, attempt: 1, phase: 'stuck', step: 'undo-start' };
  let active: typeof interrupted | null = interrupted;
  let snapshot = true;
  const launches: string[][] = [];
  const connection = { matchesRememberedLogin: () => true, async execArgv(argv: readonly string[], stdin: string | null) {
    assert.equal(stdin, null);
    const result = (stdout: string, code = 0) => ({ code, stdout, stderr: '' });
    if (argv[0] === '/usr/bin/id') return result('1000');
    if (argv[0] === '/usr/bin/getent') return result('fixture:x:1000:1000::/home/fixture:/bin/sh');
    if (argv[3] === 'hostop-read') return active && argv[4]?.endsWith('/host-op.json') ? result(JSON.stringify(active)) : result('', 44);
    if (argv[0] === 'readlink') return result(`releases/${previous.current}\n`);
    if (argv[0] === 'cat' && argv.at(-1)?.endsWith('/previous.json')) return result(JSON.stringify(previous));
    if (argv[0] === 'test') return result('', snapshot ? 0 : 1);
    if (argv[3] === 'hostop-pid') return result(`${bootId}\nabsent\n`);
    if (argv[3] === 'hostop-release') { assert.equal(argv[5], 'linux-user'); return result(JSON.stringify({ version: argv[4]?.split('/').at(-1), source: targetSource })); }
    assert.equal(argv[3], 'hostop');
    launches.push([...argv]);
    return result('');
  } } as unknown as SshConnection;
  let confirmed = false;
  const desktop = { clientVersion: version, async version() {}, async confirm() { return confirmed; }, async confirmRequest() { return false; } };
  const flow = () => nativeUIFlow({ desktop, userData, target, hostKey, connection, async open() {} }).ordinaryManagement();
  const { privateDirectory, writePrivateAtomic } = await import('../src/main/private-file.ts');
  const { nativeIntentKey } = await import('../src/main/native-ordinary-install.ts');
  const fs = await import('node:fs/promises');
  const dir = join(userData, 'native-operations');
  await privateDirectory(fs, dir, true);
  await writePrivateAtomic(fs, join(dir, `${nativeIntentKey(target, hostKey)}.json`), Buffer.from(JSON.stringify({ op })));
  const installer = new RemoteInstaller({ native: desktop, userData, async installerSource() { return null; }, saved: () => [],
    async addHost() { assert.fail('unexpected host save'); }, async updateHost() { assert.fail('unexpected host update'); }, emit() {} });
  const session = { id: 'session', owner: 1, target, hostKey, busy: false };
  Object.assign(installer, { sessions: new Map([[session.id, session]]),
    withLogin: async (_session: unknown, task: (ssh: SshConnection) => unknown, pin: boolean) => { assert(pin); return task(connection); } });
  const action = (input: unknown, launcher = false, owner = 1) => installer.nativeAction(owner, session.id, input, launcher);
  assert.equal((await action({ action: 'start', start: { kind: 'install', version } })).ok, false);
  assert.equal((await action({ action: 'start', start: { kind: 'rollback', previous } }, true)).ok, false);
  assert.equal((await action({ action: 'retry' }, false, 2)).ok, false);
  const progress = await action({ action: 'poll' }, true);
  assert.equal(progress.ok && progress.progress?.retryOperation, true);
  assert.equal((await action({ action: 'retry' })).ok, false);
  assert.equal(launches.length, 0);
  confirmed = true;
  assert.equal((await action({ action: 'retry' })).ok, true);
  assert.equal(launches.length, 1);
  const argv = launches[0]!;
  assert.match(argv[2]!, /id -ru/);
  assert.match(argv[2]!, /setsid/);
  assert.deepEqual(argv.slice(4), ['1000', ...cmd, '--resume']);
  active = { ...interrupted, cmd: ['wrong fixture'] };
  assert.equal((await (await flow()).poll())?.retryOperation, undefined);
  assert.equal(launches.length, 1);
  active = null;
  const missing = await flow();
  assert.equal((await missing.poll())?.retryOperation, true);
  snapshot = false;
  assert.equal(await missing.retry(async () => true), false);
  snapshot = true;
  assert.equal(await missing.retry(async () => true), true);
  assert.deepEqual(launches[1]?.slice(4), ['1000', ...cmd]);
});

function preparedFixture() {
  const f = fixture();
  const base = f.deps.exec;
  let current = previous.current;
  let uid = '0';
  let owner = 'root';
  let stageSource = 'dev';
  let stageDigest = sha256;
  let archiveDigest = sha256;
  let actualDigest = sha256;
  let authorized = true;
  let busy = false;
  let history = 'fixture history';
  let currentDigest = 'a'.repeat(64);
  const from = { type: 'channel', sha256: 'a'.repeat(64) } as const;
  f.deps.exec = async (argv, stdin) => {
    const ok = (stdout: string) => ({ code: 0, stdout, stderr: '' });
    if (argv[0] === 'id') return ok(uid);
    if (argv[1] === 'show') return ok(`LoadState=loaded\nUser=${owner}\n`);
    if (argv[0] === 'readlink') return ok(`releases/${current}\n`);
    if (argv[0] === 'cat' && argv.at(-1)?.endsWith('.sha256')) return ok(`${archiveDigest}  ${archive}\n`);
    if (argv[0] === 'sha256sum') return ok(`${actualDigest}  ${argv[2]}\n`);
    if (argv.join(' ') === `cat -- ${releases}/${version}/.release.json`) {
      return ok(JSON.stringify({ version, minClient: '0.3.0-rc.4', source: { type: stageSource, sha256: stageDigest } }));
    }
    return base(argv, stdin);
  };
  const prepare = f.deps.prepare;
  f.deps.prepare = async (...args) => {
    assert.equal(args[2], 'verify-dev-bytes');
    return prepare(...args);
  };
  const flow = new NativeRemote(f.deps);
  const policy = {
    live: () => authorized,
    async observe(installed: string, proof?: { releaseDir: string; releaseSource: { type: string; sha256: string } }) {
      f.order.push('observe');
      assert.equal(installed, previous.current);
      if (busy) throw new Error('fixture host busy');
      if (proof) {
        assert.deepEqual(proof, { releaseDir: `${releases}/${version}`, releaseSource: { type: 'dev', sha256 },
          platform: 'linux/amd64', minClient: '0.3.0-rc.4' });
        if (stageSource !== proof.releaseSource.type || stageDigest !== proof.releaseSource.sha256) throw new Error('fixture staged release changed');
      }
      return { currentSource: { ...from, sha256: currentDigest }, history };
    },
  };
  return { ...f, flow, policy, from, revoke: () => { authorized = false; }, setCurrent: (value: string) => { current = value; },
    setUid: (value: string) => { uid = value; }, setOwner: (value: string) => { owner = value; },
    setStageSource: (value: string) => { stageSource = value; }, setStageDigest: (value: string) => { stageDigest = value; },
    makeBusy: () => { busy = true; }, changeHistory: () => { history = 'new history'; },
    changeCurrentSource: () => { currentDigest = 'd'.repeat(64); }, changeArchiveDigest: () => { archiveDigest = 'e'.repeat(64); },
    changeArchiveBytes: () => { actualDigest = 'f'.repeat(64); } };
}

test('a scoped upgrade exposes a candidate only after preparation and never allocates or writes an operation', async () => {
  const f = preparedFixture();
  f.deps.newId = () => assert.fail('prepare cannot allocate an operation');
  assert.deepEqual(await f.flow.preflight().then(report => report.versions), [version]);
  assert.deepEqual(f.order, []);
  assert.deepEqual(await f.flow.prepareUpgrade(version, f.policy), {
    version, current: previous.current, currentSource: f.from, source: { type: 'dev', sha256 }, history: 'fixture history',
    platform: 'linux/amd64', minClient: '0.3.0-rc.4',
  });
  assert.deepEqual(f.order, ['observe', 'prepare', 'observe']);
  assert.equal(await f.deps.readIntent(), null);
});

function activationFixture(confirm: () => Promise<boolean> = async () => true) {
  const f = preparedFixture();
  const actions = desktopNative.rootUpgradeActivation({
    prepare: (version, live) => f.flow.prepareUpgrade(version, { ...f.policy, live }),
    activate: (proof, live) => f.flow.activatePreparedUpgrade(proof, { ...f.policy, live }),
    async confirm(versionToConfirm) {
      assert.equal(versionToConfirm, version);
      f.order.push('confirm');
      return confirm();
    },
  });
  const scope = new AbortController();
  return { ...f, ...actions, scope, prepare: () => actions.prepareRootUpgrade(version, f.policy.live, scope.signal) };
}

test('prepared activation exposes only a handle and display fields, then confirms and launches once', async () => {
  const f = activationFixture();
  const candidate = await f.prepare();
  assert.deepEqual(candidate, { handle: candidate.handle, version, source: { type: 'dev' } });
  assert.deepEqual(f.order, ['observe', 'prepare', 'observe']);
  assert.equal(await f.deps.readIntent(), null);
  assert.equal(await f.activateRootUpgrade('different-handle'), false);
  const activated = f.activateRootUpgrade(candidate.handle);
  assert.equal(await f.activateRootUpgrade(candidate.handle), false);
  assert.equal(await activated, true);
  assert.equal(await f.activateRootUpgrade(candidate.handle), false);
  assert.equal(f.order.filter(action => action === 'confirm').length, 1);
  assert.deepEqual(f.order.slice(-2), ['persist', 'start']);
  assert.deepEqual((await f.deps.readIntent())?.op.releaseSource, { type: 'dev', sha256 });
  assert.equal((await f.flow.poll())?.status, 'committed');
});

test('dismissed, superseded, foreign, cancelled and closed projections cannot launch', async () => {
  const f = activationFixture(async () => false);
  const first = await f.prepare();
  const second = await f.prepare();
  const foreign = await activationFixture().prepare();
  assert.equal(await f.activateRootUpgrade(first.handle), false);
  assert.equal(await f.activateRootUpgrade(foreign.handle), false);
  assert.equal(f.dismissRootUpgrade(first.handle), false);
  assert.equal(await f.activateRootUpgrade(second.handle), false);
  assert.equal(await f.activateRootUpgrade(second.handle), false);
  const third = await f.prepare();
  assert.equal(f.dismissRootUpgrade(third.handle), true);
  assert.equal(await f.activateRootUpgrade(third.handle), false);
  const fourth = await f.prepare();
  f.scope.abort();
  assert.equal(await f.activateRootUpgrade(fourth.handle), false);
  assert.equal(f.order.filter(action => action === 'confirm').length, 1);
  assert.equal(await f.deps.readIntent(), null);
});

test('after confirmation activation rejects revoked scope or changed archive, installation or lifecycle', async () => {
  const cases: [change: (f: ReturnType<typeof activationFixture>) => void, expected: RegExp][] = [
    [f => f.revoke(), /会话/],
    [f => f.setCurrent('0.3.0-rc.4'), /已变更/],
    [f => f.changeCurrentSource(), /已变更/],
    [f => f.changeArchiveDigest(), /已变更/],
    [f => f.changeArchiveBytes(), /摘要/],
    [f => f.setStageDigest('c'.repeat(64)), /staged release changed/],
    [f => f.makeBusy(), /host busy/],
    [f => f.changeHistory(), /已变更/],
  ];
  for (const [change, expected] of cases) {
    const approve = Promise.withResolvers<boolean>();
    const f = activationFixture(() => approve.promise);
    const candidate = await f.prepare();
    const activation = f.activateRootUpgrade(candidate.handle);
    const rejected = assert.rejects(activation, expected);
    assert.equal(f.order.at(-1), 'confirm');
    change(f);
    approve.resolve(true);
    await rejected;
    assert.equal(await f.deps.readIntent(), null);
    assert.equal(f.order.includes('start'), false);
    assert.equal(await f.activateRootUpgrade(candidate.handle), false);
  }
});

test('dismissal can invalidate a click during confirmation, and revocation during intent persistence prevents dispatch', async () => {
  const approve = Promise.withResolvers<boolean>();
  const f = activationFixture(() => approve.promise);
  const candidate = await f.prepare();
  const activation = f.activateRootUpgrade(candidate.handle);
  const rejected = assert.rejects(activation, /会话/);
  assert.equal(f.dismissRootUpgrade(candidate.handle), true);
  approve.resolve(true);
  await rejected;
  assert.equal(await f.deps.readIntent(), null);

  const late = activationFixture();
  const write = late.deps.writeIntent;
  late.deps.writeIntent = async intent => { await write(intent); late.revoke(); };
  const next = await late.prepare();
  await assert.rejects(late.activateRootUpgrade(next.handle), /会话/);
  assert.equal(await late.deps.readIntent(), null);
  assert.deepEqual(late.order.slice(-2), ['persist', 'restore']);
  assert.equal(late.order.includes('start'), false);
  assert.equal(await late.activateRootUpgrade(next.handle), false);
});

test('activation keeps the previous intent if scope ends before dispatch, but keeps the new intent if dispatch is uncertain', async () => {
  const f = activationFixture();
  const prior = { op: { id: 'fixture-previous', kind: 'upgrade', to: previous.current, client: 'desktop',
    releaseDir: `${releases}/${previous.current}`, releaseSource: f.from } } as const satisfies NativeIntent;
  await f.deps.writeIntent(prior);
  const first = await f.prepare();
  f.deps.start = async (_op, dispatch) => { f.scope.abort(); dispatch!(); assert.fail('must not dispatch'); };
  await assert.rejects(f.activateRootUpgrade(first.handle), /会话/);
  assert.deepEqual(await f.deps.readIntent(), prior);

  const lost = activationFixture();
  const next = await lost.prepare();
  lost.deps.start = async (_op, dispatch) => { dispatch!(); throw new Error('fixture unknown delivery'); };
  await assert.rejects(lost.activateRootUpgrade(next.handle), /unknown delivery/);
  assert.equal((await lost.deps.readIntent())?.op.kind, 'upgrade');
  assert.equal(lost.order.includes('restore'), false);
  assert.equal(await lost.activateRootUpgrade(next.handle), false);
});

test('manual upgrade still stages and launches once after its caller explicitly starts it', async () => {
  const f = fixture();
  const prepare = f.deps.prepare;
  f.deps.prepare = async (...args) => {
    assert.equal(args[2], undefined);
    return prepare(...args);
  };
  await new NativeRemote(f.deps).start({ kind: 'upgrade', version });
  assert.deepEqual(f.order, ['prepare', 'persist', 'start']);
  assert.equal(f.intent?.op.kind, 'upgrade');
  assert.deepEqual(f.intent?.op.releaseSource, { type: 'dev', sha256 });
});

test('prepared projection refuses bad selection, account, ownership, digest, compatibility and competing state', async () => {
  const badCases: [string, (f: ReturnType<typeof preparedFixture>) => void, RegExp][] = [
    ['denied scope', f => f.revoke(), /会话/],
    ['non-root login', f => f.setUid('1000'), /预检/],
    ['unit owned by another user', f => f.setOwner('someone'), /预检/],
    ['same version', f => f.setCurrent(version), /更新的开发版/],
    ['channel stamp', f => f.setStageSource('channel'), /摘要/],
    ['digest mismatch', f => f.setStageDigest('c'.repeat(64)), /摘要/],
    ['incompatibility', f => { f.deps.clientVersion = '0.3.0-rc.3'; }, /先更新客户端/],
    ['competing remote operation', f => f.makeBusy(), /fixture host busy/],
    ['invalid archive bytes', f => { f.deps.prepare = async () => { throw new Error('fixture digest mismatch'); }; }, /fixture digest mismatch/],
  ];
  for (const [label, change, error] of badCases) {
    const f = preparedFixture();
    change(f);
    await assert.rejects(() => f.flow.prepareUpgrade(version, f.policy), error, label);
    assert.equal(await f.deps.readIntent(), null, label);
    assert.equal(f.order.some(action => action === 'persist' || action === 'start'), false, label);
  }
  const f = preparedFixture();
  await assert.rejects(() => f.flow.prepareUpgrade('0.3.0-rc.6', f.policy), /开发版/);
  assert.deepEqual(f.order, []);
});

test('preparation refuses changed authorization, current version or operation state after staging', async () => {
  for (const [change, error] of [
    [(f: ReturnType<typeof preparedFixture>) => f.revoke(), /会话/],
    [(f: ReturnType<typeof preparedFixture>) => f.setCurrent('0.3.0-rc.4'), /已变更/],
    [(f: ReturnType<typeof preparedFixture>) => f.makeBusy(), /fixture host busy/],
    [(f: ReturnType<typeof preparedFixture>) => f.setUid('1000'), /已变更/],
    [(f: ReturnType<typeof preparedFixture>) => f.setOwner('someone'), /已变更/],
    [(f: ReturnType<typeof preparedFixture>) => f.changeHistory(), /已变更/],
    [(f: ReturnType<typeof preparedFixture>) => f.changeCurrentSource(), /已变更/],
  ] as const) {
    const f = preparedFixture();
    const prepare = f.deps.prepare;
    f.deps.prepare = async (...args) => { const dir = await prepare(...args); change(f); return dir; };
    await assert.rejects(() => f.flow.prepareUpgrade(version, f.policy), error);
    assert.equal(await f.deps.readIntent(), null);
    assert.equal(f.order.includes('start'), false);
  }
});

test('a pending local operation is observed without writing a recovery intent or resuming', async () => {
  const f = preparedFixture();
  await new NativeRemote({ ...f.deps, prepare: async () => `${releases}/${version}` }).start({ kind: 'install', version });
  const intent = await f.deps.readIntent();
  f.order.length = 0;
  f.deps.poll = async () => ({ status: 'running', events: [], resume: { recovery: { id: intent!.op.id, step: 'verify', attempt: 1, attempts: 1 },
    async run() { assert.fail('prepare cannot resume'); } } });
  await assert.rejects(f.flow.prepareUpgrade(version, f.policy), /尚未结束/);
  assert.deepEqual(await f.deps.readIntent(), intent);
  assert.deepEqual(f.order, []);
});

test('the root preparation adapter refuses unpinned or replaced scope before any host activity', async () => {
  let pinned = false;
  let allowed = true;
  const target = { host: 'fixture.invalid', port: 22, user: 'root' };
  const hostKey = { algorithm: 'ssh-ed25519', fingerprint: 'fixture fingerprint' };
  const f = fixture();
  let check = 0;
  const connection = {
    matchesPinnedRootLogin(gotTarget: unknown, gotKey: unknown) {
      assert.deepEqual(gotTarget, { ...target, host: 'fixture.invalid' });
      assert.deepEqual(gotKey, hostKey);
      check++;
      return pinned;
    },
    execArgv: () => assert.fail('unscoped preparation cannot contact the host'),
  } as unknown as SshConnection;
  const { prepareRootUpgrade } = nativeUIFlow({ target, hostKey, connection, userData: '/fixture-unused',
    desktop: { clientVersion: f.deps.clientVersion, version: f.deps.version,
      confirm: async () => assert.fail('prepare cannot prompt'), confirmRequest: async () => assert.fail('prepare cannot prompt') }, open: f.deps.open });
  target.host = 'different.invalid';
  const scope = new AbortController();
  await assert.rejects(prepareRootUpgrade(version, () => allowed, scope.signal), /会话/);
  pinned = true;
  allowed = false;
  await assert.rejects(prepareRootUpgrade(version, () => allowed, scope.signal), /会话/);
  assert.equal(check, 2);
});

test('host-wide idle guard rejects locks, uncertain or changing history and identical rolled-back targets', async () => {
  const source = { type: 'dev', sha256 } as const;
  const past = JSON.stringify({ v: 1, id: 'fixture', kind: 'upgrade', cmd: ['fixture'], pid: 42, pidStart: '10',
    bootId: '10000000-2000-3000-4000-500000000000', attempt: 1, phase: 'rolling-back', step: 'verify', client: 'desktop', source, to: version });
  const outcome = JSON.stringify({ t: 'fixture', step: 'verify', ev: 'rolled-back', attempt: 1 }) + '\n';
  let marker = { code: 0, stdout: '', stderr: '' };
  let history: string | undefined;
  let events = outcome;
  let changed = false;
  let reads = 0;
  const transport = { async exec(argv: readonly string[], stdin: string | null) {
    assert.equal(stdin, null);
    if (argv[3] === 'hostop-idle-root') { assert.equal(argv[4], hostDir); return marker; }
    assert.equal(argv[3], 'hostop-read');
    assert.equal(argv[5], 'root');
    if (argv[4] === `${hostDir}/ops/fixture.jsonl`) return { code: 0, stdout: events, stderr: '' };
    assert.equal(argv[4], `${hostDir}/host-op.last.json`);
    const text = changed && ++reads > 1 ? undefined : history;
    return { code: text === undefined ? 44 : 0, stdout: text ?? '', stderr: '' };
  } };
  assert.equal(await readIdleRootHistory(transport), '');
  marker = { ...marker, code: 1 };
  await assert.rejects(readIdleRootHistory(transport), /busy or uncertain/);
  marker = { ...marker, code: 0, stderr: 'fixture warning' };
  await assert.rejects(readIdleRootHistory(transport), /busy or uncertain/);
  marker = { ...marker, stderr: '' };
  history = past;
  await assert.rejects(readIdleRootHistory(transport, { version, source }), /rolled back/);
  assert.equal(await readIdleRootHistory(transport, { version, source: { ...source, sha256: 'c'.repeat(64) } }), past);
  changed = true;
  await assert.rejects(readIdleRootHistory(transport), /history changed/);
  changed = false;
  events = '';
  await assert.rejects(readIdleRootHistory(transport), /outcome is uncertain/);
});

test('preflight fails closed for serve conflicts, mismatched tailnet, and unsupported system', async () => {
  const f = fixture();
  const exec = f.deps.exec;
  f.deps.exec = (argv, stdin) => argv[0] === 'getconf' ? Promise.resolve({ code: 0, stdout: 'glibc 2.27', stderr: '' })
    : argv[1] === 'serve' ? Promise.resolve({ code: 0, stdout: JSON.stringify({ TCP: { 443: { HTTPS: true } }, Web: { 'box.test-tail.ts.net:443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:1234' } } } } }), stderr: '' }) : exec(argv, stdin);
  f.deps.localTailnet = async () => 'different.ts.net';
  const flow = new NativeRemote(f.deps);
  const failed = (await flow.preflight()).checks.filter(row => row.status === 'fail').map(row => row.id);
  assert.deepEqual(failed.sort(), ['glibc', 'serve', 'tailscale']);
  await assert.rejects(flow.start({ kind: 'install', version }));
  assert.deepEqual(f.order, []);
});

test('ordinary SSH accounts and root-writable-boundary failures cannot reach package preparation', async () => {
  const ordinary = fixture();
  const ordinaryExec = ordinary.deps.exec;
  ordinary.deps.exec = (argv, stdin) => argv[0] === 'id' ? Promise.resolve({ code: 0, stdout: '1000', stderr: '' }) : ordinaryExec(argv, stdin);
  await assert.rejects(new NativeRemote(ordinary.deps).start({ kind: 'install', version }), /预检未通过/);
  await assert.rejects(new NativeRemote(ordinary.deps).start({ kind: 'rollback', previous }), /需要 root/);
  assert.deepEqual(ordinary.order, []);

  const untrusted = fixture();
  const untrustedExec = untrusted.deps.exec;
  untrusted.deps.exec = (argv, stdin) => argv[3] === 'check-dev-artifact' ? Promise.resolve({ code: 1, stdout: '', stderr: '' }) : untrustedExec(argv, stdin);
  await assert.rejects(new NativeRemote(untrusted.deps).start({ kind: 'install', version }), /必须由 root 掌控/);
  assert.deepEqual(untrusted.order, []);
});

test('HTTPS rejects invalid certificate domains, TLS and incompatibility before reading the key; ping diagnoses outages', async () => {
  const f = fixture();
  const flow = new NativeRemote(f.deps);
  f.deps.version = async () => ({ version, minClient: '0.3.0-rc.6' });
  await assert.rejects(flow.connect('fixture'), /先更新客户端/);
  f.deps.version = async () => ({ version: '0.3.0-rc.3', minClient: '0.3.0-rc.3' });
  await assert.rejects(flow.connect('fixture'), /先升级主机/);
  f.deps.version = async () => { throw Object.assign(new Error(), { kind: 'tls' }); };
  await assert.rejects(flow.connect('fixture'), /证书/);
  f.deps.version = async () => { throw Object.assign(new Error(), { kind: 'unreachable' }); };
  await assert.rejects(flow.connect('fixture'), /服务/);
  f.deps.ping = async () => false;
  await assert.rejects(flow.connect('fixture'), /网络/);
  assert.equal(f.calls.some(argv => argv.at(-1)?.endsWith('/host-key')), false);
  const exec = f.deps.exec;
  f.deps.exec = (argv, stdin) => argv[0] === 'tailscale' ? Promise.resolve({ code: 0, stdout: status.replaceAll('box.test-tail.ts.net', 'other.example.org'), stderr: '' }) : exec(argv, stdin);
  await assert.rejects(flow.connect('fixture'), /Tailscale/);
});

test('a container-era version response without minClient directs the user to manual migration and never signs in', async () => {
  const f = fixture();
  f.deps.version = async () => ({ version: '0.3.0-rc.4.dev.5' });
  await assert.rejects(new NativeRemote(f.deps).connect('fixture'), /旧容器主机.*切换.*原生/);
  assert.equal(f.calls.some(argv => argv.at(-1)?.endsWith('/host-key')), false);
  assert.deepEqual(f.order, []);
});

test('the desktop adapter preserves transport recovery decisions and does not retry a mismatch', async () => {
  const recovery = { id: 'fixture', attempt: 1, step: 'migrate', attempts: 2 };
  const state: HostOpState = { v: 1, id: recovery.id, kind: 'upgrade', cmd: ['fixture'], pid: 42, pidStart: '10',
    bootId: '10000000-2000-3000-4000-500000000000', attempt: recovery.attempt, phase: 'running', step: recovery.step, client: 'desktop' };
  const decision: HostOpResume = { status: 'resume', state, events: [], recovery, argv: ['fixture', '--resume'] };
  const calls: HostOpResume[] = [];
  const resume = async (input: HostOpResume) => { calls.push(input); };
  const progress = nativeProgress(decision, resume);
  const mismatch = nativeProgress({ status: 'command-mismatch', state, events: [] }, resume);
  assert.match(mismatch.reason ?? '', /没有重跑/);
  assert.equal(mismatch.resume, undefined);
  assert.equal(progress.status, 'running');
  assert.equal(progress.resume?.recovery, recovery);
  assert.deepEqual(calls, []);
  await progress.resume?.run();
  assert.deepEqual(calls, [decision]);
  const event = { t: '2026-12-11T09:31:00Z', attempt: 1, step: 'migrate', ev: 'rolled-back' as const };
  assert.equal(nativeProgress({ status: 'terminal', event, events: [event] }, resume).status, 'rolled-back');
});

test('a compatible native station opens over its canonical HTTPS origin, retaining the key only in main-facing deps', async () => {
  const f = fixture();
  assert.deepEqual(await new NativeRemote(f.deps).connect('fixture'), { origin, version });
  assert.deepEqual(f.order, ['open']);
});

test('ordinary save uses the installed version and its own host directory, never the root key', async () => {
  const f = fixture();
  const install = { hostDir: '/home/fixture/.local/state/polyforge/station/host', version };
  const exec = f.deps.exec;
  f.deps.exec = async (argv, stdin) => argv.at(-1) === `${install.hostDir}/host-key` ?
    { code: 0, stderr: '', stdout: 'a-fixture-value\n' } : exec(argv, stdin);
  const flow = new NativeRemote(f.deps);
  await assert.rejects(flow.connect('fixture', { ...install, version: previous.current }), /版本声明/);
  assert.deepEqual(f.order, []);
  assert.deepEqual(await flow.connect('fixture', install), { origin, version });
  assert.deepEqual(f.order, ['open']);
  assert(!f.calls.some(argv => argv.at(-1) === `${hostDir}/host-key`));
});
