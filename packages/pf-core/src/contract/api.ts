// api.ts — @polyforge/pf-core/contract's `api`: the generated wire types (gen/api.ts) plus api.SessionFingerprint
// (polyforge#286 dev.29 CDEDUP: one copy for D1d's runtime/core and D3d's observe). Go:
// internal/common/api/types.go:565. Pinned against Go by conformance/tables/cdedup-protocol-consts.json.

import { createHash } from 'node:crypto';

export * from './gen/api.ts';

/** api.SessionFingerprint: the PUBLIC handle of a session secret, hex(sha256(secret))[:16]. */
export function sessionFingerprint(sessionID: string): string {
  return createHash('sha256').update(sessionID, 'utf8').digest('hex').slice(0, 16);
}
