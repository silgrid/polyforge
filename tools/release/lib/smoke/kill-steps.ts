// host-smoke's interrupted rollback, apart from the container it runs against.
import type { NativeProgress } from '../../../../apps/desktop/src/shared/native-remote.ts';

export const terminal = new Set(['committed', 'rolled-back', 'failed']);

/** Kills the running operation at every step it reaches until it ends; the steps where the kill hit a process, at least one. */
export async function killAtEachStep(poll: () => Promise<NativeProgress | null>, kill: () => void,
  reconnect: () => Promise<void>, pause: () => Promise<void>): Promise<string[]> {
  const seen = new Set<string>(), killed: string[] = [];
  for (;;) {
    const progress = await poll();
    if (progress && terminal.has(progress.status)) {
      if (progress.status === 'failed') throw new Error(`interrupted rollback failed: ${progress.reason ?? ''}`);
      if (!killed.length) throw new Error(`interrupted rollback: no kill hit a process (${seen.size} step(s) seen)`);
      return killed;
    }
    const step = progress?.events.at(-1)?.step;
    if (step && !seen.has(step)) {
      seen.add(step);
      try { kill(); killed.push(step); } catch { /* the step may have ended between the poll and the kill */ }
      await reconnect();
    } else if (progress?.status === 'blocked' && !progress.busy) {
      throw new Error(`interrupted rollback blocked: ${progress.reason ?? ''}`);
    }
    await pause();
  }
}
