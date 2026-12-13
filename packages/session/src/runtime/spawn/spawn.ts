import { spawn as spawnChild, type ChildProcess } from 'node:child_process';
import type { Stdio } from '../../frame/index.ts';
import { PfError, WrappedError } from '@polyforge/kernel';
import { killGroup, processStartStamp, groupProvableOurs, rootIdentityHolds } from '../proc/index.ts';
export interface HarnessCmd {
  bin: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
}
export interface Derivation<F extends Stdio> {
  readonly child: ChildProcess;
  readonly pid: number;
  /** The kernel birth stamp (RFC3339Nano UTC, D1b processStartStamp) the journal and every teardown proof use. */
  readonly startedAt: string;
  readonly frames: F;
  /** Whether node has reaped the child (its pid, and so its pgid, may be reused from then on). */
  reaped(): boolean;
  /**
   * Go: proc.Terminate — closes stdin first (the harness's orderly shutdown request), then kills the whole group:
   * directly while the leader is unreaped (the group is ours by construction), and after the reap only when the
   * recorded identity and the group's provenance still prove it this dispatch's (D1b rootIdentityHolds,
   * groupProvableOurs); rejects (PfError) when a proof fails or the group survives boundMs.
   */
  terminate(boundMs: number): Promise<void>;
}
export async function startHarness<F extends Stdio>(
  cmd: HarnessCmd,
  attach: (child: ChildProcess) => F,
): Promise<Derivation<F>> {
  // setsid (detached): the child leads its own session and process group — the cleanup layers collect a step and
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
  // the kernel's birth record, read before anything awaited the exit: the identity every teardown proof checks
  const startedAt = await processStartStamp(pid);
  const reaped = () => child.exitCode !== null || child.signalCode !== null;

  return {
    child,
    pid,
    startedAt,
    frames,
    reaped,
    async terminate(boundMs: number): Promise<void> {
      // the command channel first: pi reads the EOF as its orderly shutdown, an idle claude exits on it
      frames.closeInput();
      // setsid: the child leads a new session, so it IS the group leader
      if (!reaped()) return killGroup(pid, boundMs);
      const target = { pid, pgid: pid, startedAt };
      if (!await rootIdentityHolds(target)) {
        throw new PfError('', `runtime: step process ${pid} no longer matches its recorded identity (pid reuse); process group not signaled`);
      }
      if (!await groupProvableOurs(target)) {
        throw new PfError('', `runtime: process group ${pid} cannot be proven ours (leader gone, member predates the step); not signaled`);
      }
      return killGroup(pid, boundMs);
    },
  };
}
