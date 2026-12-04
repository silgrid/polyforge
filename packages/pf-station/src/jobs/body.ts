// body.ts — the job routes' request-body decoding (polyforge#286 dev.29 E2). Go: routes.go decodeBody (:219, an
// 8 MiB json.Unmarshal; an empty body is no error) and the json.NewDecoder + DisallowUnknownFields decode of the
// answer and overrides routes. A refusal is a PfError DAEMON-400 with Go's prefix ("body: ", "decode: ").

import type { GoType } from '@polyforge/pf-core/contract';

/** Go decodeBody: the body (at most 8 MiB read) into t; empty (only whitespace) decodes to {}; refusal "body: …". */
export function decodeBody<T>(t: GoType<T>, body: Uint8Array): T {
  void t, body;
  throw new Error('unimplemented: decodeBody');
}

/**
 * Go json.NewDecoder(r.Body) + DisallowUnknownFields + Decode: the body's first JSON value strictly into t — an
 * unknown key at any depth or a value of the wrong kind refuses; an empty body is Go's "EOF"; refusal "decode: …".
 */
export function decodeStrict<T>(t: GoType<T>, body: Uint8Array): T {
  void t, body;
  throw new Error('unimplemented: decodeStrict');
}
