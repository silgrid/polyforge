import { verdict } from './host-trust.ts';
import type { ChainCertificate } from './host-trust.ts';

export type ProxyMode = 'system' | 'direct';

export type PartitionSession = {
  setProxy(config: { mode: ProxyMode }): Promise<void>;
  setCertificateVerifyProc(proc: ((request: { hostname: string; certificate: ChainCertificate },
    callback: (result: number) => void) => void) | null): void;
  closeAllConnections(): Promise<void>;
};

/** Electron caches a verify proc's verdicts per partition for good: one partition per origin and pinned certificate. */
export class HostPartitions {
  private readonly proxy: (origin: string) => ProxyMode;
  private readonly prepared = new WeakMap<PartitionSession, { mode?: ProxyMode; applied: Promise<void> }>();

  constructor(proxy: (origin: string) => ProxyMode) {
    this.proxy = proxy;
  }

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

  async changed(profile: PartitionSession, origin: string, cert?: string): Promise<void> {
    await this.prepare(profile, origin, cert);
    await profile.closeAllConnections();
  }
}
