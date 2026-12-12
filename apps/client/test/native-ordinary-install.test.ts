import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { channelOf } from '../src/main/channel.ts';
import { buildHostOpArgv, type HostOpRequest } from '../src/main/hostop-transport.ts';
import { ordinaryInstallFlow } from '../src/main/native-ordinary-install.ts';
import { NativeSetupNotDispatched, type OrdinaryApproval } from '../src/main/native-sudo-approval.ts';
import { nativeUIFlow, type NativeDesktop } from '../src/main/remote-install-native.ts';
import { holdDevBuild } from '../src/main/root-setup-staging.ts';
import type { SshConnection } from '../src/main/ssh-session.ts';

const target = { host: 'fixture.invalid', port: 22, user: 'installer' };
const hostKey = { algorithm: 'ssh-ed25519', fingerprint: 'SHA256:fixture-key' };
const account = { uid: '1000', home: '/home/installer' };
const selection = { version: '0.3.0-rc.5', platform: 'linux/amd64', minClient: '0.3.0-rc.4' } as const;
const bytes = Buffer.from([0, 255, 13, 10]);
const sha256 = createHash('sha256').update(bytes).digest('hex');
const url = `https://fixture.invalid/channels/rc/bundle/linux-amd64/${selection.version}/polyforge-host-${selection.version}-linux-amd64.tar`;
const { privateKey, publicKey } = generateKeyPairSync('ed25519');
const channel = { ...channelOf('rc'), origin: 'https://fixture.invalid', keyId: 'fixture', publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString() };
const envelope = (patch = {}) => {
  const payload = Buffer.from(JSON.stringify({ ...selection, sha256, schema: 1, kind: 'native-host', channel: 'rc', published: '2026-12-11T00:00:00Z', ...patch }));
  return Buffer.from(JSON.stringify({ key: channel.keyId, payload: payload.toString('base64'), signature: sign(null, payload, privateKey).toString('base64') }));
};
const packageInput = { selection, envelope: envelope(), channel, sha256, url };
const release = `${account.home}/.local/lib/polyforge/releases/${selection.version}`;
const hostDir = `${account.home}/.local/state/polyforge/station/host`;
const id = 'op_fixture_ordinary';
const op = { id, kind: 'install', remote: true, to: selection.version, releaseDir: release, releaseSource: { type: 'channel', sha256 }, client: 'desktop' } satisfies HostOpRequest;
const state = { v: 1, ...op, cmd: buildHostOpArgv(op), pid: 812, pidStart: '900', bootId: '10000000-2000-3000-4000-500000000000', attempt: 1,
  phase: 'running', step: 'select', source: op.releaseSource };

const dev = { ...selection, version: '0.3.0-rc.5-local.20261212T0213' } as const;
const held = holdDevBuild(dev, bytes);
const devPath = `${account.home}/.polyforge/dev-builds/host/polyforge-host-${dev.version}-linux-amd64.tar`;
const devOp = { ...op, to: dev.version, releaseDir: release.replace(selection.version, dev.version),
  releaseSource: { type: 'dev', sha256 } } as const;
const devState = { ...state, ...devOp, cmd: buildHostOpArgv(devOp), source: devOp.releaseSource };

async function fixture(t: TestContext, development = false) {
  const expectedOp = development ? devOp : op;
  const expectedSelection = development ? dev : selection;
  const userData = await mkdtemp(join(tmpdir(), 'ordinary-native-'));
  t.after(() => rm(userData, { recursive: true, force: true }));
  const order: string[] = [];
  const observations: string[][] = [];
  const f = { remembered: true, files: ['regular', 'regular', 'unreadable'], manager: 'matching', duringObservation: () => {},
    realUid: undefined as string | undefined, live: true, machine: 'Linux x86_64', opens: 0,
    afterPrompt: () => {}, afterPrepare: () => {}, duringVerify: () => {}, receipt: 'exact', refuseOpen: false,
    home: account.home, uid: account.uid, owner: 'not-found', killUser: 'b false', approval: 'completed' as OrdinaryApproval, loseLaunch: false, existing: false,
    uidAfterApproval: undefined as string | undefined, fixtureInput: null as Buffer | null,
    prepareMeta: { ...expectedSelection, commit: 'a'.repeat(40), source: expectedOp.releaseSource },
    archived: '', active: '', events: '' };
  const transport = { async exec(argv: readonly string[], stdin: string | null) {
    assert.equal(stdin, null);
    const result = (stdout = '', code = 0) => ({ code, stdout, stderr: '' });
    switch (argv[3]) {
      case 'ordinary-first-install':
        assert.deepEqual(argv.slice(4), [account.home, account.uid, `${account.home}/.local/lib/polyforge`,
          `${account.home}/.local/state/polyforge/station`, expectedOp.releaseSource.type]);
        return f.existing ? result('', 1) : result();
      case 'hostop-prepare': order.push('prepare');
        assert.deepEqual(argv.slice(4, 10), [expectedOp.releaseDir.slice(0, expectedOp.releaseDir.lastIndexOf('/')),
          expectedSelection.version, expectedSelection.platform, sha256, expectedOp.releaseSource.type, development ? devPath : url]);
        assert.deepEqual(argv.slice(13), [expectedSelection.minClient, account.uid]);
        f.afterPrepare();
        return result(JSON.stringify(f.prepareMeta));
      case 'hostop-release':
        assert.deepEqual(argv.slice(4), [expectedOp.releaseDir, 'linux-user']);
        f.duringVerify();
        return result(JSON.stringify(f.prepareMeta));
      case 'hostop': order.push('launch'); assert.equal(argv[4], account.uid);
        assert.match(argv[2]!, /\/usr\/bin\/id -ru/); assert.deepEqual(argv.slice(5), buildHostOpArgv(expectedOp));
        if (f.loseLaunch) throw new Error('fixture lost reply');
        return result();
      case 'hostop-read': {
        const path = argv.at(-1)!;
        const value = { [`${hostDir}/host-op.json`]: f.active, [`${hostDir}/host-op.last.json`]: f.archived,
          [`${hostDir}/ops/${id}.jsonl`]: f.events }[path];
        assert.notEqual(value, undefined, path);
        return value ? result(value) : result('', 44);
      }
      case 'hostop-pid': return result(`${state.bootId}\nabsent\n`);
    }
    if (argv[0] === '/usr/bin/id') return result(`${argv[1] === '-ru' ? f.realUid ?? f.uid : f.uid}\n`);
    if (argv[0] === '/usr/bin/uname') return result(`${f.machine}\n`);
    if (argv[0] === '/usr/bin/getent') return result(`installer:x:1000:1000::${f.home}:/bin/bash\n`);
    if (argv[0] === '/usr/bin/systemctl') return result(`LoadState=${f.owner}\n${argv[2]?.includes(',User') && f.owner === 'loaded' ? 'User=installer\n' : ''}`,
      f.owner === 'not-found' ? 1 : 0);
    if (argv[0] === '/usr/bin/busctl') return result(f.killUser);
    assert.fail(`unexpected request: ${argv[0]}`);
  } };
  const approval: NonNullable<Parameters<typeof ordinaryInstallFlow>[0]['approval']> = {
    ...(development ? {} : { channel }), live: () => f.live,
    async prompt(request) {
      order.push('approve');
      assert.deepEqual(request.target, target); assert.deepEqual(request.hostKey, hostKey);
      assert.deepEqual(request.setup.login, { ...account, name: target.user });
      assert.equal(request.setup.sha256, sha256);
      const [dir] = await readdir(userData);
      const intent = JSON.parse(await readFile(join(userData, dir!, 'intent.json'), 'utf8'));
      assert.equal(intent.phase, 'approval-pending');
      assert.deepEqual(intent.op, expectedOp);
      f.afterPrompt();
      if (f.approval === 'declined') return null;
      return f.fixtureInput ? { kind: 'password', bytes: f.fixtureInput } : { kind: 'no-password' };
    },
    async open({ setup }, argv, output) {
      assert.equal(argv, f.fixtureInput ? setup.passwordArgv : setup.nonInteractiveArgv);
      f.opens++;
      assert.deepEqual(argv.slice(development ? -8 : -10, -1), development ?
        [dev.version, dev.platform, dev.minClient, sha256, target.user, account.uid, account.home] :
        ['rc', selection.version, selection.platform, selection.minClient, sha256, url, target.user, account.uid, account.home]);
      if (f.refuseOpen) throw new NativeSetupNotDispatched();
      if (f.approval === 'unknown') throw new Error('fixture lost approval reply');
      return { async end(line) {
        if (f.fixtureInput) assert.deepEqual(line, Buffer.from('inert-auth-input-fixture\n'));
        else assert.equal(line, null);
        if (f.uidAfterApproval) f.uid = f.uidAfterApproval;
        output('stdout', Buffer.from(f.receipt === 'wrong' ? 'wrong receipt\n' : setup.receipt));
      }, done: Promise.resolve(f.receipt === 'lost-exit' ? null : 0), close() {} };
    },
  };
  const reconciliation = { remembered: () => f.remembered, async exec(argv: readonly string[], stdin: string | null) {
    assert.equal(stdin, null);
    observations.push([...argv]);
    if (argv[0] === '/usr/bin/python3') {
      assert.deepEqual(argv.slice(1, 4), ['-I', '-S', '-c']);
      assert.deepEqual(argv.slice(5), [account.uid, '/etc/systemd/system/polyforge-aihub.service',
        '/etc/systemd/system/polyforge-station.service', '/etc/sudoers.d/polyforge']);
      f.duringObservation();
      return { code: 0, stdout: JSON.stringify(f.files) + '\n', stderr: '' };
    }
    if (argv[0] === '/usr/bin/env') {
      assert.deepEqual(argv.slice(1, 8), ['-i', 'LC_ALL=C', '/usr/bin/systemctl', '--system', '--no-pager', 'show', '--all']);
      const unit = argv.at(-1);
      assert(unit === 'polyforge-aihub.service' || unit === 'polyforge-station.service');
      if (f.manager === 'unavailable') throw new Error('inert observer diagnostic');
      if (f.manager === 'denied') return { code: 1, stdout: '', stderr: 'inert observer diagnostic' };
      if (f.manager === 'missing') return { code: 1, stdout: `Id=${unit}\nLoadState=not-found\nActiveState=inactive\nFragmentPath=\nUser=\nDropInPaths=\nUnitFileState=\nNeedDaemonReload=no\n`, stderr: '' };
      const user = f.manager === 'foreign' ? 'other' : 'installer';
      const drops = f.manager === 'drop-in' ? '/etc/systemd/system/fixture.conf' : '';
      const stdout = `Id=${unit}\nLoadState=loaded\nActiveState=${f.manager === 'active' ? 'active' : 'inactive'}\nFragmentPath=/etc/systemd/system/${unit}\nUser=${user}\nDropInPaths=${drops}\nUnitFileState=enabled\nNeedDaemonReload=no\n`;
      return { code: 0, stdout: f.manager === 'ambiguous' ? stdout + 'User=installer\n' : stdout, stderr: '' };
    }
    assert(['/usr/bin/id', '/usr/bin/getent'].includes(argv[0]!) ||
      (development && ['hostop-release', 'hostop-read', 'hostop-pid'].includes(argv[3]!)));
    return transport.exec(argv, stdin);
  } };
  const flow = (approve = true, key = hostKey, clientVersion: string = selection.version) => ordinaryInstallFlow({ transport, reconciliation, userData, target, hostKey: key, clientVersion,
    newId: () => id, approval: approve ? approval : undefined });
  return { f, flow, order, userData, transport, observations };
}

const committed = JSON.stringify({ t: '2026-12-11T00:00:00Z', attempt: 1, step: 'install', ev: 'committed' }) + '\n';

test('signed exact bytes, one narrow approval, then ordinary lifecycle and provenance-bound progress across reconnect', async t => {
  const { flow, f, order, userData } = await fixture(t);
  f.fixtureInput = Buffer.from('inert-auth-input-fixture');
  await flow().start(packageInput);
  assert(f.fixtureInput.every(byte => byte === 0));
  assert.deepEqual(order, ['approve', 'prepare', 'launch']);
  const [dir] = await readdir(userData);
  const saved = await readFile(join(userData, dir!, 'intent.json'), 'utf8');
  assert.doesNotMatch(saved, /inert-auth-input-fixture|passwordArgv|\/usr\/bin\/sudo/);
  f.events = committed;
  assert.equal((await flow().poll())?.status, 'waiting');
  f.archived = JSON.stringify({ ...state, source: { type: 'dev', sha256 } });
  assert.equal((await flow().poll())?.status, 'blocked');
  f.archived = JSON.stringify({ ...state, attempt: 2 });
  assert.equal((await flow().poll())?.status, 'waiting');
  f.archived = JSON.stringify(state);
  assert.equal((await flow(false).poll())?.status, 'committed');
  f.prepareMeta = { ...f.prepareMeta, source: { type: 'channel', sha256: '0'.repeat(64) } };
  assert.equal((await flow().poll())?.status, 'blocked');
  assert.equal(await flow(false, { ...hostKey, fingerprint: 'SHA256:different' }).poll(), null);
});

test('missing approval channel, unsigned, wrong selection or digest, wrong UID and existing installation never reach approval', async t => {
  const { flow, f, order } = await fixture(t);
  await assert.rejects(flow(false).start(packageInput), /批准/);
  for (const input of [{ ...packageInput, envelope: Buffer.alloc(0) }, { ...packageInput, envelope: envelope({ minClient: '0.3.0-rc.3' }) },
    { ...packageInput, envelope: envelope({ url }) },
    { ...packageInput, sha256: '0'.repeat(64) }, { ...packageInput, url: url.replace('fixture.invalid', 'other.invalid') }]) {
    await assert.rejects(flow().start(input));
  }
  f.uid = '0';
  await assert.rejects(flow().start(packageInput));
  f.uid = account.uid;
  f.owner = 'loaded';
  await assert.rejects(flow().start(packageInput));
  f.owner = 'not-found';
  f.killUser = 'b true';
  await assert.rejects(flow().start(packageInput), /SSH 退出/);
  f.killUser = 'b false';
  f.existing = true;
  await assert.rejects(flow().start(packageInput));
  assert.deepEqual(order, []);
});

test('lost approval is durable and never reissued; no launch or progress claim', async t => {
  const { flow, f, order } = await fixture(t);
  f.approval = 'unknown';
  await assert.rejects(flow().start(packageInput), /自动重发/);
  assert.equal((await flow().poll())?.status, 'blocked');
  await assert.rejects(flow().start(packageInput), /已有/);
  assert.deepEqual(order, ['approve']);
});

test('ambiguous approval projects only current unit observations and retains the exact original claim', async t => {
  const { f, flow, order, userData, observations } = await fixture(t);
  f.approval = 'unknown';
  await assert.rejects(flow().start(packageInput), /结果不明/);
  const [dir] = await readdir(userData);
  const path = join(userData, dir!, 'intent.json');
  const before = await readFile(path, 'utf8');
  const original = await stat(path);
  assert.equal(JSON.parse(before).phase, 'approval-pending');
  const poll = async (pattern: RegExp) => {
    const progress = await flow(false).poll();
    assert.equal(progress?.status, 'blocked');
    assert.deepEqual(progress.events, []);
    assert.match(progress.reason ?? '', pattern);
    assert.match(progress.reason ?? '', /回执不明.*不会重发/);
    assert.equal(await readFile(path, 'utf8'), before);
    const current = await stat(path);
    assert.equal(current.ino, original.ino);
    assert.equal(current.mtimeMs, original.mtimeMs);
    assert.deepEqual(await readdir(join(userData, dir!)), ['intent.json']);
  };
  await poll(/两项.*观察.*sudoers.*管理员/);
  assert.deepEqual(observations.filter(argv => argv[0] === '/usr/bin/env').map(argv => argv.at(-1)),
    ['polyforge-aihub.service', 'polyforge-station.service']);
  f.manager = 'active';
  f.files = ['regular', 'regular', 'regular'];
  await poll(/运行中.*未核验.*就绪/);
  f.manager = 'matching';
  f.files = ['absent', 'regular', 'unreadable'];
  await poll(/部分存在或不一致/);
  f.files = ['absent', 'absent', 'absent'];
  f.manager = 'missing';
  await poll(/两项.*未见.*不能证明/);
  f.files = ['regular', 'regular', 'regular'];
  f.manager = 'foreign';
  await poll(/冲突.*可读.*未核验/);
  f.manager = 'drop-in';
  await poll(/冲突/);
  f.manager = 'ambiguous';
  await poll(/无法核实/);
  for (const manager of ['unavailable', 'denied']) {
    f.manager = manager;
    await poll(/无法核实/);
    assert.equal((await flow(false).poll())?.reason?.includes('inert observer diagnostic'), false);
  }
  f.manager = 'matching';
  f.files = ['unreadable', 'unreadable', 'inert observer diagnostic'];
  await poll(/无法核实/);
  assert.equal((await flow(false).poll())?.reason?.includes('inert observer diagnostic'), false);
  await assert.rejects(flow().start(packageInput), /已有/);
  assert.deepEqual(order, ['approve']);
});

test('reconciliation never probes protected paths without the original remembered login and exact account', async t => {
  const { f, flow, observations } = await fixture(t);
  f.approval = 'unknown';
  await assert.rejects(flow().start(packageInput), /结果不明/);
  f.remembered = false;
  assert.match((await flow(false).poll())?.reason ?? '', /SSH/);
  assert.deepEqual(observations, []);
  f.remembered = true;
  assert.equal(await flow(false, { ...hostKey, fingerprint: 'SHA256:changed' }).poll(), null);
  assert.deepEqual(observations, []);
  f.home = '/home/changed';
  assert.match((await flow(false).poll())?.reason ?? '', /账户/);
  f.home = account.home;
  f.realUid = '1001';
  assert.match((await flow(false).poll())?.reason ?? '', /账户/);
  assert(observations.every(argv => argv[0] === '/usr/bin/id' || argv[0] === '/usr/bin/getent'));
  f.realUid = account.uid;
  f.duringObservation = () => { f.home = '/home/changed'; };
  const stale = await flow(false).poll();
  assert.match(stale?.reason ?? '', /无法确认原安装账户/);
  assert.doesNotMatch(stale?.reason ?? '', /两项单元观察到/);
  f.home = account.home;
  observations.length = 0;
  f.duringObservation = () => { f.remembered = false; };
  assert.match((await flow(false).poll())?.reason ?? '', /SSH/);
  assert.equal(observations.filter(argv => argv[0] === '/usr/bin/env').length, 0);
});

test('concurrent first-install attempts cannot both reach the approval provider', async t => {
  const { flow, order } = await fixture(t);
  const outcomes = await Promise.allSettled([flow().start(packageInput), flow().start(packageInput)]);
  assert.equal(outcomes.filter(result => result.status === 'fulfilled').length, 1);
  assert.deepEqual(order, ['approve', 'prepare', 'launch']);
});

test('a changed login after approval cannot prepare the ordinary release', async t => {
  const { flow, f, order, observations } = await fixture(t);
  f.uidAfterApproval = '0';
  await assert.rejects(flow().start(packageInput), /SSH 安装账户/);
  assert.match((await flow().poll())?.reason ?? '', /已确认.*尚未/);
  assert.deepEqual(observations, []);
  assert.deepEqual(order, ['approve']);
});

test('explicit refusal never extracts or starts the ordinary operation', async t => {
  const { flow, f, order, observations } = await fixture(t);
  f.approval = 'declined';
  await assert.rejects(flow().start(packageInput), /未批准/);
  assert.match((await flow().poll())?.reason ?? '', /未派发/);
  assert.deepEqual(observations, []);
  assert.deepEqual(order, ['approve']);
});

test('wrong installed metadata blocks launch; a lost launch is observation only', async t => {
  const wrong = await fixture(t);
  wrong.f.prepareMeta.minClient = '0.3.0-rc.3' as typeof selection.minClient;
  await assert.rejects(wrong.flow().start(packageInput));
  assert.deepEqual(wrong.order, ['approve', 'prepare']);

  const lost = await fixture(t);
  lost.f.loseLaunch = true;
  await assert.rejects(lost.flow().start(packageInput), /自动重发/);
  assert.equal((await lost.flow().poll())?.status, 'waiting');
  lost.f.active = JSON.stringify(state);
  assert.equal((await lost.flow().poll())?.status, 'blocked');
  lost.f.events = committed;
  assert.equal((await lost.flow().poll())?.status, 'committed');
  await assert.rejects(lost.flow().start(packageInput), /已有/);
  assert.deepEqual(lost.order, ['approve', 'prepare', 'launch']);
});

test('main-only held build shares the exclusive intent and exact approval; polling checks dev provenance', async t => {
  const { flow, f, order, userData } = await fixture(t, true);
  f.fixtureInput = Buffer.from('inert-auth-input-fixture');
  const starts = await Promise.allSettled([flow().startDev(held), flow().startDev(held)]);
  assert.equal(starts.filter(result => result.status === 'fulfilled').length, 1, JSON.stringify(starts));
  assert.equal(f.opens, 1);
  assert(f.fixtureInput.every(byte => byte === 0));
  assert.deepEqual(order, ['approve', 'prepare', 'launch']);
  const [dir] = await readdir(userData);
  const path = join(userData, dir!, 'intent.json');
  const saved = await readFile(path, 'utf8');
  const intent = JSON.parse(saved);
  assert.equal(intent.phase, 'launched');
  assert.deepEqual(intent.op, devOp);
  assert.deepEqual(intent.dev, { platform: dev.platform, minClient: dev.minClient });
  assert.doesNotMatch(saved, /inert-auth-input-fixture|passwordArgv|\.sha256"/);
  f.events = committed;
  assert.equal((await flow(false).poll())?.status, 'waiting');
  f.archived = JSON.stringify({ ...devState, source: op.releaseSource });
  assert.equal((await flow(false).poll())?.status, 'blocked');
  f.archived = JSON.stringify({ ...devState, attempt: 2 });
  assert.equal((await flow(false).poll())?.status, 'waiting');
  f.archived = JSON.stringify(devState);
  assert.equal((await flow(false).poll())?.status, 'committed');
  for (const invalid of [{ ...intent, signed: intent.dev }, { ...intent, op: { ...devOp, releaseDir: release } },
    { ...intent, op: { ...devOp, releaseSource: op.releaseSource } }, { ...intent, dev: { ...intent.dev, minClient: dev.version } }]) {
    await writeFile(path, JSON.stringify(invalid));
    await assert.rejects(flow(false).poll(), /首装记录无效/);
  }
  await writeFile(path, saved);
  await writeFile(path, JSON.stringify({ ...intent, phase: 'unrecognized' }));
  assert.match((await flow(false).poll())?.reason ?? '', /阶段不明/);
  await writeFile(path, saved);
  f.duringVerify = () => { f.home = '/home/other'; };
  assert.equal((await flow(false).poll())?.status, 'blocked');
  f.duringVerify = () => {};
  f.home = account.home;
  f.remembered = false;
  assert.equal((await flow(false).poll())?.status, 'blocked');
  f.remembered = true;
  f.home = '/home/other';
  assert.equal((await flow(false).poll())?.status, 'blocked');
  f.home = account.home;
  f.prepareMeta.source = op.releaseSource;
  assert.equal((await flow(false).poll())?.status, 'blocked');
  assert.equal(await flow(false, { ...hostKey, fingerprint: 'SHA256:changed' }).poll(), null);
});

test('dev approval refuses copied brands, stale login/policy, wrong platform and incompatible versions', async t => {
  const { flow, f, order, userData } = await fixture(t, true);
  await assert.rejects(flow(false).startDev(held), /批准/);
  await assert.rejects(flow().startDev({ ...held }), /held/);
  await assert.rejects(flow().startDev(holdDevBuild({ ...dev, version: '0.3.0-rc.5.dev.2-local.20261212T0213' }, bytes)), /早于/);
  await assert.rejects(flow(true, hostKey, '0.3.0-rc.4.dev.1').startDev(held), /client version/);
  f.remembered = false;
  await assert.rejects(flow().startDev(held), /批准/);
  f.remembered = true;
  f.live = false;
  await assert.rejects(flow().startDev(held), /批准/);
  f.live = true;
  f.machine = 'Linux aarch64';
  await assert.rejects(flow().startDev(held), /平台/);
  f.machine = 'Linux x86_64';
  f.existing = true;
  await assert.rejects(flow().startDev(held), /首装条件/);
  assert.deepEqual(order, []);
  assert.deepEqual(await readdir(userData), []);
});

test('dev cancellation or ambiguous approval cannot prepare, launch, retry or change source', async t => {
  for (const mode of ['declined', 'not-dispatched', 'unknown', 'wrong-receipt', 'lost-exit', 'closed', 'changed-home'] as const) {
    const { flow, f, order, userData } = await fixture(t, true);
    if (mode === 'declined' || mode === 'unknown') f.approval = mode;
    f.refuseOpen = mode === 'not-dispatched';
    if (mode === 'wrong-receipt' || mode === 'lost-exit') f.receipt = mode === 'wrong-receipt' ? 'wrong' : mode;
    if (mode === 'closed') f.afterPrompt = () => { f.live = false; };
    if (mode === 'changed-home') f.afterPrompt = () => { f.home = '/home/other'; };
    await assert.rejects(flow().startDev(held), /未批准|结果不明/);
    assert.equal(f.opens, ['not-dispatched', 'unknown', 'wrong-receipt', 'lost-exit'].includes(mode) ? 1 : 0);
    const [dir] = await readdir(userData);
    const path = join(userData, dir!, 'intent.json');
    const before = await readFile(path, 'utf8');
    assert.equal(JSON.parse(before).phase, ['declined', 'not-dispatched', 'closed'].includes(mode) ? 'declined' : 'approval-pending');
    assert.deepEqual(JSON.parse(before).op, devOp);
    assert.equal((await flow(false).poll())?.status, 'blocked');
    assert.equal(await readFile(path, 'utf8'), before);
    f.live = true;
    await assert.rejects(flow().startDev(held), /已有/);
    await assert.rejects(flow().start(packageInput));
    assert.deepEqual(order, ['approve']);
  }
});

test('explicit product retry uses the same dev intent after a failed approval and never repeats launch', async t => {
  const { flow, f, order, userData } = await fixture(t, true);
  f.approval = 'unknown';
  await assert.rejects(flow().startDev(held, true), /没有可以重试/);
  await assert.rejects(flow().startDev(held), /重试/);
  const [dir] = await readdir(userData);
  const path = join(userData, dir!, 'intent.json');
  const before = JSON.parse(await readFile(path, 'utf8'));
  assert.deepEqual(order, ['approve']);
  assert.equal((await flow(false).poll())?.retrySetup, true);
  assert.equal(f.opens, 1);
  await assert.rejects(flow().startDev(holdDevBuild(dev, Buffer.from('other')), true), /原.*开发包/);
  f.approval = 'completed';
  f.owner = 'loaded';
  await flow().startDev(held, true);
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')).op, before.op);
  await assert.rejects(flow().startDev(held, true), /已有/);
  assert.deepEqual(order, ['approve', 'approve', 'prepare', 'launch']);
});

test('dev preparation or launch loss cannot be mistaken for a committed operation', async t => {
  const changed = await fixture(t, true);
  changed.f.afterPrepare = () => { changed.f.uid = '0'; };
  await assert.rejects(changed.flow().startDev(held), /SSH 安装账户/);
  assert.deepEqual(changed.order, ['approve', 'prepare']);
  for (const prepareMeta of [{ minClient: '0.3.0-rc.3' as typeof selection.minClient }, { source: op.releaseSource }]) {
    const bad = await fixture(t, true);
    Object.assign(bad.f.prepareMeta, prepareMeta);
    await assert.rejects(bad.flow().startDev(held), /provenance/);
    assert.deepEqual(bad.order, ['approve', 'prepare']);
  }
  const closed = await fixture(t, true);
  closed.f.duringVerify = () => { closed.f.live = false; };
  await assert.rejects(closed.flow().startDev(held), /未确认启动/);
  assert.deepEqual(closed.order, ['approve', 'prepare']);
  const lost = await fixture(t, true);
  lost.f.loseLaunch = true;
  await assert.rejects(lost.flow().startDev(held), /不会自动重发/);
  assert.equal((await lost.flow(false).poll())?.status, 'waiting');
  lost.f.active = JSON.stringify(devState);
  lost.f.events = committed;
  assert.equal((await lost.flow(false).poll())?.status, 'committed');
  await assert.rejects(lost.flow().startDev(held), /已有/);
  assert.deepEqual(lost.order, ['approve', 'prepare', 'launch']);
});

test('desktop composition cannot offer ordinary setup through its existing SSH exec', async t => {
  const { userData, transport } = await fixture(t);
  const desktop: NativeDesktop = { clientVersion: selection.version, async version() { throw new Error('not used'); },
    async confirm() { throw new Error('not used'); }, async confirmRequest() { throw new Error('not used'); } };
  const base = { userData, target, hostKey, desktop, connection: { execArgv: transport.exec, alive: true } as SshConnection,
    async open() { throw new Error('not used'); } };
  const disabled = (await nativeUIFlow(base)).ordinary;
  assert.ok(disabled);
  await assert.rejects(disabled.start(packageInput), /批准/);
  assert.equal(await disabled.poll(), null);
  const options = { channel, live: () => false, allowInput: () => false,
    async prompt(): Promise<never> { throw new Error('not used'); } };
  const composed = nativeUIFlow({ ...base, ordinaryApproval: options });
  assert.equal(await composed.ordinary?.poll(), null);
  await assert.rejects(composed.ordinary?.start(packageInput) ?? Promise.resolve(), /批准/);
  assert.equal(nativeUIFlow({ ...base, target: { ...target, user: 'root' }, ordinaryApproval: options }).ordinary, undefined);
});
