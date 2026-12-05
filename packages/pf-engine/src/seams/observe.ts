// seams/observe.ts — the observe lane's cross-package faces (polyforge#286 dev.29 K0 F3), types only. Go:
// internal/polyforge/observe — monitor.go:72 Handle, session.go:46 SessionVerifier.

import type { api } from '@polyforge/pf-core/contract';

/** Handle is the driver face a monitor watches (the runtime's agent handle); observe owns no process code. */
export interface Handle {
  /** Settles once the supervised driver has returned: the confirmed exit (Go: a channel closed). */
  exit(): Promise<void>;
}

/**
 * SessionVerifier is the M4 revalidation seam: everything the monitor needs of the aihub client for the periodic
 * holder check and nothing more. The station binds the shared client (@polyforge/pf-core/aihub AihubClient, whose
 * sessionVerify matches verbatim); tests bind fakes. null on the config disables revalidation entirely.
 */
export interface SessionVerifier {
  /**
   * The compare-only holder check (reference.md §3.3): the station presents its own session secret, the hub
   * answers matches plus the CURRENT holder's public fingerprint.
   */
  sessionVerify(wi: string, sessionID: string): Promise<api.SessionVerifyResponse>;
}
