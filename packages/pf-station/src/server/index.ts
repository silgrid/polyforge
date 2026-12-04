// @polyforge/pf-station/server — the station's pf socket face (polyforge#286 dev.29 E0; C0 interface §2 F6, A1 S1/S4).
// Go: internal/polyforge/daemon/cells.go listenHostUDS and Host.Run's http.Server.
//
// AF_UNIX, HTTP/1.1. One station per socket: a live listener refuses the start, a dead one (ECONNREFUSED: the
// predecessor was killed -9) is unlinked. The socket is born 0600 — umask(0o177) on the main thread around the
// bind — so only the station's uid reaches the user face. A client that half-closes after its request still gets a
// slow answer (S1). Each request: the token guard (guard.identify), then Router.dispatch.

import type { TokenResolver } from '@polyforge/pf-engine/token';
import type { Router } from '../routes/index.ts';

/** listenStation's options. */
export interface StationOptions {
  /** the socket path (C0 F6: --socket > PF_DAEMON_SOCKET > cli.toml daemon_socket > $POLYFORGE_DATA_DIR/daemon.sock) */
  socket: string;
  router: Router;
  /** the station's TokenRegistry */
  tokens: TokenResolver;
}

/** A listening station face. */
export interface StationServer {
  readonly socket: string;
  /** stops accepting, ends the open exchanges and removes the socket file */
  close(): Promise<void>;
}

/** Binds the socket (single instance, 0600) and serves it; rejects when another station answers there. Main thread only. */
export async function listenStation(opts: StationOptions): Promise<StationServer> {
  throw new Error('unimplemented: listenStation');
}
