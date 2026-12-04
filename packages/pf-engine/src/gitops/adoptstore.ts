// Go: internal/polyforge/gitops/adoptstore.go (polyforge#286 dev.29 D3b).
//
// The credentialed half of adopting an exported capsule chain
// (`pf submit --adopt-capsule`): once the adopted chain reached the hub,
// pushStoreRefs pushes the adopt store's carrier refs (refs/pf-task/*,
// refs/pf-wip/*) into the work item's hub repo.

import type { Opts } from './gitops.ts';

/**
 * Pushes each of refs from the daemon-owned bare repo store to o's hub repo
 * under the same name, non-forced, one ref per push; the first failure
 * rejects. Takes the per-WI lock; signal bounds each push.
 */
export async function pushStoreRefs(signal: AbortSignal | null, o: Opts, store: string, refs: readonly string[]): Promise<void> {
  void signal, o, store, refs;
  throw new Error('unimplemented: pushStoreRefs');
}
