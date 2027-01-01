import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, generateKeyPairSync, verify } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createEnvelope, keyIdFor } from '../lib/envelope.mjs';
import { openEnvelope } from '../../../packages/contract/src/envelope.ts';

const cli = fileURLToPath(new URL('../native-envelope.mjs', import.meta.url));
const stage = fileURLToPath(new URL('../vm/lib/stage.mjs', import.meta.url));
const channelTool = fileURLToPath(new URL('../vm/files/pf-channel', import.meta.url));
const envelopeApi = fileURLToPath(new URL('../lib/envelope.mjs', import.meta.url));
const pack = fileURLToPath(new URL('../../../apps/station/bundle/native-package.mjs', import.meta.url));
const published = '2026-12-01T01:02:03Z';
const minClient = '0.3.0-rc.4';
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const node = (args, input) => spawnSync(process.execPath, args, { input, encoding: 'utf8' });

function fixture(t, { os = 'linux', arch = os === 'darwin' ? 'arm64' : 'amd64', version = '0.3.0-rc.5',
  channel = 'rc', keys = generateKeyPairSync('ed25519') } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'pf-native-envelope-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const put = (name, bytes) => {
    const path = join(root, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, bytes);
    return path;
  };
  put('pf-artifact/pf', `console.log(JSON.stringify({version: '${version}', commit: '${'a'.repeat(40)}'}));\n`);
  put('pf-artifact/workflows/develop/LANE.md', '---\nlane: develop\nformat: 1\n---\n');
  put('pf-artifact/workflows/_shared/example', 'shared');
  for (const part of ['common', 'ticket']) put(`pf-artifact/workflows/_butler/${part}.md`, `handbook ${part}`);
  for (const skill of ['polyforge', 'output-format', 'lane-authoring', 'ticket-talk', 'polyforge-feedback', 'project-onboarding', 'agent-authoring', 'skill-authoring', 'automation-authoring']) put(`pf-artifact/skills/${skill}/SKILL.md`, 'skill');
  put('pf-artifact/aihub', `${os}/${arch} aihub`);
  put('runtime/bin/node', `${os}/${arch} node`);
  if (os === 'darwin') put('pf-artifact/pf-pty', 'pf-pty');
  put('runtime/LICENSE', 'license');
  put('web/index.html', '<html>native envelope fixture</html>');
  put('web/assets/test.js', 'void 0');
  put('tailscale/tailscale', 'tailscale');
  put('tailscale/tailscaled', 'tailscaled');
  put('tailscale/LICENSE', 'license');
  const packed = node([pack, '--unsigned', '--version', version, '--min-client', minClient, '--os', os, '--arch', arch,
    '--pf-artifact', join(root, 'pf-artifact'), '--runtime', join(root, 'runtime'),
    '--tailscale', join(root, 'tailscale'), '--web', join(root, 'web'),
    '--hostop', put('hostop.mjs', 'export {};'), '--out', join(root, 'out')]);
  assert.equal(packed.status, 0, packed.stderr);
  const tar = packed.stdout.trim();
  const digest = readFileSync(`${tar}.sha256`, 'utf8').split(' ')[0];
  assert.equal(digest, sha256(readFileSync(tar)));
  const { publicKey, privateKey } = keys;
  const pub = put('public.pem', publicKey.export({ type: 'spki', format: 'pem' }));
  const manifest = join(root, 'manifest.json');
  const options = { tar, channel, version, platform: `${os}/${arch}`, 'min-client': minClient, 'public-key': pub };
  const contentDigest = channel === 'dev' ? 'a'.repeat(64) : undefined;
  const args = values => Object.entries(values).filter(([, value]) => value !== undefined).flatMap(([key, value]) => [`--${key}`, value]);
  return {
    root, tar, put, manifest, pub, publicKey,
    payload: { schema: 1, kind: 'native-host', channel, version, published,
      ...(contentDigest ? { contentDigest } : {}), platform: options.platform, minClient, sha256: digest },
    sign(overrides = {}, key = privateKey) {
      return node([cli, 'sign', ...args({ ...options, published, sha256: digest, out: manifest,
        ...(contentDigest ? { 'content-digest': contentDigest } : {}), ...overrides })],
        key.export({ type: 'pkcs8', format: 'pem' }));
    },
    check(overrides = {}) { return node([cli, 'verify', ...args({ ...options, envelope: manifest, ...overrides })]); },
    record(payload, name = 'dev') { return put('other.json', createEnvelope(Buffer.from(JSON.stringify(payload)), privateKey, name)); },
  };
}

function refused(result, reason) {
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, reason);
  assert.equal(result.stdout, '');
}

for (const selection of [
  { os: 'linux', arch: 'amd64', version: '0.3.0-rc.5', channel: 'rc' },
  { os: 'linux', arch: 'arm64', version: '0.3.0', channel: 'release' },
  { os: 'darwin', arch: 'arm64', version: '0.3.0-rc.5', channel: 'rc' },
  { os: 'darwin', arch: 'arm64', version: '0.3.0', channel: 'release' },
  { os: 'linux', arch: 'amd64', version: '0.3.0-dev.20261217.1', channel: 'dev' },
  { os: 'darwin', arch: 'arm64', version: '0.3.0-dev.20261217.1', channel: 'dev' },
]) {
  test(`pack, sign and verify native host for ${selection.channel}/${selection.os}/${selection.arch}`, t => {
    const f = fixture(t, selection);
    const signed = f.sign();
    assert.equal(signed.status, 0, signed.stderr);
    const bytes = readFileSync(f.manifest);
    assert.deepEqual(Object.keys(JSON.parse(bytes)).sort(), ['key', 'payload', 'signature']);
    const { channel, version } = selection;
    assert.deepEqual(openEnvelope(bytes, { keyId: keyIdFor(f.publicKey, 'dev'), channel, kind: 'native-host', version },
      (payload, signature) => verify(null, payload, f.publicKey, signature)), f.payload);
    const checked = f.check();
    assert.equal(checked.status, 0, checked.stderr);
    assert.equal(checked.stdout, Buffer.from(JSON.parse(bytes).payload, 'base64').toString('utf8'));
    refused(f.sign(), /already exists|EEXIST/);
    assert.deepEqual(readFileSync(f.manifest), bytes);
  });
}

test('signing refuses tar bytes or release selection that do not match', t => {
  const f = fixture(t);
  const bytes = readFileSync(f.tar);
  const offset = bytes.indexOf('native envelope fixture');
  assert.ok(offset >= 0);
  bytes[offset] ^= 1;
  const tar = f.put('tampered.tar', bytes);
  for (const [overrides, reason] of [
    [{ tar }, /SHA-256 mismatch/],
    [{ version: '0.3.0-rc.6' }, /metadata mismatch/],
    [{ platform: 'linux/arm64' }, /metadata mismatch/],
    [{ 'min-client': '0.3.0-rc.3' }, /metadata mismatch/],
    [{ platform: 'darwin/arm64' }, /metadata mismatch/],
    [{ platform: 'darwin/amd64' }, /supported native host platform/],
    [{ version: '0.3.0-rc.5.dev.1' }, /version/],
    [{ version: '0.3.0-dev.20261217.1' }, /version/],
    [{ channel: 'dev' }, /dev host version/],
    [{ channel: 'stable' }, /channel/],
    [{ published: '2026-02-30T01:02:03Z' }, /published/],
    [{ sha256: '0'.repeat(63) }, /SHA-256/],
  ]) {
    refused(f.sign(overrides), reason);
    assert.equal(existsSync(f.manifest), false);
  }
});

test('the rehearsal channel test signs under its own key name', t => {
  const f = fixture(t, { channel: 'test' });
  const signed = f.sign();
  assert.equal(signed.status, 0, signed.stderr);
  assert.equal(JSON.parse(readFileSync(f.manifest)).key, keyIdFor(f.publicKey, 'test'));
  const checked = f.check();
  assert.equal(checked.status, 0, checked.stderr);
});

test('dev channel takes only dev versions and rc takes only stable or rc', t => {
  const dev = fixture(t, { channel: 'dev', version: '0.3.0-dev.20261217.1' });
  const signed = dev.sign();
  assert.equal(signed.status, 0, signed.stderr);
  assert.equal(dev.check().status, 0);
  const rcWithDev = fixture(t, { channel: 'rc', version: '0.3.0-dev.20261217.1' });
  refused(rcWithDev.sign(), /stable or RC host version/);
  const devWithRc = fixture(t, { channel: 'dev', version: '0.3.0-rc.5' });
  refused(devWithRc.sign(), /dev host version/);
});

test('dev signing accepts an optional valid content digest and verify checks its format when present', t => {
  const dev = fixture(t, { channel: 'dev', version: '0.3.0-dev.20261217.1' });
  refused(dev.sign({ 'content-digest': 'A'.repeat(64) }), /--content-digest/);
  refused(dev.sign({ 'content-digest': 'a'.repeat(63) }), /--content-digest/);
  assert.equal(dev.sign().status, 0);
  const payload = JSON.parse(Buffer.from(JSON.parse(readFileSync(dev.manifest)).payload, 'base64').toString('utf8'));
  assert.equal(payload.contentDigest, 'a'.repeat(64));
  refused(dev.check({ envelope: dev.record({ ...dev.payload, contentDigest: 'bad' }, 'dev') }), /contentDigest/);
  const { contentDigest, ...withoutDigest } = dev.payload;
  assert.equal(dev.check({ envelope: dev.record(withoutDigest, 'dev') }).status, 0);
  const bare = fixture(t, { channel: 'dev', version: '0.3.0-dev.20261217.1' });
  assert.equal(bare.sign({ 'content-digest': undefined }).status, 0);
  const barePayload = JSON.parse(Buffer.from(JSON.parse(readFileSync(bare.manifest)).payload, 'base64').toString('utf8'));
  assert.equal('contentDigest' in barePayload, false);
  assert.equal(bare.check().status, 0);
  const rc = fixture(t);
  assert.equal(rc.sign().status, 0);
  const rcPayload = JSON.parse(Buffer.from(JSON.parse(readFileSync(rc.manifest)).payload, 'base64').toString('utf8'));
  assert.equal('contentDigest' in rcPayload, false);
});

test('validation requires pinned signature, native kind and exact selection and tar bytes', t => {
  const f = fixture(t);
  const good = f.sign();
  assert.equal(good.status, 0, good.stderr);
  const outer = JSON.parse(readFileSync(f.manifest));
  const signature = Buffer.from(outer.signature, 'base64');
  signature[0] ^= 1;
  outer.signature = signature.toString('base64');
  refused(f.check({ envelope: f.put('bad-signature.json', JSON.stringify(outer)) }), /signature does not verify/);
  refused(f.check({ envelope: f.put('unsigned.json', JSON.stringify(f.payload)) }), /exactly key, payload, signature/);
  refused(f.check({ 'public-key': f.put('another-public.pem', generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' })) }), /not this public key/);
  refused(f.check({ envelope: f.record(f.payload, 'other') }), /expected dev-/);
  for (const [delta, reason] of [
    [{ kind: 'bundle', schema: 2 }, /kind/],
    [{ schema: 2 }, /schema/],
    [{ channel: 'release' }, /channel/],
    [{ version: '0.3.0-rc.6' }, /version/],
    [{ platform: 'linux/arm64' }, /platform/],
    [{ minClient: '0.3.0-rc.3' }, /minClient/],
    [{ sha256: f.payload.sha256.toUpperCase() }, /SHA-256/],
    [{ sha256: '0'.repeat(64) }, /SHA-256 mismatch/],
  ]) {
    refused(f.check({ envelope: f.record({ ...f.payload, ...delta }) }), reason);
  }
  const bytes = readFileSync(f.tar);
  const offset = bytes.indexOf('native envelope fixture');
  assert.ok(offset >= 0);
  bytes[offset] ^= 1;
  const tar = f.put('tampered.tar', bytes);
  refused(f.check({ tar }), /SHA-256 mismatch/);
  refused(f.check({ platform: 'linux/arm64', envelope: f.record({ ...f.payload, platform: 'linux/arm64' }) }), /metadata mismatch/);
});

function buildHost(f, keys, mirror, overrides = {}, selection = {}) {
  const { channel, version, platform } = f.payload;
  const item = { kind: 'native-host', platform, minClient, file: f.tar, envelope: f.manifest,
    ...(f.payload.contentDigest ? { contentDigest: f.payload.contentDigest } : {}), ...overrides };
  const input = f.put('items.json', JSON.stringify({ channel, version, items: [item], ...selection }));
  const out = join(f.root, 'staged');
  const run = `20261201T010203Z-native-${version.replaceAll('.', '-')}`;
  const result = node([stage, 'build', '--input', input, '--mirror', mirror, '--out', out, '--run', run,
    '--envelope', envelopeApi, '--key-name', 'dev', '--public-key', f.pub, '--published', published],
    keys.privateKey.export({ type: 'pkcs8', format: 'pem' }));
  return { result, out, run };
}

function success(result) {
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

for (const os of ['linux', 'darwin']) {
  test(`${os} tar and original envelope survive promote, verify, retain and revert on a mirror copy`,
    t => mirrorReferences(t, os));
}

function mirrorReferences(t, os) {
  const keys = generateKeyPairSync('ed25519');
  const first = fixture(t, { keys, os });
  const next = fixture(t, { keys, os, version: '0.3.0-rc.6' });
  const mirror = join(first.root, 'mirror');
  const copy = join(first.root, 'mirror-copy');
  mkdirSync(mirror);
  const channel = (root, args, input) => success(spawnSync('python3', ['-I', channelTool, ...args], {
    input, encoding: 'utf8', env: { ...process.env, PF_CHANNEL_ROOT: root, PF_VM_CHECK_STATE: join(root, 'no-selfcheck') },
  }));
  const slug = os === 'darwin' ? 'darwin-arm64' : 'linux-amd64';
  const series = `bundle/${slug}`;
  const base = `dl/channels/rc/${series}`;
  const pathFor = v => `${base}/${v}/polyforge-host-${v}-${slug}.tar`;
  const promote = (f, root) => {
    const bytes = readFileSync(f.record(f.payload), 'utf8');
    f.put('manifest.json', JSON.stringify(JSON.parse(bytes), null, 2) + '\n');
    const { result, out, run } = buildHost(f, keys, root);
    success(result);
    const v = f.payload.version, rel = pathFor(v);
    const upload = join(out, 'upload');
    const manifest = readFileSync(f.manifest);
    assert.deepEqual(readFileSync(join(upload, 'files', rel)), readFileSync(f.tar));
    for (const name of ['manifest.json', `manifest-${v}.json`]) {
      assert.deepEqual(readFileSync(join(upload, 'files', base, name)), manifest);
    }
    const plan = JSON.parse(readFileSync(join(upload, 'PROMOTE.json')));
    assert.deepEqual(plan.items.find(item => item.path === rel), { path: rel, sha256: f.payload.sha256, size: readFileSync(f.tar).length });
    const incoming = join(root, 'incoming', run);
    mkdirSync(dirname(incoming), { recursive: true });
    cpSync(upload, incoming, { recursive: true });
    channel(root, ['promote', run, '--dry-run']);
    channel(root, ['promote', run, '--confirm', v]);
  };
  promote(first, mirror);
  cpSync(mirror, copy, { recursive: true });
  const status = root => channel(root, ['status', '--json', '--verify']);
  const before = status(copy);
  promote(next, copy);
  assert.deepEqual(JSON.parse(status(mirror)).channels, JSON.parse(before).channels);
  const verifyTree = () => node([stage, 'verify-tree', '--root', copy, '--channel', 'rc', '--envelope', envelopeApi, '--public-key', first.pub]);
  success(verifyTree());
  const retain = () => JSON.parse(success(node([stage, 'retain', '--root', copy, '--channel', 'rc'])));
  const kept = retain();
  const prune = JSON.parse(channel(copy, ['prune', 'rc', '--dry-run']));
  assert.deepEqual(prune.retained, kept.retained);
  for (const f of [first, next]) {
    const rel = pathFor(f.payload.version);
    assert.ok(kept.keep.includes(rel));
    assert.ok(!prune.delete.includes(rel));
    assert.deepEqual(readFileSync(join(copy, rel)), readFileSync(f.tar));
  }
  channel(copy, ['revert', 'rc', '--snapshot', '-', '--confirm', sha256(before)], before);
  assert.deepEqual(retain().live, { [series]: first.payload.version });
  assert.deepEqual(readFileSync(join(copy, base, 'manifest.json')), readFileSync(first.manifest));
  success(verifyTree());
  const archive = join(copy, pathFor(first.payload.version));
  rmSync(archive);
  writeFileSync(archive, readFileSync(next.tar));
  refused(verifyTree(), /missing or wrong bytes/);
}

test('stage refuses incorrect native envelopes, selections or tar bytes without creating an upload', t => {
  const keys = generateKeyPairSync('ed25519');
  const f = fixture(t, { keys });
  success(f.sign());
  const badSignature = JSON.parse(readFileSync(f.manifest));
  const sig = Buffer.from(badSignature.signature, 'base64');
  sig[0] ^= 1;
  badSignature.signature = sig.toString('base64');
  const tampered = readFileSync(f.tar);
  const offset = tampered.indexOf('native envelope fixture');
  assert.ok(offset >= 0);
  tampered[offset] ^= 1;
  const file = f.put('changed.tar', tampered);
  const record = delta => f.record({ ...f.payload, ...delta });
  for (const [overrides, selection, reason] of [
    [{ envelope: f.put('bad-signature.json', JSON.stringify(badSignature)) }, {}, /signature does not verify/],
    [{ platform: 'linux/arm64' }, {}, /platform/],
    [{ platform: 'darwin/arm64' }, {}, /native-host platform mismatch/],
    [{ minClient: '0.3.0-rc.3' }, {}, /minClient/],
    [{}, { channel: 'release' }, /channel/],
    [{}, { version: '0.3.0-rc.6' }, /version/],
    [{ file }, {}, /SHA-256 mismatch/],
  ]) {
    const { result, out } = buildHost(f, keys, join(f.root, 'empty'), overrides, selection);
    refused(result, reason);
    assert.equal(existsSync(out), false);
  }
  const { result, out } = buildHost(f, keys, join(f.root, 'empty'), { envelope: record({ kind: 'bundle' }) });
  refused(result, /kind/);
  assert.equal(existsSync(out), false);
});

test('stage validates contentDigest format and native-host items must match the signed payload', t => {
  const keys = generateKeyPairSync('ed25519');
  const f = fixture(t, { keys, channel: 'dev', version: '0.3.0-dev.20261217.1' });
  assert.equal(f.sign().status, 0);
  const empty = join(f.root, 'empty');
  refused(buildHost(f, keys, empty, { contentDigest: 'bad' }).result, /invalid contentDigest/);
  refused(buildHost(f, keys, empty, { contentDigest: 'b'.repeat(64) }).result, /native-host contentDigest mismatch/);
  success(buildHost(f, keys, empty).result);
  const payload = JSON.parse(readFileSync(join(f.root, 'staged', 'payloads', 'bundle-linux-amd64-manifest-0.3.0-dev.20261217.1.json')));
  assert.equal(payload.contentDigest, 'a'.repeat(64));
});

test('Darwin sign, verify and stage reject a wrong selection', t => {
  const keys = generateKeyPairSync('ed25519');
  const f = fixture(t, { os: 'darwin', keys });
  const wrong = 'linux/arm64';
  refused(f.sign({ platform: wrong }), /metadata mismatch/);
  assert.equal(existsSync(f.manifest), false);
  refused(f.check({ envelope: f.record(f.payload), platform: wrong }), /Signed platform/);
  for (const [field, flag, value] of [['version', 'version', '0.3.0-rc.6'], ['minClient', 'min-client', '0.3.0-rc.3']]) {
    const envelope = f.record({ ...f.payload, [field]: value });
    refused(f.check({ envelope, [flag]: value }), /metadata mismatch/);
  }
  const { result, out } = buildHost(f, keys, join(f.root, 'empty'), { platform: wrong, envelope: f.record(f.payload) });
  refused(result, /native-host platform mismatch/);
  assert.equal(existsSync(out), false);
});
