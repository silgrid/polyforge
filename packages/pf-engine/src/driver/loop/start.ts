// Go: internal/polyforge/driver/start.go — runs a Driver as the runtime's agent: the handle the runtime kills and
// the observe lane watches for the driver's exit (polyforge#286 dev.29 D2c, F19).

import { setTimeout as delay } from 'node:timers/promises';
import { join } from 'node:path';
import { capsule } from '@polyforge/pf-core';
import { formatDuration } from '@polyforge/pf-core/gostd';
import type { protocol } from '@polyforge/pf-core/contract';
import { WrappedError, errorText } from '@polyforge/pf-core/errors';
import type { driver, observe, runtime } from '../../seams/index.ts';
import type { Spawner } from '../../spawn/index.ts';
import type { Defaults, Link } from '../../supervise/index.ts';
import { blockOnContract, newStepSpawnAdapter, snapshotContractMismatch, type StepSpawnAdapter } from '../prompt/index.ts';
import { ReplanReasonPrefix, StatusBlocked, TransReplan, isReplanBlock, transition, type DriverCore } from '../state/index.ts';
import { currentSpawnN, newDriver, resumeCurrent, run } from './driver.ts';
import { ownerMessage } from '../interact/index.ts';

/** Go: errNoDriver — a handle's answer when no driver runs behind it (a capsule parked kind contract). */
const errNoDriver = new Error(
  'driver: no driver runs this work item: its lane snapshot cannot run on this pf — another workflow contract version, or keys this pf does not know (blocked, kind contract)',
);

/** Each handle's finisher: records run()'s outcome and settles exit(). */
const finishers = new WeakMap<Handle, (err: unknown) => void>();

/**
 * finishHandle records run()'s outcome on h (null = it resolved) and settles its exit — start's own step, exported
 * for this lane's tests only (the module entry does not re-export it). Go: `h.err = …; close(h.done)`.
 */
export function finishHandle(h: Handle, err: unknown): void {
  finishers.get(h)!(err);
}

/** Whether err is the cancellation (Go: errors.Is(err, context.Canceled)): an AbortError on its cause chain. */
function isCanceled(err: unknown): boolean {
  const seen = new Set<unknown>();
  for (let e: unknown = err; e !== null && e !== undefined && !seen.has(e); e = (e as { cause?: unknown }).cause) {
    seen.add(e);
    if ((e as { name?: unknown }).name === 'AbortError') return true;
    if (typeof e !== 'object') break;
  }
  return false;
}

/**
 * Go: Handle — a running run(): the runtime's agent handle (spawn.Handle) plus the exit signal the observe monitor
 * waits on, and the owner's message face (runtime.DriverAnswerFace). Build it with start(); the constructor is the
 * start path's own.
 */
export class Handle implements runtime.AgentHandle, observe.Handle, runtime.DriverAnswerFace {
  readonly #drv: DriverCore | null;
  readonly #cancel: () => void;
  readonly #started: string;
  readonly #exit = Promise.withResolvers<void>();
  #done = false;
  #err: unknown = null;

  /** Takes the start path's parts: the driver (null = none runs: a contract park), the stop and the label. */
  constructor(drv: DriverCore | null, cancel: () => void, started: string) {
    this.#drv = drv;
    this.#cancel = cancel;
    this.#started = started;
    finishers.set(this, (err) => {
      this.#err = err;
      this.#done = true;
      this.#exit.resolve();
    });
  }

  /**
   * Go: OwnerMessage — relays one owner message to the current step's agent (workflow contract v2 §5.2): recorded
   * first, then delivered into the live process or carried by the resumed session. A handle with no driver behind
   * it rejects with the no-driver error (Go errNoDriver, text verbatim).
   */
  ownerMessage(signal: AbortSignal, text: string, by: string): Promise<protocol.OwnerMessageAck> {
    if (this.#drv === null) return Promise.reject(errNoDriver);
    return ownerMessage(this.#drv, signal, text, by);
  }

  /** Go: Exit — settles once run() has returned and the driver writes nothing more (the confirmed exit). */
  exit(): Promise<void> {
    return this.#exit.promise;
  }

  /** Go: PID — the station's own pid (the driver runs in-process). */
  pid(): number {
    return process.pid;
  }

  /** Go: StartedAt — `driver-<spawnN+1>`. */
  startedAt(): string {
    return this.#started;
  }

  alive(): boolean {
    return !this.#done;
  }

  done(): boolean {
    return this.#done;
  }

  /**
   * Go: Terminate — aborts run() and waits, bounded, until it returned: a stop that merely returned would let the
   * old driver's journal appends land after the relaunch read the journal. Rejects with run()'s error when that was
   * not the cancellation, or with `driver: did not exit within <bound>` when the bound passed first.
   */
  async terminate(boundMs: number): Promise<void> {
    this.#cancel();
    const bound = new AbortController();
    const exited = await Promise.race([
      this.#exit.promise.then(() => true),
      delay(Math.max(boundMs, 0), false, { signal: bound.signal }).catch(() => false),
    ]);
    bound.abort();
    if (!exited) throw new Error(`driver: did not exit within ${formatDuration(BigInt(Math.trunc(boundMs)) * 1_000_000n)}`);
    if (this.#err !== null && !isCanceled(this.#err)) throw this.#err;
  }
}

/** Go: StartConfig — what one driver derivation needs from the runtime (fields as driver.Config where shared). */
export interface StartConfig {
  wi?: string;
  capsuleDir?: string;
  bundleName?: string;
  /** The owning session's PUBLIC fingerprint. */
  sessionHandle?: string;
  /** The job's derivation ordinal (≥1); the handle's startedAt label is `driver-<spawnN+1>`. */
  spawnN?: number;
  /** The runtime's process spawner the step spawn adapter derives through. */
  spawner?: Spawner | null;
  /** The runtime's dispatch-time candidate composition (polyforge#33): the driver's only candidate source. */
  compose?: (() => Promise<Map<string, string[]> | null>) | null;
  /** The runtime's read of the epic's children as aihub holds them (null on a capsule that is not an epic's). */
  epicChildren?: (() => Promise<capsule.EpicChild[] | null>) | null;
  /** The runtime's read of the work item's goal and content (the step-boundary re-check; null = none). */
  ticketSpec?: (() => Promise<{ goal: string; content: string }>) | null;
  /** A person sent the parked work item back to draft since its last close: the lane starts over at its first step. */
  replanned?: boolean;
  /** The runtime's dispatch-time param composition (polyforge#78), called at every dispatch beside compose. */
  params?: (() => Promise<Map<string, Map<string, string>> | null>) | null;
  /** Archives the dispatch the previous derivation left without a result (null on a fresh claim or a deliberate stop). */
  interrupted?: driver.InterruptedDispatch | null;
  stepEnded?: ((signal: AbortSignal) => Promise<void>) | null;
  /** Sums one dispatch's token usage at its end (driver.Config.dispatchUsage; null = recorded unknown). */
  dispatchUsage?: driver.Config['dispatchUsage'];
  /** The step claude processes' config dir (the operator's ~/.claude, polyforge#292). */
  claudeConfigDir?: string;
  /** null = stderr only */
  log?: driver.EventLogger | null;
  /** null = unsupervised */
  link?: Link | null;
  /** the global X, Y, T */
  limits?: Defaults;
  /** When set, consulted at every judgement so a live station reload changes the bounds without a restart. */
  limitsFunc?: (() => Defaults) | null;
  /** The current Host-configured additional classification rules (polyforge#51). */
  textRulesFunc?: (() => driver.TextRules) | null;
  admission?: driver.VerifyAdmission | null;
  forge?: driver.Forge | null;
  intervalLeases?: driver.IntervalLeases | null;
  /** the hub's wrapping mark before the wrap step (driver.Config.enterWrapping) */
  enterWrapping?: (() => Promise<void>) | null;
  hubWrites?: driver.PendingWritesSink | null;
  ownerWait?: ((waiting: boolean) => void) | null;
  /** The live agent language (`[daemon] agent_language`), read at every dispatch and handoff.md section. */
  language?: (() => string) | null;
}

/**
 * Go: Start — instantiates the driver over the capsule and runs it in the background. A lane snapshot of another
 * workflow contract version, or one whose only defects are keys this pf does not know, parks the capsule blocked
 * (kind contract) and answers a handle that is already done with no driver behind it. Rejects (nothing runs) on an
 * empty capsule dir or bundle name, an adapter or driver build failure, an unreadable spawn journal, or a failed
 * owner resume of a parked workflow. signal is the parent of the run: aborting it stops the driver like terminate().
 */
export async function start(signal: AbortSignal, cfg: StartConfig): Promise<Handle> {
  const capsuleDir = cfg.capsuleDir ?? '';
  const bundleName = cfg.bundleName ?? '';
  if (capsuleDir === '' || bundleName === '') throw new Error('driver: capsule dir or bundle name empty');
  const wiID = cfg.wi ?? '';
  const wi: Required<driver.WIInfo> = { id: wiID, capsuleDir, bundleName, sessionHandle: cfg.sessionHandle ?? '' };
  const started = `driver-${(cfg.spawnN ?? 0) + 1}`;
  // a lane snapshot of another workflow contract version, or one a newer pf wrote (keys this pf does not know),
  // cannot run here: park it blocked (kind contract) and run nothing — a resume parks it again
  const reason = await snapshotContractMismatch(join(capsuleDir, capsule.DirWorkflows, bundleName));
  if (reason !== '') {
    try {
      await blockOnContract(join(capsuleDir, capsule.ExecutionJSON), wiID, reason);
    } catch (err) {
      throw new WrappedError('driver: contract block: ', err);
    }
    const h = new Handle(null, () => undefined, started);
    finishHandle(h, null);
    return h;
  }
  let adapter: StepSpawnAdapter;
  try {
    adapter = await newStepSpawnAdapter({
      wi,
      spawner: cfg.spawner ?? null,
      link: cfg.link ?? null,
      claudeConfigDir: cfg.claudeConfigDir ?? '',
      language: cfg.language ?? null,
    });
  } catch (err) {
    throw new WrappedError('driver: adapter: ', err);
  }
  // step ordinals continue from the capsule's spawn journal (the fence's source of truth, never silently fresh)
  let stepSeed: number;
  try {
    stepSeed = await capsule.spawnJournalMaxN(capsuleDir);
  } catch (err) {
    throw new WrappedError('driver: spawn journal unreadable: ', err);
  }
  cfg.link?.reset(); // a new driver epoch: no fence or verdict of a predecessor leaks in
  let drv: DriverCore;
  try {
    drv = await newDriver({
      wi,
      bundleDir: adapter.bundleDir,
      workflow: adapter.workflow,
      spawner: adapter,
      spawnN: stepSeed,
      log: cfg.log ?? null,
      link: cfg.link ?? null,
      ...(cfg.limits !== undefined ? { limits: cfg.limits } : {}),
      limitsFunc: cfg.limitsFunc ?? null,
      textRulesFunc: cfg.textRulesFunc ?? null,
      compose: cfg.compose ?? null,
      epicChildren: cfg.epicChildren ?? null,
      ticketSpec: cfg.ticketSpec ?? null,
      params: cfg.params ?? null,
      interrupted: cfg.interrupted ?? null,
      stepEnded: cfg.stepEnded ?? null,
      dispatchUsage: cfg.dispatchUsage ?? null,
      admission: cfg.admission ?? null,
      forge: cfg.forge ?? null,
      intervalLeases: cfg.intervalLeases ?? null,
      enterWrapping: cfg.enterWrapping ?? null,
      ownerWait: cfg.ownerWait ?? null,
      hubWrites: cfg.hubWrites ?? null,
      language: cfg.language ?? null,
    });
  } catch (err) {
    throw new WrappedError('driver: ', err);
  }
  // a capsule that arrives BLOCKED would make run() exit at once, forever: every claim of a parked capsule is the
  // owner's resume, so the frozen step is re-dispatched in place
  if (drv.exec.workflow_status === StatusBlocked) {
    try {
      // a new direction a person gave a parked work item: the lane starts over before the resume
      if ((cfg.replanned ?? false) && !isReplanBlock(drv.exec.blocked_reason)) {
        await transition(drv, { kind: TransReplan, reason: ReplanReasonPrefix + 'a person sent the parked work item back to draft for a new plan', spawnN: currentSpawnN(drv) });
      }
      await resumeCurrent(drv);
    } catch (err) {
      throw new WrappedError('driver: owner resume of the parked workflow: ', err);
    }
  }
  const stop = new AbortController();
  const dsignal = AbortSignal.any([signal, stop.signal]);
  const h = new Handle(drv, () => stop.abort(), started);
  void (async () => {
    let err: unknown = null;
    try {
      await run(drv, dsignal);
    } catch (e) {
      err = e ?? new Error('driver: Run failed with an empty error');
    }
    // a returned run writes nothing more — the runtime may hand the capsule to another writer now (a relaunch)
    await stopWrites(drv);
    finishHandle(h, err);
    if (err !== null) process.stderr.write(`driver: ${wiID}: Run: ${errorText(err)}\n`);
  })();
  return h;
}

/**
 * Go: ErrDriverStopped — every write's answer once run() has returned: the runtime may already have handed the
 * capsule to another writer (a relaunch), so a late write must fail loudly, never land or vanish. Compare by
 * identity (the transition rejects with this very object).
 */
export const ErrDriverStopped: Error = new Error(
  "driver: this driver's Run has returned; it writes nothing more — retry once the work item's next derivation is live",
);

/**
 * Go: stopWrites — fences the driver once run() has returned: every later transition answers ErrDriverStopped (a
 * failed persist's error stays the answer when it came first). Waits for an in-flight transition (d.mu).
 */
export async function stopWrites(d: DriverCore): Promise<void> {
  await d.mu.run(() => {
    if (d.failed === null) d.failed = ErrDriverStopped;
  });
}
