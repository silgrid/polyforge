import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, generateKeyPairSync, verify } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createEnvelope, keyIdFor } from '../../../apps/workstation/channel/envelope.mjs';
import { openEnvelope } from '../../../packages/shared/src/envelope.ts';

const cli = fileURLToPath(new URL('../native-envelope.mjs', import.meta.url));
const pack = fileURLToPath(new URL('../../../apps/workstation/bundle/native-package.mjs', import.meta.url));
const published = '2026-12-01T01:02:03Z';
const minClient = '0.3.0-rc.4';
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const node = (args, input) => spawnSync(process.execPath, args, { input, encoding: 'utf8' });

function fixture(t, { arch = 'amd64', version = '0.3.0-rc.5', channel = 'rc' } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'pf-native-envelope-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const put = (name, bytes) => {
    const path = join(root, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, bytes);
    return path;
  };
  const elf = Buffer.alloc(64);
  elf.set([0x7f, 69, 76, 70, 2, 1, 1]);
  elf.writeUInt16LE(2, 16);
  elf.writeUInt16LE(arch === 'amd64' ? 62 : 183, 18);
  elf.writeUInt32LE(1, 20);
  put('pf-artifact/pf', `console.log(JSON.stringify({version: '${version}', commit: '${'a'.repeat(40)}'}));\n`);
  put('pf-artifact/workflows/develop/workflow.yaml', 'name: develop\n');
  put('pf-artifact/workflows/_shared/example', 'shared');
  for (const skill of ['polyforge', 'output-format']) put(`pf-artifact/skills/${skill}/SKILL.md`, 'skill');
  put('pf-artifact/aihub', elf);
  put('runtime/bin/node', elf);
  put('runtime/LICENSE', 'license');
  put('web/index.html', '<html>native envelope fixture</html>');
  put('web/assets/test.js', 'void 0');
  const packed = node([pack, '--unsigned', '--version', version, '--min-client', minClient, '--arch', arch,
    '--pf-artifact', join(root, 'pf-artifact'), '--aihub-sha256', sha256(elf), '--runtime', join(root, 'runtime'),
    '--web', join(root, 'web'), '--hostop', put('hostop.mjs', 'export {};'), '--out', join(root, 'out')]);
  assert.equal(packed.status, 0, packed.stderr);
  const tar = packed.stdout.trim();
  const digest = readFileSync(`${tar}.sha256`, 'utf8').split(' ')[0];
  assert.equal(digest, sha256(readFileSync(tar)));
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const pub = put('public.pem', publicKey.export({ type: 'spki', format: 'pem' }));
  const manifest = join(root, 'manifest.json');
  const options = { tar, channel, version, platform: `linux/${arch}`, 'min-client': minClient, 'public-key': pub };
  const args = values => Object.entries(values).flatMap(([key, value]) => [`--${key}`, value]);
  return {
    tar, put, manifest, publicKey,
    payload: { schema: 1, kind: 'native-host', channel, version, published, platform: options.platform, minClient, sha256: digest },
    sign(overrides = {}, key = privateKey) {
      return node([cli, 'sign', ...args({ ...options, published, sha256: digest, out: manifest, ...overrides })],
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

for (const selection of [{ arch: 'amd64', version: '0.3.0-rc.5', channel: 'rc' }, { arch: 'arm64', version: '0.3.0', channel: 'release' }]) {
  test(`pack, sign and verify native host for ${selection.channel}/${selection.arch}`, t => {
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
    assert.deepEqual(JSON.parse(checked.stdout), f.payload);
    refused(f.sign(), /already exists|EEXIST/);
    assert.deepEqual(readFileSync(f.manifest), bytes);
  });
}

test('signing refuses tar bytes, layout or release selection that do not match', t => {
  const f = fixture(t);
  const bytes = readFileSync(f.tar);
  const offset = bytes.indexOf('native envelope fixture');
  assert.ok(offset >= 0);
  bytes[offset] ^= 1;
  const tar = f.put('tampered.tar', bytes);
  for (const [overrides, reason] of [
    [{ tar }, /SHA-256 mismatch/],
    [{ tar, sha256: sha256(bytes) }, /tree manifest mismatch/],
    [{ version: '0.3.0-rc.6' }, /metadata mismatch/],
    [{ platform: 'linux/arm64' }, /metadata mismatch/],
    [{ 'min-client': '0.3.0-rc.3' }, /metadata mismatch/],
    [{ platform: 'darwin/arm64' }, /platform/],
    [{ version: '0.3.0-rc.5.dev.1' }, /version/],
    [{ channel: 'dev' }, /channel/],
    [{ channel: 'test' }, /channel/],
    [{ published: '2026-02-30T01:02:03Z' }, /published/],
    [{ sha256: '0'.repeat(63) }, /SHA-256/],
  ]) {
    refused(f.sign(overrides), reason);
    assert.equal(existsSync(f.manifest), false);
  }
  refused(f.sign({}, generateKeyPairSync('ed25519').privateKey), /public key|key mismatch/);
  assert.equal(existsSync(f.manifest), false);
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
    [{ components: [] }, /payload fields/],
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
  refused(f.check({ tar, envelope: f.record({ ...f.payload, sha256: sha256(bytes) }) }), /tree manifest mismatch/);
  refused(f.check({ platform: 'linux/arm64', envelope: f.record({ ...f.payload, platform: 'linux/arm64' }) }), /metadata mismatch/);
});
