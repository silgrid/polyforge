// identity.ts — the submit family's origin (polyforge#286 dev.29 E2). Go: internal/polyforge/daemon/identity.go
// reqOrigin (:97) and runtime/state.go OriginChat.

import type { protocol } from '@polyforge/pf-core/contract';
import { go, type GoType } from '@polyforge/pf-core/contract';

/** Go runtime.OriginChat: an interactive submit (the kind's name predates; no chat is recorded). */
export const OriginChat = 'chat';

/** Go reqOrigin (= cli.SubmitOrigin): the optional "origin" a submit-family body carries. */
export interface ReqOrigin {
  owner?: string;
}
export const ReqOrigin: GoType<ReqOrigin> = go.struct('cli.SubmitOrigin', () => [go.field('owner', go.string, 'omitempty')]);

/** Go (*reqOrigin).origin: every interactive submit is kind chat; a null origin carries no owner. */
export function originOf(o: ReqOrigin | null | undefined): protocol.Origin {
  if (o === null || o === undefined) return { kind: OriginChat };
  const out: protocol.Origin = { kind: OriginChat };
  if (o.owner) out.owner = o.owner;
  return out;
}
