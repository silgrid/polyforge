import { createHash } from 'node:crypto';
import { X509Certificate } from 'node:crypto';
import { parseHostCert } from '@polyforge/host';

export const ACCEPT = 0;
export const REJECT = -2;
export const CHROMIUM = -3;

const maxDepth = 4;

export function certSha256(cert: string): string {
  return createHash('sha256').update(new X509Certificate(cert).raw).digest('hex');
}

export type ChainCertificate = { data: string; issuerCert?: ChainCertificate };

export function certificateChain(certificate: ChainCertificate | undefined): string[] {
  const chain: string[] = [];
  for (let next = certificate; next && typeof next.data === 'string' && chain.length < maxDepth; next = next.issuerCert) {
    if (chain.includes(next.data)) break;
    chain.push(next.data);
  }
  return chain;
}

export function verdict(cert: string | undefined, request: { certificate: ChainCertificate }): number {
  const pinned = cert === undefined ? undefined : parseHostCert(cert);
  if (!pinned) return CHROMIUM;
  const [leaf] = certificateChain(request.certificate);
  try { return leaf && new X509Certificate(leaf).raw &&
    createHash('sha256').update(new X509Certificate(leaf).raw).digest('base64url') === pinned.pin ? ACCEPT : REJECT; }
  catch { return REJECT; }
}
