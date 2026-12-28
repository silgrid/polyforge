import { spawn, type SpawnOptions } from 'node:child_process';
import { closeSync, copyFileSync, existsSync, mkdirSync, openSync, renameSync, statSync, truncateSync, writeSync } from 'node:fs';
import { dirname, join } from 'node:path';
const POLL_MS = 200;
const CRASH_WINDOW_MS = 5 * 60_000;
// One older file is kept beside the live one, which stays within 10 MiB.
export const LOG_LIMIT = 10 * 1024 * 1024;
type Child = {
  pid?: number; once(event: 'exit', listener: () => void): void; on(event: 'error', listener: () => void): void;
  kill(signal: 'SIGTERM' | 'SIGKILL'): boolean;
};
type Task = { child: Child; stopping: boolean; ready: boolean; probing: boolean; killTimer?: ReturnType<typeof setTimeout> };
type Slot = { spec: ServiceSpec; task?: Task; failedAt: number; delay: number };
export type ServiceCommand = { file: string; args: string[]; options?: Pick<SpawnOptions, 'cwd' | 'env'> };
export type ServiceRecord = { pid: number; pidStart: string; startedAt: string };
export type ServiceSpec = {
  name: string;
  command(): ServiceCommand | undefined; // undefined starts nothing this round
  after?: string; // starts only after this dependency is ready, and stops before it
  ready?: () => Promise<boolean>;
  stopTimeoutMs?: number; // SIGKILL after SIGTERM; undefined waits for exit
  quiet?: boolean; // failures skip the crash-loop notification
};
export type SupervisorOptions = {
  holdPath: string;
  logDir?: string; // each service's output goes to <logDir>/<name>.log and rotates on every poll
  onCrashLoop?(service: string): void;
  onServices?(services: Record<string, ServiceRecord>): void; // called after each start and exit with the services running
};
export type SupervisorDeps = {
  spawn?: (command: ServiceCommand, service: string) => Child;
  pidStart(pid: number): string | undefined;
  now?: () => number;
};
export function openHostLog(file: string): number {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  rotateHostLogIfOversize(file);
  return openSync(file, 'a', 0o600);
}
export function rotateHostLogIfOversize(file: string): void {
  try { if (statSync(file).size > LOG_LIMIT) renameSync(file, `${file}.1`); } catch { /* nothing there yet */ }
}
export function rotateHostLogWhileRunning(file: string): void {
  try {
    if (statSync(file).size > LOG_LIMIT) { copyFileSync(file, `${file}.1`); truncateSync(file, 0); }
  } catch { /* nothing there yet */ }
}
export function probeHubAt(aihubPort: number): () => Promise<boolean> {
  return async () => {
    const response = await fetch(`http://127.0.0.1:${aihubPort}/api/v1/me`, {
      signal: AbortSignal.timeout(2_000), redirect: 'error',
    });
    const body = await response.json() as { code?: unknown } | null;
    return response.status === 401 && body?.code === 'AUTH-401';
  };
}
export const SERVICE_START_MARKER_PREFIX = '--- polyforge start ';
export function serviceStartMarker(at = new Date().toISOString()): string {
  return `${SERVICE_START_MARKER_PREFIX}${at} ---`;
}
export const SERVICE_START_MARKER_RE = /^--- polyforge start \d{4}-\d{2}-\d{2}T\S+ ---$/;
function stopOrderOf(services: readonly ServiceSpec[]): ServiceSpec[] {
  const byName = new Map(services.map(spec => [spec.name, spec]));
  const order: ServiceSpec[] = [], added = new Set<string>();
  const add = (spec: ServiceSpec) => {
    if (added.has(spec.name)) return;
    added.add(spec.name);
    order.push(spec);
    const dep = spec.after === undefined ? undefined : byName.get(spec.after);
    if (dep) add(dep);
  };
  for (const spec of services) if (spec.after !== undefined) add(spec);
  for (const spec of services) add(spec);
  return order;
}
export function superviseHost(services: readonly ServiceSpec[], options: SupervisorOptions, deps: SupervisorDeps) {
  const now = deps.now ?? Date.now;
  const slots: Slot[] = services.map(spec => ({ spec, failedAt: 0, delay: 0 }));
  const byName = new Map(slots.map(slot => [slot.spec.name, slot]));
  const stopOrder = stopOrderOf(services);
  const records: Record<string, ServiceRecord> = {};
  let draining = false;
  let quitting: ReturnType<typeof Promise.withResolvers<boolean>> | undefined;
  let exits: number[] = [];
  const publishServices = () => options.onServices?.({ ...records });
  function dependsOn(spec: ServiceSpec, name: string): boolean {
    const seen = new Set<string>();
    let after = spec.after;
    while (after !== undefined && !seen.has(after)) {
      if (after === name) return true;
      seen.add(after);
      after = byName.get(after)?.spec.after;
    }
    return false;
  }
  const hasDependents = (name: string) => services.some(spec => dependsOn(spec, name));
  const isolated = (spec: ServiceSpec) => spec.after === undefined && !hasDependents(spec.name);
  function failed(slot: Slot, exited: boolean) {
    const at = now();
    slot.delay = at - slot.failedAt >= CRASH_WINDOW_MS ? 1_000 : Math.min(Math.max(1_000, slot.delay * 2), 30_000);
    slot.failedAt = at;
    if (!exited || slot.spec.quiet) return;
    exits = exits.filter(t => at - t < CRASH_WINDOW_MS);
    const notify = exits.length === 2;
    exits = [...exits, at].slice(-3);
    if (notify) options.onCrashLoop?.(slot.spec.name);
  }
  function spawnChild(spec: ServiceSpec, command: ServiceCommand): Child {
    const logFile = options.logDir === undefined ? undefined : join(options.logDir, `${spec.name}.log`);
    let fd: number | undefined;
    try {
      if (logFile !== undefined) {
        fd = openHostLog(logFile);
        writeSync(fd, `${serviceStartMarker(new Date(now()).toISOString())}\n`);
      }
      if (deps.spawn) return deps.spawn(command, spec.name);
      return spawn(command.file, command.args, { ...command.options, stdio: fd === undefined ? 'ignore' : ['ignore', fd, fd] });
    } finally { if (fd !== undefined) closeSync(fd); }
  }
  function start(slot: Slot, supplied?: ServiceCommand, resolved = false) {
    const { spec } = slot;
    if (now() < slot.failedAt + slot.delay) return;
    let own = supplied;
    if (!resolved) {
      try { own = spec.command(); } catch { failed(slot, false); return; }
    }
    if (!own) return;
    let child: Child;
    try { child = spawnChild(spec, own); } catch { failed(slot, false); return; }
    const task: Task = { child, stopping: false, ready: spec.ready === undefined, probing: false };
    slot.task = task;
    if (child.pid !== undefined) {
      let pidStart = '';
      try { pidStart = deps.pidStart(child.pid) ?? ''; } catch { /* unavailable */ }
      records[spec.name] = { pid: child.pid, pidStart, startedAt: new Date(now()).toISOString() };
      publishServices();
    }
    function ended(exited: boolean) {
      if (slot.task !== task) return;
      slot.task = undefined;
      if (task.killTimer !== undefined) clearTimeout(task.killTimer);
      if (records[spec.name] !== undefined) { delete records[spec.name]; publishServices(); }
      if (!task.stopping && !quitting && !existsSync(options.holdPath)) failed(slot, exited);
      reconcile();
    }
    child.once('exit', () => ended(true));
    child.on('error', () => { if (!child.pid) ended(false); });
  }
  function stop(slot: Slot, task: Task) {
    // A second SIGTERM can interrupt a graceful shutdown.
    if (task.stopping) return;
    task.stopping = true;
    task.child.kill('SIGTERM');
    if (slot.spec.stopTimeoutMs === undefined) return;
    task.killTimer = setTimeout(() => { if (slot.task === task) task.child.kill('SIGKILL'); }, slot.spec.stopTimeoutMs);
  }
  async function probe(slot: Slot, task: Task) {
    const ready = slot.spec.ready;
    if (!ready) return;
    task.probing = true;
    try { task.ready = await ready(); } catch { /* The listener may not be up yet. */ }
    task.probing = false;
    if (task.ready && slot.task === task) reconcile();
  }
  function switchCommand(spec: ServiceSpec): ServiceCommand | undefined {
    try { return spec.command(); } catch { return undefined; }
  }
  function reconcile() {
    const held = existsSync(options.holdPath);
    if (held) {
      draining = true;
      for (const slot of slots) { slot.delay = 0; slot.failedAt = 0; }
    }
    if (quitting || draining) {
      for (const spec of stopOrder) {
        const slot = byName.get(spec.name)!;
        if (slot.task) { stop(slot, slot.task); return; }
      }
      quitting?.resolve(true);
      draining = false;
      if (quitting || held) return;
    }
    for (const slot of slots) {
      const { spec, task } = slot;
      if (spec.after === undefined) {
        if (isolated(spec)) {
          const command = switchCommand(spec);
          if (command && !task) start(slot, command, true);
          else if (!command && task) stop(slot, task);
          continue;
        }
        if (task) continue;
        for (const dependent of stopOrder) {
          if (dependent.name === spec.name || !dependsOn(dependent, spec.name)) continue;
          const dependentSlot = byName.get(dependent.name)!;
          if (dependentSlot.task) { stop(dependentSlot, dependentSlot.task); return; }
        }
        start(slot);
        continue;
      }
      const dep = byName.get(spec.after);
      if (dep?.task?.ready !== true) {
        if (task) stop(slot, task);
        continue;
      }
      if (!task) start(slot);
    }
    for (const slot of slots) {
      const { spec, task } = slot;
      if (task && spec.ready && !task.ready && !task.probing) void probe(slot, task);
    }
  }
  const poll = setInterval(() => {
    if (options.logDir !== undefined) {
      for (const spec of services) rotateHostLogWhileRunning(join(options.logDir, `${spec.name}.log`));
    }
    reconcile();
  }, POLL_MS);
  reconcile();
  return {
    quit(): Promise<boolean> {
      if (quitting) return quitting.promise;
      quitting = Promise.withResolvers<boolean>();
      clearInterval(poll);
      reconcile();
      return quitting.promise;
    },
  };
}
