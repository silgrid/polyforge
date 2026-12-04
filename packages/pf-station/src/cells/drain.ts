// drain.ts — a connection change drains the Cell before it switches (polyforge#286 dev.29 E5). Go:
// internal/polyforge/daemon/drain.go. The invariant kept (cut-list M5): a verified same-identity api_key rotation is
// pending — new submits, automatic claims and task spawns are refused DAEMON-409 — until the Cell is safe-idle; then
// the dispatch tick switches the hub client to it. Identity never changes in place: another server is refused with
// the new-profile route, another Hub user's key is refused, an unverifiable key is never taken.

import type { CellCore } from './core.ts';

/** Go keyCheckTTL: how long a successful identity check of one credential stands. */
export const KeyCheckTTLMs = 60_000;

/** Go keyAppliedOutcome. */
export const KeyAppliedOutcome = 'applied: the Cell held no api_key; the verified key (same Hub user) is its credential now';

/** Go keyRemovedOutcome. */
export const KeyRemovedOutcome =
  'pending restart: the file has no api_key — the Cell keeps its effective credential until the Host restarts; from then on it holds none and refuses AIHub business naming the missing key (set a key of the same Hub user to keep it serving)';

/** Go pendingChange: the Cell's pending connection change ("" = none). */
export function pendingChange(core: CellCore): string {
  void core;
  throw new Error('unimplemented: pendingChange');
}

/** Go drainRefusal: the one refusal of new work while a change drains (PfError DAEMON-409), the upgrade drain's, or null. */
export function drainRefusal(core: CellCore): Error | null {
  void core;
  throw new Error('unimplemented: drainRefusal');
}

/**
 * Go drainGate + d.admitting.Add(1) (E2 JobsCell.beginAdmit): called synchronously right after a null drainRefusal;
 * the answer (Add(-1)) is called once the admission's enqueue settled.
 */
export function beginAdmit(core: CellCore): () => void {
  void core;
  throw new Error('unimplemented: beginAdmit');
}

/** Go checkConnectionChange: a reload's identity rules — the outcome to report, or a PfError refusal. */
export async function checkConnectionChange(core: CellCore, newServer: string, newKey: string): Promise<string> {
  void core, newServer, newKey;
  throw new Error('unimplemented: checkConnectionChange');
}

/** Go verifyCandidateKey: the Hub user a candidate key answers for, or the refusal a reload of it would get; changes nothing. */
export async function verifyCandidateKey(core: CellCore, key: string): Promise<string> {
  void core, key;
  throw new Error('unimplemented: verifyCandidateKey');
}

/** Go missingCredential: why a Cell holding no api_key refuses AIHub business ("" = it holds one). */
export function missingCredential(core: CellCore): string {
  void core;
  throw new Error('unimplemented: missingCredential');
}

/** Go setConnNotice. */
export function setConnNotice(core: CellCore, why: string): void {
  void core, why;
  throw new Error('unimplemented: setConnNotice');
}

/** Go connectionNotice ("" = none). */
export function connectionNotice(core: CellCore): string {
  void core;
  throw new Error('unimplemented: connectionNotice');
}

/** Go adoptFileKey: a differing file credential at start goes through the identity check (log-only). */
export async function adoptFileKey(core: CellCore): Promise<void> {
  void core;
  throw new Error('unimplemented: adoptFileKey');
}

/** Go safeIdle: no job record, no queued or in-flight submit, no admitting reservation, no admitted task. */
export function safeIdle(core: CellCore): boolean {
  void core;
  throw new Error('unimplemented: safeIdle');
}

/** Go maybeSwitchConnection: the dispatch tick's switch of a pending rotation once the Cell is idle. */
export async function maybeSwitchConnection(core: CellCore): Promise<void> {
  void core;
  throw new Error('unimplemented: maybeSwitchConnection');
}
