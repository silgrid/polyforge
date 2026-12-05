// body.ts — the analysis routes' request-body decoding (polyforge#286 dev.29 E7). Go: routes.go decodeBody (:219): at
// most 8 MiB read, an empty (whitespace-only) body is the zero value, a malformed one DAEMON-400 "body: <reason>".
// The reason is pf-core's json.Unmarshal text (contract/gojson.ts), which follows Go's wording for the shapes it knows.

import { gotext } from '@polyforge/pf-core/config';
import { ERROR_CODES, decode, type GoType } from '@polyforge/pf-core/contract';
import type { EngineResponse } from '@polyforge/pf-cli/kernel';
import { answerError } from '../routes/index.ts';

/** Go decodeBody's read bound (io.LimitReader(r.Body, 8<<20)). */
export const maxBodyBytes = 8 << 20;

/** Go decodeBody: the body into t, or the DAEMON-400 answer. */
export function decodeBody<T extends object>(t: GoType<T>, body: Uint8Array): { v: T } | { answer: EngineResponse } {
  const raw = gotext.decodeGoString(body.length > maxBodyBytes ? body.subarray(0, maxBodyBytes) : body);
  if (gotext.trimSpace(raw) === '') return { v: {} as T };
  try {
    return { v: decode(t, raw) };
  } catch (err) {
    return { answer: answerError(ERROR_CODES.ErrDaemonBadInput, 'body: ' + (err as Error).message) };
  }
}
