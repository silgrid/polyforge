import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { channelOf } from '../src/main/channel.ts';
import { rootSetupAdapter } from '../src/main/root-setup-staging.ts';

const { privateKey, publicKey } = generateKeyPairSync('ed25519');
const channel = { ...channelOf('rc'), keyId: 'isolated-fixture', publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString() };
const approval = rootSetupAdapter(channel);
const selection = { version: '0.3.0-rc.5', platform: 'linux/amd64', minClient: '0.3.0-rc.4' } as const;
const input = { selection, clientVersion: '0.3.0-rc.5', account: 'installer', remote: true };
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const payload = { ...selection, schema: 1, kind: 'native-host', channel: 'rc', published: '2026-12-11T00:00:00Z', sha256: 'f'.repeat(64) };
function envelope(fields: Record<string, unknown> = {}, signed = true) {
  const bytes = Buffer.from(JSON.stringify({ ...payload, ...fields }));
  return Buffer.from(JSON.stringify({ key: channel.keyId, payload: bytes.toString('base64'),
    signature: (signed ? sign(null, bytes, privateKey) : Buffer.alloc(64)).toString('base64') }));
}

test('main selects exactly one signed native artifact, never a dev or legacy manifest', () => {
  const argv = approval({ ...input, envelope: envelope() });
  assert.deepEqual(argv.slice(0, 7), ['/usr/bin/sudo', '-k', '--', '/usr/bin/python3', '-I', '-S', '-c']);
  assert.deepEqual(argv.slice(8), [selection.version, selection.platform, selection.minClient, payload.sha256, 'installer', '1']);
  assert(Object.isFrozen(argv));
  assert.equal(approval({ ...input, remote: false, envelope: envelope() }).at(-1), '0');
  for (const fields of [{ version: '0.3.0-rc.6' }, { platform: 'linux/arm64' }, { minClient: '0.3.0-rc.3' },
    { minClient: undefined }, { channel: 'release' }, { channel: 'dev' }, { kind: 'bundle' }, { schema: 2 },
    { sha256: null }, { sha256: payload.sha256 + '\n' }]) {
    assert.throws(() => approval({ ...input, envelope: envelope(fields) }));
  }
  assert.throws(() => approval({ ...input, envelope: envelope({}, false) }), /signature/);
  assert.throws(() => approval({ ...input, envelope: Buffer.from(JSON.stringify(payload)) }));
  assert.throws(() => rootSetupAdapter(channelOf('rc'))({ ...input, envelope: envelope() }));
  assert.throws(() => rootSetupAdapter({ ...channel, name: 'dev' }));
  for (const version of ['0.3.0-rc.5-local.20261211T0930', '0.3.0-rc.5.dev.1']) {
    const dev = { ...selection, version };
    assert.throws(() => approval({ ...input, selection: dev, envelope: envelope(dev) }));
  }
  assert.throws(() => approval({ ...input, clientVersion: '0.3.0-rc.3', envelope: envelope() }), /client version/);
  for (const account of ['root', '-root', 'bad account', 'installer\n']) {
    assert.throws(() => approval({ ...input, account, envelope: envelope() }));
  }
});

const runtime = 'inert runtime fixture';
const hostop = 'inert hostop fixture';
function archive(dir: string, options: { metadata?: unknown; link?: boolean; missing?: boolean; mode?: number } = {}) {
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
  const result = spawnSync('/usr/bin/tar', ['--format=ustar', '-cf', '-', '-C', tree, ...members], { env: { LC_ALL: 'C' } });
  assert.equal(result.status, 0, result.stderr?.toString());
  return result.stdout;
}

// Only the fixture has a substitute for UID, NSS, parent location and the final process launch.
const harness = `
import os, pathlib, pwd, subprocess, sys, tarfile, types
base, scenario = sys.argv[1:3]
sys.argv = [sys.argv[0], *sys.argv[3:]]
real_lstat = os.lstat
uid = os.getuid()
def lstat(path, *args, **kwargs):
    info = real_lstat(path, *args, **kwargs)
    path = pathlib.Path(os.fsdecode(path))
    if pathlib.Path(base) in path.parents and info.st_uid == uid:
        values = list(info)
        values[4] = 0
        return os.stat_result(values)
    if path == pathlib.Path(base) or path in pathlib.Path(base).parents:
        values = list(info)
        values[0] &= ~0o022
        values[4] = 0
        return os.stat_result(values)
    return info
os.lstat = lstat
os.getuid = os.geteuid = lambda: 1000 if scenario == "non-root" else 0
os.uname = lambda: types.SimpleNamespace(sysname="Linux", machine="aarch64" if scenario == "wrong-platform" else "x86_64")
pwd.getpwnam = lambda name: types.SimpleNamespace(pw_name=name, pw_uid=1001 if scenario == "wrong-account" else 1000)
if scenario == "digest":
    def premature_tar(*args, **kwargs):
        print("premature archive open", file=sys.stderr)
        raise AssertionError()
    tarfile.open = premature_tar

def fake_run(argv, **kwargs):
    stage = pathlib.Path(argv[0]).parents[2]
    assert stage.parent == pathlib.Path(base) / "parent"
    assert stage.stat().st_mode & 0o777 == 0o700
    assert (stage / "archive.tar").stat().st_mode & 0o777 == 0o600
    assert pathlib.Path(argv[0]).read_text() == "inert runtime fixture"
    assert pathlib.Path(argv[1]).read_text() == "inert hostop fixture"
    assert argv[2:] == ["root-setup", "--account", "installer", "--remote"]
    assert kwargs == dict(cwd="/", env=dict(PATH="/usr/sbin:/usr/bin:/sbin:/bin", HOME="/", LANG="C.UTF-8", SUDO_UID="1000"),
                         stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    print("fake root-setup called", flush=True)
    return types.SimpleNamespace(returncode=2 if scenario == "call-fails" else 0)
subprocess.run = fake_run
`;

test('bootstrap consumes an isolated copied archive and only launches its verified staged entrypoints', { skip: process.platform !== 'linux' }, t => {
  const dir = mkdtempSync(join(tmpdir(), 'client-root-setup-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const anchor = join(dir, 'parent');
  mkdirSync(anchor, { mode: 0o700 });
  writeFileSync(join(anchor, 'unrelated'), 'leave alone');
  const good = archive(dir);
  const run = (bytes: Buffer, scenario: string, sha256 = digest(bytes)) => {
    const argv = approval({ ...input, envelope: envelope({ sha256 }) });
    assert.equal(argv[7]!.split('"/var/lib"').length, 2);
    const python = argv[7]!.replace('"/var/lib"', JSON.stringify(anchor));
    const result = spawnSync(argv[3]!, [...argv.slice(4, 7), harness + python, dir, scenario, ...argv.slice(8)], {
      env: scenario === 'no-approval' ? {} : { SUDO_UID: '1000', NODE_OPTIONS: '--fixture-must-not-inherit' }, input: bytes,
      encoding: 'utf8', timeout: 10_000,
    });
    assert.ifError(result.error);
    assert.deepEqual(readdirSync(anchor), ['unrelated']);
    return result;
  };
  const ok = run(good, 'ok');
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(ok.stdout, 'fake root-setup called\n');
  assert.equal(run(good, 'call-fails').status, 1);
  for (const [bytes, scenario, sha256] of [
    [good, 'digest', digest(Buffer.from('not the copied bytes'))], [good, 'non-root'], [good, 'wrong-account'],
    [good, 'no-approval'], [good, 'wrong-platform'], [archive(dir, { link: true }), 'invalid'],
    [archive(dir, { missing: true }), 'invalid'], [archive(dir, { mode: 0o644 }), 'invalid'],
    ...Object.entries({ version: '0.3.0-rc.6', platform: 'linux/arm64', minClient: '0.3.0-rc.3' }).map(([key, value]) =>
      [archive(dir, { metadata: { ...selection, [key]: value } }), 'invalid'] as const),
  ] as const) {
    const result = run(bytes, scenario, sha256);
    assert.equal(result.status, 1, result.stderr);
    assert.equal(result.stdout, '');
    if (scenario === 'digest') assert.equal(result.stderr, 'root-setup: archive digest mismatch\n');
  }
  chmodSync(anchor, 0o777);
  assert.match(run(good, 'invalid').stderr, /staging ancestry/);
  chmodSync(anchor, 0o700);
  renameSync(anchor, join(dir, 'other-parent'));
  symlinkSync('other-parent', anchor);
  assert.match(run(good, 'invalid').stderr, /staging ancestry/);
});
