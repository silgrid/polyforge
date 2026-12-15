import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { HostOpResume } from '../src/main/hostop-transport.ts';
import type { HostOpState } from '@polyforge/host';
import { nativeProgress } from '../src/main/remote-install-native.ts';
import { authUrlOf, NativeRemote, nativeStart, suggestHostname, type NativeDeps, type NativeIntent } from '../src/shared/native-remote.ts';

const hostDir = '/var/lib/polyforge/station/host';
const releases = '/opt/polyforge/releases';
const origin = 'https://box.test-tail.ts.net';
const sha256 = 'b'.repeat(64);
const version = '0.3.0-rc.5-local.20261211T0930';
const archive = `polyforge-host-${version}-linux-amd64.tar`;
const status = JSON.stringify({ BackendState: 'Running', Self: { DNSName: 'box.test-tail.ts.net.' }, CertDomains: ['box.test-tail.ts.net'] });
const previous = { version: '0.3.0-rc.4', current: '0.3.0-rc.5', snapshot: '20261211T093210Z-0.3.0-rc.4-to-0.3.0-rc.5' };
const listening = (...ports: number[]) => ports.map(port => `LISTEN 0      128          *:${port}        *:*`).join('\n');

function fixture() {
  let saved: NativeIntent | null = null;
  // Releases unpacked on the fake host, by version: prepare adds them.
  const staged = new Map<string, { type: 'dev' | 'channel'; sha256: string }>();
  const calls: string[][] = [];
  const order: string[] = [];
  const deps: NativeDeps = {
    async exec(argv) {
      calls.push([...argv]);
      const stdout = ({
        'uname -sm': 'Linux x86_64', 'id -u': '0', 'uname -r': '6.8.0-linux',
        'getconf GNU_LIBC_VERSION': 'glibc 2.28', 'systemctl --version': 'systemd 255',
        'ps -p 1 -o comm=': 'systemd', 'systemctl show --property=LoadState,User -- polyforge-station.service': 'LoadState=not-found\nUser=',
        '/opt/polyforge/current/tailscale/tailscale --socket /var/lib/polyforge/station/tailscale/tailscaled.sock status --json': status,
        'uname -n': 'box01.example.com',
        'ss -H -ltn': '',
        'df -Pk -- /opt /var/lib': 'Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/a 9000000 1 8000000 0% /\n/dev/a 9000000 1 8000000 0% /',
        'getent passwd 0': 'root:x:0:0:root:/root:/bin/bash',
        [`find /root/.polyforge/dev-builds/host -maxdepth 1 -type f -name polyforge-host-*-linux-amd64.tar -printf %f\\n`]: archive,
        [`cat -- /root/.polyforge/dev-builds/host/${archive}.sha256`]: `${sha256}  ${archive}\n`,
        [`cat -- ${hostDir}/previous.json`]: JSON.stringify(previous),
        'readlink -- /opt/polyforge/current': `releases/${previous.current}`,
        [`test -f /var/lib/polyforge/station/aihub/snapshots/${previous.snapshot}/manifest.json`]: '',
        [`cat -- ${releases}/${previous.current}/.release.json`]: JSON.stringify({ version: previous.current, source: { type: 'dev', sha256 } }),
        [`cat -- ${releases}/${previous.version}/.release.json`]: JSON.stringify({ version: previous.version, source: { type: 'channel', sha256 } }),
        [`cat -- ${hostDir}/host-key`]: 'a-fixture-value\n',
      } as Record<string, string>)[argv.join(' ')] ?? stagedMeta(argv);
      return { code: stdout !== undefined || argv[0] === 'sh' ? 0 : 1, stdout: stdout ?? '', stderr: '' };
    },
    async localTailnet() { return 'test-tail.ts.net'; },
    async prepare(dir, artifact) {
      assert.equal(dir, releases);
      order.push('prepare');
      staged.set(artifact.version, { type: artifact.source.type, sha256: artifact.sha256 });
      return `${dir}/${artifact.version}`;
    },
    async catalogue() { return null; },
    async start(op) { assert.deepEqual(op, saved?.op); order.push('start'); },
    async poll(dir, op) { assert.equal(dir, hostDir); assert.deepEqual(op, saved?.op); return { status: 'committed', events: [{ step: 'install', ev: 'committed' }] }; },
    async readIntent() { return saved; },
    async writeIntent(intent) { saved = structuredClone(intent); order.push('persist'); },
    async version(got) { assert.equal(got, origin); return { version, minClient: '0.3.0-rc.4' }; },
    async ping() { return true; },
    async open(got, _name, key) { assert.equal(got, origin); assert.equal(key, 'a-fixture-value'); order.push('open'); },
    newId: () => 'op_20261211T093000Z_ab12',
    clientVersion: '0.3.0-rc.5',
    minHost: '0.3.0-rc.4',
  };
  function stagedMeta(argv: readonly string[]) {
    const v = /^cat -- \/opt\/polyforge\/releases\/([^/]+)\/\.release\.json$/.exec(argv.join(' '))?.[1];
    const source = v && staged.get(v);
    return source ? JSON.stringify({ version: v, minClient: '0.3.0-rc.4', source }) : undefined;
  }
  return { deps, calls, order, staged, get intent() { return saved; } };
}

test('a trusted root install prepares before launch and retains its intent across client objects', async () => {
  const f = fixture();
  const flow = new NativeRemote(f.deps);
  const check = await flow.preflight();
  assert.equal(check.checks.some(row => row.status === 'fail'), false);
  assert.deepEqual(check.versions, [version]);
  await flow.start({ kind: 'install', version, hostname: 'box01' });
  assert.deepEqual(f.order, ['prepare', 'persist', 'start']);
  assert.deepEqual(f.intent?.op, {
    id: 'op_20261211T093000Z_ab12', kind: 'install', releaseDir: `${releases}/${version}`, to: version,
    client: 'desktop', remote: true, port: 30141, aihubPort: 8420, hostname: 'box01', releaseSource: { type: 'dev', sha256 },
  });
  assert.equal((await new NativeRemote(f.deps).poll())?.status, 'committed');
});

test('busy default ports move to the next free pair and travel with the install operation', async () => {
  const f = fixture();
  const exec = f.deps.exec;
  f.deps.exec = (argv, stdin) => argv[0] === 'ss' ? Promise.resolve({ code: 0, stdout: listening(30141, 30142, 8420), stderr: '' }) : exec(argv, stdin);
  const flow = new NativeRemote(f.deps);
  const row = (await flow.preflight()).checks.find(row => row.id === 'ports');
  assert.equal(row?.status, 'pass');
  assert.equal(row?.message, '将使用 30143、30144（AIHub 8421）。');
  await flow.start({ kind: 'install', version, hostname: 'box01' });
  const op = f.intent?.op;
  assert.ok(op?.kind === 'install');
  assert.deepEqual({ port: op.port, aihubPort: op.aihubPort }, { port: 30143, aihubPort: 8421 });
});

test('an installed host keeps the ports its configuration already names, even when others are free', async () => {
  const f = fixture();
  const exec = f.deps.exec;
  f.deps.exec = (argv, stdin) => argv[0] === 'ss' ? Promise.resolve({ code: 0, stdout: listening(30145, 30146, 8420), stderr: '' }) :
    argv.join(' ') === `cat -- ${hostDir}/host.json` ? Promise.resolve({ code: 0, stdout: JSON.stringify({ port: 30145, aihubPort: 8420 }), stderr: '' }) :
    exec(argv, stdin);
  const flow = new NativeRemote(f.deps);
  const row = (await flow.preflight()).checks.find(row => row.id === 'ports');
  assert.equal(row?.message, '将使用 30145、30146（AIHub 8420）。');
  await flow.start({ kind: 'install', version, hostname: 'box01' });
  const op = f.intent?.op;
  assert.ok(op?.kind === 'install');
  assert.deepEqual({ port: op.port, aihubPort: op.aihubPort }, { port: 30145, aihubPort: 8420 });
});

test('a full port range fails the preflight instead of drifting outside it', async () => {
  const f = fixture();
  const exec = f.deps.exec;
  const full = listening(...Array.from({ length: 30199 - 30141 + 1 }, (_, i) => 30141 + i),
    ...Array.from({ length: 8459 - 8420 + 1 }, (_, i) => 8420 + i));
  f.deps.exec = (argv, stdin) => argv[0] === 'ss' ? Promise.resolve({ code: 0, stdout: full, stderr: '' }) : exec(argv, stdin);
  const flow = new NativeRemote(f.deps);
  const row = (await flow.preflight()).checks.find(row => row.id === 'ports');
  assert.equal(row?.status, 'fail');
  assert.equal(row?.message, '30141–30199 内没有相邻的空闲端口对，或 8420–8459 内没有空闲的 AIHub 端口；请释放端口后重试。');
  await assert.rejects(flow.start({ kind: 'install', version, hostname: 'box01' }), /预检未通过/);
  assert.equal(f.intent, null);
});

test('a host without ss cannot confirm a fresh install\'s ports', async () => {
  const f = fixture();
  const exec = f.deps.exec;
  f.deps.exec = (argv, stdin) => argv[0] === 'ss' ? Promise.resolve({ code: 127, stdout: '', stderr: '' }) : exec(argv, stdin);
  const row = (await new NativeRemote(f.deps).preflight()).checks.find(row => row.id === 'ports');
  assert.deepEqual(row, { id: 'ports', status: 'fail', message: '请安装 iproute2。' });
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
  await assert.rejects(new NativeRemote(f.deps).start({ kind: 'install', version, hostname: 'box01' }));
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
  let snapshotVanished = false;
  f.deps.exec = async (argv, stdin) => {
    assert.equal(stdin, null);
    assert(!argv.includes('sudo') && !argv.includes('/usr/bin/sudo') && !argv.includes('systemd-run'));
    if (argv[0] === 'id') return { code: 0, stdout: '1000', stderr: '' };
    if (argv[0] === 'systemctl' && argv[1] === 'show') return { code: 0, stdout: 'LoadState=loaded\nUser=fixture', stderr: '' };
    if (argv[0] === 'df') return exec(['df', '-Pk', '--', '/opt', '/var/lib'], stdin);
    if (argv[0] === '/usr/bin/busctl') return { code: 0, stdout: 'b false', stderr: '' };
    if (argv[0] === 'cat' && argv.at(-1) === `${install}/releases/${previous.version}/.release.json`) {
      // Once: the snapshot vanishes after the rollback read it, so the last check before launch refuses it.
      if (!snapshotVanished) {
        snapshotVanished = true;
        snapshot = false;
      }
      return { code: 0, stdout: JSON.stringify({ version: previous.version, minClient: '0.3.0-rc.4', source: { type: 'dev', sha256 } }), stderr: '' };
    }
    if (argv[0] === 'test' && !snapshot) return { code: 1, stdout: '', stderr: '' };
    return exec(argv.map(arg => arg.replace(install, '/opt/polyforge').replace(state, '/var/lib/polyforge/station').replace('/home/fixture/', '/root/')), stdin);
  };
  f.deps.prepare = async (dir, artifact) => {
    assert.equal(dir, `${install}/releases`);
    assert.deepEqual(artifact, { version, sha256, source: { type: 'dev', path: `${account.home}/.polyforge/dev-builds/host/${archive}` } });
    f.order.push('prepare');
    f.staged.set(artifact.version, { type: artifact.source.type, sha256: artifact.sha256 });
    return `${dir}/${version}`;
  };
  const flow = new NativeRemote(f.deps, account);
  assert.deepEqual((await flow.preflight()).versions, [version]);
  await assert.rejects(flow.start({ kind: 'install', version, hostname: 'box01' }));
  await assert.rejects(flow.start({ kind: 'upgrade', version: previous.version }), /更新的版本/);
  assert.deepEqual(f.order, []);
  await flow.start({ kind: 'upgrade', version });
  assert.equal(f.intent?.op.releaseDir, `${install}/releases/${version}`);
  f.deps.poll = async dir => { assert.equal(dir, `${state}/host`); return { status: 'committed', events: [] }; };
  snapshot = false;
  await assert.rejects(flow.start({ kind: 'rollback', previous }), /快照/);
  snapshot = true;
  // The rollback above is the one whose snapshot vanishes mid-flight (the cat hook above): its last check refuses it.
  await assert.rejects(flow.start({ kind: 'rollback', previous }), /快照/);
  snapshot = true;
  await flow.start({ kind: 'rollback', previous });
  assert.equal(f.intent?.op.releaseDir, `${install}/releases/${previous.current}`);
  assert.deepEqual(f.order, ['prepare', 'persist', 'start', 'persist', 'start']);
});

test('an ordinary first install takes the package, then runs root setup with sudo, then starts the operation', async () => {
  const f = fixture();
  const account = { user: 'fixture', uid: '1000', home: '/home/fixture' };
  const install = `${account.home}/.local/lib/polyforge`;
  const exec = f.deps.exec;
  f.deps.exec = async (argv, stdin) => {
    if (argv[0] === 'id') return { code: 0, stdout: '1000', stderr: '' };
    if (argv[0] === 'df') return exec(['df', '-Pk', '--', '/opt', '/var/lib'], stdin);
    if (argv[0] === '/usr/bin/busctl') return { code: 0, stdout: 'b false', stderr: '' };
    return exec(argv.map(arg => arg.replace(install, '/opt/polyforge').replace('/home/fixture/', '/root/')), stdin);
  };
  f.deps.prepare = async (dir, artifact) => { assert.equal(dir, `${install}/releases`); f.order.push('prepare'); f.staged.set(artifact.version, { type: artifact.source.type, sha256: artifact.sha256 });  return `${dir}/${artifact.version}`; };
  const setups: string[][] = [];
  f.deps.setup = async (path, digest) => { setups.push([path, digest]); f.order.push('setup'); };
  const flow = new NativeRemote(f.deps, account);
  assert.equal((await flow.preflight()).checks.some(row => row.status === 'fail'), false);
  await flow.start({ kind: 'install', version, hostname: 'box01' });
  assert.deepEqual(f.order, ['prepare', 'setup', 'persist', 'start']);
  assert.deepEqual(setups, [[`${account.home}/.polyforge/dev-builds/host/${archive}`, sha256]]);
  assert.equal(f.intent?.op.releaseDir, `${install}/releases/${version}`);
});

test('an ordinary reinstall after a data-keeping uninstall proceeds with the kept <state>', async () => {
  const f = fixture();
  const account = { user: 'fixture', uid: '1000', home: '/home/fixture' };
  const install = `${account.home}/.local/lib/polyforge`;
  const exec = f.deps.exec;
  f.deps.exec = async (argv, stdin) => {
    if (argv[0] === 'id') return { code: 0, stdout: '1000', stderr: '' };
    if (argv[0] === 'readlink') return { code: 1, stdout: '', stderr: '' };
    if (argv[0] === 'df') return exec(['df', '-Pk', '--', '/opt', '/var/lib'], stdin);
    if (argv[0] === '/usr/bin/busctl') return { code: 0, stdout: 'b false', stderr: '' };
    return exec(argv.map(arg => arg.replace(install, '/opt/polyforge').replace(`${account.home}/.local/state/polyforge/station`, '/var/lib/polyforge/station')
      .replace('/home/fixture/', '/root/')), stdin);
  };
  f.deps.prepare = async (dir, artifact) => { f.order.push('prepare'); f.staged.set(artifact.version, { type: artifact.source.type, sha256: artifact.sha256 }); return `${dir}/${artifact.version}`; };
  f.deps.setup = async () => { f.order.push('setup'); };
  await f.deps.writeIntent({ op: { id: 'op_u', kind: 'uninstall', from: previous.current, client: 'desktop',
    releaseDir: `${install}/releases/${previous.current}`, releaseSource: { type: 'dev', sha256 } } });
  f.deps.poll = async () => ({ status: 'committed', events: [] });
  f.order.length = 0;
  const flow = new NativeRemote(f.deps, account);
  assert.equal((await flow.preflight()).checks.some(row => row.status === 'fail'), false);
  await flow.start({ kind: 'install', version, hostname: 'box01' });
  assert.deepEqual(f.order, ['prepare', 'setup', 'persist', 'start']);
  assert.equal(f.intent?.op.kind, 'install');
});

test('a failed sudo leaves no operation, and a repeated install reuses the staged package', async () => {
  const f = fixture();
  const account = { user: 'fixture', uid: '1000', home: '/home/fixture' };
  const exec = f.deps.exec;
  f.deps.exec = async (argv, stdin) => argv[0] === 'id' ? { code: 0, stdout: '1000', stderr: '' } : argv[0] === '/usr/bin/busctl' ?
    { code: 0, stdout: 'b false', stderr: '' } : exec(argv.map(arg => arg.replace('/home/fixture/.local/lib/polyforge', '/opt/polyforge')
      .replace('/home/fixture/', '/root/').replace(/^\/home\/fixture$/, '/opt')), stdin);
  f.deps.prepare = async (dir, artifact) => { f.order.push('prepare'); f.staged.set(artifact.version, { type: artifact.source.type, sha256: artifact.sha256 });  return `${dir}/${artifact.version}`; };
  let denied = true;
  f.deps.setup = async () => { f.order.push('setup'); if (denied) throw new Error('sudo 密码错误，请重新输入。'); };
  const flow = new NativeRemote(f.deps, account);
  await assert.rejects(flow.start({ kind: 'install', version, hostname: 'box01' }), /密码错误/);
  assert.equal(f.intent, null);
  denied = false;
  await flow.start({ kind: 'install', version, hostname: 'box01' });
  assert.deepEqual(f.order, ['prepare', 'setup', 'prepare', 'setup', 'persist', 'start']);
});

test('both accounts resume a dead operation automatically; an uninstall waiting for sudo continues only on request', async () => {
  for (const account of [undefined, { user: 'fixture', uid: '1000', home: '/home/fixture' }]) {
    const f = fixture();
    const recovery = { id: 'op_20261211T093000Z_ab12', attempt: 1, step: 'migrate', attempts: 1 };
    const op = { id: recovery.id, kind: 'upgrade', to: version, client: 'desktop', releaseDir: `${releases}/${version}`,
      releaseSource: { type: 'dev', sha256 } } as const;
    await f.deps.writeIntent({ op });
    f.deps.poll = async () => ({ status: 'running', events: [], resume: { recovery, async run() { f.order.push('resume'); } } });
    await new NativeRemote(f.deps, account).poll();
    assert.deepEqual(f.order.slice(-2), ['persist', 'resume']);
    assert.deepEqual(f.intent?.recovery, recovery);
  }
  const f = fixture();
  const account = { user: 'fixture', uid: '1000', home: '/home/fixture' };
  await f.deps.writeIntent({ op: { id: 'op_u', kind: 'uninstall', from: version, client: 'desktop', releaseDir: `${releases}/${version}`,
    releaseSource: { type: 'dev', sha256 } } });
  f.deps.poll = async () => ({ status: 'waiting', events: [], needsSudo: true, async afterSudo() { f.order.push('resume'); } });
  f.deps.removeSystem = async () => { f.order.push('sudo'); };
  f.order.length = 0;
  assert.equal((await new NativeRemote(f.deps, account).poll())?.needsSudo, true);
  assert.deepEqual(f.order, []);
  assert.equal(await new NativeRemote(f.deps, account).continueUninstall(), true);
  assert.deepEqual(f.order, ['sudo', 'resume']);
});

test('preflight no longer asks for a system Tailscale; an unsupported system still fails closed', async () => {
  const f = fixture();
  const exec = f.deps.exec;
  f.deps.exec = (argv, stdin) => argv[0] === 'getconf' ? Promise.resolve({ code: 0, stdout: 'glibc 2.27', stderr: '' }) : exec(argv, stdin);
  f.deps.localTailnet = async () => 'different.ts.net';
  const flow = new NativeRemote(f.deps);
  const check = await flow.preflight();
  // The host node logs in during the install itself; nothing probes a system Tailscale or its Serve mapping any more.
  assert.deepEqual(check.checks.map(row => row.id), ['linux', 'root', 'systemd', 'glibc', 'tools', 'git', 'owner', 'ports', 'disk', 'channel']);
  assert.deepEqual(check.checks.filter(row => row.status === 'fail').map(row => row.id), ['glibc']);
  assert.equal(check.hostname, 'box01.example.com');
  assert.equal(f.calls.some(argv => argv[0] === 'tailscale'), false);
  await assert.rejects(flow.start({ kind: 'install', version, hostname: 'box01' }));
  assert.deepEqual(f.order, []);
});

test('ordinary SSH accounts cannot reach root package preparation', async () => {
  const ordinary = fixture();
  const ordinaryExec = ordinary.deps.exec;
  ordinary.deps.exec = (argv, stdin) => argv[0] === 'id' ? Promise.resolve({ code: 0, stdout: '1000', stderr: '' }) : ordinaryExec(argv, stdin);
  await assert.rejects(new NativeRemote(ordinary.deps).start({ kind: 'install', version, hostname: 'box01' }), /预检未通过/);
  await assert.rejects(new NativeRemote(ordinary.deps).start({ kind: 'rollback', previous }), /需要 root/);
  assert.deepEqual(ordinary.order, []);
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
  f.deps.exec = (argv, stdin) => argv[0] === '/opt/polyforge/current/tailscale/tailscale' ?
    Promise.resolve({ code: 0, stdout: status.replaceAll('box.test-tail.ts.net', 'other.example.org'), stderr: '' }) : exec(argv, stdin);
  await assert.rejects(flow.connect('fixture'), /Tailscale/);
});

test('a version answer without a client minimum is refused as unconfirmable and never signs in', async () => {
  const f = fixture();
  f.deps.version = async () => ({ version: '0.3.0-rc.4.dev.5' });
  await assert.rejects(new NativeRemote(f.deps).connect('fixture'), /无法确认原生主机的版本声明/);
  assert.equal(f.calls.some(argv => argv.at(-1)?.endsWith('/host-key')), false);
  assert.deepEqual(f.order, []);
});

test('the desktop adapter preserves transport recovery decisions', async () => {
  const recovery = { id: 'fixture', attempt: 1, step: 'migrate', attempts: 2 };
  const state: HostOpState = { v: 1, id: recovery.id, kind: 'upgrade', cmd: ['fixture'], pid: 42, pidStart: '10',
    bootId: '10000000-2000-3000-4000-500000000000', attempt: recovery.attempt, phase: 'running', step: recovery.step, client: 'desktop',
    touched: false, created: [], startedAt: '2026-12-11T09:30:00Z' };
  const decision: HostOpResume = { status: 'resume', state, events: [], recovery, argv: ['fixture', '--resume'] };
  const calls: Pick<HostOpResume, 'state'>[] = [];
  const resume = async (input: Pick<HostOpResume, 'state'>) => { calls.push(input); };
  const progress = nativeProgress(decision, resume);
  const waiting = nativeProgress({ status: 'needs-sudo', state, events: [] }, resume);
  assert.equal(waiting.needsSudo, true);
  assert.equal(waiting.resume, undefined);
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

test('ordinary save reads its own host directory, never the root key', async () => {
  const f = fixture();
  const hostKeyPath = '/home/fixture/.local/state/polyforge/station/host/host-key';
  const exec = f.deps.exec;
  f.deps.exec = async (argv, stdin) => argv.at(-1) === hostKeyPath ? { code: 0, stderr: '', stdout: 'a-fixture-value\n' } :
    argv[0] === '/home/fixture/.local/lib/polyforge/current/tailscale/tailscale' ? { code: 0, stderr: '', stdout: status } : exec(argv, stdin);
  assert.deepEqual(await new NativeRemote(f.deps, { user: 'fixture', uid: '1000', home: '/home/fixture' }).connect('fixture'), { origin, version });
  assert.deepEqual(f.order, ['open']);
  assert(!f.calls.some(argv => argv.at(-1) === `${hostDir}/host-key`));
});

const channelVersion = '0.3.0-rc.6';
const channelSha = 'c'.repeat(64);
const channelUrl = `https://dl.example.invalid/channels/rc/bundle/linux-amd64/${channelVersion}/polyforge-host-${channelVersion}-linux-amd64.tar`;
const candidate = { version: channelVersion, sha256: channelSha, url: channelUrl, channel: 'rc' as const };

test('a channel version is a valid start; root installs it from the signed catalogue', async () => {
  assert.deepEqual(nativeStart({ kind: 'install', version: channelVersion, hostname: 'box01' }), { kind: 'install', version: channelVersion, hostname: 'box01' });
  assert.equal(nativeStart({ kind: 'upgrade', version: 'v1' }), undefined);
  for (const start of [
    { kind: 'install', version: channelVersion }, { kind: 'install', version: channelVersion, hostname: 'Box01' },
    { kind: 'install', version: channelVersion, hostname: 'box-01-' }, { kind: 'install', version: channelVersion, hostname: '1box' },
    { kind: 'install', version: channelVersion, hostname: 'box01', authKey: '' },
    { kind: 'install', version: channelVersion, hostname: 'box01', authKey: 'tskey x' },
  ]) assert.equal(nativeStart(start), undefined);
  assert.deepEqual(nativeStart({ kind: 'install', version: channelVersion, hostname: 'box01', authKey: 'tskey-abc-xyz' }),
    { kind: 'install', version: channelVersion, hostname: 'box01', authKey: 'tskey-abc-xyz' });
  const f = fixture();
  f.deps.catalogue = async () => candidate;
  const flow = new NativeRemote(f.deps);
  assert.deepEqual((await flow.preflight()).versions, [channelVersion, version]);
  await flow.start({ kind: 'install', version: channelVersion, hostname: 'box01' });
  assert.deepEqual(f.staged.get(channelVersion), { type: 'channel', sha256: channelSha });
  assert.deepEqual(f.intent?.op.releaseSource, { type: 'channel', sha256: channelSha });
  assert.equal(f.intent?.op.releaseDir, `${releases}/${channelVersion}`);
});

test('an unreadable channel only warns in preflight; a version no source offers is refused', async () => {
  const f = fixture();
  f.deps.catalogue = async () => { throw new Error('offline'); };
  const flow = new NativeRemote(f.deps);
  const check = await flow.preflight();
  assert.equal(check.checks.find(row => row.id === 'channel')?.status, 'warn');
  assert.deepEqual(check.versions, [version]);
  await assert.rejects(flow.start({ kind: 'install', version: channelVersion, hostname: 'box01' }), /找不到/);
});

test('an ordinary channel install downloads as the account, then root setup copies the archive from .dl', async () => {
  const f = fixture();
  const account = { user: 'fixture', uid: '1000', home: '/home/fixture' };
  const install = `${account.home}/.local/lib/polyforge`;
  const exec = f.deps.exec;
  f.deps.exec = async (argv, stdin) => {
    if (argv[0] === 'id') return { code: 0, stdout: '1000', stderr: '' };
    if (argv[0] === 'df') return exec(['df', '-Pk', '--', '/opt', '/var/lib'], stdin);
    if (argv[0] === '/usr/bin/busctl') return { code: 0, stdout: 'b false', stderr: '' };
    return exec(argv.map(arg => arg.replace(install, '/opt/polyforge').replace('/home/fixture/', '/root/')), stdin);
  };
  const prepare = f.deps.prepare;
  f.deps.prepare = (dir, artifact) => prepare(dir.replace(install, '/opt/polyforge'), artifact).then(() => `${dir}/${artifact.version}`);
  f.deps.catalogue = async () => candidate;
  const setups: string[][] = [];
  f.deps.setup = async (path, digest) => { setups.push([path, digest]); f.order.push('setup'); };
  await new NativeRemote(f.deps, account).start({ kind: 'install', version: channelVersion, hostname: 'box01' });
  assert.deepEqual(f.order, ['prepare', 'setup', 'persist', 'start']);
  assert.deepEqual(setups, [[`${install}/releases/.dl/${channelVersion}.tar`, channelSha]]);
});

function updateFixture() {
  const f = fixture();
  const exec = f.deps.exec;
  const host = { prepared: undefined as string | undefined, last: undefined as string | undefined, events: undefined as string | undefined, writes: [] as string[][] };
  f.deps.exec = async (argv, stdin) => {
    const line = argv.join(' ');
    if (argv[3] === 'native-prepared') { host.writes.push(argv.slice(4)); host.prepared = argv[5]; return { code: 0, stdout: '', stderr: '' }; }
    const file = line === `cat -- ${hostDir}/prepared.json` ? host.prepared : line === `cat -- ${hostDir}/host-op.last.json` ? host.last :
      line.startsWith(`cat -- ${hostDir}/ops/`) ? host.events : null;
    if (file !== null) return file === undefined ? { code: 1, stdout: '', stderr: '' } : { code: 0, stdout: file, stderr: '' };
    return exec(argv, stdin);
  };
  return { ...f, host };
}

test('background preparation unpacks the newest newer version and records it in prepared.json for the card', async () => {
  const f = updateFixture();
  f.deps.catalogue = async () => candidate;
  const flow = new NativeRemote(f.deps);
  assert.deepEqual(await flow.prepareUpdate(), { version: channelVersion, source: { type: 'channel', channel: 'rc' } });
  assert.deepEqual(f.order, ['prepare']);
  assert.deepEqual(f.host.writes, [[hostDir, JSON.stringify({ v: 1, version: channelVersion, source: { type: 'channel', channel: 'rc', sha256: channelSha },
    release: `${releases}/${channelVersion}` }), '/opt/polyforge', channelVersion]]);
  assert.equal(await f.deps.readIntent(), null);
  assert.deepEqual(await flow.prepared(), { version: channelVersion, source: { type: 'channel', channel: 'rc' } });
  f.deps.catalogue = async () => null;
  assert.deepEqual(await flow.prepareUpdate(), { version, source: { type: 'dev' } });
  assert.deepEqual(await flow.prepared(), { version, source: { type: 'dev' } });
  f.staged.set(version, { type: 'dev', sha256: 'd'.repeat(64) });
  assert.equal(await flow.prepared(), null);
});

test('preparation takes the newer of the newest developer build and the channel\'s; a tie goes to the channel', async () => {
  const f = updateFixture();
  f.deps.catalogue = async () => ({ ...candidate, version: '0.3.0-rc.5' });
  assert.deepEqual(await new NativeRemote(f.deps).prepareUpdate(), { version, source: { type: 'dev' } });
  f.deps.catalogue = async () => ({ ...candidate, version });
  assert.deepEqual(await new NativeRemote(f.deps).prepareUpdate(), { version, source: { type: 'channel', channel: 'rc' } });
});

test('preparation skips versions not newer than the current one and an upgrade the host last rolled back', async () => {
  const f = updateFixture();
  f.deps.catalogue = async () => ({ ...candidate, version: '0.3.0-rc.4' });
  f.deps.exec = (exec => (argv: readonly string[], stdin: string | null) => argv[0] === 'find' ? Promise.resolve({ code: 0, stdout: '', stderr: '' }) : exec(argv, stdin))(f.deps.exec);
  assert.equal(await new NativeRemote(f.deps).prepareUpdate(), null);
  f.deps.catalogue = async () => candidate;
  f.host.last = JSON.stringify({ id: 'op_last', kind: 'upgrade', to: channelVersion, source: { type: 'channel', sha256: channelSha } });
  f.host.events = `${JSON.stringify({ step: 'verify', ev: 'fail' })}\n${JSON.stringify({ step: 'undo-verify', ev: 'rolled-back' })}`;
  assert.equal(await new NativeRemote(f.deps).prepareUpdate(), null);
  assert.deepEqual(f.order, []);
  f.host.events = JSON.stringify({ step: 'commit', ev: 'committed' });
  assert.equal((await new NativeRemote(f.deps).prepareUpdate())?.version, channelVersion);
});

test('an upgrade to a release already unpacked on the host starts without fetching again', async () => {
  const f = fixture();
  f.staged.set(channelVersion, { type: 'channel', sha256: channelSha });
  await new NativeRemote(f.deps).start({ kind: 'upgrade', version: channelVersion });
  assert.deepEqual(f.order, ['persist', 'start']);
  assert.deepEqual(f.intent?.op.releaseSource, { type: 'channel', sha256: channelSha });
});

test('an install with an auth key writes the 0600 key file before launch and records its path', async () => {
  const f = fixture();
  const exec = f.deps.exec;
  const writes: { argv: string[]; stdin: string | null }[] = [];
  f.deps.exec = (argv, stdin) => {
    if (argv[0] === 'sh' && argv[3] === 'ts-authkey') { writes.push({ argv: [...argv], stdin }); return Promise.resolve({ code: 0, stdout: '', stderr: '' }); }
    return exec(argv, stdin);
  };
  await new NativeRemote(f.deps).start({ kind: 'install', version, hostname: 'box01', authKey: 'tskey-abc-xyz' });
  assert.deepEqual(writes, [{ argv: ['sh', '-c', 'umask 077 && mkdir -p -- "$(dirname "$1")" && cat > "$1" && test -s "$1"', 'ts-authkey',
    '/var/lib/polyforge/station/host/tailscale-auth.key'], stdin: 'tskey-abc-xyz\n' }]);
  assert.equal(f.intent?.op.kind, 'install');
  assert.equal(f.intent?.op.authKeyFile, '/var/lib/polyforge/station/host/tailscale-auth.key');
});

test('a refused auth key write leaves no operation to resume', async () => {
  const f = fixture();
  const exec = f.deps.exec;
  f.deps.exec = (argv, stdin) => argv[0] === 'sh' && argv[3] === 'ts-authkey' ? Promise.resolve({ code: 1, stdout: '', stderr: '' }) : exec(argv, stdin);
  await assert.rejects(new NativeRemote(f.deps).start({ kind: 'install', version, hostname: 'box01', authKey: 'tskey-abc-xyz' }), /auth key/);
  assert.equal(f.intent, null);
});

test('the node name offer takes the server hostname\'s first DNS label, lower-cased and cleaned', () => {
  assert.equal(suggestHostname('Box01.Example.COM'), 'box01');
  assert.equal(suggestHostname('web-01.corp'), 'web-01');
  assert.equal(suggestHostname('Weird_1 Host'), 'weird1host');
  assert.equal(suggestHostname('-abc-'), 'abc');
  assert.equal(suggestHostname(''), '');
});

test('the host node\'s login link is the last auth-url wait event', () => {
  const events = [
    { step: 'tailscale-login', ev: 'start' },
    { step: 'tailscale-login', ev: 'wait', detail: 'auth-url=https://login.tailscale.com/a/first' },
    { step: 'tailscale-login', ev: 'wait', detail: 'auth-url=https://login.tailscale.com/a/second' },
    { step: 'migrate', ev: 'start' },
  ];
  assert.equal(authUrlOf(events), 'https://login.tailscale.com/a/second');
  assert.equal(authUrlOf([{ step: 'tailscale-login', ev: 'wait', detail: 'waiting' }]), undefined);
  assert.equal(authUrlOf([{ step: 'tailscale-login', ev: 'wait', detail: 'auth-url=not-a-link' }]), undefined);
  assert.equal(authUrlOf([{ step: 'migrate', ev: 'wait', detail: 'auth-url=https://login.tailscale.com/a/x' }]), undefined);
});
