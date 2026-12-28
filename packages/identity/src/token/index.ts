import { createHash, randomBytes } from 'node:crypto';
import type { Claims, TokenKind } from '@polyforge/contract/host';

export type { Claims, TokenKind };

export interface TokenIssuer {
  mint(claims: Claims): string;
  revokeDispatch(wi: string, step: string, spawnN: number): number;
}

export interface TokenResolver {
  resolve(bearer: string | null | undefined): Claims | null;
}

export const EnvStepToken = 'PF_STEP_TOKEN';
export const EnvTaskToken = 'PF_TASK_TOKEN';

const PREFIX: Readonly<Record<TokenKind, string>> = { step: 'pfst_', task: 'pftk_', butler: 'pfbt_' };
const BEARER = /^Bearer ((?:pfst|pftk|pfbt)_[A-Za-z0-9_-]{43})$/;

function digest(dispatchSecret: string): string {
  return createHash('sha256').update(dispatchSecret).digest('hex');
}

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

  size(): number {
    return this.#byDigest.size;
  }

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
