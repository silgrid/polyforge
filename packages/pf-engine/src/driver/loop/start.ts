// Go: internal/polyforge/driver/start.go — runs a Driver as the runtime's agent: the handle the runtime kills and
// the observe lane watches for the driver's exit (polyforge#286 dev.29 D2c, F19).

import type { capsule } from '@polyforge/pf-core';
import type { protocol } from '@polyforge/pf-core/contract';
import type { driver, observe, runtime } from '../../seams/index.ts';
import type { Spawner } from '../../spawn/index.ts';
import type { Defaults, Link } from '../../supervise/index.ts';
import type { DriverCore } from '../state/index.ts';

/**
 * Go: Handle — a running run(): the runtime's agent handle (spawn.Handle) plus the exit signal the observe monitor
 * waits on, and the owner's message face (runtime.DriverAnswerFace). Build it with start(); the constructor is the
 * start path's own.
 */
export class Handle implements runtime.AgentHandle, observe.Handle, runtime.DriverAnswerFace {
  /** Takes the start path's parts: the driver (null = none runs: a contract park), the stop and the label. */
  constructor(drv: DriverCore | null, cancel: () => void, started: string) {
    void drv, cancel, started;
    throw new Error('unimplemented: Handle');
  }

  /**
   * Go: OwnerMessage — relays one owner message to the current step's agent (workflow contract v2 §5.2): recorded
   * first, then delivered into the live process or carried by the resumed session. A handle with no driver behind
   * it rejects with the no-driver error (Go errNoDriver, text verbatim).
   */
  ownerMessage(signal: AbortSignal, text: string, by: string): Promise<protocol.OwnerMessageAck> {
    void signal, text, by;
    throw new Error('unimplemented: Handle.ownerMessage');
  }

  /** Go: Exit — settles once run() has returned and the driver writes nothing more (the confirmed exit). */
  exit(): Promise<void> {
    throw new Error('unimplemented: Handle.exit');
  }

  /** Go: PID — the station's own pid (the driver runs in-process). */
  pid(): number {
    throw new Error('unimplemented: Handle.pid');
  }

  /** Go: StartedAt — `driver-<spawnN+1>`. */
  startedAt(): string {
    throw new Error('unimplemented: Handle.startedAt');
  }

  alive(): boolean {
    throw new Error('unimplemented: Handle.alive');
  }

  done(): boolean {
    throw new Error('unimplemented: Handle.done');
  }

  /**
   * Go: Terminate — aborts run() and waits, bounded, until it returned: a stop that merely returned would let the
   * old driver's journal appends land after the relaunch read the journal. Rejects with run()'s error when that was
   * not the cancellation, or with `driver: did not exit within <bound>` when the bound passed first.
   */
  terminate(boundMs: number): Promise<void> {
    void boundMs;
    throw new Error('unimplemented: Handle.terminate');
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
  /** The runtime's dispatch-time param composition (polyforge#78), called at every dispatch beside compose. */
  params?: (() => Promise<Map<string, Map<string, string>> | null>) | null;
  /** Archives the dispatch the previous derivation left without a result (null on a fresh claim or a deliberate stop). */
  interrupted?: driver.InterruptedDispatch | null;
  stepEnded?: ((signal: AbortSignal) => Promise<void>) | null;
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
  hubWrites?: driver.PendingWritesSink | null;
  ownerWait?: ((waiting: boolean) => void) | null;
  /** The live agent language (`[daemon] agent_language`), read at every dispatch and handoff.md section. */
  language?: (() => string) | null;
  /** Whether the lane is one this build verifies: a lane it refuses keeps every stop human. */
  laneVerifiable?: ((lane: string) => boolean) | null;
}

/**
 * Go: Start — instantiates the driver over the capsule and runs it in the background. A lane snapshot of another
 * workflow contract version parks the capsule blocked (kind contract) and answers a handle that is already done with
 * no driver behind it. Rejects (nothing runs) on an empty capsule dir or bundle name, an adapter or driver build
 * failure, an unreadable spawn journal, or a failed owner resume of a parked workflow. signal is the parent of the
 * run: aborting it stops the driver like terminate().
 */
export async function start(signal: AbortSignal, cfg: StartConfig): Promise<Handle> {
  void signal, cfg;
  throw new Error('unimplemented: start');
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
  void d;
  throw new Error('unimplemented: stopWrites');
}
