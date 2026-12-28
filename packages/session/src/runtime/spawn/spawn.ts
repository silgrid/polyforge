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
  terminate(boundMs: number): Promise<void>;
}
export async function startHarness<F extends Stdio>(
  cmd: HarnessCmd,
  attach: (child: ChildProcess) => F,
): Promise<Derivation<F>> {
  // setsid: a step that inherited the station's pty hung on a /dev/tty prompt, and the teardown collects by the group.
  let child: ChildProcess;
  try {
    child = spawnChild(cmd.bin, cmd.args, { cwd: cmd.cwd || undefined, env: cmd.env, stdio: 'pipe', detached: true });
  } catch (err) {
    throw new WrappedError('runtime: harness start failed: ', err);
  }
  const failed = child.pid === undefined ? new Promise<unknown>((resolve) => child.once('error', resolve)) : null;
  let frames: F;
  try {
    frames = attach(child);
  } catch (err) {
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
      frames.closeInput();
      return killGroup(pid, boundMs);
    },
  };
}
