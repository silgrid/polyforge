import { byteText, GoRawJSON } from '@polyforge/kernel';
import { OrderedObject, parseOrdered } from '@polyforge/contract/host';
import { rawMembers } from '../request.ts';
import { AihubError, AihubTransportError } from '@polyforge/hub';
import { ERROR_CODES } from '@polyforge/contract/host';
import { PfError } from '@polyforge/kernel';

// The hub signs the request target, including escape spelling and repeated parameter order.
export function queryText(params: URLSearchParams): string {
  params.sort();
  return params.toString().replaceAll('*', '%2A').replaceAll('%7E', '~');
}

export function hubStrings<K extends string>(value: unknown, keys: readonly K[]): Partial<Record<K, string>> {
  const out: Partial<Record<K, string>> = {};
  if (value === null) return out;
  if (!(value instanceof OrderedObject)) throw new Error('expected a JSON object');
  for (const [key, v] of value.entries) {
    const k = keys.find(k => k === key.toLowerCase());
    if (!k || v === null) continue;
    if (typeof v !== 'string') throw new Error(`json: cannot unmarshal ${typeof v} into Go value of kind string`);
    out[k] = v;
  }
  return out;
}

export function hubFields<K extends string>(raw: Uint8Array, keys: readonly K[]) {
  return hubStrings(parseOrdered(byteText(raw)), keys);
}

// Keep raw member spans for writer attribution and the ledger: even a nested number
// beyond JS precision or a duplicate key must survive a relay without re-serialization.
export function rawFields(raw: Uint8Array): Map<string, GoRawJSON> | null {
  const text = byteText(raw);
  const value = parseOrdered(text);
  if (value === null) return null;
  if (!(value instanceof OrderedObject)) throw new Error('expected a JSON object');
  return new Map(Array.from(rawMembers(text), ([k, v]) => [k, new GoRawJSON(v)]));
}

/**
 * An AIHub without the note or ledger routes answers the router's 404, and an unreachable one no answer: both are
 * said as such (the second worth a retry), not as a bare not-found or an internal error. predates is the 404's
 * whole sentence; again names what a re-sent call of the kind is ("the same note is stored once").
 */
export function stepHubRefusal(predates: string, again: string, err: unknown): never {
  if (err instanceof AihubError && err.code === 'HTTP-404') {
    throw new PfError(ERROR_CODES.ErrDaemonHubUnavailable, predates, undefined, { cause: err });
  }
  if (err instanceof AihubTransportError) {
    throw new PfError(ERROR_CODES.ErrDaemonHubUnavailable, `the AIHub did not answer (${(err as Error).message}); run the same command again later — ${again}`, undefined, { cause: err });
  }
  throw err;
}
