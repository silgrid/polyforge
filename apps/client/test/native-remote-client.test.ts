import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { HostOpResume, HostOpState } from '../src/main/hostop-transport.ts';
import { nativeProgress } from '../src/main/remote-install-native.ts';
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
