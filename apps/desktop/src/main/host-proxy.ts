// How a remote host's page partition (main/index.ts remoteSession) reaches its host: through this Mac's system proxy
// (the default) or directly, as saved for that host. Certificates are Chromium's own verification.

/** 'system': this Mac's proxy settings, as Chromium reads them; 'direct': no proxy for this host. */
export type ProxyMode = 'system' | 'direct';

/** The parts of an Electron Session a host partition's proxy uses. */
export type PartitionSession = {
  setProxy(config: { mode: ProxyMode }): Promise<void>;
  closeAllConnections(): Promise<void>;
};

/** The remote host partitions' proxy mode: the host's as `proxy` reads it before each use (prepare), applied again on a change. */
export class HostPartitions {
  private readonly proxy: (origin: string) => ProxyMode;
  private readonly prepared = new WeakMap<PartitionSession, { proxy?: ProxyMode; applied: Promise<void> }>();

  constructor(proxy: (origin: string) => ProxyMode) {
    this.proxy = proxy;
  }

  /** Before a request in `origin`'s partition `profile`: its proxy mode; resolves once applied. */
  prepare(profile: PartitionSession, origin: string): Promise<void> {
    let state = this.prepared.get(profile);
    if (!state) {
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
  async changed(profile: PartitionSession, origin: string): Promise<void> {
    await this.prepare(profile, origin);
    await profile.closeAllConnections();
  }
}
