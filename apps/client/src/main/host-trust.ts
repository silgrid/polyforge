// How a remote host's page partition (main/index.ts remoteSession) reaches its host: through this Mac's system
// proxy (the default) or directly, as saved for that host; and, for a host installed over HTTPS through SSH, which
// certificates it accepts beyond the system's. Caddy signs such a host with its own internal CA (README of
// apps/workstation, HTTPS 与外层代理); the app reads that CA's root certificate over SSH (remote-install.ts) and trusts
// it in that host's partition only: a certificate issued under it, for the host's own name, at the time of the
// handshake. Nothing goes into the keychain, and no other partition (the other hosts, this Mac's host, the launcher)
// trusts it. Anything else is left to Chromium's own verification.
import { X509Certificate } from 'node:crypto';
import { isIP } from 'node:net';

/** 'system': this Mac's proxy settings, as Chromium reads them; 'direct': no proxy for this host. */
export type ProxyMode = 'system' | 'direct';
/** One remote host's network settings: its proxy mode and, for an HTTPS host installed over SSH, its CA (PEM). */
export type HostNetwork = { proxy: ProxyMode; ca?: string };

/** Caddy's root.crt is one P-256 or RSA certificate, well under this. */
export const MAX_CA_BYTES = 16 * 1024;
/** Leaf, Caddy's intermediate, perhaps one more: a longer chain is not one Caddy serves. */
const maxDepth = 4;
const serverAuth = '1.3.6.1.5.5.7.3.1';
const pemBlock = /-----BEGIN CERTIFICATE-----\r?\n[A-Za-z0-9+/=\r\n]+?-----END CERTIFICATE-----/g;

/** A verify proc's answers (Electron session.setCertificateVerifyProc): 0 accepts; -3 leaves it to Chromium's own check. */
export const ACCEPT = 0;
export const CHROMIUM = -3;

/**
 * A host's CA as root.crt holds it: exactly one PEM certificate, and a CA (basicConstraints CA:TRUE). The PEM as found
 * (line ends made \n, one trailing \n) and its SHA-256 fingerprint ('AB:CD:…'), or undefined for anything else.
 */
export function hostCa(text: unknown): { pem: string; fingerprint: string } | undefined {
  if (typeof text !== 'string' || text.length > MAX_CA_BYTES) return undefined;
  const blocks = text.match(pemBlock) ?? [];
  if (blocks.length !== 1 || text.replace(pemBlock, '').trim()) return undefined;
  try {
    const certificate = new X509Certificate(blocks[0]);
    if (!certificate.ca) return undefined;
    return { pem: `${blocks[0].replace(/\r\n/g, '\n')}\n`, fingerprint: certificate.fingerprint256 };
  } catch { return undefined; }
}

function current(certificate: X509Certificate, now: Date): boolean {
  return new Date(certificate.validFrom) <= now && now <= new Date(certificate.validTo);
}

/** The name Chromium verifies: an IP address without the brackets of its URL form, else the DNS name, lowercase. */
function bare(hostname: string): string {
  return hostname.replace(/^\[(.*)\]$/, '$1').toLowerCase();
}

/**
 * Whether `chain` (PEM, the server's certificate first, then the certificates it sent) is a server certificate for
 * `hostname` issued under `ca`, valid at `now`: the leaf is no CA, names `hostname` (a DNS name, or an IP address in its
 * subjectAltName), allows server authentication, and every link up to a certificate `ca` signed is signed by the next,
 * itself a CA. Anything unreadable is false.
 */
export function issuedUnder(hostname: string, chain: readonly string[], ca: string, now: Date = new Date()): boolean {
  try {
    const root = new X509Certificate(ca);
    const certificates = chain.slice(0, maxDepth).map(pem => new X509Certificate(pem));
    const [leaf] = certificates;
    const name = bare(hostname);
    if (!leaf || leaf.ca || !root.ca || !current(root, now)) return false;
    if (isIP(name) ? leaf.checkIP(name) === undefined : leaf.checkHost(name) === undefined) return false;
    if (leaf.keyUsage && !leaf.keyUsage.includes(serverAuth)) return false;
    for (let index = 0; index < certificates.length; index++) {
      const certificate = certificates[index];
      if (!current(certificate, now)) return false;
      if (certificate.checkIssued(root) && certificate.verify(root.publicKey)) return true;
      const issuer = certificates[index + 1];
      if (!issuer?.ca || !certificate.checkIssued(issuer) || !certificate.verify(issuer.publicKey)) return false;
    }
    return false;
  } catch { return false; }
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

/** The parts of an Electron Session a host partition's settings use. */
export type PartitionSession = {
  setProxy(config: { mode: ProxyMode }): Promise<void>;
  setCertificateVerifyProc(proc: ((request: { hostname: string; certificate: ChainCertificate },
    callback: (result: number) => void) => void) | null): void;
  closeAllConnections(): Promise<void>;
};

/**
 * A handshake in a partition of `origin` that trusts `ca`: accepted when the certificate is issued under it for the
 * origin's own host name; anything else (no CA, another name, another CA) is Chromium's to decide: a certificate this
 * Mac trusts, or a refusal.
 */
export function verdict(origin: string, ca: string | undefined, request: { hostname: string; certificate: ChainCertificate }): number {
  const host = URL.parse(origin)?.hostname;
  if (!ca || !host || bare(request.hostname) !== bare(host)) return CHROMIUM;
  return issuedUnder(request.hostname, certificateChain(request.certificate), ca) ? ACCEPT : CHROMIUM;
}

/**
 * The remote host partitions. A partition belongs to one origin and one CA (or none) for good: Electron's network
 * service caches every verify proc's verdicts per partition, and a new proc does not clear them, so main/index.ts
 * names a host's partition after its origin and its CA's fingerprint, and a host whose CA changes moves to a partition
 * of its own. The proxy mode is the host's as `proxy` reads it before each use (prepare), applied again on a change.
 */
export class HostPartitions {
  private readonly proxy: (origin: string) => ProxyMode;
  private readonly prepared = new WeakMap<PartitionSession, { proxy?: ProxyMode; applied: Promise<void> }>();

  constructor(proxy: (origin: string) => ProxyMode) {
    this.proxy = proxy;
  }

  /**
   * Before a request in `origin`'s partition `profile`, which trusts `ca` beyond the system's: its verify proc (once, the
   * partition's first use fixes its CA) and its proxy mode; resolves once applied.
   */
  prepare(profile: PartitionSession, origin: string, ca?: string): Promise<void> {
    let state = this.prepared.get(profile);
    if (!state) {
      profile.setCertificateVerifyProc((request, callback) => callback(verdict(origin, ca, request)));
      state = { applied: Promise.resolve() };
      this.prepared.set(profile, state);
    }
    const proxy = this.proxy(origin);
    if (state.proxy !== proxy) {
      state.proxy = proxy;
      state.applied = state.applied.then(() => profile.setProxy({ mode: proxy }));
    }
    return state.applied;
  }

  /** After `origin`'s proxy mode changed: applied, and the partition's open connections closed, so its page reconnects at once. */
  async changed(profile: PartitionSession, origin: string, ca?: string): Promise<void> {
    await this.prepare(profile, origin, ca);
    await profile.closeAllConnections();
  }
}
