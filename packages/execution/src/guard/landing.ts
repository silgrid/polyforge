import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { type AihubClient, LeaseJournal } from '@polyforge/hub';
import { hubFailure } from '@polyforge/hub/host';
import { asPfError } from '@polyforge/kernel';

export interface LandingOptions {
  client: Pick<AihubClient, 'acquireLease' | 'renewLease' | 'releaseLease' | 'lookupLease'>;
  branch(wi: string): string;
  renewMs?: number;
  pollMs?: number;
}

type Grant = { request_id: string; key: string; token: string };
type Hold = {
  repos: string[];
  grants: Grant[];
  abort: AbortController;
  ready: Promise<void>;
  state: 'asking' | 'queued' | 'held';
  /** Settles when a repository's lock turns out taken: from there on the request queues without its caller. */
  queued: PromiseWithResolvers<void>;
  renewing?: Promise<void>;
  timer?: NodeJS.Timeout;
};

type LandingEvent = 'landing.lost' | 'landing.granted';

export class Landing {
  readonly #options?: LandingOptions;
  readonly #journal: LeaseJournal;
  readonly #tell: (wi: string, event: LandingEvent) => void;
  readonly #holds = new Map<string, Hold>();
  readonly #unreleased = new Map<string, string>();

  constructor(path: string, options: LandingOptions | undefined, tell: (wi: string, event: LandingEvent) => void) {
    this.#journal = new LeaseJournal(path);
    this.#options = options;
    this.#tell = tell;
  }

  /** Whether the run queues for its lock; `landing.granted` tells when it has it. */
  queues(wi: string): boolean {
    return this.#holds.get(wi)?.state === 'queued';
  }

  /** Whether the lock is held now; false: the request queues on by itself. */
  async enter(wi: string, repos: string[], signal?: AbortSignal): Promise<boolean> {
    signal?.throwIfAborted();
    if (!this.#options || !repos.length) throw new Error('Landing requires a hub and repositories');
    const ordered = [...new Set(repos)].sort();
    const old = this.#holds.get(wi);
    if (old) {
      if (JSON.stringify(old.repos) !== JSON.stringify(ordered)) throw new Error('Different landing interval');
      await Promise.race([old.ready, old.queued.promise]);
      return old.state === 'held';
    }
    const hold: Hold = { repos: ordered, grants: [], abort: new AbortController(), ready: Promise.resolve(),
      state: 'asking', queued: Promise.withResolvers() };
    this.#holds.set(wi, hold);
    const cancel = () => hold.abort.abort(signal?.reason);
    signal?.addEventListener('abort', cancel, { once: true });
    hold.ready = this.#acquire(wi, hold).then(() => {
      const waited = hold.state === 'queued';
      hold.state = 'held';
      if (waited) this.#tell(wi, 'landing.granted');
    }, async error => {
      if (hold.state === 'queued' && !hold.abort.signal.aborted) this.#tell(wi, 'landing.lost');
      await this.#drop(wi, hold);
      throw error;
    });
    // Once it queues, nobody waits for it to end.
    hold.ready.catch(() => {});
    try { await Promise.race([hold.ready, hold.queued.promise]); }
    finally { signal?.removeEventListener('abort', cancel); }
    return hold.state === 'held';
  }

  async #acquire(wi: string, hold: Hold) {
    for (const [id, ticket] of this.#unreleased) await this.#withdraw(ticket, id);
    const { client, branch, pollMs = 5000, renewMs = 30000 } = this.#options!;
    const cycle = 'lc_' + randomBytes(8).toString('hex');
    const signal = hold.abort.signal;
    for (const repo of hold.repos) {
      const request_id = 'lr_' + randomBytes(16).toString('hex');
      await this.#journal.add({ work_item: wi, request_id, kind: 'landing', cycle });
      try {
        for (;;) {
          signal.throwIfAborted();
          const grant = await client.acquireLease('landing', { work_item: wi, branch: branch(wi), repo, request_id })
            // A request that queues already asks again while AIHub cannot be reached.
            .catch(error => { if (hold.state === 'asking' || !hubFailure(error)) throw error; });
          signal.throwIfAborted();
          if (grant?.status === 'granted' && grant.token) {
            hold.grants.push({ request_id, key: grant.key, token: grant.token });
            // Earlier repositories must stay leased while a later one queues.
            hold.timer ??= setInterval(() => void this.#renew(wi, hold).catch(() => {}), renewMs).unref();
            break;
          }
          if (grant && grant.status !== 'queued') throw new Error('Landing grant unavailable');
          hold.state = 'queued';
          hold.queued.resolve();
          await delay(pollMs, undefined, { signal });
        }
      } catch (error) {
        await this.#release(wi, request_id);
        throw error;
      }
    }
  }

  async check(wi: string): Promise<void> {
    const hold = this.#holds.get(wi);
    if (!hold) throw new Error('Landing lock not held');
    await hold.ready;
    await this.#renew(wi, hold);
    hold.abort.signal.throwIfAborted();
  }

  #renew(wi: string, hold: Hold): Promise<void> {
    return hold.renewing ??= (async () => {
      for (const grant of hold.grants) {
        hold.abort.signal.throwIfAborted();
        await this.#options!.client.renewLease('landing', { ...grant, work_item: wi });
      }
    })().catch(async error => {
      // An AIHub that cannot be reached refuses nothing: the lease outlives several tries.
      if (!hubFailure(error) && !hold.abort.signal.aborted) {
        this.#tell(wi, 'landing.lost');
        await this.#drop(wi, hold);
      }
      throw error;
    }).finally(() => { delete hold.renewing; });
  }

  async leave(wi: string): Promise<void> {
    const hold = this.#holds.get(wi);
    if (!hold) return;
    hold.abort.abort();
    await hold.ready.catch(() => {});
    await this.#drop(wi, hold);
  }

  async #drop(wi: string, hold: Hold) {
    if (this.#holds.get(wi) !== hold) return;
    this.#holds.delete(wi);
    hold.abort.abort();
    clearInterval(hold.timer);
    for (const grant of hold.grants) await this.#release(wi, grant.request_id, grant);
  }

  async #release(wi: string, request_id: string, grant?: Grant): Promise<void> {
    try {
      await this.#withdraw(wi, request_id, grant);
    } catch {
      // Keep the journal entry until a new interval or startup can retry.
      this.#unreleased.set(request_id, wi);
    }
  }

  async #withdraw(wi: string, request_id: string, grant?: Grant) {
    const { client } = this.#options!;
    try {
      const key = grant?.key ?? (await client.lookupLease(request_id, wi)).key;
      const request = { key, request_id, work_item: wi };
      if (grant) {
        await client.releaseLease('landing', { ...request, token: grant.token })
          .catch(() => client.releaseLease('landing', request));
      } else await client.releaseLease('landing', request);
    } catch (err) {
      // A request AIHub does not know, or whose lease expired, holds nothing.
      if (!['CORE-404', 'CORE-409'].includes(asPfError(err)?.code ?? '')) throw err;
    }
    await this.#journal.remove(request_id);
    this.#unreleased.delete(request_id);
  }

  async recover(): Promise<void> {
    if (!this.#options) return;
    const lost = new Set<string>();
    for (const entry of await this.#journal.entries()) {
      const wi = entry.work_item!;
      lost.add(wi);
      await this.#release(wi, entry.request_id!);
    }
    for (const wi of lost) this.#tell(wi, 'landing.lost');
  }
}
