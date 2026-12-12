import { spawn, type SpawnOptions } from 'node:child_process';
import { existsSync } from 'node:fs';

const POLL_MS = 200;
const CRASH_WINDOW_MS = 5 * 60_000;
type Service = 'aihub' | 'station';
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
  command(service: Service): Command;
  hostOpActive?(): boolean;
  onCrashLoop?(service: Service): void;
};
type Dependencies = {
  spawn(command: Command): Task['child'];
  probeHub(): Promise<boolean>;
};

const local: Dependencies = {
  spawn: ({ file, args, options }) => spawn(file, args, { ...options, stdio: 'ignore' }),
  async probeHub() {
    const response = await fetch('http://127.0.0.1:8420/api/v1/me', {
      signal: AbortSignal.timeout(2_000), redirect: 'error',
    });
    const body = await response.json();
    return response.status === 401 && body?.code === 'AUTH-401';
  },
};

// Main process only. Host operations change the hold file, not the supervisor.
export function superviseDarwinHost(options: Options, deps: Dependencies = local) {
  const slot = (): Slot => ({ failedAt: 0, delay: 0 });
  const services = { aihub: slot(), station: slot() };
  const { aihub, station } = services;
  let draining = false;
  let quitting: ReturnType<typeof Promise.withResolvers<boolean>> | undefined;
  let exits: number[] = [];

  function failed(service: Service, exited: boolean) {
    const state = services[service];
    const now = Date.now();
    state.delay = now - state.failedAt >= CRASH_WINDOW_MS ? 1_000 : Math.min(Math.max(1_000, state.delay * 2), 30_000);
    state.failedAt = now;
    if (!exited) return;
    exits = exits.filter(at => now - at < CRASH_WINDOW_MS);
    const notify = exits.length === 2;
    exits = [...exits, now].slice(-3);
    if (notify) options.onCrashLoop?.(service);
  }

  function start(service: Service) {
    const state = services[service];
    if (Date.now() < state.failedAt + state.delay) return;
    let child: Task['child'];
    try { child = deps.spawn(options.command(service)); }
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
      quitting?.resolve(true);
      draining = false;
      if (quitting || held) return;
    }
    if (!aihub.task) {
      if (station.task) return stop(station.task);
      start('aihub');
    }
    const hub = aihub.task;
    if (!hub) return;
    if (hub.ready) {
      if (!station.task) start('station');
    } else if (!hub.probing) {
      void probe(hub);
    }
  }

  const poll = setInterval(reconcile, POLL_MS);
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
