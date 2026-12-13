import { createHash, randomBytes } from 'node:crypto';
import type { Claims, TokenKind } from '@polyforge/contract/host';

export type { Claims, TokenKind };

/** Only the digest is kept in memory, so a station restart invalidates every dispatch. */
export interface TokenIssuer {
  mint(claims: Claims): string;
  revokeDispatch(wi: string, step: string, spawnN: number): number;
  revokeWI(wi: string): number;
}

/** A header that fails to resolve never falls back to the user face. */
export interface TokenResolver {
  resolve(bearer: string | null | undefined): Claims | null;
}

/** The step process's token variable. */
export const EnvStepToken = 'PF_STEP_TOKEN';
/** The task agent's token variable. */
export const EnvTaskToken = 'PF_TASK_TOKEN';
export const EnvButlerToken = 'PF_BUTLER_TOKEN';

const PREFIX: Readonly<Record<TokenKind, string>> = { step: 'pfst_', task: 'pftk_', butler: 'pfbt_' };
/** `Bearer ` + prefix + 43 base64url characters (32 bytes): exactly what mint answers, nothing looser. */
const BEARER = /^Bearer ((?:pfst|pftk|pfbt)_[A-Za-z0-9_-]{43})$/;

function digest(dispatchSecret: string): string {
  return createHash('sha256').update(dispatchSecret).digest('hex');
}

/** The station's one token registry. */
export class TokenRegistry implements TokenIssuer, TokenResolver {
  readonly #byDigest = new Map<string, Readonly<Claims>>();

  mint(claims: Claims): string {
    const dispatchSecret = PREFIX[claims.kind] + randomBytes(32).toString('base64url');
    this.#byDigest.set(digest(dispatchSecret), Object.freeze({ ...claims }));
    return dispatchSecret;
  }

  bindSession(token: string, session: string): void {
    const key = digest(token);
    const claims = this.#byDigest.get(key);
    if (!claims) throw new Error('no live dispatch');
    this.#byDigest.set(key, Object.freeze({ ...claims, session }));
  }

  revoke(token: string): boolean {
    return this.#byDigest.delete(digest(token));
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
