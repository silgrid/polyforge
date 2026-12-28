import type { NativeProgress } from '../../../../apps/desktop/src/shared/native-remote.ts';

export const terminal = new Set(['committed', 'rolled-back', 'failed']);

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
      try { kill(); killed.push(step); } catch { }
      await reconnect();
    } else if (progress?.status === 'blocked' && !progress.busy) {
      throw new Error(`interrupted rollback blocked: ${progress.reason ?? ''}`);
    }
    await pause();
  }
}
