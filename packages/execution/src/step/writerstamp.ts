// The one writer of a session memory is the station that relays its create: it stamps writer_kind "session" and the routed
// Cell over whatever the body carried, so a caller cannot report a writer itself. Agents never get here: the guard refuses
// them first.

import { rawFields } from './hub-data.ts';
import { diagnosticString as quoted } from '@polyforge/kernel';
import { ERROR_CODES, encodeDocument } from '@polyforge/contract/host';
import { byteText, GoRawJSON, PfError } from '@polyforge/kernel';

/** The decoded path of the one request that is stamped. */
const memoryCreateBizPath = '/api/v1/memories';

/**
 * null for any other method or path: the body relays as sent. Every field but the writer is relayed byte for byte. A body
 * that is not a complete JSON object is refused (DAEMON-400): no memory is written without a writer.
 */
export function stampSessionWriter(machineID: string, method: string, bizPath: string, profile: string, body: Uint8Array): Uint8Array | null {
  if (method !== 'POST' || bizPath !== memoryCreateBizPath) return null;
  let fields: Map<string, GoRawJSON> | null;
  try {
    fields = rawFields(body);
  } catch {
    fields = null;
  }
  if (fields === null) {
    throw new PfError(
      ERROR_CODES.ErrDaemonBadInput,
      `a memory write's body must be a complete JSON object for the daemon to stamp its writer (got ${quote60(body)})`,
    );
  }
  fields.set('writer_kind', new GoRawJSON('"session"'));
  fields.set('writer_details', new GoRawJSON(encodeDocument({ machine: machineID, cell: profile })));
  return Buffer.from(encodeDocument(fields));
}

function quote60(b: Uint8Array): string {
  // the first 60 characters, an invalid byte counting as one
  return quoted(Array.from(byteText(b)).slice(0, 60).join(''));
}
