// Go: internal/polyforge/gitops/adoptstore.go (polyforge#286 dev.29 D3b).
//
// The credentialed half of adopting an exported capsule chain
// (`pf submit --adopt-capsule`): once the adopted chain reached the hub,
// pushStoreRefs pushes the adopt store's carrier refs (refs/pf-task/*,
// refs/pf-wip/*) into the work item's hub repo with the session credential,
// so the claim restores the task repos from the hub as any re-claim does.

import { PfError } from '@polyforge/pf-core/errors';
import { ERROR_CODES } from '@polyforge/pf-core/contract';
import { errText } from './exec.ts';
import { seams } from './seams.ts';
import { carrierProtocolFlags, carrierTmpFlags, credentialEnv, hubEnv, lock, type Opts } from './gitops.ts';

/**
 * Pushes each of refs from the daemon-owned bare repo store to o's hub repo
 * under the same name, non-forced: a ref the hub already holds at the same
 * commit is a no-op, one it holds elsewhere is refused and never
 * overwritten. The store may be shallow (the hub takes the shallow update).
 * One ref per push; the first failure rejects. Nothing configured in the
 * store runs. Takes the per-WI lock; signal bounds each push.
 */
export async function pushStoreRefs(signal: AbortSignal | null, o: Opts, store: string, refs: readonly string[]): Promise<void> {
  if (refs.length === 0) return;
  if (o.remoteURL === '') throw new PfError(ERROR_CODES.ErrGitUnauthorized, 'no push remote configured');
  const release = await lock(o.workItemID);
  try {
    const cred = await credentialEnv(o);
    try {
      let env: string[];
      try {
        env = await hubEnv(o, false, cred.additions);
      } catch (err) {
        throw new PfError(ERROR_CODES.ErrGitInternal, errText(err));
      }
      for (const ref of refs) {
        const args = [...carrierTmpFlags(store), ...carrierProtocolFlags(o), 'push', '--no-recurse-submodules', o.remoteURL, ref + ':' + ref];
        const r = await seams.gitTimedCtx(signal, seams.carrierPushTimeoutMs, env, '', ...args);
        if (r.err) throw new PfError(ERROR_CODES.ErrGitInternal, r.out.trim() + ': ' + r.err.message);
      }
    } finally {
      await cred.cleanup();
    }
  } finally {
    release();
  }
}
