// The status read is available to agents; the Host's write routes are not. The Kiri launcher still uses /ops/drain
// and its wire shape. Remove that route when Kiri no longer starts this station.

import { contractRange, version } from '@polyforge/pf-cli/kernel';
import { formatDuration } from '@polyforge/pf-core/gostd';
import { ERROR_CODES, cli, go, marshal, type GoType } from '@polyforge/pf-core/contract';
import { PfError, asPfError } from '@polyforge/pf-core/errors';
import { environ } from '@polyforge/pf-core/exec';
import { DefaultDriverStall } from '@polyforge/pf-engine/observe';
import { envNames } from '@polyforge/pf-engine/runtime/proc';
import { fillDefaults } from '@polyforge/pf-engine/supervise';
import { faceStatus, reloadStatusSnapshot, type CellRegistry } from '../cells/index.ts';
import { decodeBody } from '../jobs/body.ts';
import { ClaimPaused } from '../jobs/sessionclaim.ts';
import { ErrShuttingDown } from '../resources/index.ts';
import { answerError, answerErrorOf, answerJSON, type Route, type RouteHandler } from '../routes/index.ts';
import { commandPathNow, stepPathNow } from '../step/index.ts';
import type { CellEngine } from './cell.ts';
import type { HarnessCell } from './host.ts';
import type { cli as cliTypes } from '@polyforge/pf-core/contract';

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

/** POST /ops/drain's body (Go: struct { Upgrade, Force bool }). */
interface DrainBody {
  upgrade?: boolean;
  force?: boolean;
}
const DrainBody: GoType<DrainBody> = go.struct('daemon.drainRequest', () => [go.field('upgrade', go.bool), go.field('force', go.bool)]);

/** The drain's 200 answer (Go map[string]any → keys sorted: detail, forced, upgrading). */
interface DrainAnswerWire {
  detail: string;
  forced: boolean;
  upgrading: boolean;
}
const DrainAnswerWire: GoType<DrainAnswerWire> = go.struct('daemon.drainAnswer', () => [
  go.field('detail', go.string),
  go.field('forced', go.bool),
  go.field('upgrading', go.bool),
]);

/** Go supervisionStatus: the EFFECTIVE bounds (an unset T reads its default; an unset N the default, negative = off). */
function supervisionStatus(c: CellEngine): cliTypes.SupervisionStatus {
  const stepMs = fillDefaults({ stepTimeoutMs: Number(c.live.getStepTimeout()) / 1e6 }).stepTimeoutMs;
  let stallNs = c.live.getStallWindow();
  if (stallNs === 0n) stallNs = BigInt(DefaultDriverStall) * 1_000_000n;
  return { step_timeout: formatDuration(BigInt(Math.round(stepMs * 1e6))), stall_window: formatDuration(stallNs) };
}

/** The Cell's harness settings for the injected GET /status?harnesses=1 provider. */
export function harnessCell(c: CellEngine): HarnessCell {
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
export async function statusSnapshot(c: CellEngine, withHarnesses: boolean, harnesses: HarnessProvider): Promise<cliTypes.StatusResponse> {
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
export async function applyOpsConfig(c: CellEngine, req: OpsConfigRequest): Promise<OpsConfigResponse> {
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
  registry: CellRegistry;
  cellOf(cell: unknown): CellEngine;
  hostSlots: { max(): number; setMax(n: number): void };
  taskSlots: { max(): number; running(): number };
  drain: UpgradeDrain;
  harnesses: HarnessProvider;
}

/** Go statusRoute (cells.go:801): the Host aggregate. */
export async function hostStatus(h: HostView, withHarnesses: boolean): Promise<cliTypes.StatusResponse> {
  const def = h.cellOf(h.registry.resolve('default')); // Go routeTo: DAEMON-404 when the default Cell has no runtime
  const agg = await statusSnapshot(def, withHarnesses, h.harnesses);
  agg.jobs = [];
  agg.queue = { ...agg.queue, pending: 0, running: 0, max_concurrent: h.hostSlots.max() };
  const tasks: cliTypes.TaskSummary = { running: 0, limit: h.taskSlots.max(), completed: 0, capped: 0, failed: 0, interrupted: 0 };
  agg.tasks = tasks;
  agg.background_model_calls = { bound: h.taskSlots.max(), running: h.taskSlots.running() };
  agg.cells = [];
  for (const e of h.registry.sorted()) {
    agg.cells.push(h.registry.profileRow(e));
    if (e.cell === null) continue;
    const c = h.cellOf(e.cell);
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
      const c = h.cellOf(h.registry.resolve(req.identity.profile));
      return answerJSON(200, marshal(cli.StatusResponse, await statusSnapshot(c, withHarnesses, h.harnesses)));
    }
    return answerJSON(200, marshal(cli.StatusResponse, await hostStatus(h, withHarnesses)));
  };
}

/** One Cell's POST /ops/config (Go the Cell's opsConfigRoute; the body read as the Host's, decodeBody: 8 MiB, "body: "). */
async function cellOpsConfig(c: CellEngine, raw: Uint8Array) {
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
    if (req.identity.kind === 'user' && req.identity.profile !== '') return cellOpsConfig(h.cellOf(h.registry.resolve(req.identity.profile)), req.body);
    const body: OpsConfigRequest = decodeBody(OpsConfigRequest, req.body);
    const max = body.max === null || body.max === undefined ? null : Number(body.max);
    if ((body.auto ?? null) !== null) return answerError(ERROR_CODES.ErrDaemonBadInput, autoSwitchGone);
    if (max === null) return answerError(ERROR_CODES.ErrDaemonBadInput, 'ops config requires max');
    if (max < 1) return answerError(ERROR_CODES.ErrDaemonBadInput, 'max must be >= 1 (DAEMON-400)');
    h.hostSlots.setMax(max);
    let last: OpsConfigResponse = { auto: false, max: 0 };
    for (const e of h.registry.sorted()) {
      if (e.cell === null) continue;
      const c = h.cellOf(e.cell);
      const cellReq: OpsConfigRequest = { max };
      const cm = c.core.cellMaxConcurrentJobs;
      if (cm > 0 && cm < max) cellReq.max = cm; // a Cell's own ceiling stays below the Host's
      let resp: OpsConfigResponse;
      try {
        resp = await applyOpsConfig(c, cellReq);
      } catch (err) {
        return opsErr(err);
      }
      if (e.profile === 'default') last = resp;
    }
    last.max = max; // the Host ceiling
    return answerJSON(200, marshal(OpsConfigResponse, last));
  };
}

export class UpgradeDrain {
  #mode: 'open' | 'upgrade' | 'paused' | 'startup' = 'open';
  #startup?: Promise<void>;
  #resumeRecovery?: () => void;
  setUpgrade(): void {
    if (this.#mode === 'open') this.#mode = 'upgrade';
  }
  pause(): boolean {
    if (this.#mode === 'upgrade') return false;
    if (this.#mode === 'open') this.#mode = 'paused';
    return true;
  }
  pauseOnStart(): void {
    this.#mode = 'startup';
    this.#startup = new Promise(resolve => { this.#resumeRecovery = resolve; });
  }
  resume(): boolean {
    if (this.#mode === 'upgrade') return false;
    this.#mode = 'open';
    this.#startup = undefined;
    this.#resumeRecovery?.();
    this.#resumeRecovery = undefined;
    return true;
  }
  // Live pauses drain admitted work; validation holds both queued claims and crash recovery.
  startupHold(): Promise<void> | undefined { return this.#startup; }
  hostPauseRefusal(): Error | null {
    return this.#mode === 'paused' || this.#mode === 'startup' ?
      new PfError(ERROR_CODES.ErrDaemonConflict, 'this Host is paused: new work is refused until `pf resume --host`') : null;
  }
  refusal(): Error | null {
    if (this.#mode !== 'upgrade') return this.hostPauseRefusal();
    return new PfError(ERROR_CODES.ErrDaemonConflict, 'this Host is draining for an upgrade (`pf ops drain --upgrade`): new submits, automatic claims and task spawns are refused and nothing is queued — running work goes on; the refusal ends with the station restart (an upgrade called off: run the update again from Settings → 主机 → 「检查更新」, or restart the host container)');
  }
}

/** Go upgradeIdle: every job left is a settled pause, nothing admitting, queued or held (one synchronous read). */
export function upgradeIdle(c: CellEngine): boolean {
  if (c.core.admitting !== 0) return false;
  for (const ji of c.facade.list()) if (!ji.pauseSettled) return false;
  return c.q.idle() && c.analysis.tasksHeld() === 0;
}

/** Go busyCells: the serving Cells that hold work. */
export function busyCells(h: Pick<HostView, 'registry' | 'cellOf'>, countSessions = false): string[] {
  const busy: string[] = [];
  for (const e of h.registry.sorted()) {
    if (e.cell === null) continue;
    const cell = h.cellOf(e.cell);
    if (!upgradeIdle(cell) || (countSessions && cell.sessions.list().some(c => c.state !== ClaimPaused))) busy.push(e.profile);
  }
  return busy;
}

/** Go opsDrainRoute's judgement (EngineHost.drain): sets the drain first, then judges the Host. */
export function drainHost(h: Pick<HostView, 'registry' | 'cellOf' | 'drain'>, upgrade: boolean, force: boolean): { upgrading: true; forced: boolean; detail: string } {
  if (!upgrade) throw new PfError(ERROR_CODES.ErrDaemonBadInput, 'ops drain requires --upgrade (`pf ops drain --upgrade [--force]`): the upgrade drain is the one drain it sets');
  h.drain.setUpgrade();
  const busy = busyCells(h);
  if (busy.length > 0 && !force) {
    throw new PfError(ERROR_CODES.ErrDaemonConflict, `the upgrade drain is set, but Cell(s) ${busy.join(', ')} still hold work (a job other than a settled pause, queued submits or in-flight admissions) — new work is refused from now on; wait for them to end and re-run \`pf ops drain --upgrade\`, or re-run with --force to upgrade anyway (their sessions are interrupted and resume after the restart). A pause that reported its session-end(paused) failed never settles in this station: restart the host container and drain again, or use --force`);
  }
  let detail = 'the upgrade drain is set and the Host is idle: no Cell holds work (a settled pause stays paused and is reconciled at the next start), new work is refused from now on — the refusal ends with the daemon restart; upgrade now';
  if (busy.length > 0) detail = `the upgrade drain is set and --force accepts the in-flight work of Cell(s) ${busy.join(', ')} (their sessions are interrupted by the shutdown and resume after the restart); new work is refused from now on`;
  return { upgrading: true, forced: force, detail };
}

/** Host POST /ops/drain. */
export function opsDrainRoute(h: HostView): RouteHandler {
  return async (req) => {
    if (req.identity.kind === 'user' && req.identity.profile !== '') {
      return answerError(ERROR_CODES.ErrDaemonBadInput, `drain is Host-level: it stops every Cell of this Host from taking new work and takes no profile (got ${JSON.stringify(req.identity.profile)}) — run \`pf ops drain --upgrade\` alone`);
    }
    try {
      const body = decodeBody(DrainBody, req.body);
      const a = drainHost(h, body.upgrade ?? false, body.force ?? false);
      return answerJSON(200, marshal(DrainAnswerWire, a));
    } catch (err) {
      return answerErrorOf(asPfError(err) ?? err);
    }
  };
}

function hostPauseRoute(paused: boolean): (h: HostView) => RouteHandler {
  return h => async req => {
    if (req.identity.kind === 'user' && req.identity.profile !== '') {
      return answerError(ERROR_CODES.ErrDaemonBadInput, 'Host pause and resume take no profile');
    }
    if (req.body.length > 0) return answerError(ERROR_CODES.ErrDaemonBadInput, 'Host pause and resume take no request body');
    if (!(paused ? h.drain.pause() : h.drain.resume())) {
      return answerError(ERROR_CODES.ErrDaemonConflict, 'the launcher owns the upgrade drain');
    }
    if (!paused) return answerJSON(200, JSON.stringify({ paused }));
    const busy = busyCells(h, true);
    return answerJSON(200, JSON.stringify({ paused, idle: busy.length === 0, busyCells: busy }));
  };
}

/** The engine's own rows, all at the Host layer. */
export const ENGINE_ROUTES: readonly Route<HostView>[] = Object.freeze([
  { scope: 'host', method: 'GET', path: '/status', handler: statusRoute },
  { scope: 'host', method: 'POST', path: '/ops/config', handler: opsConfigRoute },
  { scope: 'host', method: 'POST', path: '/ops/drain', handler: opsDrainRoute },
  { scope: 'host', method: 'POST', path: '/ops/pause', userOnly: true, handler: hostPauseRoute(true) },
  { scope: 'host', method: 'POST', path: '/ops/resume', userOnly: true, handler: hostPauseRoute(false) },
]);
