import { existsSync, renameSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { draftReason, quarantineCapsule, type Guard } from '../index.ts';
import { asPfError, at } from '@polyforge/kernel';
import { releaseEvents } from './watch.ts';

interface Options {
  root: string;
  guard: Guard;
  claims: { sessionID(wi: string): string | undefined; forget(wi: string): void };
  verify(wi: string, id: string): Promise<{ matches: boolean; status: string }>;
  /** Told of a ticket this host turns out not to hold, before its records move away: finding its members needs them. */
  lost(wi: string, project: string): Promise<void>;
  log(message: string): void;
}

export function revalidation({ root, guard, claims, verify, lost, log }: Options) {
  const events = releaseEvents(dirname(root));
  function record(wi: string, last: number, missing: boolean) {
    events.record(wi, last, missing);
    log(`daemon: AIHub ${missing ? 'has no work item' : 'no longer holds our session for'} ${wi}`);
    at('supersede.between');
  }
  async function check(wi: string, startup: boolean) {
    const id = claims.sessionID(wi);
    if (!id) return false;
    let missing = false, status;
    try {
      const holder = await verify(wi, id);
      if (holder.matches) return false;
      status = holder.status;
    } catch (error) {
      if (asPfError(error)?.code !== 'CORE-404') {
        if (!startup) throw error;
        log(`daemon: session check for ${wi} deferred: ${error}`);
        return false;
      }
      missing = true;
    }
    if (claims.sessionID(wi) !== id) return false;
    // The close may have reached the hub before the local claim was removed.
    const stop = guard.ledger(wi).findLast(entry => entry.change.kind !== 'run.settings')?.change;
    const action = stop?.kind === 'decision' ? stop.action : undefined;
    if (((status === 'draft' || status === 'ready') && draftReason(guard.ledger(wi)))
      || (status === 'done' && action === 'done') || (status === 'failed' && action === 'fail')) {
      claims.forget(wi);
      return false;
    }
    const opened = guard.ledger(wi)[0]?.change;
    if (opened?.kind === 'run.opened') await lost(wi, opened.lane.project);
    await guard.discard(wi, () => {
      const last = guard.ledger(wi).at(-1)?.seq ?? 0;
      record(wi, last, missing);
      const gitDir = join(dirname(root), 'git', `${wi}.git`);
      if (existsSync(gitDir)) renameSync(gitDir, `${gitDir}.quarantined.${Date.now()}`);
      quarantineCapsule(root, wi);
      claims.forget(wi);
    });
    return true;
  }
  return {
    released: events.snapshot,
    manualGone: (wi: string) => record(wi, 0, true),
    async verify(tickets: string[], startup = false) {
      let released = 0, failure;
      for (const wi of tickets) {
        try { if (await check(wi, startup)) released++; }
        catch (error) { failure ??= error; }
      }
      if (failure) throw failure;
      return released;
    },
  };
}
