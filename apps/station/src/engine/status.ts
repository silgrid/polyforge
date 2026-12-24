import { randomUUID } from 'node:crypto';
import { socket } from '@polyforge/contract';
import { bindSocket, answerError, answerJSON, ERROR_CODES, cli, marshal, type Route, type RouteHandler } from '@polyforge/contract/host';
import { version, contractRange } from '@polyforge/host';
import { durationText } from '@polyforge/kernel';
import { customWorkflowsDir } from '@polyforge/workflow';
import { faceStatus, reloadStatusSnapshot, type HubRegistry, type HubEngine } from '@polyforge/hub/host';
import type { HarnessCell } from './host.ts';
import type { Connection } from '@polyforge/execution';
import type { Slots } from '@polyforge/execution';

function supervisionStatus(c: HubEngine): cli.SupervisionStatus {
  return {
    step_timeout: durationText(c.live.getStepTimeout()),
    stall_window: durationText(c.live.getStallWindow()),
  };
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
  const jobs = connection.statusJobs(), running = connection.held().length, submitted = connection.submittedJobs();
  const s: cli.StatusResponse = {
    machine_id: c.cfg.machineID,
    version,
    display_name: c.cfg.displayName,
    auto: connection.projects.autoStart(),
    workspaces: c.plan().workspaces(),
    workflows_dir: c.cfg.workflowsDir,
    custom_workflows_dir: customWorkflowsDir(c.cfg.hostDataDir),
    shutting_down: c.runCtl.signal.aborted,
    env_warnings: c.cfg.envWarnings,
    env_names: Object.keys(c.host.env).sort(),
    command_path: c.core.commandPath || c.host.env.PATH || '',
    step_path: c.core.commandPath || c.host.env.PATH || '',
    jobs,
    ...(submitted.length ? { submitted } : {}),
    queue: { pending: connection.pending(), running, max_concurrent: connection.max(), max_configured: c.core.maxConfigured },
    supervision: supervisionStatus(c),
    reload: reloadStatusSnapshot(c.core),
    machine_face: faceStatus(c.core),
    tasks: await connection.tasks.summarize(),
    execution_disabled: c.executionDisabled(),
    contract: contractRange,
  };
  const gate = h.slots.gate.snapshot();
  if (gate.held.length || gate.waiting.length) s.test_gate = gate;
  if (withHarnesses && harnesses !== null) s.harnesses = await harnesses(harnessCell(c));
  return s;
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
  delete agg.submitted;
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
    agg.auto ||= connection.projects.autoStart();
    const jobs = connection.statusJobs(), running = connection.held().length;
    for (const j of jobs) j.profile = e.profile;
    agg.jobs.push(...jobs);
    const submitted = connection.submittedJobs();
    for (const j of submitted) j.profile = e.profile;
    if (submitted.length) (agg.submitted ??= []).push(...submitted);
    agg.queue.running += running;
    agg.queue.pending += connection.pending();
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

/** The Host pause (`pf pause --host`): in memory, or held from the start until `pf resume --host`. */
function busyHubs(h: HostView) {
  return h.registry.serving().filter(c => {
    const conn = h.connection(c);
    return conn.held().length || conn.pending() || conn.analysis.tasksHeld() || conn.manual.list().some(s => s.state !== 'paused');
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

/** `pf ops exclusive`: answered once the command has the host's test gate, which it keeps while its connection is open. */
function exclusiveRoute(h: HostView): RouteHandler {
  return async req => {
    let command: unknown;
    try { command = JSON.parse(Buffer.from(req.body).toString()).command; } catch { /* refused below */ }
    if (typeof command !== 'string' || !command) return answerError(ERROR_CODES.ErrDaemonBadInput, 'Expected command');
    const { gate } = h.slots, key = `session/${randomUUID()}`;
    await gate.acquire(key, { who: 'pf ops exclusive', command: command.slice(0, 200), exclusive: true }, req.signal);
    req.signal.addEventListener('abort', () => gate.release(key), { once: true });
    if (req.signal.aborted) gate.release(key);
    return { ...answerJSON(200, '{"granted":true}'), hold: true };
  };
}

/** The engine's own rows, all at the Host layer. */
export const ENGINE_ROUTES: readonly Route<HostView>[] = Object.freeze([
  bindSocket<HostView>(socket.getStatus, 'host', statusRoute),
  bindSocket<HostView>(socket.postOpsPause, 'host', hostPauseRoute(true)),
  bindSocket<HostView>(socket.postOpsResume, 'host', hostPauseRoute(false)),
  bindSocket<HostView>(socket.postOpsExclusive, 'host', exclusiveRoute),
]);
