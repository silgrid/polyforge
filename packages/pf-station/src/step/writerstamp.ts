// writerstamp.ts — the station's writer attribution of a session memory create (polyforge#286 dev.29 E1; Go:
// internal/polyforge/daemon/writerstamp.go). The one writer of a session memory is the station that relays it:
// POST /api/v1/memories through the data-plane proxy goes to the Hub with writer_kind "session" and writer_details
// {machine, cell} of the ROUTED Cell, whatever the request body carried — a caller cannot self-report a writer. A
// stamping failure refuses (DAEMON-400): there is no path where a body too broken to stamp still writes a memory
// without one.
//
// Reach: the /aihub proxy's (E5; a human session only — agents are refused DAEMON-403 by the guard before it).

import * as gostd from '@polyforge/pf-core/gostd';
import { GoRawJSON } from '../../../kernel/src/index.ts';
import { ERROR_CODES, decode, go, marshal } from '../../../contract/index.ts';
import { PfError } from '@polyforge/kernel';

/** Go proxyPrefix + "memories": the DECODED business path of the memory create the proxy stamps. */
export const memoryCreateBizPath = '/api/v1/memories';

/**
 * Go stampSessionWriter: the body a memory create forwards — the station's session writer identity stamped over
 * the request's (any writer_kind / writer_details the caller carried are overridden whole), every other field
 * relayed byte for byte. Any other method or path answers null: nothing is stamped and the body relays as sent. A
 * create whose body is not a complete JSON object throws PfError DAEMON-400 and is never forwarded.
 */
export function stampSessionWriter(machineID: string, method: string, bizPath: string, profile: string, body: Uint8Array): Uint8Array | null {
  if (method !== 'POST' || bizPath !== memoryCreateBizPath) return null;
  let fields: Record<string, unknown> | null = null;
  try {
    // json.Unmarshal into map[string]json.RawMessage: a repeated key keeps its last value
    fields = decode(go.map(go.raw), gostd.decodeGoString(body)) as Record<string, unknown> | null;
  } catch {
    fields = null;
  }
  if (fields === null || fields === undefined) {
    throw new PfError(
      ERROR_CODES.ErrDaemonBadInput,
      `a memory write's body must be a complete JSON object for the daemon to stamp its writer (got ${quote60(body)})`,
    );
  }
  fields['writer_kind'] = new GoRawJSON('"session"');
  fields['writer_details'] = new GoRawJSON(marshal(go.map(go.string), { machine: machineID, cell: profile }));
  // json.Marshal of the map: keys sorted, each value compacted
  return gostd.encodeGoString(marshal(go.map(go.raw), fields));
}

/** Go's %.60q of a byte slice: its first 60 runes, quoted. */
function quote60(b: Uint8Array): string {
  // the precision counts runes (an invalid byte is one)
  return gostd.goQuote(Array.from(gostd.decodeGoString(b)).slice(0, 60).join(''));
}
