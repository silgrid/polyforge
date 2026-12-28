import { byteText, PfError } from '@polyforge/kernel';
import { ERROR_CODES, answerStrings } from '@polyforge/contract/host';
import { AihubTransportError } from '@polyforge/hub';

export function hubFields<K extends string>(raw: Uint8Array, keys: readonly K[]) {
  return answerStrings(JSON.parse(byteText(raw)), keys, "AIHub's answer");
}

export function stepHubRefusal(again: string, err: unknown): never {
  if (err instanceof AihubTransportError) {
    throw new PfError(ERROR_CODES.ErrDaemonHubUnavailable, `the AIHub did not answer (${(err as Error).message}); run the same command again later — ${again}`, undefined, { cause: err });
  }
  throw err;
}
