import { isDeepStrictEqual as equal } from 'node:util';
import { DefaultProfile, durationMs, Plan, resolveHost, validateOperatorAgentDir, type HostConfig, type RuntimeConfig } from '@polyforge/settings';
import { compareNames } from './registry.ts';
import { ERROR_CODES, type cli } from '../../../contract/index.ts';
import { PfError, asPfError, durationNanos, errorText } from '@polyforge/kernel';
import { connection, validateHub } from '../config/connection.ts';
import { projectsOf } from '../config/liveconfig.ts';
import type { HubCore } from './core.ts';
import { KeyAppliedOutcome, KeyRemovedOutcome, checkConnectionChange, checkServerChange } from './drain.ts';

export const ExecDisabledNoWorkspace =
  'no workspace configured — add a [workspace."<path>".project.<name>] mapping to this Cell and reload';

export function hubPlan(core: HubCore): Plan {
  return core.ports.live.getMapping();
}

export async function reloadConfig(core: HubCore, file?: RuntimeConfig): Promise<cli.ConfigReloadResponse> {
  const { resp, reconcile } = await core.applyLock.run(() => reloadLocked(core, file));
  // Starting project sessions can involve I/O; release the config lock before waiting for them.
  if (reconcile) await core.ports.reconcileMapping();
  return resp;
}

async function reloadLocked(core: HubCore, file?: RuntimeConfig) {
  const profile = core.profile || DefaultProfile;
  let next: RuntimeConfig;
  let validated: ReturnType<typeof validateHub>;
  let host: Required<HostConfig>;
  try {
    next = file ?? core.ports.loadFile();
    validated = validateHub(next, profile);
    host = resolveHost(next.host);
    if (next.host.operator_agent_dir) validateOperatorAgentDir(host.operator_agent_dir);
  } catch (err) {
    throw new PfError(ERROR_CODES.ErrDaemonBadInput, 'config reload: ' + errorText(err));
  }
  const { hub, mapping } = validated;
  const newServer = core.flagPinned.has('server') ? core.server : hub.server;
  const newKey = core.flagPinned.has('api_key') ? core.effectiveKey : hub.api_key ?? '';
  const plan = hubPlan(core);
  const mappingChanged = !plan.equal(mapping);
  if (mappingChanged) {
    const why = core.ports.crossHubConflict(mapping);
    if (why) throw new PfError(ERROR_CODES.ErrDaemonConflict,
      'config reload: the [workspace] mapping conflicts with a serving Cell — ' + why +
      "; nothing was applied: a directory may be a workspace of several Cells only with disjoint projects, and no Cell's workspace may lie inside another Cell's");
  }
  // Close admission before checking held work; undo it on refusal.
  const unbinding = mapping.isEmpty() && !plan.isEmpty();
  let reopen = unbinding && setExecDisabled(core, '', ExecDisabledNoWorkspace);
  try {
    const removal = checkMappingRemoval(core, mapping);
    if (removal) throw removal;
    let serverOutcome: string;
    let connOutcome: string;
    try {
      serverOutcome = await checkServerChange(core, newServer, newKey);
      connOutcome = await checkConnectionChange(core, core.pendingServer ? core.server : newServer, newKey);
    } catch (err) {
      throw new PfError(ERROR_CODES.ErrDaemonConflict, asPfError(err)?.detail ?? errorText(err));
    }

    const startup = core.startupFile;
    const prev = core.lastAppliedFile;
    const initialHub = connection(startup, profile);
    const before = connection(prev, profile);
    const outcomes: cli.ConfigKeyOutcome[] = [];
    const pending: string[] = [];
    const overridden: string[] = [];
    function add(key: string, cls: string, status: string, detail = '') {
      if (status.startsWith('pending-')) pending.push(key);
      outcomes.push({ key, class: cls, status, ...(detail ? { detail } : {}) });
    }
    function changed(key: string, cls: string, a: unknown, b: unknown) {
      if (equal(a, b)) return false;
      if (!core.flagPinned.has(key)) return true;
      overridden.push(key);
      add(key, cls, 'overridden', 'the daemon was started with an explicit flag');
      return false;
    }
    if (changed('server', 'connection-change', hub.server, initialHub.server) && serverOutcome) {
      add('server', 'connection-change', 'pending-drain', serverOutcome);
    }
    if (changed('api_key', 'connection-change', hub.api_key, initialHub.api_key) && connOutcome) {
      const status = connOutcome === KeyAppliedOutcome ? 'applied' : connOutcome === KeyRemovedOutcome ? 'pending-restart' : 'pending-drain';
      add('api_key', 'connection-change', status, connOutcome);
    }
    if (hub.user_id !== initialHub.user_id) add('user_id', 'cli-only', 'cli-only');
    if (changed('machine_id', 'restart-only', hub.machine_id, initialHub.machine_id)) add('machine_id', 'restart-only', 'pending-restart');
    if (changed('heartbeat_every', 'live', hub.heartbeat_every, before.heartbeat_every)) {
      core.heartbeatEveryMs = hub.heartbeat_every ? durationMs(hub.heartbeat_every) : core.defaultHeartbeatMs;
      add('heartbeat_every', 'live', 'applied');
    }
    const isDefault = profile === DefaultProfile;
    const live = core.ports.live;
    const hostKeys = new Set([...Object.keys(startup.host), ...Object.keys(prev.host), ...Object.keys(next.host)] as (keyof HostConfig)[]);
    for (const key of hostKeys) {
      const restart = key === 'socket' || key === 'container_engine' || key === 'harness_root' || key === 'operator_agent_dir';
      const name = key === 'max_jobs' ? 'host.max_jobs' : key;
      if (!changed(name, restart ? 'restart-only' : 'live', next.host[key], (restart ? startup : prev).host[key])) continue;
      if (restart) {
        add(name, 'restart-only', 'pending-restart');
        continue;
      }
      switch (key) {
        case 'step_timeout': live.setStepTimeout(durationNanos(host.step_timeout)!); break;
        case 'stall_window': live.setStallWindow(durationNanos(host.stall_window)!); break;
        case 'claude_bin': live.setClaudeBin(host.claude_bin); break;
        case 'command_path': core.commandPath = next.host.command_path?.join(':') ?? ''; break;
        case 'max_jobs':
          if (isDefault) core.ports.hostSlots.setMax(host.max_jobs);
          core.maxConfigured = host.max_jobs;
          core.ports.queue.setMaxConcurrent(Math.min(host.max_jobs, hub.max_jobs || host.max_jobs));
          break;
        case 'max_tasks': if (isDefault) core.ports.hostSlots.setTaskMax(host.max_tasks); break;
        case 'heavy_slots': case 'heavy_load_threshold':
          if (isDefault) core.ports.setVerifyLimits(host.heavy_slots, host.heavy_load_threshold);
          break;
      }
      if (isDefault || key !== 'default_models') add(name, 'live', 'applied');
    }
    live.setHost(host);
    // Unrelated edits must not undo a runtime queue override.
    if (hub.max_jobs !== before.max_jobs) {
      const limit = core.ports.hostSlots.max();
      core.ports.queue.setMaxConcurrent(Math.min(limit, hub.max_jobs || limit));
      core.hubMaxConcurrentJobs = hub.max_jobs ?? 0;
      add('max_jobs', 'live', 'applied');
    }
    const reconcile = mappingChanged || !equal(projectsOf(profile, prev.workspace), projectsOf(profile, next.workspace));
    if (reconcile) {
      let detail = '';
      if (unbinding) detail = 'this Cell is now unbound: no workspace is mapped, its execution plane is closed (nothing is claimed or started; reads are served) until a [workspace] mapping is added';
      else if (plan.isEmpty() && executionDisabled(core) === ExecDisabledNoWorkspace) detail = "this Cell's first workspace is mapped: its execution plane is open";
      add('[workspace]', 'next-claim', 'next-claim', detail);
    }
    live.setProjects(profile, next.workspace);
    live.setMapping(mapping);
    if (!mapping.isEmpty()) setExecDisabled(core, ExecDisabledNoWorkspace, '');
    reopen = false;
    core.lastAppliedFile = next;
    const resp = { outcomes, pending: pending.sort(compareNames), overridden: overridden.sort(compareNames) };
    core.reloadStatus = resp;
    return { resp, reconcile };
  } finally {
    if (reopen) setExecDisabled(core, ExecDisabledNoWorkspace, '');
  }
}

export function checkMappingProposal(core: HubCore, entries: readonly { workspace: string; projects: string[] | null }[]): void {
  let plan: Plan;
  try {
    plan = Plan.build(entries.map((e) => ({ workspace: e.workspace, projects: e.projects ?? [] })));
  } catch (err) {
    throw new PfError(ERROR_CODES.ErrDaemonBadInput, errorText(err));
  }
  const refusal = checkMappingRemoval(core, plan);
  if (refusal !== null) throw refusal;
}

export function checkMappingRemoval(core: HubCore, proposed: Plan): PfError | null {
  const plan = hubPlan(core);
  if (proposed.isEmpty() && !plan.isEmpty()) {
    const held = heldWork(core);
    if (held.length > 0) {
      return new PfError(
        ERROR_CODES.ErrDaemonConflict,
        `refusing the mapping change: it removes this Cell's last workspace while the Cell holds work (${held.join(', ')}) — finish, wrap or cancel it first, or keep a [workspace] mapping; nothing was applied`,
      );
    }
    return null;
  }
  const affected: string[] = [];
  for (const ji of core.ports.jobs()) {
    let oldWS: string;
    try {
      oldWS = plan.workspaceFor(ji.project);
    } catch {
      continue;
    }
    let newWS: string | null;
    try {
      newWS = proposed.workspaceFor(ji.project);
    } catch {
      newWS = null;
    }
    if (newWS === null || newWS !== oldWS) affected.push(ji.workItem);
  }
  if (affected.length === 0) return null;
  affected.sort(compareNames);
  return new PfError(
    ERROR_CODES.ErrDaemonConflict,
    `refusing the mapping change: it removes or re-routes project(s) held by in-flight work item(s) ${affected.join(', ')} — finish or cancel them first, or leave the mapping unchanged`,
  );
}

export function heldWork(core: HubCore): string[] {
  const out: string[] = core.ports.jobs().map((ji) => `job ${ji.workItem} (${ji.state})`);
  const n = core.ports.queue.lenQueued();
  if (n > 0) out.push(`${n} queued submit(s)`);
  if (core.admitting > 0) out.push(`${core.admitting} submit(s) being queued`);
  const t = core.ports.runningTasks();
  if (t > 0) out.push(`${t} running task(s)`);
  return out.sort(compareNames);
}

export function executionDisabled(core: HubCore): string {
  return core.execDisabled;
}

export function setExecDisabled(core: HubCore, from: string, to: string): boolean {
  if (core.execDisabled !== from) return false;
  core.execDisabled = to;
  return true;
}

export function reloadStatusSnapshot(core: HubCore): cli.ReloadStatus {
  return { ...core.reloadStatus };
}
