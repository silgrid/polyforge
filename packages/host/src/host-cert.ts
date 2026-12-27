import { execFile } from 'node:child_process';
import { X509Certificate, createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';

/** 一次 openssl 调用的形状；hostop 传它的 call()，测试传替身。 */
export type HostCertRun = (file: string, args: readonly string[], timeoutMs?: number) =>
  Promise<{ code: number; stdout: string; stderr: string }>;

export type HostCert = { certPath: string; keyPath: string; pem: string; pin: string; fingerprint256: string };

/** 证书目录：<state>/host/tls，cert/key 两个文件名固定。 */
export function hostTlsPaths(state: string): { dir: string; cert: string; key: string } {
  const dir = join(state, 'host', 'tls');
  return { dir, cert: join(dir, 'server.crt'), key: join(dir, 'server.key') };
}

/** 校验并归一一段 PEM（恰一证书，不要求 CA）；解析不了返回 undefined。 */
export function parseHostCert(text: string): { pem: string; pin: string; fingerprint256: string } | undefined {
  const blocks = text.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g);
  if (!blocks || blocks.length !== 1) return undefined;
  const pem = `${blocks[0].replace(/\r\n/g, '\n').replace(/\s+$/, '')}\n`;
  let cert: X509Certificate;
  try { cert = new X509Certificate(pem); } catch { return undefined; }
  return { pem, pin: createHash('sha256').update(cert.raw).digest('base64url'), fingerprint256: cert.fingerprint256 };
}

// The system's openssl only: no binary rides the Bundle, so a missing command is the host's setup to fix.
const opensslRun: HostCertRun = (file, args, timeoutMs) => new Promise((resolve, reject) => {
  execFile(file, args, { timeout: timeoutMs ?? 30_000 }, (error, stdout, stderr) => {
    if (error && error.code === 'ENOENT') reject(new Error(`${file} is not installed`));
    else if (error && typeof error.code !== 'number') reject(new Error(`${file} did not finish (${String(error.code)})`));
    else resolve({ code: error ? (error.code as number) : 0, stdout: String(stdout), stderr: String(stderr) });
  });
});

// A SAN entry is an address or a name, never a port; the address the caller holds may still carry one.
const hostOf = (address: string) => address.replace(/:\d{1,5}$/, '');
const isIPv4 = (host: string) => /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host);

/**
 * 两文件都在且可解析 → 原样返回（「不存在才生成」，重装/修复不重签）。
 * 任一缺失或解析失败 → 用 openssl 重新生成整对（临时文件 + chmod 0600 + rename 到位），
 * SAN 按 options.address 生成；renew 时总是重新生成，签成之前旧的一对不动。openssl 不可用或退出非零 → 抛 Error（调用方映射错误码）。
 */
export async function ensureHostCert(state: string, options: { address: string; run?: HostCertRun; renew?: boolean }): Promise<HostCert> {
  const { dir, cert: certPath, key: keyPath } = hostTlsPaths(state);
  const existing = !options.renew && [certPath, keyPath].every(existsSync) ? parseHostCert(readFileSync(certPath, 'utf8')) : undefined;
  if (existing) return { certPath, keyPath, ...existing };
  const host = hostOf(options.address);
  const san = `${isIPv4(host) ? `IP:${host}` : `DNS:${host}`},DNS:localhost,IP:127.0.0.1`;
  const run = options.run ?? opensslRun;
  mkdirSync(dir, { recursive: true });
  // Generate beside the pair so both renames stay on one filesystem.
  const tmp = await mkdtemp(join(dir, '.gen-'));
  try {
    const out = await run('openssl', [
      // iOS Safari requires a trustable server cert: ≤825-day validity and an EKU, so no 10-year self-sign.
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
      // A half pair reads as missing, so the next run signs a whole new pair; leave none behind.
      rmSync(keyPath, { force: true });
      rmSync(certPath, { force: true });
      throw error;
    }
    return { certPath, keyPath, ...fresh };
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}
