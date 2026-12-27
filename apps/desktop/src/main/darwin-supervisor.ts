import type { SpawnOptions } from 'node:child_process';
import {
  openHostLog, probeHubAt, rotateHostLogIfOversize, rotateHostLogWhileRunning, superviseHost,
  type ServiceSpec,
} from '@polyforge/host';

export { openHostLog, probeHubAt, rotateHostLogIfOversize, rotateHostLogWhileRunning };

type Service = 'aihub' | 'station' | 'tailscaled';
type Command = { file: string; args: string[]; options?: Pick<SpawnOptions, 'cwd' | 'env'> };
type Child = {
  pid?: number;
  once(event: 'exit', listener: () => void): void;
  on(event: 'error', listener: () => void): void;
  kill(signal: 'SIGTERM' | 'SIGKILL'): boolean;
};

export type Options = {
  holdPath: string;
  /** The built-in AIHub's loopback port (host.json `aihubPort`): 8420 until an installation chose another. */
  aihubPort?: number;
  /** `<state>/host/logs`: each service's stdout and stderr land in `<logDir>/<service>.log` (nothing when unset). */
  logDir?: string;
  /** A service's command; undefined (the node's while host.json turns it off, every one's once the release is gone) is never started. */
  command(service: Service): Command | undefined;
  hostOpActive?(): boolean;
  onCrashLoop?(service: Service): void;
};
export type Dependencies = {
  spawn?(command: Command, service: Service): Child;
  probeHub(): Promise<boolean>;
};

export const supervisorDefaults = (opts: Options): Dependencies => ({
  probeHub: probeHubAt(opts.aihubPort ?? 8420),
});

// Main process only. Host operations change the hold file, not the supervisor.
export function superviseDarwinHost(options: Options, deps: Dependencies = supervisorDefaults(options)) {
  const services: ServiceSpec[] = [
    { name: 'aihub', command: () => options.command('aihub'), ready: () => deps.probeHub() },
    { name: 'station', command: () => options.command('station'), after: 'aihub' },
    { name: 'tailscaled', command: () => options.command('tailscaled'), quiet: true },
  ];
  const spawnHook = deps.spawn;
  const host = superviseHost(services, {
    holdPath: options.holdPath,
    logDir: options.logDir,
    onCrashLoop: service => options.onCrashLoop?.(service as Service),
  }, {
    spawn: spawnHook ? (command, service) => spawnHook(command, service as Service) : undefined,
    pidStart: () => undefined,
  });
  let accepted = false;
  return {
    quit(): Promise<boolean> {
      if (!accepted && options.hostOpActive?.()) return Promise.resolve(false);
      accepted = true;
      return host.quit();
    },
  };
}
