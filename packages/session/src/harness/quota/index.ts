// The quota of each harness's accounts: when it is queried, and the last result of each account, kept over a restart.
// What a query is, its default interval and its note are a QuotaSource's; nothing here starts a process or logs.
import { readFileSync } from 'node:fs';
import { object, quotaIntervals } from '@polyforge/contract';
import type { AccountEntry, AccountQuota, HarnessQuota, QuotaInterval, QuotaMeter } from '@polyforge/contract';
import { failure, write } from '@polyforge/kernel';
import type { Data } from '../../errors.ts';
import type { AccountProvider, createHarnessAccounts } from '../account/index.ts';

const minuteMs = 60_000;
const queryTimeoutMs = 30_000;
/** The first query by itself waits this long after the start. */
const startDelayMs = minuteMs;
/** A manual refresh this soon after the last query answers with its result. */
const manualGapMs = minuteMs;

/** How one harness's quota is queried, a part of its AccountProvider; without it the harness has none to show. */
export type QuotaSource = {
  /** The interval until the user picks one. */
  interval: QuotaInterval;
  note?: string;
  /**
   * One signed-in account's meters, or undefined when the harness has none for it; a throw is a failed query. It settles
   * once `signal` aborts. `known`: the last result still holds figures.
   */
  read(account: AccountEntry, query: { signal: AbortSignal; known: boolean }): Promise<QuotaMeter[] | undefined>;
};

/** One harness in the state file. `since`: the last query or change of the interval, which the next query counts from. */
type Saved = { interval?: QuotaInterval; since?: string; accounts: Record<string, AccountQuota> };
type Run = { stop: AbortController; dropped: Set<string>; done: Promise<void> };

class QuotaSchedule {
  private timer?: NodeJS.Timeout;
  private run?: Run;
  /** An account came or went since the last query: a refresh does not answer with its result. */
  private due = false;
  /** A sign-in succeeded since the last query: the next one is now, at any interval, off too. */
  private signedIn = false;
  private closed = false;
  private readonly startedAt = Date.now();
  private readonly source: QuotaSource;
  private readonly saved: Saved;
  private readonly list: () => Promise<AccountEntry[]>;
  private readonly save: () => void;

  constructor(source: QuotaSource, saved: Saved, list: () => Promise<AccountEntry[]>, save: () => void) {
    this.source = source;
    this.saved = saved;
    this.list = list;
    this.save = save;
    this.schedule();
  }

  private get interval(): QuotaInterval { return this.saved.interval ?? this.source.interval; }

  private get next(): number | undefined {
    // A clock set back leaves times ahead of it: a last query is then none, and the start is now.
    const now = Date.now();
    const start = Math.min(this.startedAt, now);
    if (this.signedIn) return start;
    if (!this.interval) return undefined;
    const since = Date.parse(this.saved.since ?? '');
    return Math.max(start + startDelayMs, since <= now ? since + this.interval * minuteMs : 0);
  }

  view(): HarnessQuota {
    const { interval, next, source: { note }, saved: { accounts } } = this;
    return { supported: true, interval, ...(next && { nextAt: new Date(next).toISOString() }), ...(note && { note }), accounts };
  }

  async refresh(): Promise<void> {
    if (this.closed) throw failure(503, '主机正在关闭。');
    const age = Date.now() - Math.max(...Object.values(this.saved.accounts).map(({ checkedAt }) => Date.parse(checkedAt)));
    if (this.run || this.due || age < 0 || age >= manualGapMs) await this.query();
  }

  choose(interval: QuotaInterval): void {
    this.saved.interval = interval;
    this.saved.since = new Date().toISOString();
    this.schedule();
    this.save();
  }

  /**
   * Drops the results of these accounts, those still to come of a query under way too. `ended`: that query is over and
   * the next one, of every account, is due at once; with the interval off only a sign-in has one.
   */
  forget(ids: string[], ended?: 'sign-in' | 'sign-out'): void {
    const known = ids.some(id => id in this.saved.accounts);
    for (const id of ids) {
      this.run?.dropped.add(id);
      delete this.saved.accounts[id];
    }
    if (ended) {
      this.run?.stop.abort();
      this.run = undefined;
      this.due = true;
      if (ended === 'sign-in') this.signedIn = true;
      delete this.saved.since;
      this.schedule();
    }
    // Signing in or out goes on where the file cannot be written.
    if (ended || known) try { this.save(); } catch { /* the next result writes it */ }
  }

  private schedule(): void {
    clearTimeout(this.timer);
    const { next } = this;
    if (next === undefined || this.closed) return;
    // A failed save is no reason to stop: the result is shown all the same.
    this.timer = setTimeout(() => void this.query().catch(() => {}), Math.max(0, next - Date.now()));
    this.timer.unref();
  }

  /** Queries the accounts one after the other; one asked for meanwhile is the same query. */
  private query(): Promise<void> {
    if (this.run) return this.run.done;
    const run: Run = { stop: new AbortController(), dropped: new Set(), done: Promise.resolve() };
    this.run = run;
    return run.done = this.queryAll(run).finally(() => { if (this.run === run) this.run = undefined; });
  }

  private async queryAll({ stop: { signal }, dropped }: Run): Promise<void> {
    try {
      for (const account of await this.list()) {
        const last = this.saved.accounts[account.id];
        // Signed out, it has nothing to query; in an unknown state only figures there are can be out of date.
        if (signal.aborted || account.state !== 'signed-in' && !last) continue;
        const result = await this.queryAccount(account, last, signal);
        if (!signal.aborted && !dropped.has(account.id)) this.saved.accounts[account.id] = result;
      }
    } finally {
      if (!signal.aborted) {
        this.due = false;
        this.signedIn = false;
        this.saved.since = new Date().toISOString();
        this.schedule();
        this.save();
      }
    }
  }

  private async queryAccount(account: AccountEntry, last: AccountQuota | undefined, stopped: AbortSignal): Promise<AccountQuota> {
    const late = new AbortController();
    const timer = setTimeout(() => late.abort(), queryTimeoutMs);
    try {
      if (account.state !== 'signed-in') throw new Error('The account cannot be read.');
      const meters = await this.source.read(account, { signal: AbortSignal.any([stopped, late.signal]), known: last?.dataAt !== undefined });
      const checkedAt = new Date().toISOString();
      return meters ? { status: 'ok', checkedAt, dataAt: checkedAt, meters } : { status: 'unavailable', checkedAt, meters: [] };
    } catch {
      return { status: 'failed', checkedAt: new Date().toISOString(), ...(last?.dataAt && { dataAt: last.dataAt }), meters: last?.meters ?? [] };
    } finally { clearTimeout(timer); }
  }

  async close(): Promise<void> {
    this.closed = true;
    clearTimeout(this.timer);
    this.run?.stop.abort();
    await Promise.allSettled([this.run?.done]);
  }
}

function load(file: string): Record<string, Saved> {
  try { return (object(JSON.parse(readFileSync(file, 'utf8'))) ?? {}) as Record<string, Saved>; } catch { return {}; }
}

/** `file`: the host's state file for it. The host's own queries go on with no page open, from now until close(). */
export function createHarnessQuota(providers: Readonly<Record<string, AccountProvider>>,
  accounts: Pick<ReturnType<typeof createHarnessAccounts>, 'list' | 'onChanged'>, file: string) {
  const saved = load(file);
  const save = () => write(file, Buffer.from(`${JSON.stringify(saved)}\n`), 0o600);
  const schedules = new Map(Object.entries(providers).map(([harness, { quota }]) => [harness, quota &&
    new QuotaSchedule(quota, saved[harness] ??= { accounts: {} }, async () => (await accounts.list(harness)).accounts, save)]));
  accounts.onChanged((harness, ...change) => schedules.get(harness)?.forget(...change));

  function read(harness: string): HarnessQuota {
    if (!schedules.has(harness)) throw failure(404, '此 Harness 没有账户。');
    return schedules.get(harness)?.view() ?? { supported: false, interval: 0, accounts: {} };
  }
  return {
    read,
    async act(harness: string, body: Data): Promise<HarnessQuota> {
      const { supported } = read(harness);
      const schedule = schedules.get(harness);
      if (!supported || !schedule) throw failure(400, `${providers[harness]!.name} 不支持查询额度。`);
      const interval = quotaIntervals.find(value => value === body.interval);
      if (Object.keys(body).length !== 1 || body.action !== 'refresh' && interval === undefined) throw failure(400, '不支持此额度操作。');
      if (interval === undefined) await schedule.refresh();
      else schedule.choose(interval);
      return read(harness);
    },
    close: () => Promise.all([...schedules.values()].map(schedule => schedule?.close())).then(() => {}),
  };
}
