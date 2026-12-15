// How a remote host's page partition (main/index.ts remoteSession) reaches its host: through this Mac's system proxy
// (the default) or directly, as saved for that host, and which certificate it accepts beyond the system's: the one read
// over SSH when the host was installed, pinned by fingerprint (host-trust.ts). Nothing goes into the keychain, and no
// other partition (the other hosts, this Mac's host, the launcher) trusts it.

import { verdict } from './host-trust.ts';
import type { ChainCertificate } from './host-trust.ts';

/** 'system': this Mac's proxy settings, as Chromium reads them; 'direct': no proxy for this host. */
export type ProxyMode = 'system' | 'direct';

/** Whether `origin` is a host on the tailnet (*.ts.net): the saved-host list's way of telling a tailnet row from a directly reachable one. */
export function isTailnetOrigin(origin: string): boolean {
  if (!origin.startsWith('https://')) return false;
  try { return new URL(origin).hostname.endsWith('.ts.net'); }
  catch { return false; }
}

/** The parts of an Electron Session a host partition's proxy and pinned certificate use. */
export type PartitionSession = {
  setProxy(config: { mode: ProxyMode }): Promise<void>;
  setCertificateVerifyProc(proc: ((request: { hostname: string; certificate: ChainCertificate },
    callback: (result: number) => void) => void) | null): void;
  closeAllConnections(): Promise<void>;
};

/**
 * The remote host partitions. A partition belongs to one origin and one pinned certificate (or none) for good: Electron's
 * network service caches every verify proc's verdicts per partition, and a new proc does not clear them, so main/index.ts
 * names a host's partition after its origin and its certificate's SHA-256, and a host whose certificate changes (a
 * readdress with rotation) moves to a partition of its own. The proxy mode is the host's as `proxy` reads it before
 * each use (prepare), applied again on a change.
 */
export class HostPartitions {
  private readonly proxy: (origin: string) => ProxyMode;
  private readonly prepared = new WeakMap<PartitionSession, { mode?: ProxyMode; applied: Promise<void> }>();

  constructor(proxy: (origin: string) => ProxyMode) {
    this.proxy = proxy;
  }

  /**
   * Before a request in `origin`'s partition `profile`, which trusts `cert` beyond the system's: its verify proc (once,
   * the partition's first use fixes its pin) and its proxy mode; resolves once applied.
   */
  prepare(profile: PartitionSession, origin: string, cert?: string): Promise<void> {
    let state = this.prepared.get(profile);
    if (!state) {
      profile.setCertificateVerifyProc((request, callback) => callback(verdict(cert, request)));
      state = { applied: Promise.resolve() };
      this.prepared.set(profile, state);
    }
    const proxy = this.proxy(origin);
    if (state.mode === undefined || state.mode !== proxy) {
      state.mode = proxy;
      state.applied = state.applied.then(() => profile.setProxy({ mode: proxy }));
    }
    return state.applied;
  }

  /** After `origin`'s proxy mode changed: applied, and the partition's open connections closed, so its page reconnects at once. */
  async changed(profile: PartitionSession, origin: string, cert?: string): Promise<void> {
    await this.prepare(profile, origin, cert);
    await profile.closeAllConnections();
  }
}
