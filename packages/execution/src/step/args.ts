// args.ts — a `pf step` call's args decoded as Go's decodeArgs does (polyforge#286 dev.29 E1; Go:
// internal/polyforge/daemon/stepcall.go decodeArgs): json.NewDecoder with DisallowUnknownFields into the verb's
// struct — an unknown key (at any depth) is a refusal, `json: unknown field "<key>"`, as is a value of the wrong
// JSON kind, with Go's UnmarshalTypeError text. The first defect in document order wins, as Go's saveError keeps
// the first. Empty args decode as `{}`; `null` decodes to the zero struct. The decoded strings carry U+FFFD for
// invalid UTF-8, as Go's decoder writes them (the args text is the request's lossless Go string); a RawMessage
// keeps its text. The checked decode itself is E2's (jobs/body.ts decodeChecked): one copy (CDEDUP).

import { GoRawJSON } from '../../../kernel/src/index.ts';
import { type GoType } from '../../../contract/index.ts';
import * as gostd from '@polyforge/pf-core/gostd';
import { decodeChecked } from '../../../pf-station/src/jobs/body.ts';

/** Every decoded string with its invalid UTF-8 (a lone surrogate of the lossless Go string) as U+FFFD; RawMessage kept. */
function wellFormed(v: unknown): unknown {
  if (typeof v === 'string') return v.toWellFormed();
  if (v instanceof GoRawJSON || v === null || typeof v !== 'object') return v;
  if (Array.isArray(v)) return v.map(wellFormed);
  const out: Record<string, unknown> = {};
  for (const [k, x] of Object.entries(v)) out[k] = wellFormed(x);
  return out;
}

/**
 * Go decodeArgs: raw (the call's args, "" = none) strictly into t, or a PfError DAEMON-400 "the call's args: …"
 * — the refusal the caller answers.
 */
export function decodeArgs<T>(t: GoType<T>, raw: GoRawJSON | undefined): T {
  let text = raw?.text ?? '';
  if (gostd.trimSpace(text) === '') text = '{}';
  return wellFormed(decodeChecked(t, text, true, "the call's args: ")) as T;
}
