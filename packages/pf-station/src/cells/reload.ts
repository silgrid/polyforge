// reload.ts — a Cell's config reload (polyforge#286 dev.29 E5). Go: internal/polyforge/daemon/reload.go and
// routes.go configReloadRoute/configCheckRoute. A reload re-reads the Cell's file, runs the shared validator and
// applies each key by its class (pf-core config keys): live keys at once, the mapping and memory policy at the next
// claim, restart-only keys recorded pending, server/api_key by the connection rules (drain.ts). A failure applies
// nothing and answers a typed PfError. M5 (cut-list): single process — the writer (CLI, workstation service) asks for
// the reload right after its write; the classes and the outcome shape (`outcomes[].status`, which the workstation
// service reads) are unchanged.

import {
  ConfigCLIOnly,
  ConfigLive,
  ConfigRestartOnly,
  ConfigSectionClass,
  DefaultMaxConcurrentJobs,
  DefaultProfile,
  MemoryPolicyClass,
  MemoryPolicyLabel,
  Plan,
  StepTiersLabel,
  ClassConnection,
  configClassOf,
  configKeys,
  hostOnly,
  summarizeLane,
  validateConfigForDaemon,
  type Config,
} from '@polyforge/pf-core/config';
import * as gostd from '@polyforge/pf-core/gostd';
import { ERROR_CODES, type cli } from '@polyforge/pf-core/contract';
import { PfError, asPfError } from '@polyforge/pf-core/errors';
import type { CellCore } from './core.ts';
import { KeyAppliedOutcome, KeyRemovedOutcome, checkConnectionChange } from './drain.ts';

/** Go execDisabledNoWorkspace. */
export const ExecDisabledNoWorkspace =
  'no workspace configured — add a [workspace."<path>"] mapping to this Cell\'s file and reload';
/** Go execDisabledNoModelSource. */
export const ExecDisabledNoModelSource =
  'no model-credential source declared — set [model] source ("shared-default" or an absolute directory) in this Cell\'s file and restart the Host';

/** Go d.profile(). */
function profileOf(core: CellCore): string {
  return core.profile === '' ? DefaultProfile : core.profile;
}

/** Go err.Error(). */
function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Go d.plan(): the live mapping. */
export function cellPlan(core: CellCore): Plan {
  return core.ports.live.getMapping();
}

/** Go reloadConfig: re-read and apply the Cell's file (serialized on core.applyLock); PfError on refusal. */
export async function reloadConfig(core: CellCore): Promise<cli.ConfigReloadResponse> {
  return core.applyLock.run(() => reloadLocked(core));
}

async function reloadLocked(core: CellCore): Promise<cli.ConfigReloadResponse> {
  let next: Config;
  try {
    next = core.ports.loadFile();
  } catch (err) {
    throw await reloadFailed(core, ERROR_CODES.ErrDaemonBadInput, 'config reload: ' + errText(err), null);
  }
  const newServer = core.flagPinned.has('server') ? core.server : next.server; // an explicit launch flag pins it
  const newKey = core.flagPinned.has('api_key') ? core.effectiveKey : next.apiKey;
  try {
    validateConfigForDaemon(next);
  } catch (err) {
    throw await reloadFailed(core, ERROR_CODES.ErrDaemonBadInput, 'config reload: ' + errText(err), null);
  }
  // the cross-Cell conflict and the mapping removal checks run before anything is applied: all-or-nothing
  if (!cellPlan(core).equal(next.mapping)) {
    const why = core.ports.crossCellConflict(next.mapping);
    if (why !== '') {
      throw await reloadFailed(
        core,
        ERROR_CODES.ErrDaemonConflict,
        'config reload: the [workspace] mapping conflicts with a serving Cell — ' +
          why +
          "; nothing was applied: a directory may be a workspace of several Cells only with disjoint projects, and no Cell's workspace may lie inside another Cell's",
        ['[workspace]'],
      );
    }
  }
  // removing the last mapping closes the execution plane BEFORE the held-work check; a refused reload reopens it
  let reopen = closeForUnbind(core, next.mapping);
  try {
    const removal = checkMappingRemoval(core, next.mapping);
    if (removal !== null) throw await reloadFailed(core, ERROR_CODES.ErrDaemonConflict, removal.detail, null);
    // the connection check is the last refusal: on success it records an adopted key or a pending rotation
    let connOutcome: string;
    try {
      connOutcome = await checkConnectionChange(core, newServer, newKey);
    } catch (err) {
      throw await reloadFailed(core, ERROR_CODES.ErrDaemonConflict, asPfError(err)?.detail ?? errText(err), ['server', 'api_key']);
    }

    // everything validated — apply. Restart-only and CLI-only keys compare against the startup file (they never
    // apply until a restart); live keys against the last applied file (an unrelated reload never reapplies them).
    const startup = core.startupFile;
    const prev = core.lastAppliedFile;
    const outcomes: cli.ConfigKeyOutcome[] = [];
    const pending: string[] = [];
    const overridden: string[] = [];
    const add = (key: string, cls: string, status: string, detail: string) => {
      const o: cli.ConfigKeyOutcome = { key, class: cls, status };
      if (detail !== '') o.detail = detail;
      outcomes.push(o);
    };
    const named = core.profile !== '' && core.profile !== DefaultProfile;
    for (const key of configKeys()) {
      const cls = configClassOf(key);
      if (cls === null) continue;
      if (named && hostOnly(keySectionOf(key), key)) continue; // a Host key: the Host's reload reports it
      const baseline = cls === ConfigRestartOnly || cls === ConfigCLIOnly ? startup : prev;
      if (!configValueChanged(next, baseline, key)) continue;
      if (core.flagPinned.has(key)) {
        overridden.push(key);
        add(key, cls, 'overridden', pinnedDetail(key));
        continue;
      }
      if (key === 'server' || key === 'api_key') {
        // the connection's own rules (drain.ts)
        if (key !== 'api_key' || connOutcome === '') continue;
        if (connOutcome === KeyAppliedOutcome) {
          add(key, ClassConnection, 'applied', connOutcome);
        } else if (connOutcome === KeyRemovedOutcome) {
          pending.push(key);
          add(key, ClassConnection, 'pending-restart', connOutcome);
        } else {
          pending.push(key);
          add(key, ClassConnection, 'pending-drain', connOutcome);
        }
        continue;
      }
      if (cls === ConfigCLIOnly) {
        add(key, cls, 'cli-only', '');
      } else if (cls === ConfigRestartOnly) {
        pending.push(key);
        add(key, cls, 'pending-restart', '');
      } else if (cls === ConfigLive) {
        try {
          applyLive(core, key, next);
        } catch (err) {
          throw await reloadFailed(core, ERROR_CODES.ErrDaemonBadInput, 'config reload: ' + errText(err), [key]);
        }
        add(key, cls, 'applied', '');
      }
    }

    // the mapping is next-claim: reported only when it changed; its detail names a plane it closes or opens
    const plan = cellPlan(core);
    const unbinding = next.mapping.isEmpty() && !plan.isEmpty();
    const binding = !next.mapping.isEmpty() && plan.isEmpty();
    if (!plan.equal(next.mapping)) {
      let detail = '';
      if (unbinding) {
        detail =
          'this Cell is now unbound: no workspace is mapped, its execution plane is closed (nothing is claimed or started; reads are served) until a [workspace] mapping is added';
      } else if (binding && executionDisabled(core) === ExecDisabledNoWorkspace) {
        detail = "this Cell's first workspace is mapped: its execution plane is open";
      }
      add('[workspace]', ConfigSectionClass, 'next-claim', detail);
    }
    if (!deepEqual(prev.memoryPolicy, next.memoryPolicy)) add(MemoryPolicyLabel, MemoryPolicyClass, 'next-claim', '');
    // the [step_tiers] catalog: a Host-only live family, applied and reported by the Host's (the default Cell's) reload
    if (profileOf(core) === DefaultProfile && !deepEqual(prev.stepTiers, next.stepTiers)) {
      core.ports.live.setStepTiers(next.stepTiers);
      add(StepTiersLabel, ConfigLive, 'applied', '');
    }
    const mappingChanged = !plan.equal(next.mapping);
    reopen = false; // applied: an unbinding reload's plane stays closed
    core.ports.live.setMapping(next.mapping);
    // the first mapping opens a plane closed only for want of a workspace
    if (!next.mapping.isEmpty()) setExecDisabled(core, ExecDisabledNoWorkspace, '');
    core.ports.live.setMemoryPolicy(next.memoryPolicy);
    if (mappingChanged) core.ports.reportUserLanes();
    core.lastAppliedFile = next;

    pending.sort(gostd.compareGo);
    overridden.sort(gostd.compareGo);
    const resp: cli.ConfigReloadResponse = { outcomes, pending, overridden };
    core.reloadStatus = { pending, overridden, outcomes };
    await appendEvent(core, 'config_reload', {
      applied_keys: nilIfEmpty(outcomes.filter((o) => o.status === 'applied').map((o) => o.key)),
      pending: nilIfEmpty(pending),
      overridden: nilIfEmpty(overridden),
    });
    return resp;
  } finally {
    if (reopen) setExecDisabled(core, ExecDisabledNoWorkspace, '');
  }
}

/** A Go slice built by append from nil: null while empty (its JSON in an event body). */
function nilIfEmpty(xs: string[]): string[] | null {
  return xs.length === 0 ? null : xs;
}

/** Go d.obs.Events().Append, its error ignored. */
async function appendEvent(core: CellCore, kind: string, body: Record<string, unknown>): Promise<void> {
  const append = core.ports.appendEvent;
  if (append === null) return;
  try {
    await append('', kind, body);
  } catch {
    // Go: `_ = d.obs.Events().Append(…)`
  }
}

/** Go reloadFailed: one redacted failure event (key names only) and the typed error. */
async function reloadFailed(core: CellCore, code: string, detail: string, keys: string[] | null): Promise<PfError> {
  const names = keys !== null && keys.length > 0 ? keys : errKeyNames(detail);
  await appendEvent(core, 'config_reload_failed', { keys: names });
  return new PfError(code, detail);
}

/** Go errKeyNames: the known key names an error message mentions (null = none). */
function errKeyNames(detail: string): string[] | null {
  const out = configKeys().filter((k) => detail.includes(k));
  return out.length === 0 ? null : out;
}

/** Go pinnedDetail. */
function pinnedDetail(key: string): string {
  if (key === 'claude_bin') return 'the daemon was started with --claude-bin';
  if (key === 'max_concurrent_jobs') return 'the daemon was started with --max-concurrent-jobs';
  return 'the daemon was started with an explicit flag';
}

/**
 * Go applyLive: one live key's file value onto the running Cell. max_concurrent_jobs is re-applied only when its
 * file value changed (the caller's check), so an unrelated reload never undoes a later `pf ops max`.
 */
function applyLive(core: CellCore, key: string, cfg: Config): void {
  const live = core.ports.live;
  const d = cfg.daemon;
  const isDefault = profileOf(core) === DefaultProfile;
  switch (key) {
    case 'claude_bin':
      live.setClaudeBin(cfg.claudeBin);
      return;
    case 'step_timeout':
      live.setStepTimeout(d.stepTimeout);
      return;
    case 'ask_auto_reply_enabled':
      live.setAskAutoReplyEnabled(d.askAutoReplyEnabled);
      return;
    case 'ask_auto_reply_timeout':
      live.setAskAutoReplyTimeout(d.askAutoReplyTimeout);
      return;
    case 'stall_window':
      live.setStallWindow(d.stallWindow);
      return;
    case 'agent_language':
      live.setAgentLanguage(d.agentLanguage);
      return;
    case 'transient_error_patterns':
      live.setTransientErrorPatterns(d.transientErrorPatterns);
      return;
    case 'model_error_patterns':
      live.setModelErrorPatterns(d.modelErrorPatterns);
      return;
    case 'slow_model_median_latency':
      live.setSlowModelMedianLatency(d.slowModelMedianLatency);
      return;
    case 'slow_model_p90_latency':
      live.setSlowModelP90Latency(d.slowModelP90Latency);
      return;
    case 'summarize.models':
    case 'summarize.language':
    case 'summarize.interval_sec':
      live.setSummarize(cfg.summarize); // the table is one value
      return;
    case 'max_concurrent_jobs': {
      let n = d.maxConcurrentJobs;
      if (n <= 0) n = DefaultMaxConcurrentJobs;
      if (isDefault) core.ports.hostSlots.setMax(n); // the Host-only ceiling
      let cellN = n;
      const c = core.cellMaxConcurrentJobs;
      if (c > 0 && c < cellN) cellN = c;
      core.ports.queue.setMaxConcurrent(cellN);
      core.maxConfigured = n;
      return;
    }
    case 'max_concurrent_tasks':
      if (isDefault) core.ports.hostSlots.setTaskMax(d.maxConcurrentTasks); // the one shared task bound
      return;
    case 'cell_max_concurrent_jobs': {
      const c = d.cellMaxConcurrentJobs < 0 ? 0 : d.cellMaxConcurrentJobs;
      let limit = core.ports.hostSlots.max();
      if (c > 0 && c < limit) limit = c;
      core.ports.queue.setMaxConcurrent(limit);
      core.cellMaxConcurrentJobs = c;
      return;
    }
    case 'max_concurrent_bars':
    case 'bar_load_threshold':
      if (isDefault) core.ports.setVerifyLimits(d.maxConcurrentBars, d.barLoadThreshold); // the Host's admission
      return;
    case 'command_path':
      core.commandPath = d.commandPath;
      return;
  }
}

/** Go keySectionOf: a reload key's cellcfg section. */
function keySectionOf(key: string): string {
  switch (key) {
    case 'step_timeout':
    case 'stall_window':
    case 'harness_root':
    case 'operator_agent_dir':
    case 'python':
    case 'max_concurrent_jobs':
    case 'max_concurrent_tasks':
    case 'max_concurrent_bars':
    case 'bar_load_threshold':
    case 'command_path':
    case 'cell_max_concurrent_jobs':
    case 'machine_id':
    case 'heartbeat_every':
    case 'agent_language':
    case 'transient_error_patterns':
    case 'model_error_patterns':
    case 'slow_model_median_latency':
    case 'slow_model_p90_latency':
      return 'daemon';
  }
  return '';
}

/** Go reflect.DeepEqual over the config values (null ≠ empty, as Go's nil ≠ empty). */
function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || b === null || a === undefined || b === undefined) return false;
  if (typeof a !== 'object' || typeof b !== 'object') return false;
  if (a instanceof Map || b instanceof Map) {
    if (!(a instanceof Map) || !(b instanceof Map) || a.size !== b.size) return false;
    for (const [k, v] of a) if (!b.has(k) || !deepEqual(v, b.get(k))) return false;
    return true;
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((x, i) => deepEqual(x, b[i]));
  }
  if (a instanceof RegExp || b instanceof RegExp) return String(a) === String(b);
  const ka = Object.keys(a as object);
  const kb = Object.keys(b as object);
  if (ka.length !== kb.length) return false;
  return ka.every((k) => Object.hasOwn(b as object, k) && deepEqual((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
}

/** Go checkMappingProposal: POST /config/check's half — validate a proposed mapping; refuse a stranding removal. */
export function checkMappingProposal(core: CellCore, entries: readonly { workspace: string; projects: string[] | null }[]): void {
  let plan: Plan;
  try {
    plan = Plan.build(entries.map((e) => ({ workspace: e.workspace, projects: e.projects ?? [] })));
  } catch (err) {
    throw new PfError(ERROR_CODES.ErrDaemonBadInput, errText(err));
  }
  const refusal = checkMappingRemoval(core, plan);
  if (refusal !== null) throw refusal;
}

/** Go checkMappingRemoval: refuses (PfError DAEMON-409) a change that strands held work; null when it may apply. */
export function checkMappingRemoval(core: CellCore, proposed: Plan): PfError | null {
  const plan = cellPlan(core);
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
  affected.sort(gostd.compareGo);
  return new PfError(
    ERROR_CODES.ErrDaemonConflict,
    `refusing the mapping change: it removes or re-routes project(s) held by in-flight work item(s) ${affected.join(', ')} — finish or cancel them first, or leave the mapping unchanged`,
  );
}

/** Go closeForUnbind: closes an open plane with the no-workspace reason when proposed removes the last mapping. */
function closeForUnbind(core: CellCore, proposed: Plan): boolean {
  if (!proposed.isEmpty() || cellPlan(core).isEmpty()) return false;
  return setExecDisabled(core, '', ExecDisabledNoWorkspace);
}

/** Go heldWork: every job record, queued submit and running task the Cell holds (sorted). */
export function heldWork(core: CellCore): string[] {
  const out: string[] = core.ports.jobs().map((ji) => `job ${ji.workItem} (${ji.state})`);
  const n = core.ports.queue.lenQueued();
  if (n > 0) out.push(`${n} queued submit(s)`);
  const t = core.ports.runningTasks();
  if (t > 0) out.push(`${t} running task(s)`);
  return out.sort(gostd.compareGo);
}

/** Go executionDisabled ("" = open). */
export function executionDisabled(core: CellCore): string {
  return core.execDisabled;
}

/** Go setExecDisabled: moves the reason from → to; answers whether it was at from. */
export function setExecDisabled(core: CellCore, from: string, to: string): boolean {
  if (core.execDisabled !== from) return false;
  core.execDisabled = to;
  return true;
}

/** Go configValueChanged: one key's file value differs from a baseline. */
export function configValueChanged(next: Config, baseline: Config, key: string): boolean {
  const a = next.daemon;
  const b = baseline.daemon;
  switch (key) {
    case 'server':
      return next.server !== baseline.server;
    case 'api_key':
      return next.apiKey !== baseline.apiKey;
    case 'daemon_socket':
      return next.daemonSocket !== baseline.daemonSocket;
    case 'user_id':
      return next.userID !== baseline.userID;
    case 'claude_bin':
      return next.claudeBin !== baseline.claudeBin;
    case 'step_timeout':
      return a.stepTimeout !== b.stepTimeout;
    case 'ask_auto_reply_enabled':
      return a.askAutoReplyEnabled !== b.askAutoReplyEnabled;
    case 'ask_auto_reply_timeout':
      return a.askAutoReplyTimeout !== b.askAutoReplyTimeout;
    case 'stall_window':
      return a.stallWindow !== b.stallWindow;
    case 'harness_root':
      return a.harnessRoot !== b.harnessRoot;
    case 'operator_agent_dir':
      return a.operatorAgentDir !== b.operatorAgentDir;
    case 'python':
      return a.python !== b.python;
    case 'container_engine':
      return a.containerEngine !== b.containerEngine;
    case 'max_concurrent_jobs':
      return a.maxConcurrentJobs !== b.maxConcurrentJobs;
    case 'max_concurrent_tasks':
      return a.maxConcurrentTasks !== b.maxConcurrentTasks;
    case 'max_concurrent_bars':
      return a.maxConcurrentBars !== b.maxConcurrentBars;
    case 'bar_load_threshold':
      return a.barLoadThreshold !== b.barLoadThreshold;
    case 'command_path':
      return a.commandPath !== b.commandPath;
    case 'cell_max_concurrent_jobs':
      return a.cellMaxConcurrentJobs !== b.cellMaxConcurrentJobs;
    case 'agent_language':
      return a.agentLanguage !== b.agentLanguage;
    case 'transient_error_patterns':
      return !deepEqual(a.transientErrorPatterns, b.transientErrorPatterns);
    case 'model_error_patterns':
      return !deepEqual(a.modelErrorPatterns, b.modelErrorPatterns);
    case 'slow_model_median_latency':
      return a.slowModelMedianLatency !== b.slowModelMedianLatency;
    case 'slow_model_p90_latency':
      return a.slowModelP90Latency !== b.slowModelP90Latency;
    case 'summarize.models':
      return !deepEqual(summarizeLane(next.summarize).models, summarizeLane(baseline.summarize).models);
    case 'summarize.language':
      return summarizeLane(next.summarize).language !== summarizeLane(baseline.summarize).language;
    case 'summarize.interval_sec':
      return summarizeLane(next.summarize).intervalSec !== summarizeLane(baseline.summarize).intervalSec;
  }
  return false;
}

/** Go reloadStatusSnapshot (GET /status). */
export function reloadStatusSnapshot(core: CellCore): cli.ReloadStatus {
  return { ...core.reloadStatus };
}
