// How a remote host's page partition (main/index.ts remoteSession) reaches its host: through this Mac's system proxy
// (the default) or directly, as saved for that host. Certificates are Chromium's own verification.

/** 'system': this Mac's proxy settings, as Chromium reads them; 'direct': no proxy for this host. */
export type ProxyMode = 'system' | 'direct';

/** Whether `origin` is a host on the tailnet (*.ts.net): the saved-host list's way of telling a tailnet row from a directly reachable one. */
export function isTailnetOrigin(origin: string): boolean {
  if (!origin.startsWith('https://')) return false;
  try { return new URL(origin).hostname.endsWith('.ts.net'); }
  catch { return false; }
}

/** The parts of an Electron Session a host partition's proxy uses. */
export type PartitionSession = {
  setProxy(config: { mode: ProxyMode }): Promise<void>;
  closeAllConnections(): Promise<void>;
};

/** The remote host partitions' proxy: the host's config as `proxy` reads it before each use (prepare), applied again on a change. */
export class HostPartitions {
  private readonly proxy: (origin: string) => ProxyMode;
  private readonly prepared = new WeakMap<PartitionSession, { mode?: ProxyMode; applied: Promise<void> }>();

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
    if (state.mode === undefined || state.mode !== proxy) {
      state.mode = proxy;
      state.applied = state.applied.then(() => profile.setProxy({ mode: proxy }));
    }
    return state.applied;
  }

  /** After `origin`'s proxy changed: applied, and the partition's open connections closed, so its page reconnects at once. */
  async changed(profile: PartitionSession, origin: string): Promise<void> {
    await this.prepare(profile, origin);
    await profile.closeAllConnections();
  }
}
