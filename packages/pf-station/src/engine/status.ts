// The status read is available to agents; the Host's write routes are not.

import { contractRange, version } from '../../../../apps/pf/src/kernel/index.ts';
import { formatDuration } from '@polyforge/pf-core/gostd';
import { ERROR_CODES, cli, go, marshal, type GoType } from '../../../contract/index.ts';
import { PfError, environ } from '@polyforge/kernel';
import { DefaultDriverStall } from '../../../session/src/observe/index.ts';
import { envNames } from '../../../session/src/runtime/proc/index.ts';
import { fillDefaults } from '../../../session/src/supervise/index.ts';
import { faceStatus, reloadStatusSnapshot, type HubRegistry } from '@polyforge/hub/host';
import { decodeBody } from '../jobs/body.ts';
import { ClaimPaused } from '../../../workitem/index.ts';
import { ErrShuttingDown } from '../../../execution/src/resources/index.ts';
import { answerError, answerErrorOf, answerJSON, type Route, type RouteHandler } from '../../../../apps/station/src/routes/index.ts';
import { commandPathNow, stepPathNow } from '../../../execution/src/step/index.ts';
import type { HubEngine } from '@polyforge/hub/host';
import type { HarnessCell } from '../../../../apps/station/src/engine/host.ts';
import type { cli as cliTypes } from '../../../contract/index.ts';

/** POST /ops/config's body: max only; auto is read to refuse it (Go: struct { Auto *bool; Max *int }). */
interface OpsConfigRequest {
  auto?: boolean | null;
  max?: number | bigint | null;
}
const OpsConfigRequest: GoType<OpsConfigRequest> = go.struct('daemon.opsConfigRequest', () => [
  go.field('auto', go.ptr(go.bool)),
  go.field('max', go.ptr(go.int)),
]);

/** Go opsConfigResponse {Auto, Max}: auto says whether pulls keep arriving. */
interface OpsConfigResponse {
  auto: boolean;
  max: number;
}
const OpsConfigResponse: GoType<OpsConfigResponse> = go.struct('daemon.opsConfigResponse', () => [
  go.field('auto', go.bool),
  go.field('max', go.int),
]);

/** Go supervisionStatus: the EFFECTIVE bounds (an unset T reads its default; an unset N the default, negative = off). */
function supervisionStatus(c: HubEngine): cliTypes.SupervisionStatus {
  const stepMs = fillDefaults({ stepTimeoutMs: Number(c.live.getStepTimeout()) / 1e6 }).stepTimeoutMs;
  let stallNs = c.live.getStallWindow();
  if (stallNs === 0n) stallNs = BigInt(DefaultDriverStall) * 1_000_000n;
  return { step_timeout: formatDuration(BigInt(Math.round(stepMs * 1e6))), stall_window: formatDuration(stallNs) };
}

/** The Cell's harness settings for the injected GET /status?harnesses=1 provider. */
export function harnessCell(c: HubEngine): HarnessCell {
  return {
    piBin: c.cfg.piBin,
    claudeBin: c.live.getClaudeBin(),
    harnessRoot: c.rtCfg.harnessRoot ?? '',
    profile: c.profile === 'default' ? '' : c.profile,
  };
}

/** The provider of the harness facts (EngineOptions.harnesses), null = none injected. */
export type HarnessProvider = ((cell: HarnessCell) => Promise<Record<string, cliTypes.HarnessStatus>>) | null;

/** Go statusSnapshot: this Cell's GET /status answer (the Host aggregate starts from the default Cell's). */
export async function statusSnapshot(c: HubEngine, withHarnesses: boolean, harnesses: HarnessProvider): Promise<cliTypes.StatusResponse> {
  const [jobs, running] = await c.statusJobs();
  const s: cliTypes.StatusResponse = {
    machine_id: c.cfg.machineID,
    version,
    display_name: c.cfg.displayName,
    auto: c.modes.pulling(),
    workspaces: c.plan().workspaces(),
    workflows_dir: c.cfg.workflowsDir,
    shutting_down: c.modes.shuttingDown(),
    env_warnings: c.cfg.envWarnings,
    env_names: envNames(environ(c.host.env)),
    command_path: commandPathNow(c.envSource()),
    step_path: await stepPathNow(c.envSource()),
    jobs,
    queue: { pending: c.q.lenPending(), running, max_concurrent: c.q.maxConcurrent(), max_configured: c.core.maxConfigured },
    supervision: supervisionStatus(c),
    reload: reloadStatusSnapshot(c.core),
    machine_face: faceStatus(c.core),
    tasks: await c.tasks.summarize(),
    execution_disabled: c.executionDisabled(),
    contract: contractRange,
  };
  if (withHarnesses && harnesses !== null) s.harnesses = await harnesses(harnessCell(c));
  return s;
}

/** The refusal of an auto switch: the station pulls only when asked. */
export const autoSwitchGone = 'ops config: there is no auto switch — work is pulled onto this host only when asked (`pf ops pull`, which the butler runs); without pulls only an explicit pf submit runs';

/** Go applyOpsConfig: one POST /ops/config body applied to this Cell. */
export async function applyOpsConfig(c: HubEngine, req: OpsConfigRequest): Promise<OpsConfigResponse> {
  const max = req.max === null || req.max === undefined ? null : Number(req.max);
  if ((req.auto ?? null) !== null) throw new PfError(ERROR_CODES.ErrDaemonBadInput, autoSwitchGone);
  if (max === null) throw new PfError(ERROR_CODES.ErrDaemonBadInput, 'ops config requires max');
  if (max < 1) throw new PfError(ERROR_CODES.ErrDaemonBadInput, 'max must be >= 1 (DAEMON-400)');
  try {
    c.q.setMaxConcurrent(max);
  } catch (err) {
    throw new PfError(ERROR_CODES.ErrDaemonBadInput, (err as Error).message);
  }
  return { auto: c.modes.pulling(), max: c.q.maxConcurrent() };
}

/** Go writeAdmissionErr for ErrShuttingDown: DAEMON-410 with its text; anything else as writeErrOf. */
function opsErr(err: unknown) {
  if (err === ErrShuttingDown) return answerError(ERROR_CODES.ErrDaemonGone, ErrShuttingDown.message);
  return answerErrorOf(err);
}

/** The Host's shared state the Host routes read. */
export interface HostView {
  registry: HubRegistry;
  hubOf(cell: unknown): HubEngine;
  hostSlots: { max(): number; setMax(n: number): void };
  taskSlots: { max(): number; running(): number };
  pause: HostPause;
  harnesses: HarnessProvider;
}

/** Go statusRoute (cells.go:801): the Host aggregate. */
export async function hostStatus(h: HostView, withHarnesses: boolean): Promise<cliTypes.StatusResponse> {
  const def = h.hubOf(h.registry.resolve('default')); // Go routeTo: DAEMON-404 when the default Cell has no runtime
  const agg = await statusSnapshot(def, withHarnesses, h.harnesses);
  agg.jobs = [];
  agg.queue = { ...agg.queue, pending: 0, running: 0, max_concurrent: h.hostSlots.max() };
  const tasks: cliTypes.TaskSummary = { running: 0, limit: h.taskSlots.max(), completed: 0, capped: 0, failed: 0, interrupted: 0 };
  agg.tasks = tasks;
  agg.background_model_calls = { bound: h.taskSlots.max(), running: h.taskSlots.running() };
  agg.cells = [];
  for (const e of h.registry.sorted()) {
    agg.cells.push(h.registry.profileRow(e));
    if (e.hub === null) continue;
    const c = h.hubOf(e.hub);
    const [jobs, running] = await c.statusJobs();
    for (const j of jobs) j.profile = e.profile;
    agg.jobs.push(...jobs);
    agg.queue.running += running;
    agg.queue.pending += c.q.lenPending();
    const s = await c.tasks.summarize();
    tasks.running += s.running;
    tasks.completed += s.completed;
    tasks.capped += s.capped;
    tasks.failed += s.failed;
    tasks.interrupted += s.interrupted;
  }
  return agg;
}

/**
 * GET /status: a user request naming a profile is that Cell's own snapshot (Go: the Cell's statusRoute; DAEMON-404
 * for an unknown profile or a Cell with no live runtime); otherwise, an agent's included, the Host aggregate.
 */
export function statusRoute(h: HostView): RouteHandler {
  return async (req) => {
    const withHarnesses = new URLSearchParams(req.rawQuery).get('harnesses') === '1';
    if (req.identity.kind === 'user' && req.identity.profile !== '') {
      const c = h.hubOf(h.registry.resolve(req.identity.profile));
      return answerJSON(200, marshal(cli.StatusResponse, await statusSnapshot(c, withHarnesses, h.harnesses)));
    }
    return answerJSON(200, marshal(cli.StatusResponse, await hostStatus(h, withHarnesses)));
  };
}

/** One Cell's POST /ops/config (Go the Cell's opsConfigRoute; the body read as the Host's, decodeBody: 8 MiB, "body: "). */
async function hubOpsConfig(c: HubEngine, raw: Uint8Array) {
  try {
    return answerJSON(200, marshal(OpsConfigResponse, await applyOpsConfig(c, decodeBody(OpsConfigRequest, raw))));
  } catch (err) {
    return opsErr(err);
  }
}

/**
 * POST /ops/config: a user request naming a profile is that Cell's own ceiling (DAEMON-404 for an unknown
 * profile or a Cell with no live runtime); otherwise every serving Cell's and the Host ceiling (Go cells.go
 * opsConfigRoute).
 */
export function opsConfigRoute(h: HostView): RouteHandler {
  return async (req) => {
    if (req.identity.kind === 'user' && req.identity.profile !== '') return hubOpsConfig(h.hubOf(h.registry.resolve(req.identity.profile)), req.body);
    const body: OpsConfigRequest = decodeBody(OpsConfigRequest, req.body);
    const max = body.max === null || body.max === undefined ? null : Number(body.max);
    if ((body.auto ?? null) !== null) return answerError(ERROR_CODES.ErrDaemonBadInput, autoSwitchGone);
    if (max === null) return answerError(ERROR_CODES.ErrDaemonBadInput, 'ops config requires max');
    if (max < 1) return answerError(ERROR_CODES.ErrDaemonBadInput, 'max must be >= 1 (DAEMON-400)');
    h.hostSlots.setMax(max);
    let last: OpsConfigResponse = { auto: false, max: 0 };
    for (const e of h.registry.sorted()) {
      if (e.hub === null) continue;
      const c = h.hubOf(e.hub);
      const hubReq: OpsConfigRequest = { max };
      const cm = c.core.hubMaxConcurrentJobs;
      if (cm > 0 && cm < max) hubReq.max = cm; // a Cell's own ceiling stays below the Host's
      let resp: OpsConfigResponse;
      try {
        resp = await applyOpsConfig(c, hubReq);
      } catch (err) {
        return opsErr(err);
      }
      if (e.profile === 'default') last = resp;
    }
    last.max = max; // the Host ceiling
    return answerJSON(200, marshal(OpsConfigResponse, last));
  };
}

/** The Host pause (`pf pause --host`): in memory, or held from the start until `pf resume --host`. */
export class HostPause {
  #mode: 'open' | 'paused' | 'startup' = 'open';
  #startup?: Promise<void>;
  #resumeRecovery?: () => void;
  pause(): void {
    if (this.#mode === 'open') this.#mode = 'paused';
  }
  pauseOnStart(): void {
    this.#mode = 'startup';
    this.#startup = new Promise(resolve => { this.#resumeRecovery = resolve; });
  }
  resume(): void {
    this.#mode = 'open';
    this.#startup = undefined;
    this.#resumeRecovery?.();
    this.#resumeRecovery = undefined;
  }
  // Live pauses drain admitted work; validation holds both queued claims and crash recovery.
  startupHold(): Promise<void> | undefined { return this.#startup; }
  refusal(): Error | null {
    return this.#mode === 'paused' || this.#mode === 'startup' ?
      new PfError(ERROR_CODES.ErrDaemonConflict, 'this Host is paused: new work is refused until `pf resume --host`') : null;
  }
}

/** Every job left is a settled pause, nothing admitting, queued or held (one synchronous read). */
function hubIdle(c: HubEngine): boolean {
  if (c.core.admitting !== 0) return false;
  for (const ji of c.facade.list()) if (!ji.pauseSettled) return false;
  return c.q.idle() && c.analysis.tasksHeld() === 0;
}

/** The serving Cells that hold work or an unpaused session claim. */
function busyHubs(h: Pick<HostView, 'registry' | 'hubOf'>): string[] {
  const busy: string[] = [];
  for (const e of h.registry.sorted()) {
    if (e.hub === null) continue;
    const hub = h.hubOf(e.hub);
    if (!hubIdle(hub) || hub.sessions.list().some(c => c.state !== ClaimPaused)) busy.push(e.profile);
  }
  return busy;
}

function hostPauseRoute(paused: boolean): (h: HostView) => RouteHandler {
  return h => async req => {
    if (req.identity.kind === 'user' && req.identity.profile !== '') {
      return answerError(ERROR_CODES.ErrDaemonBadInput, 'Host pause and resume take no profile');
    }
    if (req.body.length > 0) return answerError(ERROR_CODES.ErrDaemonBadInput, 'Host pause and resume take no request body');
    if (!paused) {
      h.pause.resume();
      return answerJSON(200, JSON.stringify({ paused }));
    }
    h.pause.pause();
    const busy = busyHubs(h);
    return answerJSON(200, JSON.stringify({ paused, idle: busy.length === 0, busyCells: busy }));
  };
}

/** The engine's own rows, all at the Host layer. */
export const ENGINE_ROUTES: readonly Route<HostView>[] = Object.freeze([
  { scope: 'host', method: 'GET', path: '/status', handler: statusRoute },
  { scope: 'host', method: 'POST', path: '/ops/config', handler: opsConfigRoute },
  { scope: 'host', method: 'POST', path: '/ops/pause', userOnly: true, handler: hostPauseRoute(true) },
  { scope: 'host', method: 'POST', path: '/ops/resume', userOnly: true, handler: hostPauseRoute(false) },
]);
