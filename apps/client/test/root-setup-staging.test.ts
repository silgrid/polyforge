import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { chmodSync, chownSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { channelOf } from '../src/main/channel.ts';
import { readNativeHostCatalogue } from '../src/main/native-host-catalogue.ts';
import { rootFetchSetup } from '../src/main/root-setup-staging.ts';

const { privateKey, publicKey } = generateKeyPairSync('ed25519');
const channel = { ...channelOf('rc'), keyId: 'isolated-fixture', publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString() };
const selection = { version: '0.3.0-rc.5', platform: 'linux/amd64', minClient: '0.3.0-rc.4' } as const;
const input = { clientVersion: '0.3.0-rc.5' };
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const payload = { ...selection, schema: 1, kind: 'native-host', channel: 'rc', published: '2026-12-11T00:00:00Z', sha256: 'f'.repeat(64) };
function envelope(fields: Record<string, unknown> = {}, signed = true) {
  const bytes = Buffer.from(JSON.stringify({ ...payload, ...fields }));
  return Buffer.from(JSON.stringify({ key: channel.keyId, payload: bytes.toString('base64'),
    signature: (signed ? sign(null, bytes, privateKey) : Buffer.alloc(64)).toString('base64') }));
}

const login = { name: 'installer', uid: '1000', home: '/home/installer' };
async function fromCatalogue(sha256: string) {
  const candidate = await readNativeHostCatalogue(async url => String(url).includes('/channels/rc/') ?
    new Response(new Uint8Array(envelope({ sha256 }))) : new Response(null, { status: 404 }),
  { channel: 'rc', platform: selection.platform, clientVersion: input.clientVersion },
  name => ({ ...channel, name, root: `/channels/${name}` }));
  assert(candidate);
  return candidate;
}

test('fetch setup pins the exact signed catalogue candidate and ordinary login in both fixed invocations', async () => {
  const candidate = await fromCatalogue(payload.sha256);
  const prepare = rootFetchSetup(channel);
  const plan = prepare(candidate, login, input.clientVersion);
  assert(Object.isFrozen(plan) && Object.isFrozen(plan.passwordArgv) && Object.isFrozen(plan.nonInteractiveArgv));
  assert.deepEqual(plan.passwordArgv.slice(-10, -1), ['rc', selection.version, selection.platform, selection.minClient, payload.sha256,
    candidate.url, login.name, login.uid, login.home]);
  for (const invalid of [
    { ...candidate, sha256: '0'.repeat(64) }, { ...candidate, channel: channelOf('release') },
    { ...candidate, channel: { ...channel, origin: 'https://other.invalid' } },
    { ...candidate, channel: { ...channel, keyId: 'another-key' } },
    { ...candidate, selection: { ...selection, platform: 'linux/arm64' } as const },
    { ...candidate, selection: { ...selection, version: '0.3.0-rc.6' } },
    { ...candidate, envelope: envelope({}, false) }, { ...candidate, envelope: Buffer.from(JSON.stringify(payload)) },
    ...[{ kind: 'bundle' }, { schema: 2 }, { sha256: null }, { sha256: payload.sha256 + '\n' }, { minClient: undefined },
      { minClient: '0.3.0-rc.3' }, { channel: 'release' }, { channel: 'dev' }].map(fields => ({ ...candidate, envelope: envelope(fields) })),
    ...['0.3.0-rc.5-local.20261211T0930', '0.3.0-rc.5.dev.1'].map(version => ({ ...candidate, selection: { ...selection, version }, envelope: envelope({ version }) })),
    { ...candidate, envelope: envelope({ published: '2026-02-30T00:00:00Z' }) },
    ...[candidate.url.replace('/rc/', '/release/'), candidate.url.replace('/bundle/', '/other/'),
      candidate.url.replace('https://', 'http://'), candidate.url.replace('https://', 'https://user@'),
      candidate.url + '?q=1', candidate.url + '#fragment'].map(url => ({ ...candidate, url })),
  ]) assert.throws(() => prepare(invalid, login, input.clientVersion));
  assert.throws(() => rootFetchSetup(channelOf('rc'))(candidate, login, input.clientVersion));
  assert.throws(() => rootFetchSetup({ ...channel, name: 'dev' }));
  assert.throws(() => prepare(candidate, login, '0.3.0-rc.3'));
  for (const invalid of [{ ...login, uid: '0' }, { ...login, uid: '01000' }, { ...login, uid: '4294967295' },
    { ...login, home: '/home/../installer' }, { ...login, home: '/home/installer\n' }, { ...login, name: 'root' }]) {
    assert.throws(() => prepare(candidate, invalid, input.clientVersion));
  }
});

const runtime = 'inert runtime fixture';
const hostop = 'inert hostop fixture';
function archive(dir: string, options: { metadata?: unknown; link?: boolean; missing?: boolean; duplicate?: boolean; mode?: number } = {}) {
  const tree = mkdtempSync(join(dir, 'tree-'));
  const files = { '.release.json': JSON.stringify(options.metadata ?? selection), 'runtime/bin/node': runtime, 'hostop/hostop.mjs': hostop };
  const members = Object.keys(files).filter(path => !(options.missing && path === 'hostop/hostop.mjs'));
  for (const path of members) {
    const file = join(tree, path);
    mkdirSync(dirname(file), { recursive: true });
    if (options.link && path === 'hostop/hostop.mjs') symlinkSync('../runtime/bin/node', file);
    else {
      writeFileSync(file, files[path as keyof typeof files]);
      chmodSync(file, path === 'runtime/bin/node' ? options.mode ?? 0o755 : 0o644);
    }
  }
  if (options.duplicate) members.push('runtime/bin/node');
  const result = spawnSync('/usr/bin/tar', ['--format=ustar', '-cf', '-', '-C', tree, ...members], { env: { LC_ALL: 'C' } });
  assert.equal(result.status, 0, result.stderr?.toString());
  return result.stdout;
}

const fetchHarness = String.raw`
import os, pathlib, pwd, resource, subprocess, sys, tarfile, types
base, scenario, fixture_archive = sys.argv[1:4]
sys.argv = [sys.argv[0], *sys.argv[4:]]
real_uid = os.getuid()
assert real_uid != 0 and os.geteuid() != 0
real_lstat = os.lstat

def lstat(path, *args, **kwargs):
    info = real_lstat(path, *args, **kwargs)
    path = pathlib.Path(os.fsdecode(path))
    values = list(info)
    if pathlib.Path(base) in path.parents and info.st_uid == real_uid:
        values[4] = 0
    if path == pathlib.Path(base) or path in pathlib.Path(base).parents:
        values[0] &= ~0o022
        values[4] = 0
    return os.stat_result(values)
os.lstat = lstat
os.getuid = os.geteuid = lambda: real_uid if scenario == "no-root" else 0
os.uname = lambda: types.SimpleNamespace(sysname="Linux", machine="aarch64" if scenario == "wrong-platform" else "x86_64")
pwd.getpwnam = lambda name: types.SimpleNamespace(pw_name="other" if scenario == "wrong-name" else name,
    pw_uid=1001 if scenario == "wrong-uid" else 1000, pw_dir="/home/other" if scenario == "wrong-home" else "/home/installer")
if scenario in ("digest", "redirect", "http-error", "timeout", "too-large", "curl-error"):
    def premature_tar(*args, **kwargs):
        print("premature archive open", file=sys.stderr)
        raise AssertionError()
    tarfile.open = premature_tar

def fake_run(argv, **kwargs):
    assert sys.stdin.buffer.read() == b""
    if argv[0] != "/usr/bin/curl":
        stage = pathlib.Path(argv[0]).parents[2]
        assert stage.parent == pathlib.Path(base) / "parent"
        assert stat_mode(stage) == 0o700 and stat_mode(stage / "archive.tar") == 0o600
        assert pathlib.Path(argv[0]).read_text() == "inert runtime fixture"
        assert pathlib.Path(argv[1]).read_text() == "inert hostop fixture"
        assert stat_mode(argv[0]) == 0o700 and stat_mode(argv[1]) == 0o600
        assert argv[2:] == ["root-setup", "--account", "installer", "--remote"]
        assert kwargs == dict(cwd="/", env=dict(PATH="/usr/sbin:/usr/bin:/sbin:/bin", HOME="/", LANG="C.UTF-8", SUDO_UID="1000"),
                             stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        return types.SimpleNamespace(returncode=2 if scenario == "call-fails" else 0)
    assert argv == ["/usr/bin/curl", "-q", "--silent", "--fail", "--proto", "=https", "--max-redirs", "0",
        "--proxy", "", "--noproxy", "*", "--globoff", "--connect-timeout", "15", "--max-time", "300",
        "--max-filesize", str(512 * 1024 * 1024), "--write-out", "%{stderr}%{http_code}", "--", sys.argv[6]]
    out = kwargs.pop("stdout")
    child_limit = kwargs.pop("preexec_fn")
    assert kwargs == dict(stdin=subprocess.DEVNULL, stderr=subprocess.PIPE, timeout=305, env={})
    resource.getrlimit = lambda kind: (resource.RLIM_INFINITY, resource.RLIM_INFINITY)
    applied = []
    resource.setrlimit = lambda kind, bounds: applied.append((kind, bounds))
    child_limit()
    assert applied == [(resource.RLIMIT_FSIZE, (512 * 1024 * 1024, resource.RLIM_INFINITY))]
    file = pathlib.Path(out.name)
    assert file.parent.parent == pathlib.Path(base) / "parent"
    assert stat_mode(file.parent) == 0o700 and stat_mode(file) == 0o600
    assert list(file.parent.iterdir()) == [file]
    print("fake download", flush=True)
    if scenario == "timeout":
        raise subprocess.TimeoutExpired(argv, 305)
    out.write(pathlib.Path(fixture_archive).read_bytes())
    if scenario == "too-large":
        out.truncate(512 * 1024 * 1024 + 1)
    return types.SimpleNamespace(returncode=1 if scenario == "curl-error" else 0,
        stderr=b"302" if scenario == "redirect" else b"404" if scenario == "http-error" else b"200")

def stat_mode(path):
    return real_lstat(path).st_mode & 0o777
subprocess.run = fake_run
`;

test('private HTTPS copy is verified before extracting and using only fixed staging entries', { skip: process.platform !== 'linux' }, async t => {
  const root = process.getuid?.() === 0;
  const dir = mkdtempSync(join(root ? '/tmp' : tmpdir(), 'client-root-fetch-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const anchor = join(dir, 'parent');
  mkdirSync(anchor, { mode: 0o700 });
  writeFileSync(join(anchor, 'unrelated'), 'leave alone');
  if (root) for (const path of [dir, anchor]) chownSync(path, 65534, 65534);
  const good = archive(dir, { metadata: { ...selection, commit: 'a'.repeat(40) } });
  const run = async (bytes: Buffer, scenario: string, sha256 = digest(bytes), changeIndex?: number, change?: string) => {
    const { passwordArgv, receipt } = rootFetchSetup(channel)(await fromCatalogue(sha256), login, input.clientVersion);
    const inputs = passwordArgv.slice(-10);
    if (changeIndex !== undefined) inputs[changeIndex] = change!;
    const program = passwordArgv[10]!.replace('"/var/lib"', JSON.stringify(anchor));
    const fixture = join(dir, 'fixture.tar');
    writeFileSync(fixture, bytes, { mode: 0o644 });
    const result = spawnSync('/usr/bin/python3', ['-I', '-S', '-c', fetchHarness + program,
      dir, scenario, fixture, ...inputs], { ...(root && { uid: 65534, gid: 65534 }), cwd: '/',
      env: { SUDO_UID: scenario === 'wrong-sudo' ? '1001' : '1000', https_proxy: 'https://fixture.invalid' },
      input: 'inert input fixture\n', encoding: 'utf8', timeout: 10_000 });
    assert.ifError(result.error);
    assert.deepEqual(readdirSync(anchor), ['unrelated']);
    return { ...result, receipt };
  };
  const ok = await run(good, 'ok');
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(ok.stdout, 'fake download\n' + ok.receipt);
  for (const scenario of ['no-root', 'wrong-name', 'wrong-uid', 'wrong-home', 'wrong-sudo', 'wrong-platform']) {
    const result = await run(good, scenario);
    assert.equal(result.status, 1, result.stderr);
    assert.equal(result.stdout, '');
  }
  for (const [index, value] of [[0, 'release'], [5, 'https://other.invalid/whatever.tar']] as const) {
    const result = await run(good, 'ok', digest(good), index, value);
    assert.equal(result.status, 1, result.stderr);
    assert.equal(result.stdout, '');
  }
  for (const [bytes, scenario, reason, sha256] of [
    [good, 'redirect', 'download failed'], [good, 'http-error', 'download failed'], [good, 'curl-error', 'download failed'],
    [good, 'timeout', 'download timed out'], [good, 'too-large', 'archive too large'], [good, 'call-fails', 'bundled root-setup failed'],
    [good, 'digest', 'digest mismatch', digest(Buffer.from('other archive'))],
    [archive(dir, { link: true }), 'invalid', 'invalid native archive layout'],
    [archive(dir, { duplicate: true }), 'invalid', 'invalid native archive layout'],
    [archive(dir, { missing: true }), 'invalid', 'missing native archive entry'],
    [good.subarray(0, 6 * 512), 'invalid', 'invalid native archive terminator'],
    [Buffer.concat([good, Buffer.alloc(512, 1)]), 'invalid', 'invalid native archive terminator'],
    [archive(dir, { mode: 0o644 }), 'invalid', 'invalid native archive layout'],
    [archive(dir, { metadata: { ...selection, minClient: '0.3.0-rc.3' } }), 'invalid', 'metadata mismatch'],
  ] as const) {
    const result = await run(bytes, scenario, sha256);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, new RegExp(`^root-setup: [^\\n]*${reason}\\n$`));
    assert.equal(result.stdout, 'fake download\n');
  }
  chmodSync(anchor, 0o777);
  assert.match((await run(good, 'ok')).stderr, /staging ancestry/);
  chmodSync(anchor, 0o700);
  renameSync(anchor, join(dir, 'other-parent'));
  symlinkSync('other-parent', anchor);
  assert.match((await run(good, 'ok')).stderr, /staging ancestry/);
});
