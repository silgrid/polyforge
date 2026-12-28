// A remote host's page partition reaches it through this Mac's system proxy or directly, as saved for that host, and
// accepts beyond the system's certificates only the one pinned by fingerprint (host-trust.ts). Nothing goes into the
// keychain, and no other partition trusts it.

import { verdict } from './host-trust.ts';
import type { ChainCertificate } from './host-trust.ts';

export type ProxyMode = 'system' | 'direct';

export function isTailnetOrigin(origin: string): boolean {
  if (!origin.startsWith('https://')) return false;
  try { return new URL(origin).hostname.endsWith('.ts.net'); }
  catch { return false; }
}

export type PartitionSession = {
  setProxy(config: { mode: ProxyMode }): Promise<void>;
  setCertificateVerifyProc(proc: ((request: { hostname: string; certificate: ChainCertificate },
    callback: (result: number) => void) => void) | null): void;
  closeAllConnections(): Promise<void>;
};

/**
 * A partition belongs to one origin and one pinned certificate (or none) for good: Electron's network service caches a
 * verify proc's verdicts per partition, and a new proc does not clear them. So index.ts names a partition after both,
 * and a host whose certificate changes moves to another one.
 */
export class HostPartitions {
  private readonly proxy: (origin: string) => ProxyMode;
  private readonly prepared = new WeakMap<PartitionSession, { mode?: ProxyMode; applied: Promise<void> }>();

  constructor(proxy: (origin: string) => ProxyMode) {
    this.proxy = proxy;
  }

    /** The first use fixes the partition's pin; resolves once the proxy mode is applied too. */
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

    /** Closes the partition's open connections, so its page reconnects under the new proxy mode at once. */
  async changed(profile: PartitionSession, origin: string, cert?: string): Promise<void> {
    await this.prepare(profile, origin, cert);
    await profile.closeAllConnections();
  }
}
