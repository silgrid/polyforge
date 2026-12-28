// Overwrites whatever the body carried, so a caller cannot report a writer itself.

import { diagnosticString as quoted } from '@polyforge/kernel';
import { ERROR_CODES } from '@polyforge/contract/host';
import { byteText, PfError } from '@polyforge/kernel';

const memoryCreateBizPath = '/api/v1/memories';

export function stampSessionWriter(machineID: string, method: string, bizPath: string, profile: string, body: Uint8Array): Uint8Array | null {
  if (method !== 'POST' || bizPath !== memoryCreateBizPath) return null;
  let fields: unknown;
  try {
    fields = JSON.parse(byteText(body));
  } catch {
    fields = null;
  }
  if (fields === null || typeof fields !== 'object' || Array.isArray(fields)) {
    throw new PfError(
      ERROR_CODES.ErrDaemonBadInput,
      `a memory write's body must be a complete JSON object for the daemon to stamp its writer (got ${quote60(body)})`,
    );
  }
  return Buffer.from(JSON.stringify({ ...fields, writer_kind: 'session', writer_details: { machine: machineID, cell: profile } }));
}

function quote60(b: Uint8Array): string {
  return quoted(Array.from(byteText(b)).slice(0, 60).join(''));
}
