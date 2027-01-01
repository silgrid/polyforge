import { join } from 'node:path';
import { TICKET_ACTIONS } from '@polyforge/contract';
import {
  project, type FollowEvent, type FollowHost, type FollowResult, type GuardFollow, type LedgerEntry, type Run,
} from '@polyforge/workflow/host';
import type { DecisionComment } from '../model/index.ts';
import { unreachable } from '../station/starts.ts';
import { Capsule, type CapsuleOptions } from './capsule.ts';
import { Landing, type LandingOptions } from './landing.ts';
import { capsuleDir } from './store.ts';

export type TicketFollowOptions = {
  root: string;
  landing?: LandingOptions;
  capsule?: CapsuleOptions;
  pendingwrites?: { enqueue(comment: DecisionComment): Promise<void> };
  log?(line: string): void;
};

export type TicketFollow = {
  landing: Landing;
  hooks: GuardFollow;
  copy(wi: string): Capsule | undefined;
  onProgress(write: (run: Run) => Promise<void> | void): void;
};

function leaves({ lane: { header: { steps } }, step }: Run, change: LedgerEntry['change']) {
  const nearest = steps.slice(0, steps.findIndex(s => s.id === step) + 1)
    .findLast(s => s.run === 'tool:sync' || s.run === 'tool:merge');
  const unmerged = nearest?.id === step && (change.kind !== 'tool.done' || change.cause !== undefined);
  return !(nearest?.run === 'tool:sync' || unmerged);
}

export function createTicketFollow(options: TicketFollowOptions, host: FollowHost): TicketFollow {
  const { root, capsule, pendingwrites } = options;
  const log = options.log ?? (capsule && ((line: string) => capsule.log(line)));
  const landing = new Landing(join(root, 'landing-leases.json'), options.landing, (wi, event) => host.tell(wi, event, { wi }));
  const copies = new Map<string, Capsule | undefined>();
  let progress: ((run: Run) => Promise<void> | void) | undefined;

  function copy(wi: string): Capsule | undefined {
    if (!copies.has(wi)) {
      copies.set(wi, capsule && new Capsule(root, capsuleDir(root, wi), wi, capsule, (kind, body) => host.tell(wi, kind, body)));
    }
    return copies.get(wi);
  }

  function enqueueComment(prev: Run, { seq, change }: LedgerEntry) {
    if (change.kind !== 'decision' || !pendingwrites) return;
    const comment: DecisionComment = {
      wi: prev.wi, step: prev.step, round: prev.round, ledgerSeq: seq, decision: structuredClone(change),
    };
    host.retry(prev.wi, () => pendingwrites.enqueue(comment), 5000);
  }

  async function committed({ prev, run, entry, retry, takeover }: FollowEvent): Promise<FollowResult> {
    if (!retry && prev && entry) enqueueComment(prev, entry);
    if (!retry && !takeover && entry && (run.status !== 'active' || leaves(run, entry.change))) {
      await landing.leave(run.wi);
    }
    const active = run.status === 'active';
    const session = run.session ?? prev?.session;
    // AIHub refuses Git while paused: report progress before the first push.
    if (active && !retry) await progress?.(structuredClone(run));
    const result = await copy(run.wi)?.publish(run, session);
    if (result && (active || !result.pushed)) return { retryMs: result.retryMs };
    if (active || result?.pushed === false) return undefined;
    try {
      await progress?.(structuredClone(run));
    } catch (error) {
      if (!unreachable(error)) throw error;
      log?.(`guard stop of ${run.wi} not at AIHub yet: ${error}`);
      return { retryMs: 5000 };
    }
    return undefined;
  }

  const hooks: GuardFollow = {
    committed,
    async replayed(wi, ledger, takeover) {
      let run: Run | undefined;
      for (const entry of ledger) {
        const prev = run;
        run = project(wi, prev, entry, TICKET_ACTIONS);
        if (prev) enqueueComment(prev, entry);
      }
      if (!takeover) await copy(wi)?.clearLocks();
    },
    async closingSession(run, session) {
      await copy(run.wi)?.publish(run, session, true);
    },
    async leaving(wi) {
      await landing.leave(wi);
    },
    removed(wi) {
      copies.delete(wi);
    },
    recovering: () => landing.recover(),
  };

  return {
    landing,
    hooks,
    copy,
    onProgress(write) { progress = write; },
  };
}
