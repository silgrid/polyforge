import { spawn, type SpawnOptions } from 'node:child_process';
import { closeSync, copyFileSync, existsSync, mkdirSync, openSync, renameSync, statSync, truncateSync } from 'node:fs';
import { dirname, join } from 'node:path';

const POLL_MS = 200;
const CRASH_WINDOW_MS = 5 * 60_000;
// One kept generation past the live file; the live file stays within 10 MiB.
const LOG_LIMIT = 10 * 1024 * 1024;
// The third service is the host's own Tailscale node: it runs beside the readiness chain, so its exit never says the
// host is crash-looping (its own backoff is all it gets).
type Service = 'aihub' | 'station' | 'tailscaled';
type Command = { file: string; args: string[]; options?: Pick<SpawnOptions, 'cwd' | 'env'> };
type Child = {
  pid?: number;
  once(event: 'exit', listener: () => void): void;
  on(event: 'error', listener: () => void): void;
  kill(signal: 'SIGTERM'): boolean;
};
type Task = { child: Child; stopping: boolean; ready: boolean; probing: boolean };
type Slot = { task?: Task; failedAt: number; delay: number };

type Options = {
  holdPath: string;
  /** The built-in AIHub's loopback port (host.json `aihubPort`): 8420 until an installation chose another. */
  aihubPort?: number;
  /** `<state>/host/logs`: each service's stdout and stderr land in `<logDir>/<service>.log` (nothing when unset). */
  logDir?: string;
  /** A service's command; undefined (only the node's, while host.json turns it off) is never started. */
  command(service: Service): Command | undefined;
  hostOpActive?(): boolean;
  onCrashLoop?(service: Service): void;
};
type Dependencies = {
  spawn(command: Command, service: Service): Task['child'];
  probeHub(): Promise<boolean>;
};

/** The host's own log file: created 0600 for append (the directory too when missing); over the limit the current
 * file becomes the only kept generation `.1` before the new one opens. */
export function openHostLog(file: string): number {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  rotateHostLogIfOversize(file);
  return openSync(file, 'a', 0o600);
}

/** A fresh open moves an oversize file aside by rename: the new fd starts a fresh file, the old one is the
 * generation kept. */
export function rotateHostLogIfOversize(file: string): void {
  try { if (statSync(file).size > LOG_LIMIT) renameSync(file, `${file}.1`); } catch { /* nothing there yet */ }
}

/** A running child's fd is O_APPEND on the file by name, so a mid-run rotation copies the oversize file aside and
 * truncates the live one in place: the child keeps writing from the top, and nothing grows past the limit until
 * the next restart. */
export function rotateHostLogWhileRunning(file: string): void {
  try {
    if (statSync(file).size > LOG_LIMIT) { copyFileSync(file, `${file}.1`); truncateSync(file, 0); }
  } catch { /* nothing there yet */ }
}

/** The readiness probe of the app-spawned AIHub: 401 AUTH-401 from its loopback listener. */
export function probeHubAt(aihubPort: number) {
  return async (): Promise<boolean> => {
    const response = await fetch(`http://127.0.0.1:${aihubPort}/api/v1/me`, {
      signal: AbortSignal.timeout(2_000), redirect: 'error',
    });
    const body = await response.json();
    return response.status === 401 && body?.code === 'AUTH-401';
  };
}

export const supervisorDefaults = (opts: Options): Dependencies => ({
  // An append fd per service (the child keeps its own copy; a pipe would EPIPE the services when the app dies).
  spawn: ({ file, args, options }, service) => {
    const log = opts.logDir === undefined ? undefined : openHostLog(join(opts.logDir, `${service}.log`));
    try {
      return spawn(file, args, { ...options, stdio: log === undefined ? 'ignore' : ['ignore', log, log] });
    } finally { if (log !== undefined) closeSync(log); }
  },
  probeHub: probeHubAt(opts.aihubPort ?? 8420),
});

// Main process only. Host operations change the hold file, not the supervisor.
export function superviseDarwinHost(options: Options, deps: Dependencies = supervisorDefaults(options)) {
  const slot = (): Slot => ({ failedAt: 0, delay: 0 });
  const services = { aihub: slot(), station: slot(), tailscaled: slot() };
  const { aihub, station, tailscaled } = services;
  let draining = false;
  let quitting: ReturnType<typeof Promise.withResolvers<boolean>> | undefined;
  let exits: number[] = [];

  function failed(service: Service, exited: boolean) {
    const state = services[service];
    const now = Date.now();
    state.delay = now - state.failedAt >= CRASH_WINDOW_MS ? 1_000 : Math.min(Math.max(1_000, state.delay * 2), 30_000);
    state.failedAt = now;
    if (!exited || service === 'tailscaled') return;
    exits = exits.filter(at => now - at < CRASH_WINDOW_MS);
    const notify = exits.length === 2;
    exits = [...exits, now].slice(-3);
    if (notify) options.onCrashLoop?.(service);
  }

  function start(service: Service, command: () => Command | undefined) {
    const state = services[service];
    if (Date.now() < state.failedAt + state.delay) return;
    let own: Command | undefined;
    try { own = command(); } catch { failed(service, false); return; }
    if (!own) return;
    let child: Task['child'];
    try { child = deps.spawn(own, service); }
    catch { failed(service, false); return; }
    const task: Task = { child, stopping: false, ready: false, probing: false };
    state.task = task;
    function ended(exited: boolean) {
      if (state.task !== task) return;
      state.task = undefined;
      if (!task.stopping && !quitting && !existsSync(options.holdPath)) failed(service, exited);
      reconcile();
    }
    child.once('exit', () => ended(true));
    child.on('error', () => { if (!child.pid) ended(false); });
  }

  function stop(task: Task) {
    // A second SIGTERM can interrupt the station's graceful shutdown.
    if (task.stopping) return;
    task.stopping = true;
    task.child.kill('SIGTERM');
  }

  async function probe(task: Task) {
    task.probing = true;
    try { task.ready = await deps.probeHub(); }
    catch { /* The loopback listener may not be up yet. */ }
    task.probing = false;
    if (task.ready && aihub.task === task) reconcile();
  }

  function reconcile() {
    const held = existsSync(options.holdPath);
    if (held) {
      draining = true;
      station.delay = aihub.delay = 0;
      station.failedAt = aihub.failedAt = 0;
    }
    if (quitting || draining) {
      if (station.task) return stop(station.task);
      if (aihub.task) return stop(aihub.task);
      if (tailscaled.task) return stop(tailscaled.task);
      quitting?.resolve(true);
      draining = false;
      if (quitting || held) return;
    }
    // The node is no part of the AIHub→station readiness chain: the app's switch (its command) starts and stops it.
    let node: Command | undefined;
    try { node = options.command('tailscaled'); } catch { /* unreadable input: no start this tick, like a failed spawn */ }
    if (node) {
      if (!tailscaled.task) start('tailscaled', () => node);
    } else if (tailscaled.task) stop(tailscaled.task);
    if (!aihub.task) {
      if (station.task) return stop(station.task);
      start('aihub', () => options.command('aihub'));
    }
    const hub = aihub.task;
    if (!hub) return;
    if (hub.ready) {
      if (!station.task) start('station', () => options.command('station'));
    } else if (!hub.probing) {
      void probe(hub);
    }
  }

  const poll = setInterval(() => {
    // A healthy service can cross the limit between restarts; the same check runs here so it never runs away.
    if (options.logDir) for (const service of ['aihub', 'station', 'tailscaled'] as const) rotateHostLogWhileRunning(join(options.logDir, `${service}.log`));
    reconcile();
  }, POLL_MS);
  reconcile();
  return {
    quit(): Promise<boolean> {
      if (quitting) return quitting.promise;
      if (options.hostOpActive?.()) return Promise.resolve(false);
      quitting = Promise.withResolvers<boolean>();
      clearInterval(poll);
      reconcile();
      return quitting.promise;
    },
  };
}
