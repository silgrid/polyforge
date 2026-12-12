// @polyforge/pf-engine/token — the per-dispatch token registry (polyforge#286 dev.29 K0 F4; plan-arch §3, after
// A1's spike tokens.ts). Every spawn mints `pfst_` (step) or `pftk_` (task) + 32 random bytes in base64url; the
// registry keeps only sha256(token) → claims, in memory: a token is never written to disk, a log, an event or the
// capsule, and a station restart invalidates them all (the orphan's call is refused and the reap re-dispatches —
// the Go daemon's crash semantics, runtime/reap.go). The step process receives it as PF_STEP_TOKEN (a task agent
// as PF_TASK_TOKEN) and the CLI sends it as `Authorization: Bearer <token>`.

import { createHash, randomBytes } from 'node:crypto';
import type { Claims, TokenIssuer, TokenKind, TokenResolver } from '../../../pf-engine/src/seams/token.ts';

export type { Claims, TokenIssuer, TokenKind, TokenResolver };

/** The step process's token variable. */
export const EnvStepToken = 'PF_STEP_TOKEN';
/** The task agent's token variable. */
export const EnvTaskToken = 'PF_TASK_TOKEN';

const PREFIX: Readonly<Record<TokenKind, string>> = { step: 'pfst_', task: 'pftk_' };
/** `Bearer ` + prefix + 43 base64url characters (32 bytes): exactly what mint answers, nothing looser. */
const BEARER = /^Bearer ((?:pfst|pftk)_[A-Za-z0-9_-]{43})$/;

function digest(dispatchSecret: string): string {
  return createHash('sha256').update(dispatchSecret).digest('hex');
}

/** The station's one token registry. */
export class TokenRegistry implements TokenIssuer, TokenResolver {
  readonly #byDigest = new Map<string, Readonly<Claims>>();

  mint(claims: Claims): string {
    const dispatchSecret = PREFIX[claims.kind] + randomBytes(32).toString('base64url');
    const { cell, wi, step, round, spawnN, kind } = claims;
    this.#byDigest.set(digest(dispatchSecret), Object.freeze({ cell, wi, step, round, spawnN, kind }));
    return dispatchSecret;
  }

  resolve(bearer: string | null | undefined): Claims | null {
    if (typeof bearer !== 'string') return null;
    const m = BEARER.exec(bearer);
    if (m === null) return null;
    const c = this.#byDigest.get(digest(m[1]!));
    return c === undefined ? null : { ...c };
  }

  revokeDispatch(wi: string, step: string, spawnN: number): number {
    return this.#revokeWhere((c) => c.wi === wi && c.step === step && c.spawnN === spawnN);
  }

  revokeWI(wi: string): number {
    return this.#revokeWhere((c) => c.wi === wi);
  }

  /** The number of live tokens. */
  size(): number {
    return this.#byDigest.size;
  }

  /** Test seam: the stored keys — sha256 hex digests, never a token. */
  digests(): string[] {
    return [...this.#byDigest.keys()];
  }

  #revokeWhere(pred: (c: Readonly<Claims>) => boolean): number {
    let n = 0;
    for (const [h, c] of this.#byDigest) {
      if (pred(c)) {
        this.#byDigest.delete(h);
        n++;
      }
    }
    return n;
  }
}
