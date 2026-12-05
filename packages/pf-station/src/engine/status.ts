// status.ts — the engine's own routes (ENGINE_ROUTES, three Host rows): GET /status (the Host aggregate, or one Cell's
// snapshot), POST /ops/config (the Host's switch and ceiling over every Cell, or one Cell's) and POST /ops/drain (the
// Host-wide upgrade drain). The launcher's idle check and drain read these; the keys are dev.28's
// (cli.StatusResponse, protocol schema). Go: internal/polyforge/daemon/{routes.go statusJobs/statusSnapshot/
// opsConfigRoute/applyOpsConfig/supervisionStatus, cells.go statusRoute/opsConfigRoute, upgradedrain.go}.
// (polyforge#286 dev.29 E6; dev.30 ROUTES: the Host's and the Cell's rows of GET /status and POST /ops/config are one
// Host row each — the user face naming a profile gets that Cell's answer.)
//
// Reach (project rule: every new entry states whether a step agent reaches it):
//   - GET /status: any caller, a step or task agent included (a read; the E0 guard lets agents read it; an agent
//     gets the Host aggregate): it carries names, counts and paths, never a credential or a value of the environment;
//   - POST /ops/config, POST /ops/drain: the user face only — the E0 guard refuses a step or task token DAEMON-403
//     before the handler.

import { version } from '@polyforge/pf-cli/kernel';
import { durationString } from '@polyforge/pf-core/aihub';
import { ERROR_CODES, cli, go, marshal, type GoType } from '@polyforge/pf-core/contract';
import { PfError, asPfError } from '@polyforge/pf-core/errors';
import { DefaultDriverStall } from '@polyforge/pf-engine/observe';
import { envNames } from '@polyforge/pf-engine/runtime/proc';
import { fillDefaults } from '@polyforge/pf-engine/supervise';
import { faceStatus, reloadStatusSnapshot, type CellRegistry } from '../cells/index.ts';
import { decodeBody, decodeChecked } from '../jobs/body.ts';
import { ErrShuttingDown, autoOffPurge, persistModeQuietly } from '../resources/index.ts';
import { answerError, answerErrorOf, answerJSON, type Route, type RouteHandler } from '../routes/index.ts';
import { commandPathNow, stepPathNow } from '../step/index.ts';
import type { CellEngine } from './cell.ts';
import type { HarnessCell } from './host.ts';
import type { cli as cliTypes } from '@polyforge/pf-core/contract';

/** POST /ops/config's body (Go: struct { Auto *bool; Max *int }). */
interface OpsConfigRequest {
  auto?: boolean | null;
  max?: number | bigint | null;
}
const OpsConfigRequest: GoType<OpsConfigRequest> = go.struct('daemon.opsConfigRequest', () => [
  go.field('auto', go.ptr(go.bool)),
  go.field('max', go.ptr(go.int)),
]);

/** Go opsConfigResponse {Auto, Max}. */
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
  return { step_timeout: durationString(BigInt(Math.round(stepMs * 1e6))), stall_window: durationString(stallNs) };
}

/** The station's environment as Go's os.Environ() lines. */
function environ(env: Readonly<Record<string, string | undefined>>): string[] {
  return Object.entries(env).filter(([, v]) => v !== undefined).map(([k, v]) => `${k}=${v}`);
}

/** The Cell's harness settings for the injected GET /status?harnesses=1 provider. */
export function harnessCell(c: CellEngine): HarnessCell {
  return {
    piBin: c.cfg.piBin,
    claudeBin: c.live.getClaudeBin(),
    harnessRoot: c.rtCfg.harnessRoot ?? '',
    operatorAgentDir: c.rtCfg.operatorAgentDir ?? c.cfg.operatorAgentDir,
    profile: c.profile === 'default' ? '' : c.profile,
    modelSource: c.cfg.startupFile.modelSource,
  };
}

/** The provider of the harness facts (EngineOptions.harnesses), null = none injected. */
export type HarnessProvider = ((cell: HarnessCell) => Promise<Record<string, cliTypes.HarnessStatus>>) | null;

/** Go statusSnapshot: this Cell's GET /status answer (the Host aggregate starts from the default Cell's). */
export async function statusSnapshot(c: CellEngine, withHarnesses: boolean, harnesses: HarnessProvider): Promise<cliTypes.StatusResponse> {
  const [jobs, running] = await c.statusJobs();
  const src = { commandPath: () => c.core.commandPath };
  const s: cliTypes.StatusResponse = {
    machine_id: c.cfg.machineID,
    version,
    display_name: c.cfg.displayName,
    auto: c.modes.auto(),
    workspaces: c.plan().workspaces(),
    workflows_dir: c.cfg.workflowsDir,
    shutting_down: c.modes.shuttingDown(),
    env_warnings: c.cfg.envWarnings,
    env_names: envNames(environ(c.host.env)),
    command_path: commandPathNow(src),
    step_path: await stepPathNow(c.envSource()),
    jobs,
    queue: { pending: c.q.lenPending(), running, max_concurrent: c.q.maxConcurrent(), max_configured: c.core.maxConfigured },
    supervision: supervisionStatus(c),
    reload: reloadStatusSnapshot(c.core),
    machine_face: faceStatus(c.core),
    tasks: await c.tasks.summarize(),
    execution_disabled: c.executionDisabled(),
  };
  if (withHarnesses && harnesses !== null) s.harnesses = await harnesses(harnessCell(c));
  return s;
}

/** Go applyOpsConfig: one POST /ops/config body applied to this Cell. */
export async function applyOpsConfig(c: CellEngine, req: OpsConfigRequest): Promise<OpsConfigResponse> {
  const auto = req.auto ?? null;
  const max = req.max === null || req.max === undefined ? null : Number(req.max);
  if (auto === null && max === null) throw new PfError(ERROR_CODES.ErrDaemonBadInput, 'ops config requires auto and/or max');
  if (max !== null && max < 1) throw new PfError(ERROR_CODES.ErrDaemonBadInput, 'max must be >= 1 (DAEMON-400)');
  if (auto !== null) {
    c.modes.setAuto(auto); // throws ErrShuttingDown once the latch is set
    if (!auto) await autoOffPurge({ q: c.q, obs: c.obs, log: c.host.log });
    await persistModeQuietly({ dataDir: c.cfg.dataDir, modes: c.modes, log: c.host.log });
  }
  if (max !== null) {
    try {
      c.q.setMaxConcurrent(max);
    } catch (err) {
      throw new PfError(ERROR_CODES.ErrDaemonBadInput, (err as Error).message);
    }
  }
  return { auto: c.modes.auto(), max: c.q.maxConcurrent() };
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
    try {
      return answerJSON(200, marshal(cli.StatusResponse, await hostStatus(h, withHarnesses)));
    } catch (err) {
      return answerErrorOf(err);
    }
  };
}

/** One Cell's POST /ops/config (Go the Cell's opsConfigRoute: the body ≤ 1 MiB, json.Unmarshal). */
async function cellOpsConfig(c: CellEngine, raw: Uint8Array) {
  try {
    const text = Buffer.from(raw.subarray(0, 1 << 20)).toString('utf8');
    const body = decodeChecked(OpsConfigRequest, text, false, 'decode: ');
    return answerJSON(200, marshal(OpsConfigResponse, await applyOpsConfig(c, body)));
  } catch (err) {
    return opsErr(err);
  }
}

/**
 * POST /ops/config: a user request naming a profile is that Cell's own switch and ceiling (DAEMON-404 for an unknown
 * profile or a Cell with no live runtime); otherwise every serving Cell's switch and the Host ceiling (Go cells.go
 * opsConfigRoute).
 */
export function opsConfigRoute(h: HostView): RouteHandler {
  return async (req) => {
    if (req.identity.kind === 'user' && req.identity.profile !== '') return cellOpsConfig(h.cellOf(h.registry.resolve(req.identity.profile)), req.body);
    let body: OpsConfigRequest;
    try {
      body = decodeBody(OpsConfigRequest, req.body);
    } catch (err) {
      return answerErrorOf(err);
    }
    const max = body.max === null || body.max === undefined ? null : Number(body.max);
    if ((body.auto ?? null) === null && max === null) return answerError(ERROR_CODES.ErrDaemonBadInput, 'ops config requires auto and/or max');
    if (max !== null && max < 1) return answerError(ERROR_CODES.ErrDaemonBadInput, 'max must be >= 1 (DAEMON-400)');
    if (max !== null) h.hostSlots.setMax(max);
    let last: OpsConfigResponse = { auto: false, max: 0 };
    for (const e of h.registry.sorted()) {
      if (e.cell === null) continue;
      const c = h.cellOf(e.cell);
      const cellReq: OpsConfigRequest = { auto: body.auto ?? null, max };
      const cm = c.core.cellMaxConcurrentJobs;
      if (max !== null && cm > 0 && cm < max) cellReq.max = cm; // a Cell's own ceiling stays below the Host's
      let resp: OpsConfigResponse;
      try {
        resp = await applyOpsConfig(c, cellReq);
      } catch (err) {
        return opsErr(err);
      }
      if (e.profile === 'default') last = resp;
    }
    if (max !== null) last.max = max; // the Host ceiling
    return answerJSON(200, marshal(OpsConfigResponse, last));
  };
}

/** Go upgradeDrain: the Host-wide upgrade drain (in memory; it ends with the restart the upgrade performs). */
export class UpgradeDrain {
  #set = false;
  setUpgrade(): void {
    this.#set = true;
  }
  upgrading(): boolean {
    return this.#set;
  }
  /** the DAEMON-409 every admission of new work gets while the drain is set (null when it is not) */
  refusal(): Error | null {
    if (!this.#set) return null;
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
export function busyCells(h: Pick<HostView, 'registry' | 'cellOf'>): string[] {
  const busy: string[] = [];
  for (const e of h.registry.sorted()) {
    if (e.cell === null) continue;
    if (!upgradeIdle(h.cellOf(e.cell))) busy.push(e.profile);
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

/** The engine's own rows, all at the Host layer. */
export const ENGINE_ROUTES: readonly Route<HostView>[] = Object.freeze([
  { scope: 'host', method: 'GET', path: '/status', handler: statusRoute },
  { scope: 'host', method: 'POST', path: '/ops/config', handler: opsConfigRoute },
  { scope: 'host', method: 'POST', path: '/ops/drain', handler: opsDrainRoute },
]);
