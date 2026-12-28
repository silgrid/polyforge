import { cleanup, cleanupBoundMs } from './cleanup.ts';

export interface ReapOptions {
  wi: string;
  daemonID: string;
  boundMs?: number;
  log?: (line: string) => void;
}

export async function reapOrphans(o: ReapOptions): Promise<void> {
  const log = o.log ?? ((line: string) => { process.stderr.write(line + '\n'); });
  const { err } = await cleanup({ wiID: o.wi, daemonID: o.daemonID }, o.boundMs ?? cleanupBoundMs);
  if (err !== null) {
    log(`runtime: ${o.wi}: orphan env-marker sweep incomplete: ${err.message}`);
  }
}
