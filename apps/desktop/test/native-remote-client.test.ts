import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { HostOpResume } from '../src/main/hostop-transport.ts';
import { WORKSTATION_COPY } from '@polyforge/ui/kit/state';
import type { HostOpState, HostStartResult, HostStatus } from '@polyforge/host';
import { nativeProgress } from '../src/main/remote-install-native.ts';
import { NativeClientError, NativeRemote, accountCheck, nativeStart, nativeVersionCandidates, type NativeCheck, type NativeCheckProgress, type NativeDeps, type NativeIntent, type NativeOp, type NativePrepareProgress } from '../src/shared/native-remote.ts';
import { RemoteInstaller } from '../src/main/remote-install.ts';

const hostDir = '/var/lib/polyforge/station/host';
const releases = '/opt/polyforge/releases';
const origin = 'https://box.test-tail.ts.net';
// The address the remote-install dialog names: a host on its own, the port rides the picked pair.
const installAddress = '192.0.2.10';
const sha256 = 'b'.repeat(64);
const channelVersion = '0.3.0-rc.6';
const channelSha = 'c'.repeat(64);
const channelUrl = `https://dl.example.invalid/channels/rc/bundle/linux-amd64/${channelVersion}/polyforge-host-${channelVersion}-linux-amd64.tar`;
const version = channelVersion;
const hostJson = JSON.stringify({ origin, preview: `${origin}:8443` });
const previous = { version: '0.3.0-rc.4', current: '0.3.0-rc.5', snapshot: '20261211T093210Z-0.3.0-rc.4-to-0.3.0-rc.5' };
const listening = (...ports: number[]) => ports.map(port => `LISTEN 0      128          *:${port}        *:*`).join('\n');

/** The self-signed certificate the SSH flow reads at host/tls/server.crt, as openssl makes it for this suite. */
const hostCert = (() => {
  const dir = mkdtempSync(join(tmpdir(), 'native-remote-client-'));
  try {
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-sha256', '-days', '2', '-nodes',
      '-keyout', join(dir, 'server.key'), '-out', join(dir, 'server.crt'), '-subj', '/CN=box.test-tail.ts.net']);
    return readFileSync(join(dir, 'server.crt'), 'utf8');
  } finally { rmSync(dir, { recursive: true, force: true }); }
})();

/** The candidate shape the preflight lists: the channel's signed one. */
const channel = (v: string, name: 'release' | 'rc' | 'dev' = 'rc') => ({ version: v, source: { type: 'channel' as const, channel: name } });
const candidate = { version: channelVersion, sha256: channelSha, url: channelUrl, channel: 'rc' as const };

function fixture() {
  let saved: NativeIntent | null = null;
  // The certificate the host serves, as `cat -- <state>/host/tls/server.crt` reads it; undefined: no such file.
  let tlsCrt: string | undefined;
  // Releases unpacked on the fake host, by version: prepare adds them.
  const staged = new Map<string, { type: 'channel'; sha256: string }>();
  const calls: string[][] = [];
  const order: string[] = [];
  const deps: NativeDeps = {
    async exec(argv) {
      calls.push([...argv]);
      if (argv[0] === 'sh' && argv[3] === 'native-owner') {
        return argv.at(-1) === `${hostDir}/host.json` ? { code: 0, stdout: '0\n', stderr: '' } : { code: 44, stdout: '', stderr: '' };
      }
      if (argv.at(-1) === `${hostDir}/tls/server.crt`) {
        return tlsCrt === undefined ? { code: 1, stdout: '', stderr: '' } : { code: 0, stdout: tlsCrt, stderr: '' };
      }
      const stdout = ({
        'uname -sm': 'Linux x86_64', 'id -u': '0', 'uname -r': '6.8.0-linux',
        'getconf GNU_LIBC_VERSION': 'glibc 2.28', 'ss -H -ltnp': '',
        [`cat -- ${hostDir}/host.json`]: hostJson,
        'df -Pk -- /opt /var/lib': 'Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/a 9000000 1 8000000 0% /\n/dev/a 9000000 1 8000000 0% /',
        'getent passwd 0': 'root:x:0:0:root:/root:/bin/bash',
        [`cat -- ${hostDir}/previous.json`]: JSON.stringify(previous),
        'readlink -- /opt/polyforge/current': `releases/${previous.current}`,
        [`test -f /var/lib/polyforge/station/aihub/snapshots/${previous.snapshot}/manifest.json`]: '',
        [`cat -- ${releases}/${previous.current}/.release.json`]: JSON.stringify({ version: previous.current, source: { type: 'channel', sha256 } }),
        [`cat -- ${releases}/${previous.version}/.release.json`]: JSON.stringify({ version: previous.version, source: { type: 'channel', sha256 } }),
        [`cat -- ${hostDir}/host-key`]: 'a-fixture-value\n',
      } as Record<string, string>)[argv.join(' ')] ?? stagedMeta(argv);
      return { code: stdout !== undefined || argv[0] === 'sh' ? 0 : 1, stdout: stdout ?? '', stderr: '' };
    },
    async prepare(dir, artifact) {
      assert.equal(dir, releases);
      order.push('prepare');
      staged.set(artifact.version, { type: artifact.source.type, sha256: artifact.sha256 });
      return `${dir}/${artifact.version}`;
    },
    async catalogue() { return { version: channelVersion, sha256: channelSha, url: channelUrl, channel: 'rc' as const }; },
    async start(op) { assert.deepEqual(op, saved?.op); order.push('start'); },
    async poll(dir, op) { assert.equal(dir, hostDir); assert.deepEqual(op, saved?.op); return { status: 'committed', events: [{ step: 'install', ev: 'committed' }] }; },
    async readIntent() { return saved; },
    async writeIntent(intent) { saved = structuredClone(intent); order.push('persist'); },
    async version(got, cert) { assert.equal(got, origin); assert.equal(cert, tlsCrt); return { version, minClient: '0.3.0-rc.4' }; },
    async open(got, _name, key, cert) { assert.equal(got, origin); assert.equal(key, 'a-fixture-value'); assert.equal(cert, tlsCrt); order.push('open'); },
    newId: () => 'op_20261211T093000Z_ab12',
    clientVersion: '0.3.0-rc.5',
    minHost: '0.3.0-rc.4',
  };
  function stagedMeta(argv: readonly string[]) {
    const v = /^cat -- \/opt\/polyforge\/releases\/([^/]+)\/\.release\.json$/.exec(argv.join(' '))?.[1];
    const source = v && staged.get(v);
    return source ? JSON.stringify({ version: v, minClient: '0.3.0-rc.4', source }) : undefined;
  }
  return { deps, calls, order, staged, get intent() { return saved; },
    get tls() { return tlsCrt; }, set tls(value: string | undefined) { tlsCrt = value; } };
}

/** The intent of an operation this client launched itself (not one adopted from a dead owner's record). */
function launched(intent: NativeIntent | null): NativeOp {
  const op = intent?.op;
  if (!op || 'cmd' in op) throw new Error('expected a launched operation');
  return op;
}

test('the full preflight keeps concurrent SSH exec channels within sshd default MaxSessions', async () => {
  const f = fixture();
  const exec = f.deps.exec;
  let active = 0, peak = 0;
  f.deps.exec = async (argv, stdin) => {
    active++;
    peak = Math.max(peak, active);
    try { await new Promise(resolve => setTimeout(resolve, 5)); return await exec(argv, stdin); }
    finally { active--; }
  };
  await new NativeRemote(f.deps).preflight(undefined, { full: true });
  assert.ok(peak <= 10, `gather opened ${peak} exec channels at once`);
});

test('the shared account check keeps root and ordinary verdicts and their hidden rows apart', () => {
  const ordinary = { user: 'fixture', uid: '1000', home: '/home/fixture' };
  const reply = (code: number, stdout: string, stderr = '') => ({ code, stdout, stderr });
  assert.deepEqual(accountCheck(reply(0, '0\n'), undefined), { root: true,
    check: { id: 'root', status: 'pass', message: 'SSH 已以 root 登录。' } });
  assert.deepEqual(accountCheck(reply(1, '1000\n'), undefined).check,
    { id: 'root', status: 'fail', message: '此入口暂只支持 root；不会从普通账户提权。' });
  assert.deepEqual(accountCheck(reply(0, '1000\n'), ordinary), { root: false,
    check: { id: 'account', status: 'pass', message: 'SSH 已以 fixture 登录。' } });
  assert.deepEqual(accountCheck(reply(0, '0\n'), ordinary).check,
    { id: 'account', status: 'fail', message: '无法确认普通账户。' });
  assert.deepEqual(accountCheck(reply(0, '1000\n', 'x'), ordinary).check.status, 'fail');
});

test('a trusted root install prepares before launch and retains its intent across client objects', async () => {
  const f = fixture();
  const flow = new NativeRemote(f.deps);
  const check = await flow.preflight(undefined, { full: true });
  assert.equal(check.checks.some(row => row.status === 'fail'), false);
  assert.equal(check.checks.find(row => row.id === 'linux')?.message, 'Linux amd64 已支持。');
  assert.deepEqual(check.versions, [channel(version)]);
  // The release the host runs rides along: a same-version interruption can resume on it though no candidate lists it.
  assert.equal(check.installed, previous.current);
  assert.equal(check.port, 8443, 'the preflight names the page port it picked, the dialog\'s default');
  await flow.start({ kind: 'install', version, address: installAddress });
  assert.deepEqual(f.order, ['prepare', 'persist', 'start']);
  assert.deepEqual(f.intent?.op, {
    id: 'op_20261211T093000Z_ab12', kind: 'install', releaseDir: `${releases}/${version}`, to: version,
    client: 'desktop', address: '192.0.2.10:8443', port: 8443, aihubPort: 8420, releaseSource: { type: 'channel', sha256: channelSha },
  });
  assert.equal((await new NativeRemote(f.deps).poll())?.status, 'committed');
});

test('busy default ports move to the next free pair and travel with the install operation', async () => {
  const f = fixture();
  const exec = f.deps.exec;
  f.deps.exec = (argv, stdin) => argv[0] === 'ss' ? Promise.resolve({ code: 0, stdout: listening(8443, 8444, 8420), stderr: '' }) : exec(argv, stdin);
  const flow = new NativeRemote(f.deps);
  const row = (await flow.preflight(undefined, { full: true })).checks.find(row => row.id === 'ports');
  assert.equal(row?.status, 'pass');
  assert.equal(row?.message, '将使用 8445、8446（AIHub 8421）。');
  await flow.start({ kind: 'install', version, address: installAddress });
  const op = launched(f.intent);
  assert.ok(op.kind === 'install');
  assert.deepEqual({ address: op.address, port: op.port, aihubPort: op.aihubPort },
    { address: '192.0.2.10:8445', port: 8445, aihubPort: 8421 });
});

test('a port the user names is checked as given: a taken one fails the check naming its holder, a free one is used', async () => {
  const f = fixture();
  const exec = f.deps.exec;
  const held = (port: number, name?: string) =>
    `LISTEN 0      128          *:${port}        *:*` + (name ? `    users:(("${name}",pid=9,fd=6))` : '');
  f.deps.exec = (argv, stdin) => argv[0] === 'ss' ? Promise.resolve({ code: 0, stdout: [held(8420), held(9443, 'nginx')].join('\n'), stderr: '' }) : exec(argv, stdin);
  const flow = new NativeRemote(f.deps);
  const row = (await flow.preflight(9443, { full: true })).checks.find(row => row.id === 'ports');
  assert.equal(row?.status, 'fail');
  assert.equal(row?.message, '指定的端口对不空闲：9443 已被 nginx 占用。不会自动换端口，请释放后重试。');
  await assert.rejects(flow.start({ kind: 'install', version, address: installAddress, port: 9443 }), /预检未通过/);
  const refused = f.intent;
  assert.ok(refused === null, 'a refused port choice starts no operation');
  f.deps.exec = (argv, stdin) => argv[0] === 'ss' ? Promise.resolve({ code: 0, stdout: held(8420), stderr: '' }) : exec(argv, stdin);
  const free = (await flow.preflight(9443, { full: true })).checks.find(row => row.id === 'ports');
  assert.equal(free?.status, 'pass');
  assert.equal(free?.message, '将使用 9443、9444（AIHub 8421）。');
  await flow.start({ kind: 'install', version, address: installAddress, port: 9443 });
  const op = launched(f.intent);
  assert.ok(op.kind === 'install');
  assert.deepEqual({ address: op.address, port: op.port, aihubPort: op.aihubPort },
    { address: '192.0.2.10:9443', port: 9443, aihubPort: 8421 });
});

test('an installed host keeps the ports its configuration already names, even when others are free', async () => {
  const f = fixture();
  const exec = f.deps.exec;
  f.deps.exec = (argv, stdin) => argv[0] === 'ss' ? Promise.resolve({ code: 0, stdout: listening(30145, 30146, 8420), stderr: '' }) :
    argv.join(' ') === `cat -- ${hostDir}/host.json` ? Promise.resolve({ code: 0, stdout: JSON.stringify({ port: 30145, aihubPort: 8420 }), stderr: '' }) :
    exec(argv, stdin);
  const flow = new NativeRemote(f.deps);
  const row = (await flow.preflight(undefined, { full: true })).checks.find(row => row.id === 'ports');
  assert.equal(row?.message, '将使用 30145、30146（AIHub 8420）。');
  await flow.start({ kind: 'install', version, address: installAddress });
  const op = launched(f.intent);
  assert.ok(op.kind === 'install');
  assert.deepEqual({ port: op.port, aihubPort: op.aihubPort }, { port: 30145, aihubPort: 8420 });
});

test('a full port range fails the preflight instead of drifting outside it', async () => {
  const f = fixture();
  const exec = f.deps.exec;
  const full = listening(...Array.from({ length: 8500 - 8443 + 1 }, (_, i) => 8443 + i),
    ...Array.from({ length: 8459 - 8420 + 1 }, (_, i) => 8420 + i));
  f.deps.exec = (argv, stdin) => argv[0] === 'ss' ? Promise.resolve({ code: 0, stdout: full, stderr: '' }) : exec(argv, stdin);
  const flow = new NativeRemote(f.deps);
  const row = (await flow.preflight(undefined, { full: true })).checks.find(row => row.id === 'ports');
  assert.equal(row?.status, 'fail');
  assert.equal(row?.message, '8443–8501 内没有相邻的空闲端口对，或 8420–8459 内没有空闲的 AIHub 端口；请释放端口后重试。');
  await assert.rejects(flow.start({ kind: 'install', version, address: installAddress }), /预检未通过/);
  assert.equal(f.intent, null);
});

test('a host without ss cannot confirm a fresh install\'s ports', async () => {
  const f = fixture();
  const exec = f.deps.exec;
  f.deps.exec = (argv, stdin) => argv[0] === 'ss' ? Promise.resolve({ code: 127, stdout: '', stderr: '' }) : exec(argv, stdin);
  const row = (await new NativeRemote(f.deps).preflight(undefined, { full: true })).checks.find(row => row.id === 'ports');
  assert.deepEqual(row, { id: 'ports', status: 'fail', message: '请安装 iproute2。' });
});

test('preflight lists only the signed channel candidate and never scans a target host directory', async () => {
  const f = fixture();
  const check = await new NativeRemote(f.deps).preflight(undefined, { full: true });
  assert.deepEqual(check.versions, [channel(version)]);
  const lines = f.calls.map(argv => argv.join(' '));
  assert.equal(lines.some(line => line.startsWith('find ')), false);
});

test('a lost launch reply keeps its intent; polling persists the transport recovery decision before resuming', async () => {
  const f = fixture();
  f.deps.start = async () => { throw new Error('lost reply'); };
  await assert.rejects(new NativeRemote(f.deps).start({ kind: 'install', version, address: installAddress }),
    (error: Error & { intentWritten?: true }) => error.intentWritten === true && /lost reply/.test(error.message));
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
    to: previous.version, client: 'desktop', snapshot: previous.snapshot, releaseSource: { type: 'channel', sha256 }, targetSource: { type: 'channel', sha256 } });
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
    if (argv[0] === 'readlink' && argv.at(-1) === '/opt/polyforge/current') return { code: 1, stdout: '', stderr: '' };
    if (argv[0] === 'sh' && argv[3] === 'native-owner') return { code: 44, stdout: '', stderr: '' };
    if (argv[0] === 'df') return exec(['df', '-Pk', '--', '/opt', '/var/lib'], stdin);
    if (argv[0] === 'cat' && argv.at(-1) === `${install}/releases/${previous.version}/.release.json`) {
      // Once: the snapshot vanishes after the rollback read it, so the last check before launch refuses it.
      if (!snapshotVanished) {
        snapshotVanished = true;
        snapshot = false;
      }
      return { code: 0, stdout: JSON.stringify({ version: previous.version, minClient: '0.3.0-rc.4', source: { type: 'channel', sha256 } }), stderr: '' };
    }
    if (argv[0] === 'test' && !snapshot) return { code: 1, stdout: '', stderr: '' };
    return exec(argv.map(arg => arg.replace(install, '/opt/polyforge').replace(state, '/var/lib/polyforge/station').replace('/home/fixture/', '/root/')), stdin);
  };
  f.deps.prepare = async (dir, artifact) => {
    assert.equal(dir, `${install}/releases`);
    assert.deepEqual(artifact, { version, sha256: channelSha, source: { type: 'channel', url: channelUrl } });
    f.order.push('prepare');
    f.staged.set(artifact.version, { type: artifact.source.type, sha256: artifact.sha256 });
    return `${dir}/${version}`;
  };
  const flow = new NativeRemote(f.deps, account);
  assert.deepEqual((await flow.preflight(undefined, { full: true })).versions, [channel(version)]);
  await assert.rejects(flow.start({ kind: 'upgrade', version: previous.version }), /更新的版本/);
  assert.deepEqual(f.order, []);
  await flow.start({ kind: 'upgrade', version });
  assert.equal(f.intent?.op.releaseDir, `${install}/releases/${version}`);
  f.deps.poll = async dir => { assert.equal(dir, `${state}/host`); return { status: 'committed', events: [] }; };
  snapshot = false;
  await assert.rejects(flow.start({ kind: 'rollback', previous }), /快照/);
  snapshot = true;
  // The rollback above is the one whose snapshot vanishes mid-flight (the cat hook above): its last check refuses it.
  const secondEvents: NativePrepareProgress[] = [];
  await assert.rejects(flow.start({ kind: 'rollback', previous }, event => secondEvents.push(event)),
    (error: Error) => error instanceof NativeClientError && /快照/.test(error.message));
  assert.deepEqual(secondEvents.map(event => `${event.step}:${event.state}:${event.code ?? ''}`),
    ['recheck:running:', 'recheck:fail:preflight-failed']);
  snapshot = true;
  await flow.start({ kind: 'rollback', previous });
  assert.equal(f.intent?.op.releaseDir, `${install}/releases/${previous.current}`);
  assert.deepEqual(f.order, ['prepare', 'persist', 'start', 'persist', 'start']);
});

test('an ordinary first install prepares and starts under the account without sudo', async () => {
  const f = fixture();
  const account = { user: 'fixture', uid: '1000', home: '/home/fixture' };
  const install = `${account.home}/.local/lib/polyforge`;
  const exec = f.deps.exec;
  f.deps.exec = async (argv, stdin) => {
    if (argv[0] === 'id') return { code: 0, stdout: '1000', stderr: '' };
    if (argv[0] === 'readlink' && argv.at(-1) === '/opt/polyforge/current') return { code: 1, stdout: '', stderr: '' };
    if (argv[0] === 'sh' && argv[3] === 'native-owner') return { code: 44, stdout: '', stderr: '' };
    if (argv[0] === 'df') return exec(['df', '-Pk', '--', '/opt', '/var/lib'], stdin);
    return exec(argv.map(arg => arg.replace(install, '/opt/polyforge').replace('/home/fixture/', '/root/')), stdin);
  };
  f.deps.prepare = async (dir, artifact) => { assert.equal(dir, `${install}/releases`); f.order.push('prepare'); f.staged.set(artifact.version, { type: artifact.source.type, sha256: artifact.sha256 });  return `${dir}/${artifact.version}`; };
  const flow = new NativeRemote(f.deps, account);
  assert.equal((await flow.preflight(undefined, { full: true })).checks.some(row => row.status === 'fail'), false);
  await flow.start({ kind: 'install', version, address: installAddress });
  assert.deepEqual(f.order, ['prepare', 'persist', 'start']);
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
    if (argv[0] === 'sh' && argv[3] === 'native-owner') return { code: 44, stdout: '', stderr: '' };
    if (argv[0] === 'df') return exec(['df', '-Pk', '--', '/opt', '/var/lib'], stdin);
    return exec(argv.map(arg => arg.replace(install, '/opt/polyforge').replace(`${account.home}/.local/state/polyforge/station`, '/var/lib/polyforge/station')
      .replace('/home/fixture/', '/root/')), stdin);
  };
  f.deps.prepare = async (dir, artifact) => { f.order.push('prepare'); f.staged.set(artifact.version, { type: artifact.source.type, sha256: artifact.sha256 }); return `${dir}/${artifact.version}`; };
  await f.deps.writeIntent({ op: { id: 'op_u', kind: 'uninstall', from: previous.current, client: 'desktop',
    releaseDir: `${install}/releases/${previous.current}`, releaseSource: { type: 'channel', sha256 } } });
  f.deps.poll = async () => ({ status: 'committed', events: [] });
  f.order.length = 0;
  const flow = new NativeRemote(f.deps, account);
  assert.equal((await flow.preflight(undefined, { full: true })).checks.some(row => row.status === 'fail'), false);
  await flow.start({ kind: 'install', version, address: installAddress });
  assert.deepEqual(f.order, ['prepare', 'persist', 'start']);
  assert.equal(f.intent?.op.kind, 'install');
});

test('a repeated install reuses the staged package without sudo', async () => {
  const f = fixture();
  const account = { user: 'fixture', uid: '1000', home: '/home/fixture' };
  const exec = f.deps.exec;
  f.deps.exec = async (argv, stdin) => argv[0] === 'id' ? { code: 0, stdout: '1000', stderr: '' } :
    argv[0] === 'readlink' && argv.at(-1) === '/opt/polyforge/current' ? { code: 1, stdout: '', stderr: '' } :
    argv[0] === 'sh' && argv[3] === 'native-owner' ? { code: 44, stdout: '', stderr: '' } :
    exec(argv.map(arg => arg.replace('/home/fixture/.local/lib/polyforge', '/opt/polyforge')
      .replace('/home/fixture/', '/root/').replace(/^\/home\/fixture$/, '/opt')), stdin);
  f.deps.prepare = async (dir, artifact) => { f.order.push('prepare'); f.staged.set(artifact.version, { type: artifact.source.type, sha256: artifact.sha256 });  return `${dir}/${artifact.version}`; };
  f.deps.poll = async dir => { assert.equal(dir, `${account.home}/.local/state/polyforge/station/host`); return { status: 'committed', events: [] }; };
  const flow = new NativeRemote(f.deps, account);
  await flow.start({ kind: 'install', version, address: installAddress });
  f.order.length = 0;
  await flow.start({ kind: 'install', version, address: installAddress });
  assert.deepEqual(f.order, ['prepare', 'persist', 'start']);
});

test('both accounts resume a dead operation automatically', async () => {
  for (const account of [undefined, { user: 'fixture', uid: '1000', home: '/home/fixture' }]) {
    const f = fixture();
    const recovery = { id: 'op_20261211T093000Z_ab12', attempt: 1, step: 'migrate', attempts: 1 };
    const op = { id: recovery.id, kind: 'upgrade', to: version, client: 'desktop', releaseDir: `${releases}/${version}`,
      releaseSource: { type: 'channel', sha256 } } as const;
    await f.deps.writeIntent({ op });
    f.deps.poll = async () => ({ status: 'running', events: [], resume: { recovery, async run() { f.order.push('resume'); } } });
    await new NativeRemote(f.deps, account).poll();
    assert.deepEqual(f.order.slice(-2), ['persist', 'resume']);
    assert.deepEqual(f.intent?.recovery, recovery);
  }
});

test('legacy systemd units fail preflight, tools no longer need sudo, and host.json ownership decides the owner check', async () => {
  const f = fixture();
  const base = f.deps.exec;
  f.deps.exec = async (argv, stdin) => {
    if (argv[0] === 'test' && argv[1] === '-e' && argv.includes('/etc/systemd/system/polyforge-aihub.service')) return { code: 0, stdout: '', stderr: '' };
    return base(argv, stdin);
  };
  const legacy = await new NativeRemote(f.deps).preflight(undefined, { full: true });
  assert.equal(legacy.checks.find(row => row.id === 'legacy-units')?.status, 'fail');
  assert.equal(legacy.checks.find(row => row.id === 'legacy-units')?.message, '发现旧的 systemd 单元，请先移除后重试。');
  assert.equal(legacy.checks.some(row => row.id === 'systemd' || row.id === 'wsl' || row.id === 'detach'), false);
  const tools = fixture();
  const toolsBase = tools.deps.exec;
  let toolsProbe = '';
  tools.deps.exec = (argv, stdin) => argv[0] === 'sh' && argv[2]?.startsWith('for tool in')
    ? (toolsProbe = argv[2]!, Promise.resolve({ code: 1, stdout: '', stderr: '' })) : toolsBase(argv, stdin);
  const missing = await new NativeRemote(tools.deps).preflight(undefined, { full: true });
  assert.equal(missing.checks.find(row => row.id === 'tools')?.message, '请安装 curl、tar、sha256sum、setsid、nohup、flock 和 openssl。');
  assert.ok(toolsProbe.includes('flock'));
  const owned = fixture();
  const ownedBase = owned.deps.exec;
  owned.deps.exec = (argv, stdin) => argv[0] === 'sh' && argv[3] === 'native-owner' ? Promise.resolve({ code: 0, stdout: '1000\n', stderr: '' }) : ownedBase(argv, stdin);
  const wrong = await new NativeRemote(owned.deps).preflight(undefined, { full: true });
  assert.equal(wrong.checks.find(row => row.id === 'owner')?.status, 'fail');
  assert.match(wrong.checks.find(row => row.id === 'owner')?.message ?? '', /其他账户/);
  const absent = fixture();
  const absentBase = absent.deps.exec;
  absent.deps.exec = (argv, stdin) => argv[0] === 'sh' && argv[3] === 'native-owner' ? Promise.resolve({ code: 44, stdout: '', stderr: '' }) : absentBase(argv, stdin);
  assert.equal((await new NativeRemote(absent.deps).preflight(undefined, { full: true })).checks.find(row => row.id === 'owner')?.status, 'pass');
});

test('host status and start-host run the current hostop over SSH and reject bad answers', async () => {
  const f = fixture();
  const base = f.deps.exec;
  const status = { v: 1, account: 'root', installed: true, current: previous.current, hold: false, hostOp: null,
    supervisor: { running: false }, services: { aihub: { running: false }, station: { running: false } },
    ports: { page: { port: 8443, listening: false }, preview: { port: 8444, listening: false }, aihub: { port: 8420, listening: false } },
    logs: { supervisor: '', station: '', aihub: '' } };
  const answers: Record<string, { code: number; stdout: string }> = {
    status: { code: 0, stdout: JSON.stringify(status) },
    'start-host': { code: 0, stdout: JSON.stringify({ started: true }) },
  };
  let broken = false;
  f.deps.exec = async (argv, stdin) => {
    if (argv[0] === '/opt/polyforge/current/runtime/bin/node' && argv[1] === '/opt/polyforge/current/hostop/hostop.mjs') {
      if (broken) return { code: 0, stdout: '{bad', stderr: '' };
      const answer = answers[argv[2]!]!;
      return { ...answer, stderr: '' };
    }
    return base(argv, stdin);
  };
  const flow = new NativeRemote(f.deps);
  assert.deepEqual(await flow.hostStatus(), status);
  assert.deepEqual(await flow.startHost(), { started: true });
  answers['start-host'] = { code: 0, stdout: JSON.stringify({ started: false, reason: 'hold' }) };
  assert.deepEqual(await flow.startHost(), { started: false, reason: 'hold' });
  broken = true;
  await assert.rejects(flow.hostStatus(), /无法读取主机状态/);
  await assert.rejects(flow.startHost(), /无法启动主机/);
  for (const reply of [
    { code: 127, stdout: '', stderr: '' },
    { code: 127, stdout: '', stderr: '/bin/sh: 1: exec: /opt/polyforge/current/runtime/bin/node: not found\n' },
    { code: 1, stdout: '', stderr: `/bin/sh: /opt/polyforge/current/hostop/hostop.mjs: No such file or directory\n` },
  ]) {
    f.deps.exec = async () => reply;
    await assert.rejects(flow.hostStatus(), /主机尚未安装/);
  }
  for (const reply of [
    { code: 1, stdout: '', stderr: 'No such file or directory\n' },
    { code: 2, stdout: '', stderr: 'hostop: internal error\n' },
  ]) {
    f.deps.exec = async () => reply;
    await assert.rejects(flow.hostStatus(), /无法读取主机状态/);
  }
});

test('hostStatus separates an ordinary account over a root install from a missing install and leaves root alone', async () => {
  const f = fixture();
  const base = f.deps.exec;
  const account = { user: 'fixture', uid: '1000', home: '/home/fixture' };
  const status = { v: 1, account: 'root', installed: true, current: previous.current, hold: false, hostOp: null,
    supervisor: { running: false }, services: { aihub: { running: false }, station: { running: false } },
    ports: { page: { port: 8443, listening: false }, preview: { port: 8444, listening: false }, aihub: { port: 8420, listening: false } },
    logs: { supervisor: '', station: '', aihub: '' } };
  let rootCurrent: string | undefined;
  f.deps.exec = async (argv, stdin) => {
    const line = argv.join(' ');
    if (line.endsWith('hostop.mjs status')) {
      return rootCurrent !== undefined && argv[0]!.startsWith('/opt/polyforge/')
        ? { code: 0, stdout: JSON.stringify(status), stderr: '' }
        : { code: 127, stdout: '', stderr: `${argv[0]}: not found\n` };
    }
    if (line === 'readlink -- /opt/polyforge/current') return rootCurrent === undefined
      ? { code: 1, stdout: '', stderr: '' } : { code: 0, stdout: `releases/${rootCurrent}\n`, stderr: '' };
    return base(argv, stdin);
  };
  const ordinary = new NativeRemote(f.deps, account);
  await assert.rejects(ordinary.hostStatus(), (error: NativeClientError) =>
    error.reason === 'not-installed' && error.message === WORKSTATION_COPY.check.notInstalled);
  rootCurrent = previous.current;
  await assert.rejects(ordinary.hostStatus(), (error: NativeClientError) =>
    error.reason === 'root-install' && error.message === WORKSTATION_COPY.wizard.rootInstallBlocked);
  assert.deepEqual(await new NativeRemote(f.deps).hostStatus(), status);
  rootCurrent = undefined;
  await assert.rejects(new NativeRemote(f.deps).hostStatus(), (error: NativeClientError) =>
    error.reason === 'not-installed' && error.message === WORKSTATION_COPY.check.notInstalled);
});

test('an unsupported system still fails closed', async () => {
  const f = fixture();
  const exec = f.deps.exec;
  f.deps.exec = (argv, stdin) => argv[0] === 'getconf' ? Promise.resolve({ code: 0, stdout: 'glibc 2.27', stderr: '' }) : exec(argv, stdin);
  const flow = new NativeRemote(f.deps);
  const check = await flow.preflight(undefined, { full: true });
  assert.deepEqual(check.checks.map(row => row.id), ['linux', 'root', 'glibc', 'tools', 'git', 'owner', 'legacy-units', 'ports', 'disk', 'channel']);
  assert.deepEqual(check.checks.filter(row => row.status === 'fail').map(row => row.id), ['glibc']);
  await assert.rejects(flow.start({ kind: 'install', version, address: installAddress }));
  assert.deepEqual(f.order, []);
});

test('ordinary SSH accounts cannot reach root package preparation', async () => {
  const ordinary = fixture();
  const ordinaryExec = ordinary.deps.exec;
  ordinary.deps.exec = (argv, stdin) => argv[0] === 'id' ? Promise.resolve({ code: 0, stdout: '1000', stderr: '' }) : ordinaryExec(argv, stdin);
  await assert.rejects(new NativeRemote(ordinary.deps).start({ kind: 'install', version, address: installAddress }), /预检未通过/);
  await assert.rejects(new NativeRemote(ordinary.deps).start({ kind: 'rollback', previous }), /需要 root/);
  assert.deepEqual(ordinary.order, []);
});

test('HTTPS rejects TLS and incompatibility before reading the key; an unreadable origin fails the connect', async () => {
  const f = fixture();
  const flow = new NativeRemote(f.deps);
  f.deps.version = async () => ({ version, minClient: '0.3.0-rc.6' });
  await assert.rejects(flow.connect('fixture'), /先更新客户端/);
  f.deps.version = async () => ({ version: '0.3.0-rc.3', minClient: '0.3.0-rc.3' });
  await assert.rejects(flow.connect('fixture'), /先升级主机/);
  f.deps.version = async () => { throw Object.assign(new Error(), { kind: 'tls' }); };
  await assert.rejects(flow.connect('fixture'), /证书/);
  f.deps.version = async () => { throw Object.assign(new Error(), { kind: 'unreachable' }); };
  await assert.rejects(flow.connect('fixture'), /连不上主机版本接口/);
  assert.equal(f.calls.some(argv => argv.at(-1)?.endsWith('/host-key')), false);
  const exec = f.deps.exec;
  f.deps.exec = (argv, stdin) => argv.join(' ') === `cat -- ${hostDir}/host.json` ?
    Promise.resolve({ code: 0, stdout: '', stderr: '' }) : exec(argv, stdin);
  await assert.rejects(flow.connect('fixture'), /无法读取主机的对外地址/);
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
  assert.equal(progress.status, 'running');
  assert.equal(progress.resume?.recovery, recovery);
  assert.deepEqual(calls, []);
  await progress.resume?.run();
  assert.deepEqual(calls, [decision]);
  const event = { t: '2026-12-11T09:31:00Z', attempt: 1, step: 'migrate', ev: 'rolled-back' as const };
  assert.equal(nativeProgress({ status: 'terminal', event, events: [event] }, resume).status, 'rolled-back');
});

test('a compatible native station opens over its canonical HTTPS origin, pinning the certificate SSH read', async () => {
  const f = fixture();
  f.tls = hostCert;
  const notAfter = new Date(new X509Certificate(hostCert).validTo);
  const validTo = `${notAfter.getFullYear()}-${String(notAfter.getMonth() + 1).padStart(2, '0')}`;
  assert.deepEqual(await new NativeRemote(f.deps).connect('fixture'),
    { origin, version, cert: { fingerprint256: new X509Certificate(hostCert).fingerprint256, validTo } });
  assert.deepEqual(f.order, ['open']);
  assert.ok(f.calls.some(argv => argv.join(' ') === `cat -- ${hostDir}/tls/server.crt`));
  // Without the certificate file the same connect opens unpinned.
  f.tls = undefined;
  assert.deepEqual(await new NativeRemote(f.deps).connect('fixture'), { origin, version });
});

test('ordinary save reads its own host directory, never the root key', async () => {
  const f = fixture();
  const hostKeyPath = '/home/fixture/.local/state/polyforge/station/host/host-key';
  const exec = f.deps.exec;
  f.deps.exec = async (argv, stdin) => argv.at(-1) === hostKeyPath ? { code: 0, stderr: '', stdout: 'a-fixture-value\n' } :
    argv.join(' ') === 'cat -- /home/fixture/.local/state/polyforge/station/host/host.json' ? { code: 0, stderr: '', stdout: hostJson } : exec(argv, stdin);
  assert.deepEqual(await new NativeRemote(f.deps, { user: 'fixture', uid: '1000', home: '/home/fixture' }).connect('fixture'), { origin, version });
  assert.deepEqual(f.order, ['open']);
  assert(!f.calls.some(argv => argv.at(-1) === `${hostDir}/host-key`));
});

test('the candidate list names the channel source and grays out versions below the client\'s minimum host', () => {
  const listed = nativeVersionCandidates('0.3.0-rc.5', candidate);
  assert.deepEqual(listed, [{ version: '0.3.0-rc.6', source: { type: 'channel', channel: 'rc' } }]);
  const devCandidate = { version: '0.3.0-dev.20261217.1', sha256: 'a'.repeat(64), url: channelUrl, channel: 'dev' as const };
  assert.deepEqual(nativeVersionCandidates('0.3.0-rc.5', devCandidate),
    [{ version: '0.3.0-dev.20261217.1', source: { type: 'channel', channel: 'dev' } }]);
  assert.deepEqual(nativeVersionCandidates('0.3.1-rc.1', candidate), [
    { version: '0.3.0-rc.6', source: { type: 'channel', channel: 'rc' }, incompatible: WORKSTATION_COPY.check.needNewerHost('0.3.1-rc.1') },
  ]);
  assert.deepEqual(nativeVersionCandidates('0.3.0-rc.5', null), []);
});

test('a non-development client ignores a dev channel candidate', async () => {
  const f = fixture();
  const devCandidate = { version: '0.3.0-dev.20261215.2', sha256: channelSha, url: channelUrl, channel: 'dev' as const };
  f.deps.catalogue = async () => devCandidate;
  const flow = new NativeRemote(f.deps);
  assert.deepEqual((await flow.preflight(undefined, { full: true })).versions, []);
  assert.equal(await flow.prepareUpdate(), null);
  await assert.rejects(flow.start({ kind: 'install', version: devCandidate.version, address: installAddress }), /找不到/);
});

test('a channel version is a valid start; root installs it from the signed catalogue', async () => {
  assert.equal(nativeStart({ kind: 'install', version: channelVersion }), undefined, 'an install names its external address');
  assert.deepEqual(nativeStart({ kind: 'install', version: channelVersion, address: installAddress, port: 8443 }),
    { kind: 'install', version: channelVersion, address: installAddress, port: 8443 });
  for (const start of [
    { kind: 'upgrade', version: 'v1' }, { kind: 'install' }, { kind: 'install', version: 'v1' },
    { kind: 'install', version: channelVersion, port: '8443' },
  ]) assert.equal(nativeStart(start), undefined);
  const f = fixture();
  f.deps.catalogue = async () => candidate;
  const flow = new NativeRemote(f.deps);
  assert.deepEqual((await flow.preflight(undefined, { full: true })).versions, [channel(channelVersion)]);
  await flow.start({ kind: 'install', version: channelVersion, address: installAddress });
  assert.deepEqual(f.staged.get(channelVersion), { type: 'channel', sha256: channelSha });
  assert.deepEqual(f.intent?.op.releaseSource, { type: 'channel', sha256: channelSha });
  assert.equal(f.intent?.op.releaseDir, `${releases}/${channelVersion}`);
});

test('an unreadable channel only warns in preflight; a version no source offers is refused', async () => {
  const f = fixture();
  f.deps.catalogue = async () => { throw new Error('offline'); };
  const flow = new NativeRemote(f.deps);
  const check = await flow.preflight(undefined, { full: true });
  assert.equal(check.checks.find(row => row.id === 'channel')?.status, 'warn');
  assert.deepEqual(check.versions, []);
  await assert.rejects(flow.start({ kind: 'install', version: channelVersion, address: installAddress }), /找不到/);
});

test('an ordinary channel install downloads and prepares under the account without sudo', async () => {
  const f = fixture();
  const account = { user: 'fixture', uid: '1000', home: '/home/fixture' };
  const install = `${account.home}/.local/lib/polyforge`;
  const exec = f.deps.exec;
  f.deps.exec = async (argv, stdin) => {
    if (argv[0] === 'id') return { code: 0, stdout: '1000', stderr: '' };
    if (argv[0] === 'readlink' && argv.at(-1) === '/opt/polyforge/current') return { code: 1, stdout: '', stderr: '' };
    if (argv[0] === 'sh' && argv[3] === 'native-owner') return { code: 44, stdout: '', stderr: '' };
    if (argv[0] === 'df') return exec(['df', '-Pk', '--', '/opt', '/var/lib'], stdin);
    return exec(argv.map(arg => arg.replace(install, '/opt/polyforge').replace('/home/fixture/', '/root/')), stdin);
  };
  const prepare = f.deps.prepare;
  f.deps.prepare = (dir, artifact) => prepare(dir.replace(install, '/opt/polyforge'), artifact).then(() => `${dir}/${artifact.version}`);
  f.deps.catalogue = async () => candidate;
  await new NativeRemote(f.deps, account).start({ kind: 'install', version: channelVersion, address: installAddress });
  assert.deepEqual(f.order, ['prepare', 'persist', 'start']);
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
  assert.equal(await flow.prepareUpdate(), null);
  f.staged.set(version, { type: 'channel', sha256: 'd'.repeat(64) });
  assert.equal(await flow.prepared(), null);
});

test('preparation takes only the channel candidate and skips it when not newer than the installed host', async () => {
  const f = updateFixture();
  f.deps.catalogue = async () => ({ ...candidate, version: '0.3.0-rc.5' });
  assert.equal(await new NativeRemote(f.deps).prepareUpdate(), null);
  f.deps.catalogue = async () => ({ ...candidate, version });
  assert.deepEqual(await new NativeRemote(f.deps).prepareUpdate(), { version, source: { type: 'channel', channel: 'rc' } });
});

test('preparation skips versions not newer than the current one and an upgrade the host last rolled back', async () => {
  const f = updateFixture();
  f.deps.catalogue = async () => ({ ...candidate, version: '0.3.0-rc.4' });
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

const busyState: HostOpState = { v: 1, id: 'op_foreign', kind: 'upgrade', cmd: ['/opt/polyforge/releases/0.3.0-rc.6/runtime/bin/node',
  '/opt/polyforge/releases/0.3.0-rc.6/hostop/hostop.mjs', 'upgrade', '--op', 'op_foreign', '--to', '0.3.0-rc.6', '--client', 'phone'],
  client: 'phone', pid: 999, pidStart: '10', bootId: '10000000-2000-3000-4000-500000000000', attempt: 1, phase: 'running',
  step: 'migrate', to: '0.3.0-rc.6', touched: true, created: [], startedAt: '2026-12-16T02:00:00Z' };

/** deps with a foreign operation the host names: busy while its owner lives, interrupted once it does not. */
function busyFixture(status: 'busy' | 'interrupted') {
  const f = fixture();
  const calls: string[] = [];
  const events = [{ step: 'migrate', ev: 'start', t: '2026-12-16T02:00:01Z' }];
  f.deps.activeOp = async () => ({ status, state: busyState, events: events as never });
  f.deps.requestActive = async (_hostDir, target, action) => { calls.push(`${target.id}:${target.attempt}:${action}`); return true; };
  f.deps.resumeActive = async () => { calls.push('resume'); return { id: busyState.id, kind: 'upgrade', client: 'desktop',
    releaseDir: '/opt/polyforge/releases/0.3.0-rc.6', cmd: busyState.cmd, releaseSource: { type: 'channel', sha256 },
    to: '0.3.0-rc.6' }; };
  return { f, calls };
}

test('a poll with no own operation shows the host\'s busy operation: its detail, events and a cancellable target', async () => {
  const { f, calls } = busyFixture('busy');
  const progress = await new NativeRemote(f.deps).poll();
  assert.equal(progress?.status, 'blocked');
  assert.equal(progress?.busy?.kind, 'upgrade');
  assert.equal(progress?.busy?.client, 'phone');
  assert.equal(progress?.busy?.release, '0.3.0-rc.6');
  assert.equal(progress?.interrupted, undefined);
  assert.deepEqual(progress?.busy?.events, [{ step: 'migrate', ev: 'start', t: '2026-12-16T02:00:01Z' }]);
  // 「结束这个操作」 reaches the active operation, not this client's own intent.
  assert.equal(await new NativeRemote(f.deps).sendRequest({ id: 'op_foreign', attempt: 1 }, 'cancel'), true);
  assert.deepEqual(calls, ['op_foreign:1:cancel']);
});

test('a dead owner reads as an interruption, and its 「续跑」 adopts the operation as this client\'s intent', async () => {
  const { f, calls } = busyFixture('interrupted');
  const flow = new NativeRemote(f.deps);
  const progress = await flow.poll();
  assert.equal(progress?.status, 'blocked');
  assert.equal(progress?.interrupted, true);
  assert.equal(await flow.resumeInterrupted(), true);
  assert.deepEqual(calls, ['resume']);
  // The adopted intent carries the recorded command line: its requests run that entry, not a rebuilt launch argv.
  assert.deepEqual(f.intent?.op, { id: busyState.id, kind: 'upgrade', client: 'desktop',
    releaseDir: '/opt/polyforge/releases/0.3.0-rc.6', cmd: busyState.cmd, releaseSource: { type: 'channel', sha256 },
    to: '0.3.0-rc.6' });
});

test('a start while the host is held says so, not that this client\'s own last operation is unfinished', async () => {
  const f = fixture();
  await f.deps.writeIntent({ op: { id: 'op_own', kind: 'upgrade', to: version, client: 'desktop',
    releaseDir: `${releases}/${version}`, releaseSource: { type: 'channel', sha256 } } });
  // The own operation was refused and ended; the host-op record now names the other client's live one.
  f.deps.poll = async () => ({ status: 'blocked', events: [], busy: { kind: 'upgrade', client: 'phone', startedAt: '2026-12-16T02:00:00Z',
    step: 'migrate', phase: 'running', to: version, id: 'op_foreign', attempt: 1, pid: 999, events: [] } });
  await assert.rejects(new NativeRemote(f.deps).start({ kind: 'upgrade', version }), /请先处理上面的操作/);
});

test('a finished record still named by host-op.json shows nothing, whichever way it was read', async () => {
  const { f } = busyFixture('busy');
  f.deps.activeOp = async () => ({ status: 'busy', state: busyState,
    events: [{ step: 'commit', ev: 'committed', t: '2026-12-16T02:01:00Z' }] as never });
  assert.equal(await new NativeRemote(f.deps).poll(), null);
});

test('a foreign operation also shows after this client\'s own operation reached its end', async () => {
  const { f } = busyFixture('busy');
  await f.deps.writeIntent({ op: { id: 'op_own', kind: 'upgrade', to: version, client: 'desktop',
    releaseDir: `${releases}/${version}`, releaseSource: { type: 'channel', sha256 } } });
  f.deps.poll = async () => ({ status: 'committed', events: [{ step: 'commit', ev: 'committed' }] });
  const progress = await new NativeRemote(f.deps).poll();
  assert.equal(progress?.status, 'blocked');
  assert.equal(progress?.busy?.id, 'op_foreign');
});

test('a pf of the account\'s own is one warn row, and none when its socket is dead or absent', async () => {
  const absent = fixture();
  const flow = new NativeRemote(absent.deps);
  // The fixture's shell answers like a host without a live account pf: no row at all.
  assert.equal((await flow.preflight(undefined, { full: true })).checks.find(row => row.id === 'other-pf-daemon'), undefined);
  const f = fixture();
  const exec = f.deps.exec;
  f.deps.exec = async (argv, stdin) => argv[0] === 'sh' && argv[2]?.includes('daemon.sock')
    ? { code: 1, stdout: '', stderr: '' } : exec(argv, stdin);
  const check = await new NativeRemote(f.deps).preflight(undefined, { full: true });
  const row = check.checks.find(row => row.id === 'other-pf-daemon');
  assert.equal(row?.status, 'warn');
  assert.equal(row?.message, WORKSTATION_COPY.check.otherPf);
  assert.equal(check.checks.some(row => row.status === 'fail'), false);
});

test('an outdated client is told to rebuild when it is a dev build, else to update', async () => {
  const f = fixture();
  f.deps.version = async () => ({ version: '0.3.0-dev.20261215.2', minClient: '0.3.1-rc.1' });
  f.deps.clientVersion = '0.3.0-dev.20261211.1';
  await assert.rejects(new NativeRemote(f.deps).connect('fixture'), /请用开发版重新构建客户端（需要 0\.3\.1-rc\.1 或更新版本）。/);
  f.deps.clientVersion = '0.3.0-rc.5';
  await assert.rejects(new NativeRemote(f.deps).connect('fixture'), /请先更新客户端（需要 0\.3\.1-rc\.1 或更新版本）。/);
});

test('a development client meets minClient by its base release', async () => {
  const f = fixture();
  f.deps.clientVersion = '0.3.0-dev.20261211.1';
  f.deps.version = async () => ({ version: '0.3.0-dev.20261215.2', minClient: '0.3.0-rc.6' });
  assert.deepEqual(await new NativeRemote(f.deps).connect('fixture'), { origin, version: '0.3.0-dev.20261215.2' });
  f.deps.version = async () => ({ version: '0.3.0-dev.20261215.2', minClient: '0.3.1-rc.1' });
  await assert.rejects(new NativeRemote(f.deps).connect('fixture'), /请用开发版重新构建客户端/);
});

test('connect preflight reads only connection info and never runs install-only commands', async () => {
  const f = fixture(); f.tls = hostCert; let catalogued = 0;
  f.deps.catalogue = async () => { catalogued++; return null; };
  const base = f.deps.exec;
  f.deps.exec = (argv, stdin) => argv.join(' ') === 'uname -n' ? Promise.resolve({ code: 0, stdout: 'box-name\n', stderr: '' }) : base(argv, stdin);
  const check = await new NativeRemote(f.deps).preflight();
  assert.equal(check.mode, 'connect'); assert.deepEqual(check.versions, []); assert.equal(check.installed, previous.current);
  assert.deepEqual(check.checks.map(row => row.id), ['linux', 'root', 'owner', 'host-files']);
  assert.deepEqual(check.checks.filter(row => row.status === 'fail'), []);
  assert.equal(check.connect?.version, previous.current); assert.equal(check.connect?.origin, origin);
  assert.equal(check.connect?.hostname, 'box-name'); assert.equal(check.connect?.owner, 'root');
  assert.equal(check.connect?.cert?.fingerprint256, new X509Certificate(hostCert).fingerprint256);
  assert.equal(catalogued, 0);
  const lines = f.calls.map(argv => argv.join(' '));
  assert(!lines.some(line => /^(ss|df|git|find|getconf) /.test(line) || line.includes('df ') || line.includes('ss ') || line.includes('other-pf')));
});

test('connect preflight reports incompatibility and an ordinary account seeing a root layout', async () => {
  const f = fixture(); f.deps.minHost = '0.3.0-rc.6';
  const check = await new NativeRemote(f.deps).preflight();
  assert.equal(check.installedIncompatible, true);
  assert.deepEqual(check.connect?.incompatible, { installed: previous.current, minHost: '0.3.0-rc.6' });
  const ordinary = { user: 'fixture', uid: '1000', home: '/home/fixture' };
  // A leftover root host.json after a data-keeping uninstall (removeFiles leaves <state> intact) is not a root install:
  // only a resolvable /opt/polyforge/current or a root station unit marks one.
  const g = fixture(); const base = g.deps.exec;
  let rootCurrent: string | undefined;
  g.deps.exec = async (argv, stdin) => {
    const line = argv.join(' ');
    if (line === 'id -u') return { code: 0, stdout: '1000', stderr: '' };
    if (line === 'test -f /var/lib/polyforge/station/host/host.json') return { code: 0, stdout: '', stderr: '' };
    if (argv[0] === 'df') return base(['df', '-Pk', '--', '/opt', '/var/lib'], stdin);
    if (argv[0] === 'readlink' && argv.at(-1) === '/opt/polyforge/current') return rootCurrent === undefined ?
      { code: 1, stdout: '', stderr: '' } : { code: 0, stdout: `releases/${rootCurrent}\n`, stderr: '' };
    return base(argv, stdin);
  };
  const plain = await new NativeRemote(g.deps, ordinary).preflight(undefined, { full: true });
  assert.equal(plain.rootInstall, undefined);
  assert.equal(plain.checks.some(row => row.id === 'root-install'), false);
  rootCurrent = previous.current;
  const root = await new NativeRemote(g.deps, ordinary).preflight();
  assert.equal(root.mode, 'connect'); assert.equal(root.rootInstall, true); assert.equal(root.connect?.owner, 'root');
  assert.equal(root.checks.find(row => row.id === 'root-install')?.message, WORKSTATION_COPY.wizard.rootInstallBlocked);
  rootCurrent = undefined;
  assert.equal((await new NativeRemote(g.deps, ordinary).preflight()).rootInstall, undefined);
});

test('connect preflight names the required client version and whether this client is a dev build', async () => {
  const f = fixture(); const base = f.deps.exec;
  const devHost = '0.3.0-dev.20261215.2';
  f.deps.exec = async (argv, stdin) => {
    const line = argv.join(' ');
    if (line === 'readlink -- /opt/polyforge/current') return { code: 0, stdout: `releases/${devHost}\n`, stderr: '' };
    if (line === `cat -- ${releases}/${devHost}/.release.json`)
      return { code: 0, stderr: '', stdout: JSON.stringify({ version: devHost, minClient: '0.3.1-rc.1', source: { type: 'channel', sha256 } }) };
    return base(argv, stdin);
  };
  f.deps.clientVersion = '0.3.0-dev.20261211.1';
  const dev = await new NativeRemote(f.deps).preflight();
  assert.equal(dev.installedIncompatible, true);
  assert.deepEqual(dev.connect?.incompatible, { installed: devHost, minHost: '0.3.0-rc.4', clientNeed: '0.3.1-rc.1', clientDev: true });
  f.deps.clientVersion = '0.3.0-rc.5';
  const stable = await new NativeRemote(f.deps).preflight();
  assert.equal(stable.connect?.incompatible?.clientDev, false);
});

test('a development client with a non-development host installed reports that it needs reinstalling', async () => {
  const f = fixture();
  f.deps.clientVersion = '0.3.0-dev.20261211.1';
  const devVersion = '0.3.0-dev.20261215.2';
  f.deps.catalogue = async () => ({ version: devVersion, sha256: channelSha, url: channelUrl.replace(channelVersion, devVersion), channel: 'dev' });
  const flow = new NativeRemote(f.deps);
  const check = await flow.preflight(undefined, { full: true });
  assert.equal(check.installed, previous.current);
  assert.equal(check.installedIncompatible, true);
  assert.equal(check.installedReinstall, true);
  assert.deepEqual(check.connect?.incompatible, { installed: previous.current, minHost: '0.3.0-rc.4', reinstall: true, clientDev: true });
  assert.deepEqual(check.versions, [{ version: devVersion, source: { type: 'channel', channel: 'dev' } }]);
  await flow.start({ kind: 'upgrade', version: devVersion });
  const started = launched(f.intent);
  assert.equal(started.kind === 'upgrade' && started.to, devVersion);
  assert.equal(started.releaseSource.type, 'channel');
});

test('a full root preflight filters out the version already running on the host', async () => {
  const f = fixture(); const base = f.deps.exec;
  f.deps.exec = async (argv, stdin) => {
    const line = argv.join(' ');
    if (line === 'readlink -- /opt/polyforge/current') return { code: 0, stdout: `releases/${version}\n`, stderr: '' };
    if (line === `cat -- ${releases}/${version}/.release.json`) return { code: 0, stderr: '',
      stdout: JSON.stringify({ version, minClient: '0.3.0-rc.4', source: { type: 'channel', sha256 } }) };
    return base(argv, stdin);
  };
  const check = await new NativeRemote(f.deps).preflight(undefined, { full: true });
  assert.equal(check.installed, version); assert.equal(check.installedIncompatible, undefined); assert.deepEqual(check.versions, []);
});

test('connect maps version interface failures to timeout, refused, unreachable and TLS sentences', async () => {
  const f = fixture(); const flow = new NativeRemote(f.deps);
  f.deps.version = async () => { throw Object.assign(new Error(), { kind: 'timeout' }); };
  await assert.rejects(flow.connect('fixture'), (error: Error) => error.message === WORKSTATION_COPY.wizard.versionTimeout(origin, 443));
  f.deps.version = async () => { throw new Error('net::ERR_CONNECTION_REFUSED'); };
  await assert.rejects(flow.connect('fixture'), (error: Error) => error.message === WORKSTATION_COPY.wizard.versionRefused(origin, 443));
  f.deps.version = async () => { throw Object.assign(new Error('x'), { kind: 'unreachable' }); };
  await assert.rejects(flow.connect('fixture'), (error: Error) => error.message === WORKSTATION_COPY.wizard.versionUnreachable(origin, 443));
  f.deps.version = async () => { throw Object.assign(new Error('x'), { kind: 'tls' }); };
  await assert.rejects(flow.connect('fixture'), (error: Error) => error.message === WORKSTATION_COPY.wizard.versionTls);
  assert.equal(WORKSTATION_COPY.wizard.versionTimeout('https://box.example:9443', 9443),
    '主机版本接口超时：https://box.example:9443 无响应。请确认防火墙已放行 9443 和 9444，并确认服务已运行。');
  assert.equal(WORKSTATION_COPY.wizard.versionRefused('https://box.example:9443', 9443),
    '连接被拒绝：https://box.example:9443 没有接受连接。请确认防火墙已放行 9443 和 9444，并确认服务已运行。');
  assert.equal(WORKSTATION_COPY.wizard.versionUnreachable('https://box.example:9443', 9443),
    '连不上主机版本接口 https://box.example:9443。请确认防火墙已放行 9443 和 9444，并确认服务已运行。');
});

const checkRow = (id: string, status: NativeCheck['status'], message: string): NativeCheck => ({ id, status, message });
const installHead = (account: boolean) => [
  checkRow('linux', 'pass', 'Linux amd64 已支持。'),
  account ? checkRow('account', 'pass', 'SSH 已以 fixture 登录。') : checkRow('root', 'pass', 'SSH 已以 root 登录。'),
  checkRow('glibc', 'pass', 'glibc 满足要求。'), checkRow('tools', 'pass', '安装工具齐全。'), checkRow('git', 'warn', '建议安装 Git。'),
  checkRow('owner', 'pass', '主机文件归属正确。'), checkRow('legacy-units', 'pass', '没有旧的 systemd 单元。')];
const installTail = (channelStatus: 'pass' | 'warn') => [
  checkRow('ports', 'pass', '将使用 8443、8444（AIHub 8420）。'), checkRow('disk', 'pass', '安装与状态磁盘各有至少 1 GiB 空间。'),
  channelStatus === 'pass' ? checkRow('channel', 'pass', '已读取更新频道。') : checkRow('channel', 'warn', '暂时连不上更新频道，无法列出可安装版本。')];
const baselineInstallRoot = [...installHead(false), ...installTail('pass')];
const baselineInstallOtherPfChannelFail = [...installHead(false),
  checkRow('other-pf-daemon', 'warn', '这个账户里另有一个 pf 在运行；新主机使用自己的目录，互不影响。'), ...installTail('warn')];
const baselineInstallOrdinaryRootInstall = [...installHead(true), ...installTail('pass'),
  checkRow('root-install', 'fail', '这台主机由 root 安装，请用 root 登录')];
const baselineConnectRoot = [checkRow('linux', 'pass', 'Linux amd64 已支持。'), checkRow('root', 'pass', 'SSH 已以 root 登录。'),
  checkRow('owner', 'pass', '主机文件归属正确。'), checkRow('host-files', 'pass', '主机配置、证书和主机密钥可读取。')];
const baselineConnectOrdinaryRootInstall = [checkRow('linux', 'pass', 'Linux amd64 已支持。'),
  checkRow('account', 'pass', 'SSH 已以 fixture 登录。'), checkRow('owner', 'fail', '主机由其他账户安装，无法确认归属。'),
  checkRow('host-files', 'pass', '主机配置、证书和主机密钥可读取。'),
  checkRow('root-install', 'fail', '这台主机由 root 安装，请用 root 登录')];

const itemsOf = (events: readonly NativeCheckProgress[]) => events.flatMap(event =>
  event.kind === 'item' ? [checkRow(event.id, event.status, event.message)] : []);
const collector = () => { const events: NativeCheckProgress[] = []; return { events, onProgress: (event: NativeCheckProgress) => events.push(event) }; };

function ordinaryRootFixture(mode: 'install' | 'connect') {
  const f = fixture();
  const account = { user: 'fixture', uid: '1000', home: '/home/fixture' };
  const base = f.deps.exec;
  f.deps.exec = async (argv, stdin) => {
    const line = argv.join(' ');
    if (line === 'id -u') return { code: 0, stdout: '1000', stderr: '' };
    if (line === 'test -f /var/lib/polyforge/station/host/host.json') return { code: 0, stdout: '', stderr: '' };
    if (argv[0] === 'df') return base(['df', '-Pk', '--', '/opt', '/var/lib'], stdin);
    if (argv[0] === 'readlink' && argv.at(-1) === '/opt/polyforge/current') return { code: 0, stdout: `releases/${previous.current}\n`, stderr: '' };
    if (mode === 'connect') return line === 'uname -n' ? { code: 0, stdout: 'box-name\n', stderr: '' } : base(argv, stdin);
    return base(argv.map(arg => arg.replace('/home/fixture/.local/lib/polyforge', '/opt/polyforge')
      .replace('/home/fixture/', '/root/').replace(/^\/home\/fixture$/, '/opt')), stdin);
  };
  return { f, account };
}

async function streamed(f: ReturnType<typeof fixture>, account: { user: string; uid: string; home: string } | undefined,
  options: { full?: boolean; run?: string }, mode: 'install' | 'connect', ids: readonly string[], baseline: NativeCheck[]) {
  const { events, onProgress } = collector();
  const answer = await new NativeRemote(f.deps, account).preflight(undefined, { ...options, onProgress });
  assert.deepEqual(events[0], { run: options.run, kind: 'start', mode, ids });
  assert.ok(events.every(event => event.run === options.run));
  assert.deepEqual(itemsOf(events), baseline);
  assert.deepEqual(answer.checks, baseline);
  return events;
}

test('install preflight streams each item in fixed order and matches the recorded checks', async t => {
  const rootIds = ['linux', 'root', 'glibc', 'tools', 'git', 'owner', 'legacy-units', 'ports', 'disk'];
  const scenarios = [
    { name: 'root', run: 'fixture-run-01', baseline: baselineInstallRoot, ids: rootIds, make: () => ({ f: fixture() }) },
    { name: 'conditional rows', run: 'fixture-run-02', baseline: baselineInstallOtherPfChannelFail, ids: rootIds,
      make: () => { const f = fixture(); const base = f.deps.exec;
        f.deps.exec = async (argv, stdin) => argv[0] === 'sh' && argv[2]?.includes('daemon.sock')
          ? { code: 1, stdout: '', stderr: '' } : base(argv, stdin);
        f.deps.catalogue = async () => { throw new Error('offline'); };
        return { f }; } },
    { name: 'ordinary root install', run: 'fixture-run-03', baseline: baselineInstallOrdinaryRootInstall,
      ids: ['linux', 'account', 'glibc', 'tools', 'git', 'owner', 'legacy-units', 'ports', 'disk'],
      make: () => ordinaryRootFixture('install') },
  ];
  for (const scenario of scenarios) await t.test(scenario.name, async () => {
    const made = scenario.make() as { f: ReturnType<typeof fixture>; account?: { user: string; uid: string; home: string } };
    const events = await streamed(made.f, made.account, { full: true, run: scenario.run }, 'install', scenario.ids, scenario.baseline);
    if (scenario.name === 'ordinary root install') {
      assert.deepEqual(events.at(-1), { run: scenario.run, kind: 'item', id: 'root-install', status: 'fail',
        message: '这台主机由 root 安装，请用 root 登录' });
    }
  });
});

test('a finished command reports its item before the rest of the check completes', async () => {
  const f = fixture(); const base = f.deps.exec;
  let release: () => void = () => {};
  const gate = new Promise<void>(resolve => { release = resolve; });
  f.deps.exec = async (argv, stdin) => { if (argv[0] === 'df') await gate; return base(argv, stdin); };
  const { events, onProgress } = collector();
  const pending = new NativeRemote(f.deps).preflight(undefined, { full: true, run: 'stream-run-01', onProgress });
  for (let i = 0; i < 50 && !events.some(event => event.kind === 'item' && event.id === 'linux'); i++) {
    await new Promise(resolve => setTimeout(resolve, 2));
  }
  assert.equal(events[0]?.kind, 'start');
  assert.ok(events.some(event => event.kind === 'item' && event.id === 'linux'), 'the linux item arrives while later commands still run');
  assert.equal(events.some(event => event.kind === 'item' && event.id === 'disk'), false);
  release();
  const answer = await pending;
  assert.deepEqual(answer.checks, baselineInstallRoot);
  assert.deepEqual(itemsOf(events), baselineInstallRoot);
});

test('connect preflight streams its items in fixed order with the recorded checks', async t => {
  const scenarios = [
    { name: 'root', run: 'fixture-run-04', baseline: baselineConnectRoot, account: undefined,
      ids: ['linux', 'root', 'owner', 'host-files'] },
    { name: 'ordinary root install', run: 'fixture-run-05', baseline: baselineConnectOrdinaryRootInstall,
      account: { user: 'fixture', uid: '1000', home: '/home/fixture' }, ids: ['linux', 'account', 'owner', 'host-files'] },
  ];
  for (const scenario of scenarios) await t.test(scenario.name, async () => {
    let f: ReturnType<typeof fixture>;
    if (scenario.account) ({ f } = ordinaryRootFixture('connect'));
    else {
      f = fixture(); const base = f.deps.exec;
      f.deps.exec = (argv, stdin) => argv.join(' ') === 'uname -n'
        ? Promise.resolve({ code: 0, stdout: 'box-name\n', stderr: '' }) : base(argv, stdin);
    }
    await streamed(f, scenario.account, { run: scenario.run }, 'connect', scenario.ids, scenario.baseline);
  });
});

test('preflight without onProgress returns the same recorded checks and generates a default run when observed', async () => {
  const plain = await new NativeRemote(fixture().deps).preflight(undefined, { full: true });
  assert.deepEqual(plain.checks, baselineInstallRoot);
  const { events, onProgress } = collector();
  const answer = await new NativeRemote(fixture().deps).preflight(undefined, { full: true, onProgress });
  assert.deepEqual(answer.checks, plain.checks);
  assert.match(events[0]?.run ?? '', /^[a-f0-9]{16}$/);
});

test('nativeAction rejects a malformed check run before opening a session', async () => {
  const core = new RemoteInstaller({ userData: '/tmp/polyforge-native-run-fixture', saved: () => [],
    addHost: async () => ({ ok: true as const, id: 'r-00000000000000aa' }),
    replaceHost: async input => ({ ok: true as const, id: input.id }),
    native: { clientVersion: '0.3.0-rc.5', version: async () => ({}), confirm: async () => true, confirmRequest: async () => true,
      catalogue: async () => null } });
  for (const run of ['short', 'bad run', 'x'.repeat(65)]) {
    const refused = await core.nativeAction(1, 'missing-session', { action: 'check', run });
    assert.equal(refused.ok, false);
    assert.equal(refused.ok === false && refused.code, 'remote-failed');
  }
});

const flush = () => new Promise<void>(resolve => setImmediate(resolve));
const localOrigin = 'https://box.test-tail.ts.net:9543';
const hostStatusOf = (overrides: Partial<HostStatus> = {}): HostStatus => ({ v: 1, account: 'root', installed: true, current: previous.current,
  hold: false, hostOp: null, supervisor: { running: false }, services: { aihub: { running: false }, station: { running: false } },
  ports: { page: { port: 8443, listening: false }, preview: { port: 8444, listening: false }, aihub: { port: 8420, listening: false } },
  logs: { supervisor: '', station: '', aihub: '' }, ...overrides });
const readyStatus = hostStatusOf({ supervisor: { running: true }, services: { aihub: { running: true }, station: { running: true } },
  ports: { page: { port: 8443, listening: true }, preview: { port: 8444, listening: false }, aihub: { port: 8420, listening: false } } });
const notInstalledOutcome = { kind: 'not-installed' as const, message: WORKSTATION_COPY.check.notInstalled };
const portOutcome = { kind: 'port' as const, origin: localOrigin, port: 9543, message: WORKSTATION_COPY.check.portUnreachable(localOrigin, 9543) };
function hostop(f: ReturnType<typeof fixture>, status: () => HostStatus | Promise<HostStatus>,
  start: () => HostStartResult | Promise<HostStartResult> = () => ({ started: true })) {
  const base = f.deps.exec;
  f.deps.exec = async (argv, stdin) => argv[0] === '/opt/polyforge/current/runtime/bin/node' && argv[1] === '/opt/polyforge/current/hostop/hostop.mjs'
    ? { code: 0, stderr: '', stdout: `${JSON.stringify(argv[2] === 'status' ? await status() : await start())}\n` } : base(argv, stdin);
}
function hostJsonAt(f: ReturnType<typeof fixture>, address: string) {
  const base = f.deps.exec;
  f.deps.exec = async (argv, stdin) => argv.join(' ') === `cat -- ${hostDir}/host.json`
    ? { code: 0, stderr: '', stdout: JSON.stringify({ origin: address, preview: `${address}:8443` }) } : base(argv, stdin);
}
test('recoverRemoteHost reports not-installed from a missing hostop or installed false', async () => {
  const missing = fixture(); hostop(missing, () => { throw new NativeClientError(WORKSTATION_COPY.check.notInstalled, 'not-installed'); });
  assert.deepEqual(await new NativeRemote(missing.deps).recoverRemoteHost(localOrigin), notInstalledOutcome);
  const absent = fixture(); hostop(absent, () => hostStatusOf({ installed: false }));
  assert.deepEqual(await new NativeRemote(absent.deps).recoverRemoteHost(localOrigin), notInstalledOutcome);
});
test('recoverRemoteHost reports busy holders and interrupted operations without starting', async () => {
  let starts = 0; const neverStart = () => { starts++; return { started: true as const }; };
  const hold = fixture(); hostop(hold, () => hostStatusOf({ hold: true }), neverStart);
  assert.deepEqual(await new NativeRemote(hold.deps).recoverRemoteHost(localOrigin), { kind: 'busy', interrupted: false, message: WORKSTATION_COPY.hostCheck.holdBody });
  const alive = fixture(); hostop(alive, () => hostStatusOf({ hostOp: { id: 'op_a', kind: 'upgrade', phase: 'running', step: 'start', attempt: 1, client: 'desktop', ownerAlive: true } }), neverStart);
  assert.deepEqual(await new NativeRemote(alive.deps).recoverRemoteHost(localOrigin), { kind: 'busy', interrupted: false,
    message: WORKSTATION_COPY.hostCheck.opBody(WORKSTATION_COPY.busy.kind.upgrade, WORKSTATION_COPY.install.step.start, 'desktop') });
  const dead = fixture(); hostop(dead, () => hostStatusOf({ hostOp: { id: 'op_b', kind: 'install', phase: 'running', step: 'verify', attempt: 1, client: 'phone', ownerAlive: false } }), neverStart);
  assert.deepEqual(await new NativeRemote(dead.deps).recoverRemoteHost(localOrigin), { kind: 'busy', interrupted: true, message: WORKSTATION_COPY.hostCheck.opInterruptedBody });
  assert.equal(starts, 0);
});
test('recoverRemoteHost reports the local port when healthy, restarting when services are down and unknown status', async () => {
  const healthy = fixture(); hostop(healthy, () => readyStatus);
  assert.deepEqual(await new NativeRemote(healthy.deps).recoverRemoteHost(localOrigin), portOutcome);
  const restarting = fixture(); hostop(restarting, () => hostStatusOf({ supervisor: { running: true }, services: { aihub: { running: false }, station: { running: true } } }));
  assert.deepEqual(await new NativeRemote(restarting.deps).recoverRemoteHost(localOrigin), { kind: 'restarting', message: WORKSTATION_COPY.check.hostRestarting });
  const unreadable = fixture(); hostop(unreadable, () => { throw new NativeClientError('无法读取主机状态。'); });
  assert.equal((await new NativeRemote(unreadable.deps).recoverRemoteHost(localOrigin)).kind, 'unknown-status');
});
test('recoverRemoteHost starts a stopped supervisor, waits for readiness and probes the recorded origin', async t => {
  const f = fixture(); let starts = 0, starting = 0, statusCalls = 0;
  hostop(f, () => (++statusCalls === 1 ? hostStatusOf() : readyStatus), () => { starts++; return { started: true }; });
  const probed: string[] = []; f.deps.version = async got => { probed.push(got); return { version, minClient: '0.3.0-rc.4' }; };
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const pending = new NativeRemote(f.deps).recoverRemoteHost(localOrigin, () => { starting++; });
  await flush(); assert.equal(starts, 1); assert.equal(starting, 1);
  t.mock.timers.tick(2_500); await flush();
  assert.deepEqual(await pending, { kind: 'started' }); assert.deepEqual(probed, [localOrigin]);
});
test('recoverRemoteHost continues polling when another client already started the supervisor', async t => {
  const f = fixture(); let statusCalls = 0;
  hostop(f, () => (++statusCalls === 1 ? hostStatusOf() : readyStatus), () => ({ started: false, reason: 'already-running' }));
  f.deps.version = async () => ({ version, minClient: '0.3.0-rc.4' });
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const pending = new NativeRemote(f.deps).recoverRemoteHost(localOrigin);
  await flush(); t.mock.timers.tick(2_500); await flush();
  assert.deepEqual(await pending, { kind: 'started' });
});
test('recoverRemoteHost maps startHost refusals and a readiness timeout', async t => {
  const launchFailed = fixture(); hostop(launchFailed, () => hostStatusOf(), () => ({ started: false, reason: 'launch-failed' }));
  assert.deepEqual(await new NativeRemote(launchFailed.deps).recoverRemoteHost(localOrigin), { kind: 'start-failed', message: WORKSTATION_COPY.hostCheck.startReasons['launch-failed'] });
  const missing = fixture(); hostop(missing, () => hostStatusOf(), () => ({ started: false, reason: 'not-installed' }));
  assert.deepEqual(await new NativeRemote(missing.deps).recoverRemoteHost(localOrigin), notInstalledOutcome);
  const thrownMissing = fixture(); hostop(thrownMissing, () => hostStatusOf(), () => { throw new NativeClientError(WORKSTATION_COPY.check.notInstalled, 'not-installed'); });
  assert.deepEqual(await new NativeRemote(thrownMissing.deps).recoverRemoteHost(localOrigin), notInstalledOutcome);
  const held = fixture(); let statusCalls = 0;
  hostop(held, () => (++statusCalls === 1 ? hostStatusOf() : hostStatusOf({ hold: true })), () => ({ started: false, reason: 'operation' }));
  assert.deepEqual(await new NativeRemote(held.deps).recoverRemoteHost(localOrigin), { kind: 'busy', interrupted: false, message: WORKSTATION_COPY.hostCheck.holdBody });
  const timeout = fixture(); hostop(timeout, () => hostStatusOf());
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const pending = new NativeRemote(timeout.deps).recoverRemoteHost(localOrigin);
  await flush(); for (let i = 0; i < 24; i++) { t.mock.timers.tick(2_500); await flush(); }
  assert.deepEqual(await pending, { kind: 'start-failed', message: WORKSTATION_COPY.hostCheck.startTimeout });
});
test('recoverRemoteHost stops the readiness poll when the host connection drops', async t => {
  const f = fixture(); let statusCalls = 0; hostop(f, () => { if (++statusCalls === 1) return hostStatusOf(); throw new Error('connection closed'); });
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] }); const start = Date.now(), pending = new NativeRemote(f.deps).recoverRemoteHost(localOrigin);
  await flush(); t.mock.timers.tick(2_500); await flush();
  assert.deepEqual(await pending, { kind: 'start-failed', message: WORKSTATION_COPY.hostCheck.startReasons['launch-failed'] });
  assert.equal(Date.now() - start, 2_500);
});
test('recoverRemoteHost reports the port sentence or TLS sentence when the post-start probe fails', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const portFail = fixture(); let statusCalls = 0;
  hostop(portFail, () => (++statusCalls === 1 ? hostStatusOf() : readyStatus));
  portFail.deps.version = async () => { throw Object.assign(new Error('net::ERR_CONNECTION_REFUSED'), { kind: 'unreachable' }); };
  const pendingPort = new NativeRemote(portFail.deps).recoverRemoteHost(localOrigin);
  await flush(); t.mock.timers.tick(2_500); await flush();
  assert.deepEqual(await pendingPort, portOutcome);
  const tlsFail = fixture(); statusCalls = 0;
  hostop(tlsFail, () => (++statusCalls === 1 ? hostStatusOf() : readyStatus));
  tlsFail.deps.version = async () => { throw Object.assign(new Error('x'), { kind: 'tls' }); };
  const pendingTls = new NativeRemote(tlsFail.deps).recoverRemoteHost(localOrigin);
  await flush(); t.mock.timers.tick(2_500); await flush();
  assert.deepEqual(await pendingTls, { kind: 'tls', message: WORKSTATION_COPY.wizard.versionTls });
  const rejected = fixture(); statusCalls = 0; rejected.deps.version = async () => { throw new NativeClientError('HTTPS 应答异常。'); };
  hostop(rejected, () => (++statusCalls === 1 ? hostStatusOf() : readyStatus));
  const pendingRejected = new NativeRemote(rejected.deps).recoverRemoteHost(localOrigin); await flush(); t.mock.timers.tick(2_500); await flush();
  assert.deepEqual(await pendingRejected, { kind: 'start-failed', message: 'HTTPS 应答异常。' });
});
test('connect with recover starts the host once and completes the open on the next probe', async t => {
  const f = fixture(); hostJsonAt(f, localOrigin);
  f.deps.open = async got => { assert.equal(got, localOrigin); f.order.push('open'); };
  let statusCalls = 0, starting = 0, probes = 0;
  hostop(f, () => (++statusCalls === 1 ? hostStatusOf() : readyStatus));
  f.deps.version = async got => { assert.equal(got, localOrigin);
    if (probes++ === 0) throw Object.assign(new Error('net::ERR_CONNECTION_REFUSED'), { kind: 'unreachable' });
    return { version, minClient: '0.3.0-rc.4' }; };
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const pending = new NativeRemote(f.deps).connect('fixture', undefined, { recover: true, onStarting: () => { starting++; } });
  await flush(); t.mock.timers.tick(2_500); await flush();
  assert.deepEqual(await pending, { origin: localOrigin, version });
  assert.equal(starting, 1); assert.equal(probes, 3); assert.deepEqual(f.order, ['open']);
});
test('connect with recover maps port, busy, not-installed and unknown status outcomes', async () => {
  const port = fixture(); hostJsonAt(port, localOrigin); hostop(port, () => readyStatus);
  port.deps.version = async () => { throw Object.assign(new Error('net::ERR_CONNECTION_REFUSED'), { kind: 'unreachable' }); };
  await assert.rejects(new NativeRemote(port.deps).connect('fixture', undefined, { recover: true }), (error: Error) => error.message === portOutcome.message);
  const busy = fixture(); hostJsonAt(busy, localOrigin); hostop(busy, () => hostStatusOf({ hold: true }));
  busy.deps.version = async () => { throw Object.assign(new Error('x'), { kind: 'timeout' }); };
  await assert.rejects(new NativeRemote(busy.deps).connect('fixture', undefined, { recover: true }), (error: Error) => error.message === WORKSTATION_COPY.hostCheck.holdBody);
  const missing = fixture(); hostJsonAt(missing, localOrigin); hostop(missing, () => hostStatusOf({ installed: false }));
  missing.deps.version = async () => { throw Object.assign(new Error('x'), { kind: 'unreachable' }); };
  await assert.rejects(new NativeRemote(missing.deps).connect('fixture', undefined, { recover: true }),
    (error: NativeClientError) => error.reason === 'not-installed' && error.message === WORKSTATION_COPY.check.notInstalled);
  const unknown = fixture(); hostJsonAt(unknown, localOrigin); hostop(unknown, () => { throw new NativeClientError('无法读取主机状态。'); });
  for (const [detail, kind, expected] of [
    [new Error('x'), 'timeout', WORKSTATION_COPY.wizard.versionTimeout(localOrigin, 9543)],
    [new Error('net::ERR_CONNECTION_REFUSED'), '', WORKSTATION_COPY.wizard.versionRefused(localOrigin, 9543)],
    [new Error('x'), 'unreachable', WORKSTATION_COPY.wizard.versionUnreachable(localOrigin, 9543)],
  ] as const) {
    unknown.deps.version = async () => { throw Object.assign(detail, { kind }); };
    await assert.rejects(new NativeRemote(unknown.deps).connect('fixture', undefined, { recover: true }), (error: Error) => error.message === expected);
  }
});
test('connect without recover keeps the version sentences and TLS never triggers recovery', async () => {
  const plain = fixture(); hostJsonAt(plain, localOrigin);
  let hostopCalls = 0; const base = plain.deps.exec;
  plain.deps.exec = async (argv, stdin) => { if (argv[1]?.endsWith('hostop.mjs')) hostopCalls++; return base(argv, stdin); };
  plain.deps.version = async () => { throw Object.assign(new Error('x'), { kind: 'timeout' }); };
  await assert.rejects(new NativeRemote(plain.deps).connect('fixture'), (error: Error) => error.message === WORKSTATION_COPY.wizard.versionTimeout(localOrigin, 9543));
  await assert.rejects(new NativeRemote(plain.deps).connect('fixture', undefined, { recover: false }), (error: Error) => error.message === WORKSTATION_COPY.wizard.versionTimeout(localOrigin, 9543));
  assert.equal(hostopCalls, 0);
  plain.deps.version = async () => { throw Object.assign(new Error('x'), { kind: 'tls' }); };
  await assert.rejects(new NativeRemote(plain.deps).connect('fixture', undefined, { recover: true }), (error: Error) => error.message === WORKSTATION_COPY.wizard.versionTls);
  assert.equal(hostopCalls, 0);
});

test('start streams the preparation stages before writing the intent and launching', async () => {
  const f = fixture();
  const events: NativePrepareProgress[] = [];
  f.deps.prepare = async (dir, artifact, onStage) => {
    assert.equal(dir, releases);
    f.order.push('prepare');
    onStage?.('download', 'running'); onStage?.('download', 'done');
    onStage?.('verify', 'running'); onStage?.('verify', 'done');
    onStage?.('unpack', 'running'); onStage?.('unpack', 'done');
    f.staged.set(artifact.version, { type: artifact.source.type, sha256: artifact.sha256 });
    return `${dir}/${artifact.version}`;
  };
  await new NativeRemote(f.deps).start({ kind: 'install', version, address: installAddress }, event => events.push(event));
  assert.deepEqual(events.map(event => `${event.step}:${event.state}`), [
    'recheck:running', 'recheck:done', 'download:running', 'download:done',
    'verify:running', 'verify:done', 'unpack:running', 'unpack:done',
  ]);
  assert.deepEqual(f.order, ['prepare', 'persist', 'start']);
});

test('an upgrade with an unpacked release skips the download stages but still reports preparation', async () => {
  const f = fixture();
  f.staged.set(version, { type: 'channel', sha256: channelSha });
  const events: NativePrepareProgress[] = [];
  await new NativeRemote(f.deps).start({ kind: 'upgrade', version }, event => events.push(event));
  assert.deepEqual(events.map(event => `${event.step}:${event.state}`), [
    'recheck:running', 'recheck:done', 'download:done', 'verify:done', 'unpack:done',
  ]);
  assert.equal(f.order.includes('prepare'), false);
});

test('a failed rollback snapshot check reports the recheck stage once before throwing', async () => {
  const f = fixture();
  const events: NativePrepareProgress[] = [];
  await assert.rejects(new NativeRemote(f.deps).start({ kind: 'rollback', previous: { ...previous, snapshot: 'wrong' } },
    event => events.push(event)), /快照/);
  assert.deepEqual(events.map(event => `${event.step}:${event.state}:${event.code ?? ''}`),
    ['recheck:running:', 'recheck:fail:preflight-failed']);
  assert.equal(f.intent, null);
});

test('a failed preflight reports the recheck stage as failed before throwing', async () => {
  const f = fixture();
  const exec = f.deps.exec;
  f.deps.exec = (argv, stdin) => argv[0] === 'getconf' ? Promise.resolve({ code: 0, stdout: 'glibc 2.27', stderr: '' }) : exec(argv, stdin);
  const events: NativePrepareProgress[] = [];
  await assert.rejects(new NativeRemote(f.deps).start({ kind: 'install', version, address: installAddress }, event => events.push(event)), /预检未通过/);
  assert.deepEqual(events.map(event => `${event.step}:${event.state}:${event.code ?? ''}`), ['recheck:running:', 'recheck:fail:preflight-failed']);
});
