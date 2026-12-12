import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { channelOf } from '../src/main/channel.ts';
import { buildHostOpArgv, type HostOpRequest } from '../src/main/hostop-transport.ts';
import { ordinaryInstallFlow, type NativeSetupApproval } from '../src/main/native-ordinary-install.ts';
import type { OrdinaryApproval } from '../src/main/native-sudo-approval.ts';
import { nativeUIFlow, type NativeDesktop } from '../src/main/remote-install-native.ts';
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

async function fixture(t: TestContext) {
  const userData = await mkdtemp(join(tmpdir(), 'ordinary-native-'));
  t.after(() => rm(userData, { recursive: true, force: true }));
  const order: string[] = [];
  const f = { uid: account.uid, owner: 'not-found', killUser: 'b false', approval: 'completed' as OrdinaryApproval, loseLaunch: false, existing: false,
    uidAfterApproval: undefined as string | undefined, fixtureInput: null as Buffer | null, prepareMeta: { ...selection, commit: 'a'.repeat(40), source: op.releaseSource },
    archived: '', active: '', events: '' };
  const transport = { async exec(argv: readonly string[], stdin: string | null) {
    assert.equal(stdin, null);
    const result = (stdout = '', code = 0) => ({ code, stdout, stderr: '' });
    switch (argv[3]) {
      case 'ordinary-first-install': return f.existing ? result('', 1) : result();
      case 'hostop-prepare': order.push('prepare'); assert.equal(argv[7], sha256); assert.equal(argv[8], 'channel');
        assert.equal(argv[9], url); return result(JSON.stringify(f.prepareMeta));
      case 'hostop-release': return result(JSON.stringify(f.prepareMeta));
      case 'hostop': order.push('launch'); assert.equal(argv[4], account.uid);
        assert.match(argv[2]!, /\/usr\/bin\/id -ru/); assert.deepEqual(argv.slice(5), buildHostOpArgv(op));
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
    if (argv[0] === '/usr/bin/id') return result(`${f.uid}\n`);
    if (argv[0] === '/usr/bin/uname') return result('Linux x86_64\n');
    if (argv[0] === '/usr/bin/getent') return result(`installer:x:1000:1000::${account.home}:/bin/bash\n`);
    if (argv[0] === '/usr/bin/systemctl') return result(`LoadState=${f.owner}\n`, f.owner === 'not-found' ? 1 : 0);
    if (argv[0] === '/usr/bin/busctl') return result(f.killUser);
    assert.fail(`unexpected request: ${argv[0]}`);
  } };
  const approval: NativeSetupApproval = { channel, live: () => true,
    async prompt(request) {
      order.push('approve');
      assert.deepEqual(request.target, target); assert.deepEqual(request.hostKey, hostKey);
      assert.deepEqual(request.setup.login, { ...account, name: target.user });
      assert.equal(request.setup.sha256, sha256);
      if (f.approval === 'declined') return null;
      return f.fixtureInput ? { kind: 'password', bytes: f.fixtureInput } : { kind: 'no-password' };
    },
    async open({ setup }, argv, output) {
      assert.equal(argv, f.fixtureInput ? setup.passwordArgv : setup.nonInteractiveArgv);
      assert.deepEqual(argv.slice(-10, -1), ['rc', selection.version, selection.platform, selection.minClient, sha256, url, target.user, account.uid, account.home]);
      if (f.approval === 'unknown') throw new Error('fixture lost approval reply');
      return { async end(line) {
        if (f.fixtureInput) assert.deepEqual(line, Buffer.from('inert-auth-input-fixture\n'));
        else assert.equal(line, null);
        if (f.uidAfterApproval) f.uid = f.uidAfterApproval;
        output('stdout', Buffer.from(setup.receipt));
      }, done: Promise.resolve(0), close() {} };
    },
  };
  const flow = (approve = true, key = hostKey) => ordinaryInstallFlow({ transport, userData, target, hostKey: key, clientVersion: selection.version,
    newId: () => id, approval: approve ? approval : undefined });
  return { f, flow, order, userData, transport };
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

test('concurrent first-install attempts cannot both reach the approval provider', async t => {
  const { flow, order } = await fixture(t);
  const outcomes = await Promise.allSettled([flow().start(packageInput), flow().start(packageInput)]);
  assert.equal(outcomes.filter(result => result.status === 'fulfilled').length, 1);
  assert.deepEqual(order, ['approve', 'prepare', 'launch']);
});

test('a changed login after approval cannot prepare the ordinary release', async t => {
  const { flow, f, order } = await fixture(t);
  f.uidAfterApproval = '0';
  await assert.rejects(flow().start(packageInput), /SSH 安装账户/);
  assert.equal((await flow().poll())?.status, 'blocked');
  assert.deepEqual(order, ['approve']);
});

test('explicit refusal never extracts or starts the ordinary operation', async t => {
  const { flow, f, order } = await fixture(t);
  f.approval = 'declined';
  await assert.rejects(flow().start(packageInput), /未批准/);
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
  const options = { channel, live: () => false,
    async prompt(): Promise<never> { throw new Error('not used'); }, async open(): Promise<never> { throw new Error('not used'); } };
  const composed = nativeUIFlow({ ...base, ordinaryApproval: options });
  assert.equal(await composed.ordinary?.poll(), null);
  await assert.rejects(composed.ordinary?.start(packageInput) ?? Promise.resolve(), /批准/);
  assert.equal(nativeUIFlow({ ...base, target: { ...target, user: 'root' }, ordinaryApproval: options }).ordinary, undefined);
});
