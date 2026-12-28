import { execFile } from 'node:child_process';
import { X509Certificate, createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';

/** hostop passes its own call(). */
export type HostCertRun = (file: string, args: readonly string[], timeoutMs?: number) =>
  Promise<{ code: number; stdout: string; stderr: string }>;

export type HostCert = { certPath: string; keyPath: string; pem: string; pin: string; fingerprint256: string };

export function hostTlsPaths(state: string): { dir: string; cert: string; key: string } {
  const dir = join(state, 'host', 'tls');
  return { dir, cert: join(dir, 'server.crt'), key: join(dir, 'server.key') };
}

/** Exactly one certificate; it need not be a CA. Undefined when it does not parse. */
export function parseHostCert(text: string): { pem: string; pin: string; fingerprint256: string } | undefined {
  const blocks = text.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g);
  if (!blocks || blocks.length !== 1) return undefined;
  const pem = `${blocks[0].replace(/\r\n/g, '\n').replace(/\s+$/, '')}\n`;
  let cert: X509Certificate;
  try { cert = new X509Certificate(pem); } catch { return undefined; }
  return { pem, pin: createHash('sha256').update(cert.raw).digest('base64url'), fingerprint256: cert.fingerprint256 };
}

// The system's openssl: the Bundle carries none, so a missing command is the host's setup to fix.
const opensslRun: HostCertRun = (file, args, timeoutMs) => new Promise((resolve, reject) => {
  execFile(file, args, { timeout: timeoutMs ?? 30_000 }, (error, stdout, stderr) => {
    if (error && error.code === 'ENOENT') reject(new Error(`${file} is not installed`));
    else if (error && typeof error.code !== 'number') reject(new Error(`${file} did not finish (${String(error.code)})`));
    else resolve({ code: error ? (error.code as number) : 0, stdout: String(stdout), stderr: String(stderr) });
  });
});

// A SAN entry never holds a port; the caller's address may.
const hostOf = (address: string) => address.replace(/:\d{1,5}$/, '');
const isIPv4 = (host: string) => /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host);

/**
 * A pair that is there and parses is kept, so a reinstall or repair does not sign again; `renew` always signs a new
 * one. The old pair stays until the new one is signed. Throws when openssl is missing or fails.
 */
export async function ensureHostCert(state: string, options: { address: string; run?: HostCertRun; renew?: boolean }): Promise<HostCert> {
  const { dir, cert: certPath, key: keyPath } = hostTlsPaths(state);
  const existing = !options.renew && [certPath, keyPath].every(existsSync) ? parseHostCert(readFileSync(certPath, 'utf8')) : undefined;
  if (existing) return { certPath, keyPath, ...existing };
  const host = hostOf(options.address);
  const san = `${isIPv4(host) ? `IP:${host}` : `DNS:${host}`},DNS:localhost,IP:127.0.0.1`;
  const run = options.run ?? opensslRun;
  mkdirSync(dir, { recursive: true });
  // Beside the pair, so both renames stay on one filesystem.
  const tmp = await mkdtemp(join(dir, '.gen-'));
  try {
    const out = await run('openssl', [
      // iOS Safari only trusts a server cert valid for at most 825 days and with an EKU.
      'req', '-x509', '-newkey', 'rsa:2048', '-sha256', '-days', '800', '-nodes',
      '-keyout', join(tmp, 'server.key'), '-out', join(tmp, 'server.crt'),
      '-subj', `/CN=${host}`, '-addext', `subjectAltName=${san}`,
      '-addext', 'extendedKeyUsage=serverAuth',
      '-addext', 'basicConstraints=critical,CA:TRUE',
      '-addext', 'keyUsage=critical,digitalSignature,keyEncipherment,keyCertSign',
    ]);
    if (out.code !== 0) throw new Error(`openssl req exited ${out.code}: ${out.stderr.trim()}`);
    const fresh = parseHostCert(readFileSync(join(tmp, 'server.crt'), 'utf8'));
    if (!fresh) throw new Error('openssl req wrote a certificate that does not parse');
    chmodSync(join(tmp, 'server.key'), 0o600);
    chmodSync(join(tmp, 'server.crt'), 0o600);
    try {
      renameSync(join(tmp, 'server.key'), keyPath);
      renameSync(join(tmp, 'server.crt'), certPath);
    } catch (error) {
      // A half pair reads as missing: leave none behind.
      rmSync(keyPath, { force: true });
      rmSync(certPath, { force: true });
      throw error;
    }
    return { certPath, keyPath, ...fresh };
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}
