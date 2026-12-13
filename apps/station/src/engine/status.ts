import { socket } from '@polyforge/contract';
import { bindSocket, answerError, answerErrorOf, answerJSON, ERROR_CODES, cli, go, marshal,
  type GoType, type Route, type RouteHandler } from '@polyforge/contract/host';
import { contractRange, version } from '../../../pf/src/kernel/index.ts';
import { PfError } from '@polyforge/kernel';
import { faceStatus, reloadStatusSnapshot, type HubRegistry, type HubEngine } from '@polyforge/hub/host';
import { decodeBody } from './body.ts';
import type { HarnessCell } from './host.ts';
import type { Connection } from './connect.ts';
import type { Slots } from '@polyforge/execution';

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

function supervisionStatus(c: HubEngine): cli.SupervisionStatus {
  return { step_timeout: `${Number(c.live.getStepTimeout()) / 1e6 || 5400000}ms`, stall_window: `${Number(c.live.getStallWindow()) / 1e6 || 1800000}ms` };
}

export function harnessCell(c: HubEngine): HarnessCell {
  return {
    piBin: c.cfg.piBin,
    claudeBin: c.live.getClaudeBin(),
    harnessRoot: c.cfg.harnessRoot ?? '',
    profile: c.profile === 'default' ? '' : c.profile,
  };
}

/** The provider of the harness facts (EngineOptions.harnesses), null = none injected. */
export type HarnessProvider = ((cell: HarnessCell) => Promise<Record<string, cli.HarnessStatus>>) | null;

/** Go statusSnapshot: this Cell's GET /status answer (the Host aggregate starts from the default Cell's). */
export async function statusSnapshot(h: HostView, c: HubEngine, withHarnesses: boolean, harnesses: HarnessProvider): Promise<cli.StatusResponse> {
  const connection = h.connection(c);
  const jobs = connection.statusJobs(), running = connection.held().length;
  const s: cli.StatusResponse = {
    machine_id: c.cfg.machineID,
    version,
    display_name: c.cfg.displayName,
    auto: false,
    workspaces: c.plan().workspaces(),
    workflows_dir: c.cfg.workflowsDir,
    shutting_down: c.runCtl.signal.aborted,
    env_warnings: c.cfg.envWarnings,
    env_names: Object.keys(c.host.env).sort(),
    command_path: c.core.commandPath || c.host.env.PATH || '',
    step_path: c.core.commandPath || c.host.env.PATH || '',
    jobs,
    queue: { pending: connection.claims.pending().length, running, max_concurrent: connection.max(), max_configured: c.core.maxConfigured },
    supervision: supervisionStatus(c),
    reload: reloadStatusSnapshot(c.core),
    machine_face: faceStatus(c.core),
    tasks: await connection.tasks.summarize(),
    execution_disabled: c.executionDisabled(),
    contract: contractRange,
  };
  if (withHarnesses && harnesses !== null) s.harnesses = await harnesses(harnessCell(c));
  return s;
}

/** The refusal of an auto switch: the station pulls only when asked. */
export const autoSwitchGone = 'ops config: there is no auto switch — work is pulled onto this host only when asked (`pf ops pull`, which the butler runs); without pulls only an explicit pf submit runs';

/** Go applyOpsConfig: one POST /ops/config body applied to this Cell. */
export async function applyOpsConfig(c: Connection, req: OpsConfigRequest): Promise<OpsConfigResponse> {
  const max = req.max === null || req.max === undefined ? null : Number(req.max);
  if ((req.auto ?? null) !== null) throw new PfError(ERROR_CODES.ErrDaemonBadInput, autoSwitchGone);
  if (max === null) throw new PfError(ERROR_CODES.ErrDaemonBadInput, 'ops config requires max');
  if (max < 1) throw new PfError(ERROR_CODES.ErrDaemonBadInput, 'max must be >= 1 (DAEMON-400)');
  try {
    c.setMax(max);
  } catch (err) {
    throw new PfError(ERROR_CODES.ErrDaemonBadInput, (err as Error).message);
  }
  return { auto: false, max: c.max() };
}

/** The Host's shared state the Host routes read. */
export interface HostView {
  registry: HubRegistry;
  hubOf(cell: unknown): HubEngine;
  slots: Slots;
  connection(c: unknown): Connection;
  taskSlots: { max(): number; running(): number };
  harnesses: HarnessProvider;
}

/** Go statusRoute (cells.go:801): the Host aggregate. */
export async function hostStatus(h: HostView, withHarnesses: boolean): Promise<cli.StatusResponse> {
  const def = h.hubOf(h.registry.resolve('default')); // Go routeTo: DAEMON-404 when the default Cell has no runtime
  const agg = await statusSnapshot(h, def, withHarnesses, h.harnesses);
  agg.jobs = [];
  agg.queue = { ...agg.queue, pending: 0, running: 0, max_concurrent: h.slots.max('job') };
  const tasks: cli.TaskSummary = { running: 0, limit: h.taskSlots.max(), completed: 0, capped: 0, failed: 0, interrupted: 0 };
  agg.tasks = tasks;
  agg.background_model_calls = { bound: h.taskSlots.max(), running: h.taskSlots.running() };
  agg.cells = [];
  for (const e of h.registry.sorted()) {
    agg.cells.push(h.registry.profileRow(e));
    if (e.hub === null) continue;
    const c = h.hubOf(e.hub);
    const connection = h.connection(c);
  const jobs = connection.statusJobs(), running = connection.held().length;
    for (const j of jobs) j.profile = e.profile;
    agg.jobs.push(...jobs);
    agg.queue.running += running;
    agg.queue.pending += connection.claims.pending().length;
    const s = await connection.tasks.summarize();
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
      return answerJSON(200, marshal(cli.StatusResponse, await statusSnapshot(h, c, withHarnesses, h.harnesses)));
    }
    return answerJSON(200, marshal(cli.StatusResponse, await hostStatus(h, withHarnesses)));
  };
}

/** One Cell's POST /ops/config (Go the Cell's opsConfigRoute; the body read as the Host's, decodeBody: 8 MiB, "body: "). */
async function hubOpsConfig(c: Connection, raw: Uint8Array) {
  try {
    return answerJSON(200, marshal(OpsConfigResponse, await applyOpsConfig(c, decodeBody(OpsConfigRequest, raw))));
  } catch (err) {
    return answerErrorOf(err);
  }
}

/**
 * POST /ops/config: a user request naming a profile is that Cell's own ceiling (DAEMON-404 for an unknown
 * profile or a Cell with no live runtime); otherwise every serving Cell's and the Host ceiling (Go cells.go
 * opsConfigRoute).
 */
export function opsConfigRoute(h: HostView): RouteHandler {
  return async (req) => {
    if (req.identity.kind === 'user' && req.identity.profile !== '') return hubOpsConfig(h.connection(h.registry.resolve(req.identity.profile)), req.body);
    const body: OpsConfigRequest = decodeBody(OpsConfigRequest, req.body);
    const max = body.max === null || body.max === undefined ? null : Number(body.max);
    if ((body.auto ?? null) !== null) return answerError(ERROR_CODES.ErrDaemonBadInput, autoSwitchGone);
    if (max === null) return answerError(ERROR_CODES.ErrDaemonBadInput, 'ops config requires max');
    if (max < 1) return answerError(ERROR_CODES.ErrDaemonBadInput, 'max must be >= 1 (DAEMON-400)');
    h.slots.setMax('job', max);
    let last: OpsConfigResponse = { auto: false, max: 0 };
    for (const e of h.registry.sorted()) {
      if (e.hub === null) continue;
      const c = h.hubOf(e.hub);
      const hubReq: OpsConfigRequest = { max };
      const cm = c.core.hubMaxConcurrentJobs;
      if (cm > 0 && cm < max) hubReq.max = cm; // a Cell's own ceiling stays below the Host's
      let resp: OpsConfigResponse;
      try {
        resp = await applyOpsConfig(h.connection(c), hubReq);
      } catch (err) {
        return answerErrorOf(err);
      }
      if (e.profile === 'default') last = resp;
    }
    last.max = max; // the Host ceiling
    return answerJSON(200, marshal(OpsConfigResponse, last));
  };
}

/** The Host pause (`pf pause --host`): in memory, or held from the start until `pf resume --host`. */
function busyHubs(h: HostView) {
  return h.registry.serving().filter(c => {
    const conn = h.connection(c);
    return conn.held().length || conn.claims.pending().length || conn.analysis.tasksHeld() || conn.manual.list().some(s => s.state !== 'paused');
  }).map(c => c.profile);
}

function hostPauseRoute(paused: boolean): (h: HostView) => RouteHandler {
  return h => async req => {
    if (req.identity.kind === 'user' && req.identity.profile !== '') {
      return answerError(ERROR_CODES.ErrDaemonBadInput, 'Host pause and resume take no profile');
    }
    if (req.body.length > 0) return answerError(ERROR_CODES.ErrDaemonBadInput, 'Host pause and resume take no request body');
    if (!paused) {
      h.slots.resume();
      return answerJSON(200, JSON.stringify({ paused }));
    }
    const { running } = h.slots.pause();
    const busy = busyHubs(h);
    return answerJSON(200, JSON.stringify({ paused, running, idle: !running && busy.length === 0, busyCells: busy }));
  };
}

/** The engine's own rows, all at the Host layer. */
export const ENGINE_ROUTES: readonly Route<HostView>[] = Object.freeze([
  bindSocket<HostView>(socket.getStatus, 'host', statusRoute),
  bindSocket<HostView>(socket.postOpsConfig, 'host', opsConfigRoute),
  bindSocket<HostView>(socket.postOpsPause, 'host', hostPauseRoute(true)),
  bindSocket<HostView>(socket.postOpsResume, 'host', hostPauseRoute(false)),
]);
