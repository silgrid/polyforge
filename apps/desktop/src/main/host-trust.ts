// What a remote host's partition (main/index.ts) trusts beyond the system's: the certificate its station was installed
// with, read over SSH (remote-install.ts) and saved with the host. The partition's verify proc answers only by
// fingerprint: the leaf's SHA-256 equals the pinned certificate's → accept; anything else → reject — a rotated
// certificate is not trusted until it is read again. No name and no system root is consulted, so a host keeps working
// under another address; a partition without a pinned certificate leaves the answer to Chromium.
import { createHash } from 'node:crypto';
import { X509Certificate } from 'node:crypto';
import { parseHostCert } from '@polyforge/host';

/** A verify proc's answers (Electron session.setCertificateVerifyProc): 0 accepts, -2 refuses, -3 leaves it to Chromium. */
export const ACCEPT = 0;
export const REJECT = -2;
export const CHROMIUM = -3;

/** A certificate chain never grows past this; the pinned kind (one self-signed certificate) is one link anyway. */
const maxDepth = 4;

/** The pinned certificate's SHA-256 as the partition name's suffix knows it: lowercase hex of the DER; '' when unreadable. */
export function certSha256(cert: string): string {
  return createHash('sha256').update(new X509Certificate(cert).raw).digest('hex');
}

/** Electron's Certificate as far as the chain goes: its PEM and the certificate that issued it. */
export type ChainCertificate = { data: string; issuerCert?: ChainCertificate };

/** The PEM chain Chromium hands a verify proc: the server's certificate, then each issuer it has, a loop cut. */
export function certificateChain(certificate: ChainCertificate | undefined): string[] {
  const chain: string[] = [];
  for (let next = certificate; next && typeof next.data === 'string' && chain.length < maxDepth; next = next.issuerCert) {
    if (chain.includes(next.data)) break;
    chain.push(next.data);
  }
  return chain;
}

/**
 * A handshake in a partition pinned to `cert` (the saved PEM, `parseHostCert`'s normalized form): accepted when the
 * leaf the server sent has the pinned certificate's SHA-256, refused when it has any other's. Without a pin
 * (this Mac's host, a tailnet one, plain http) the answer is Chromium's own.
 */
export function verdict(cert: string | undefined, request: { certificate: ChainCertificate }): number {
  const pinned = cert === undefined ? undefined : parseHostCert(cert);
  if (!pinned) return CHROMIUM;
  const [leaf] = certificateChain(request.certificate);
  try { return leaf && new X509Certificate(leaf).raw &&
    createHash('sha256').update(new X509Certificate(leaf).raw).digest('base64url') === pinned.pin ? ACCEPT : REJECT; }
  catch { return REJECT; }
}
