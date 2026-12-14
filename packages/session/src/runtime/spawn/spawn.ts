import { spawn as spawnChild, type ChildProcess } from 'node:child_process';
import type { Stdio } from '../../frame/index.ts';
import { WrappedError } from '@polyforge/kernel';
import { killGroup } from '../proc/index.ts';
export interface HarnessCmd {
  bin: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
}
export interface Derivation<F extends Stdio> {
  readonly child: ChildProcess;
  readonly pid: number;
  readonly frames: F;
  /**
   * Go: proc.Terminate — closes stdin first (the harness's orderly shutdown request), then kills the whole
   * group TERM → bounded wait → KILL — directly, also after node reaped the child (its pid, and so its pgid,
   * may by then carry a stranger: the tiny reuse window #572 S4 accepted); rejects (PfError) when the group
   * survives boundMs.
   */
  terminate(boundMs: number): Promise<void>;
}
export async function startHarness<F extends Stdio>(
  cmd: HarnessCmd,
  attach: (child: ChildProcess) => F,
): Promise<Derivation<F>> {
  // setsid (detached): the child leads its own session and process group — the teardown collects a step and
  // its command children by the group — and has no controlling terminal (a step inheriting the station's pty hung on
  // an interactive shell or a /dev/tty prompt); stdin is the dispatch's command channel, stdout/stderr its pipes
  let child: ChildProcess;
  try {
    child = spawnChild(cmd.bin, cmd.args, { cwd: cmd.cwd || undefined, env: cmd.env, stdio: 'pipe', detached: true });
  } catch (err) {
    throw new WrappedError('runtime: harness start failed: ', err);
  }
  // a refused spawn (no such binary or cwd) reports itself on the next tick; attach (and its listeners) first
  const failed = child.pid === undefined ? new Promise<unknown>((resolve) => child.once('error', resolve)) : null;
  let frames: F;
  try {
    frames = attach(child);
  } catch (err) {
    // nothing can read or end the process now: it never outlives this refusal
    if (child.pid !== undefined) await killGroup(child.pid, 5_000).catch(() => {});
    throw err;
  }
  if (failed !== null) throw new WrappedError('runtime: harness start failed: ', await failed);
  const pid = child.pid!;
  return {
    child,
    pid,
    frames,
    async terminate(boundMs: number): Promise<void> {
      // the command channel first: pi reads the EOF as its orderly shutdown, an idle claude exits on it
      frames.closeInput();
      // setsid: the child leads a new session, so it IS the group leader
      return killGroup(pid, boundMs);
    },
  };
}
