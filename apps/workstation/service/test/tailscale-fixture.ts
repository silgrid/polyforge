// A Tailscale release for the 对外访问 tests (tailscale-install.ts, host-remote.ts): a PF_STATION_TAILSCALE_PKGS mirror
// directory with the index, a signing-key bundle signed by a root key made here, and a tarball holding
// fixtures/tailscale-fake.mjs as tailscale_<version>_amd64/{tailscale,tailscaled}, its .sha256 and its distsign
// signature over blake2s256(tarball) ‖ uint64le(length). `roots` are the root keys to pin instead of Tailscale's.
import { execFileSync } from 'node:child_process';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const fake = readFileSync(new URL('./fixtures/tailscale-fake.mjs', import.meta.url), 'utf8');

/** The fake client's text: this node in its first line, `version` what it reports. */
export function fakeClient(version: string): string {
  return `#!${process.execPath}\n${fake.replaceAll('__VERSION__', version)}`;
}

/** Puts the fake client for `version` in <state>/tailscale/bin/<version>/, and `current` naming it unless told not to. */
export function installFake(state: string, version: string, { current = true }: { current?: boolean } = {}): void {
  const bin = join(state, 'tailscale', 'bin', version);
  mkdirSync(bin, { recursive: true, mode: 0o700 });
  for (const name of ['tailscale', 'tailscaled']) {
    writeFileSync(join(bin, name), fakeClient(version), { mode: 0o755 });
    chmodSync(join(bin, name), 0o755);
  }
  if (current) writeFileSync(join(state, 'tailscale', 'current'), `${version}\n`, { mode: 0o600 });
}

const raw = (key: KeyObject) => Buffer.from(key.export({ format: 'jwk' }).x!, 'base64url');
const pem = (type: string, key: KeyObject) => `-----BEGIN ${type}-----\n${raw(key).toString('base64')}\n-----END ${type}-----\n`;

/**
 * What the mirror serves wrong: `tarball` one flipped byte with a matching .sha256 (only the signature catches it),
 * `sha` another .sha256, `root` a bundle signed by a root that is not pinned, `index` an index naming another file,
 * `reports` binaries that report another version.
 */
export type Tamper = 'tarball' | 'sha' | 'root' | 'index' | 'reports';

export function tailscaleRelease(version: string, { tamper }: { tamper?: Tamper } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'pf-ts-release-'));
  const file = `tailscale_${version}_amd64.tgz`;
  const root = generateKeyPairSync('ed25519');
  const signing = generateKeyPairSync('ed25519');
  const build = join(dir, '.build');
  const inner = join(build, `tailscale_${version}_amd64`);
  mkdirSync(join(inner, 'systemd'), { recursive: true });
  for (const name of ['tailscale', 'tailscaled']) writeFileSync(join(inner, name), fakeClient(tamper === 'reports' ? '9.9.9' : version), { mode: 0o755 });
  writeFileSync(join(inner, 'systemd', 'tailscaled.service'), '[Unit]\n');
  // Big enough for several chunks of progress.
  execFileSync('dd', ['if=/dev/urandom', `of=${join(inner, 'LICENSE')}`, 'bs=65536', 'count=4'], { stdio: 'ignore' });
  execFileSync('tar', ['-czf', join(dir, file), '-C', build, `tailscale_${version}_amd64`]);
  rmSync(build, { recursive: true, force: true });
  let tarball = readFileSync(join(dir, file));
  const signedBundle = pem('SIGNING PUBLIC KEY', signing.publicKey);
  const length = Buffer.alloc(8);
  length.writeBigUInt64LE(BigInt(tarball.length));
  const signature = sign(null, Buffer.concat([createHash('blake2s256').update(tarball).digest(), length]), signing.privateKey);
  if (tamper === 'tarball') {
    tarball = Buffer.from(tarball);
    tarball[tarball.length >> 1] ^= 1;
    writeFileSync(join(dir, file), tarball);
  }
  const sha256 = createHash('sha256').update(tarball).digest('hex');
  writeFileSync(join(dir, `${file}.sha256`), tamper === 'sha' ? '0'.repeat(64) : sha256);
  writeFileSync(join(dir, `${file}.sig`), signature);
  writeFileSync(join(dir, 'distsign.pub'), signedBundle);
  const signer = tamper === 'root' ? generateKeyPairSync('ed25519').privateKey : root.privateKey;
  writeFileSync(join(dir, 'distsign.pub.sig'), sign(null, Buffer.from(signedBundle), signer));
  writeFileSync(join(dir, 'stable.json'), JSON.stringify({
    Tarballs: { 386: `tailscale_${version}_386.tgz`, amd64: tamper === 'index' ? 'evil.tgz' : file, arm64: `tailscale_${version}_arm64.tgz` },
    TarballsVersion: version, MacZipsVersion: version,
  }));
  return { dir, file, version, size: tarball.length, sha256, roots: [raw(root.publicKey).toString('base64')],
    cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}
