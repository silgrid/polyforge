import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { type AihubClient, LeaseJournal } from '@polyforge/hub';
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
  renewing?: Promise<void>;
  timer?: NodeJS.Timeout;
};

export class Landing {
  readonly #options?: LandingOptions;
  readonly #journal: LeaseJournal;
  readonly #lost: (wi: string) => void;
  readonly #holds = new Map<string, Hold>();
  readonly #unreleased = new Map<string, string>();

  constructor(path: string, options: LandingOptions | undefined, lost: (wi: string) => void) {
    this.#journal = new LeaseJournal(path);
    this.#options = options;
    this.#lost = lost;
  }

  async enter(wi: string, repos: string[], signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    if (!this.#options || !repos.length) throw new Error('Landing requires a hub and repositories');
    const ordered = [...new Set(repos)].sort();
    const old = this.#holds.get(wi);
    if (old) {
      if (JSON.stringify(old.repos) !== JSON.stringify(ordered)) throw new Error('Different landing interval');
      return old.ready;
    }
    const hold: Hold = { repos: ordered, grants: [], abort: new AbortController(), ready: Promise.resolve() };
    this.#holds.set(wi, hold);
    const cancel = () => hold.abort.abort(signal?.reason);
    signal?.addEventListener('abort', cancel, { once: true });
    hold.ready = this.#acquire(wi, hold).catch(async error => {
      await this.#drop(wi, hold);
      throw error;
    }).finally(() => signal?.removeEventListener('abort', cancel));
    return hold.ready;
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
          const grant = await client.acquireLease('landing', { work_item: wi, branch: branch(wi), repo, request_id });
          signal.throwIfAborted();
          if (grant.status === 'granted' && grant.token) {
            hold.grants.push({ request_id, key: grant.key, token: grant.token });
            // Earlier repositories must stay leased while a later one queues.
            hold.timer ??= setInterval(() => void this.#renew(wi, hold).catch(() => {}), renewMs).unref();
            break;
          }
          if (grant.status !== 'queued') throw new Error('Landing grant unavailable');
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
      if (!hold.abort.signal.aborted) {
        this.#lost(wi);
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
      const code = asPfError(err)?.code;
      if (code !== 'LEASE_NOT_QUEUED' && code !== 'CORE-404' && code !== 'LEASE_LOST') throw err;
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
    for (const wi of lost) this.#lost(wi);
  }
}
