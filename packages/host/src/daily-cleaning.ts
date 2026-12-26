import { messageOf, runFile } from '@polyforge/kernel';
import type { DoctorRow } from './host-health.ts';

const args = ['--json', 'doctor', '--prune-scratch', '--prune-repos'];
const cleaned = ['workspace scratch', 'capsule retention'];

/**
 * Cleans once a day while the host runs, the first time ten minutes after its start: the stale scratch batches and the
 * old tickets' repositories, both rows to `log`. A child process, since doctor's walks and removals are synchronous and
 * in the host's own would hold every page.
 */
export function startDailyCleaning({ pf, env, log, firstMs = 10 * 60_000, everyMs = 24 * 3600_000 }:
  { pf: string; env: NodeJS.ProcessEnv; log: (line: string) => void; firstMs?: number; everyMs?: number }) {
  const stopped = new AbortController();
  let timer: NodeJS.Timeout;
  const after = (ms: number) => { timer = setTimeout(() => void clean(), ms).unref(); };
  async function clean() {
    const ran = await runFile(pf, args, { timeoutMs: 0, signal: stopped.signal, env, maxBuffer: 16 * 1024 * 1024 });
    if (stopped.signal.aborted) return;
    try {
      const { checks } = JSON.parse(ran.stdout) as { checks: DoctorRow[] };
      for (const row of checks) if (cleaned.includes(row.name)) log(`[cleaning] ${row.name}${row.cell ? ` (${row.cell})` : ''}: ${row.status} — ${row.detail}`);
    } catch (error) { log(`[cleaning] pf ${args.join(' ')}: ${ran.stderr.trim() || (ran.error ?? messageOf(error))}`); }
    after(everyMs);
  }
  after(firstMs);
  return { stop() { stopped.abort(); clearTimeout(timer); } };
}
