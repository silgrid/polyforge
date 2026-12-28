import { hostJson } from '@polyforge/ui/kit/browser';

let opened: unknown;

/** Whether the host now runs another version than the first one this document read. */
export async function hostReplaced(): Promise<boolean> {
  const { version } = await hostJson('/api/version', { timeoutMs: 30_000 });
  opened ??= version;
  return version !== opened;
}
