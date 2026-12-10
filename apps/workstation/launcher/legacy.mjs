// Transition (CONTRACT 附录 B3): the components of a dev.22–25 release this launcher fosters (stage 0 runs a legacy
// release with the downloaded candidate's stage 1, PF_BOOT_FOSTER=1, and keeps it running when its seed trial fails).
// Such a release has no station/station.mjs: its Go pf runs the daemon (`pf supervise`) and its station is
// station/src.ts, started here as the dev.28 launcher started them. The two processes are one task to the launcher
// (a station of the dev.29 shape): it is done when either exits, a stop signals both once.
// Delete this module once no dev.22–25 volume is left to adopt (the foster path of 附录 B3).
import { join } from 'node:path';
import { bootstrapDir } from './common.mjs';

/** The daemon's argv of a legacy release (`pf supervise`, its Pi Web never started). */
export function legacyDaemonArgs(location, source) {
  return ['supervise', '--config', location.config, '--data-dir', location.data, '--workflows-dir', join(source, 'workflows'),
    '--pi-web-dir', join(bootstrapDir, 'unbundled-pi-web')];
}

/**
 * The daemon and station tasks (components.mjs child) as one: proc.pid is the daemon's (`pf supervise`, which holds
 * the pf socket's writer under it), done when either exits, kill signals the station, then the daemon.
 */
export function pairTask(daemon, station) {
  const task = { proc: { pid: daemon.proc.pid, kill: signal => { station?.proc.kill(signal); daemon.proc.kill(signal); } }, exited: false };
  const ends = [daemon.done, ...(station ? [station.done] : [])];
  task.done = Promise.race(ends).then(() => { task.exited = true; });
  task.stopped = Promise.all(ends);
  return task;
}
