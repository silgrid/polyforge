// What a remote host's partition trusts beyond the system's: the certificate pinned when the host was added, by
// fingerprint alone. No name and no system root is consulted, so a host keeps working under another address, and a rotated
// certificate is not trusted until it is read again.
import { createHash } from 'node:crypto';
import { X509Certificate } from 'node:crypto';
import { parseHostCert } from '@polyforge/host';

/** Electron session.setCertificateVerifyProc's answers; CHROMIUM leaves it to Chromium. */
export const ACCEPT = 0;
export const REJECT = -2;
export const CHROMIUM = -3;

const maxDepth = 4;

/** Over the DER, lowercase hex: the partition name's suffix. */
export function certSha256(cert: string): string {
  return createHash('sha256').update(new X509Certificate(cert).raw).digest('hex');
}

export type ChainCertificate = { data: string; issuerCert?: ChainCertificate };

/** The server's certificate, then each issuer it has, a loop cut. */
export function certificateChain(certificate: ChainCertificate | undefined): string[] {
  const chain: string[] = [];
  for (let next = certificate; next && typeof next.data === 'string' && chain.length < maxDepth; next = next.issuerCert) {
    if (chain.includes(next.data)) break;
    chain.push(next.data);
  }
  return chain;
}

/** Without a pin (this Mac's host, plain http) the answer is Chromium's own. */
export function verdict(cert: string | undefined, request: { certificate: ChainCertificate }): number {
  const pinned = cert === undefined ? undefined : parseHostCert(cert);
  if (!pinned) return CHROMIUM;
  const [leaf] = certificateChain(request.certificate);
  try { return leaf && new X509Certificate(leaf).raw &&
    createHash('sha256').update(new X509Certificate(leaf).raw).digest('base64url') === pinned.pin ? ACCEPT : REJECT; }
  catch { return REJECT; }
}
