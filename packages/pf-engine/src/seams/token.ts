// seams/token.ts — the per-dispatch token's faces (polyforge#286 dev.29 K0 F4; plan-arch §3; no Go
// counterpart: the token replaces the Go daemon's process-tree identity). Types only; the registry is
// @polyforge/pf-engine/token. The runtime's spawn mints (TokenIssuer), the station's guard resolves
// (TokenResolver). In code the minted string is a `dispatchSecret` — never `spawn_token`, the on-disk session
// file name of the spawn journal (A1 S2).

/** Who holds the token: a workflow step process (pfst_) or a one-shot task agent (pftk_). */
export type TokenKind = 'step' | 'task';

/** What a token stands for: one dispatch of one work item on one Cell. */
export interface Claims {
  cell: string;
  wi: string;
  step: string;
  round: number;
  spawnN: number;
  kind: TokenKind;
}

/** The spawn side: mint at every derivation, revoke when the dispatch ends. */
export interface TokenIssuer {
  /** A fresh dispatchSecret for claims; only its sha256 is kept, in memory. */
  mint(claims: Claims): string;
  /** Drops every token of one dispatch (handoff accepted, sealed, paused, wrapped, canceled, the fence moved); answers how many. */
  revokeDispatch(wi: string, step: string, spawnN: number): number;
  /** Drops every token of a work item; answers how many. */
  revokeWI(wi: string): number;
}

/** The guard side: an Authorization header value to the claims it carries, null when it carries none. */
export interface TokenResolver {
  /**
   * `Bearer pfst_…` / `Bearer pftk_…` of a live dispatch → a copy of its claims; anything else — absent, empty,
   * malformed, unknown, revoked — is null. A request that carried a header and resolved to null is refused
   * (DAEMON-403), never served as the user face; only an absent header is the user face (the guard's call).
   */
  resolve(bearer: string | null | undefined): Claims | null;
}
