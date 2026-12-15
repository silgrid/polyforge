// How a remote host's page partition (main/index.ts remoteSession) reaches its host: through this Mac's system proxy
// (the default) or directly, as saved for that host. Certificates are Chromium's own verification. A host on the
// tailnet (*.ts.net, isTailnetOrigin) has no entry of its own in what the user saves: its partition is pointed at the
// embedded node's local proxy through fixed_servers, and the proxy's own credentials are answered where they are
// asked for (main/index.ts: app.on('login') for page traffic, ClientRequest's 'login' for the main process's).

/** 'system': this Mac's proxy settings, as Chromium reads them; 'direct': no proxy for this host. */
export type ProxyMode = 'system' | 'direct';

/** What a partition's proxy is set to: one of the modes the user saves, or fixed servers pointing at the node's proxy. */
export type ProxyConfig = { mode: ProxyMode } | { mode: 'fixed_servers'; proxyRules: string };

/** Whether `origin` is a host on the tailnet: the embedded node's proxy is the only way there. */
export function isTailnetOrigin(origin: string): boolean {
  if (!origin.startsWith('https://')) return false;
  try { return new URL(origin).hostname.endsWith('.ts.net'); }
  catch { return false; }
}

/** The parts of an Electron Session a host partition's proxy uses. */
export type PartitionSession = {
  setProxy(config: ProxyConfig): Promise<void>;
  closeAllConnections(): Promise<void>;
};

/** The remote host partitions' proxy: the host's config as `proxy` reads it before each use (prepare), applied again on a change. */
export class HostPartitions {
  private readonly proxy: (origin: string) => ProxyConfig;
  private readonly prepared = new WeakMap<PartitionSession, { config?: ProxyConfig; applied: Promise<void> }>();

  constructor(proxy: (origin: string) => ProxyConfig) {
    this.proxy = proxy;
  }

  /** Before a request in `origin`'s partition `profile`: its proxy config; resolves once applied. */
  prepare(profile: PartitionSession, origin: string): Promise<void> {
    let state = this.prepared.get(profile);
    if (!state) {
      state = { applied: Promise.resolve() };
      this.prepared.set(profile, state);
    }
    const proxy = this.proxy(origin);
    if (state.config === undefined || !sameProxy(state.config, proxy)) {
      state.config = proxy;
      state.applied = state.applied.then(() => profile.setProxy(proxy));
    }
    return state.applied;
  }

  /** After `origin`'s proxy changed: applied, and the partition's open connections closed, so its page reconnects at once. */
  async changed(profile: PartitionSession, origin: string): Promise<void> {
    await this.prepare(profile, origin);
    await profile.closeAllConnections();
  }
}

/** The same fixed servers (or the same saved mode), as Chromium needs nothing re-applied then. */
function sameProxy(before: ProxyConfig, after: ProxyConfig): boolean {
  return before.mode === after.mode &&
    (before.mode !== 'fixed_servers' || after.mode === 'fixed_servers' && before.proxyRules === after.proxyRules);
}
