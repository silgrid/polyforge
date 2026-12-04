// manager.ts — Go: internal/polyforge/task/manager.go (polyforge#286 dev.29 E8, TS-SPLIT F21).
//
// The in-memory task manager of one Cell: the task lane's concurrency bound (the Host's max_concurrent_tasks,
// shared by every Cell's manager through one Slots; DefaultLimit when unset — outside the job slots), the spawn path
// (live candidate resolution, the project's workspace, the task's scratch directories, the background run),
// candidate rotation inside ONE shared wall/token budget, the four terminal states, the truncated-output capture and
// list/show/cancel. A finished task lives in the store only.
//
// Shutdown (W72, GATE-3C batch3c/report.md:22): close() is one linearization point. From its call on, spawn
// rejects (ErrClosed) — a spawn already past its admission when close() began finishes starting and is interrupted
// with the rest; close() then ends every running task (interrupted) and resolves only after every run's terminal
// record, prune, Done and OnTerminal (the analysis comment and re-queue) have finished — no write lands after it.
// Go's wg.Add could follow Close (manager.go Spawn never looked); that race is not ported.
//
// Not ported: Wait (its callers, the message analyzer and prompter, are cut — D2), the read-only profile (E-4).

import { cli } from '@polyforge/pf-core/contract';
import { PfError } from '@polyforge/pf-core/errors';
import type { Defaults } from '../supervise/index.ts';
import type { Runner } from './dispatch.ts';
import type { Store } from './store.ts';
import type { Spec, Task } from './task.ts';

/**
 * Go errLimit (errors.Is ErrLimit): a spawn refused at the task lane's bound — names the running count, the bound
 * and its key, keeps `limit` and `nothing is queued` (the words clients match). Retryable: the analysis queue keeps
 * the entry. The route maps it to DAEMON-409 (Go taskErr).
 */
export class ErrLimit extends PfError {
  constructor(running: number, max: number) {
    super('', `task spawn refused: ${running} tasks already running (the limit is ${max}, max_concurrent_tasks on this Host): nothing is queued`);
    this.name = 'ErrLimit';
  }
}

/** Go ErrNotFound: show/cancel of an unknown id (DAEMON-404 at the route). */
export class ErrNotFound extends PfError {
  constructor() {
    super('', 'no such task');
    this.name = 'ErrNotFound';
  }
}

/** Go ErrNotRunning: cancel of a task that is not running (DAEMON-409 at the route). */
export class ErrNotRunning extends PfError {
  constructor() {
    super('', 'task is not running');
    this.name = 'ErrNotRunning';
  }
}

/**
 * New (W72; Go has none): a spawn after close() began. Retryable like ErrLimit — the analysis entry stays queued
 * and the restarted station replays it.
 */
export class ErrClosed extends PfError {
  constructor() {
    super('', 'task spawn refused: the station is shutting down');
    this.name = 'ErrClosed';
  }
}

/** Go ErrorCancelled: the error of a task `pf task cancel` ended (the analysis re-queue tells it from a shutdown). */
export const ErrorCancelled = 'cancelled by `pf task cancel`';

/** Go Slots: the Host's one shared task bound (max_concurrent_tasks; DefaultLimit when unset or 0), adjustable live. */
export class Slots {
  /** Go SetMax: changes the bound (n <= 0 restores the default); running work is never stopped. */
  setMax(n: number): void {
    void n;
    throw new Error('unimplemented: Slots.setMax');
  }

  /** Go Max: the current bound. */
  max(): number {
    throw new Error('unimplemented: Slots.max');
  }

  /** Go Running: how many slots are taken. */
  running(): number {
    throw new Error('unimplemented: Slots.running');
  }

  /** Takes a slot below the bound (the manager's spawn; Go acquire). */
  acquire(): boolean {
    throw new Error('unimplemented: Slots.acquire');
  }

  /** Returns a slot (the manager's terminal transition; Go release). */
  release(): void {
    throw new Error('unimplemented: Slots.release');
  }
}

/** Go Config: the manager's wiring (E6 per Cell; the analysis hooks are E7's). Every hook runs with no manager state held. */
export interface Config {
  store: Store;
  runner: Runner;
  /** Go Resolve: the project's task candidates read LIVE (workspace yaml); rejects for an unmapped project or none declared */
  resolve: (project: string) => Promise<string[]>;
  /** Go WorkDir: the project's workspace (the harness's cwd); rejects (DAEMON-412) for an unmapped project */
  workDir: (project: string) => Promise<string>;
  /** Go OnTerminal: once per terminal transition (and per recovered record); close() awaits it */
  onTerminal?: ((t: Task) => void | Promise<void>) | null;
  now?: (() => Date) | null;
  /** the Host's shared bound; null = this manager's own check against DefaultLimit */
  slots?: Slots | null;
  /** Go Admit: the spawn-time refusal outside the bound (execution disabled, rotation pending); throws/rejects to refuse */
  admit?: (() => void | Promise<void>) | null;
  /** Go Done: returns an admit reservation (a refused spawn after admit, or a finished task) */
  done?: (() => void) | null;
  /** Go Limits: the stuck-detection bounds of every dispatch, live; null = the documented defaults */
  limits?: (() => Defaults) | null;
  /** Go PromptFor: the prompt ONE candidate runs with, consulted before every dispatch (analysis re-read); "" = the spec's */
  promptFor?: ((t: Task) => Promise<string>) | null;
}

/** What spawn takes: the spec's own facts (0 / absent budgets = the defaults; candidates are resolved live). */
export type SpawnSpec = Omit<Spec, 'candidates' | 'max_duration_ns' | 'max_tokens'> & {
  max_duration_ns?: number;
  max_tokens?: number;
};

/** Go Summary: the additive `tasks` block of GET /status (cli.TaskSummary). */
export type Summary = cli.TaskSummary;
export const Summary = cli.TaskSummary;

/** Go Manager: the task manager of one Cell. */
export class Manager {
  readonly cfg: Config;

  /** Go NewManager. */
  constructor(cfg: Config) {
    this.cfg = cfg;
  }

  /**
   * Go Spawn: starts one task and answers it (state running) at once. Rejects: validation and budget refusals
   * (PfError, no code), resolve/workDir/admit's own errors, ErrLimit at the bound, ErrClosed after close() began, a
   * broken scratch or a store failure. A refusal leaves no slot, no admission and no record.
   */
  spawn(spec: SpawnSpec): Promise<Task> {
    void spec;
    throw new Error('unimplemented: Manager.spawn');
  }

  /** Go Recover: every stored non-terminal task becomes interrupted (never resumed), each reported through onTerminal; once at station start. */
  recover(): Promise<void> {
    throw new Error('unimplemented: Manager.recover');
  }

  /** Go List: every known task newest first — the stored records overlaid with this manager's running ones. */
  list(): Promise<Task[]> {
    throw new Error('unimplemented: Manager.list');
  }

  /** Go Show: one task (the live record while it runs, else the store's); ErrNotFound. */
  show(id: string): Promise<Task> {
    void id;
    throw new Error('unimplemented: Manager.show');
  }

  /** Go Cancel: ends a running task (interrupted, ErrorCancelled); ErrNotFound / ErrNotRunning. */
  cancel(id: string): Promise<void> {
    void id;
    throw new Error('unimplemented: Manager.cancel');
  }

  /** Go Summarize: the known tasks counted by state, with the bound's live value (a store failure counts the running ones only). */
  summarize(): Promise<Summary> {
    throw new Error('unimplemented: Manager.summarize');
  }

  /**
   * Go Close (W72 semantics, see the file comment): refuses every later spawn, ends every running task
   * (interrupted) and resolves after every in-flight spawn, run, terminal write and onTerminal is done. Idempotent.
   */
  close(): Promise<void> {
    throw new Error('unimplemented: Manager.close');
  }
}
