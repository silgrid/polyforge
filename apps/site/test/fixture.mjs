// Usage: node fixture.mjs DIR [file size sha256 version] writes key.pem, dev.pem and manifest.json, prints the key id.
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export function makeKey(channel = 'dev') {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const der = publicKey.export({ type: 'spki', format: 'der' });
  return { publicKey, privateKey, publicPem: publicKey.export({ type: 'spki', format: 'pem' }), keyId: `${channel}-${createHash('sha256').update(der).digest('hex').slice(0, 16)}` };
}

export function envelope(key, payload, { keyId = key.keyId } = {}) {
  const bytes = Buffer.from(typeof payload === 'string' ? payload : JSON.stringify(payload));
  return JSON.stringify({ key: keyId, payload: bytes.toString('base64'), signature: sign(null, bytes, key.privateKey).toString('base64') });
}

export function macPayload(overrides = {}) {
  return { schema: 2, kind: 'mac-app', channel: 'rc', version: '0.3.0-dev.25', published: '2026-12-02T10:20:00Z', arch: 'arm64',
    file: 'Polyforge-0.3.0-dev.25-arm64.zip', size: 344095016, sha256: '86a3fb710a6524bce1191810847b8f22c6513383453fcb957d194b9ace1c593e',
    dmg: { file: 'Polyforge-0.3.0-dev.25-arm64.dmg', size: 345678901, sha256: 'd3'.repeat(32) },
    baseLevel: 0, minMacOS: '14.0', signing: 'adhoc', ...overrides };
}

export function androidPayload(overrides = {}) {
  return { schema: 2, kind: 'android-apk', channel: 'rc', version: '0.3.0-dev.25.s0', published: '2026-12-02T10:20:00Z',
    versionCode: 1, versionName: '0.3.0-s0', minSdk: 26, abi: 'arm64-v8a', signing: 'debug',
    certSha256: '9097144f68c7155c0da5c63069dcbe150bff0e39ed9a2ce7ccc1f5e2fb2eecf1',
    file: 'polyforge-android-0.3.0-dev.25.s0+1-arm64.apk', size: 11471750,
    sha256: '8cec47169a2e7cc3d46d4a3faa92bd5d54aa9bb60cb89b943f12b69c748e2a43', ...overrides };
}

export function linuxClientPayload(overrides = {}) {
  const version = overrides.version ?? '0.3.0-rc.5';
  return { schema: 2, kind: 'linux-client', channel: 'rc', version, published: '2026-12-12T03:00:00Z', platform: 'linux/amd64',
    file: `Polyforge-${version}-linux-amd64.tar.gz`, size: 123456789, sha256: 'c4'.repeat(32), ...overrides };
}

export function windowsClientPayload(overrides = {}) {
  const version = overrides.version ?? '0.3.0-rc.6';
  return { schema: 2, kind: 'windows-client', channel: 'rc', version, published: '2026-12-29T03:00:00Z', platform: 'windows/amd64',
    file: `Polyforge-${version}-windows-amd64.exe`, size: 112345678, sha256: 'b6'.repeat(32), ...overrides };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const [dir, file, size, sha256, version] = process.argv.slice(2);
  mkdirSync(dir, { recursive: true });
  const key = makeKey();
  const overrides = file ? { file, size: Number(size), sha256, version } : {};
  writeFileSync(join(dir, 'key.pem'), key.privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  writeFileSync(join(dir, 'dev.pem'), key.publicPem);
  writeFileSync(join(dir, 'manifest.json'), envelope(key, macPayload(overrides)));
  console.log(key.keyId);
}
