import { isIP } from 'node:net';
import { profileName } from './data-scope.ts';
import { record } from './http.ts';
import type { Data } from './http.ts';
import type { Pf, PfCall, PfResult } from './pf-run.ts';
import type { CellState } from './workspace-index.ts';

// pf's Cell registry (`pf --json cell list`) and one Cell's configuration (`pf --profile <cell> --json config list`)
// as the settings, projects, workspaces and built-in AIHub faces read them. Opening Settings asks each of them at
// once: a read asked for while the same one runs shares it, so the page makes one pf call per read instead of one
// per route. A read that starts after it ended runs anew, and a `fresh` one (the check before a write) never shares an
// older one: it starts its own, which later readers share.

const cellStates: ReadonlySet<string> = new Set<CellState>(['serving', 'degraded', 'invalid', 'removed', 'pending']);
/** The time limit of a shared read: pf answers both from its own files and the daemon on this machine. */
export const registryTimeoutMs = 10_000;
const reads = new WeakMap<Pf, Map<string, Promise<PfResult>>>();

function shared(pf: Pf, cwd: string, call: PfCall, fresh: boolean): Promise<PfResult> {
  const mine = reads.get(pf) ?? new Map<string, Promise<PfResult>>();
  reads.set(pf, mine);
  const key = JSON.stringify([cwd, call]);
  const running = fresh ? undefined : mine.get(key);
  if (running) return running;
  const read = pf.call(call, { cwd, timeoutMs: registryTimeoutMs });
  mine.set(key, read);
  void read.finally(() => { if (mine.get(key) === read) mine.delete(key); });
  return read;
}

/** `pf --json cell list` in `cwd`. */
export function readRegistry(pf: Pf, cwd: string, fresh = false): Promise<PfResult> {
  return shared(pf, cwd, { verb: 'cell list' }, fresh);
}

/** `pf --profile <cell> --json config list` in `cwd`. */
export function readCellConfig(pf: Pf, cwd: string, profile: string, fresh = false): Promise<PfResult> {
  return shared(pf, cwd, { verb: 'config list', profile }, fresh);
}

/** A count pf reports: a non-negative safe integer. */
export function count(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

/**
 * The registry's rows with a valid Cell name seen once and a known state, `row` the whole entry; undefined when `doc`
 * lists no Cells. Other rows are left out: a reader that needs every row compares the counts.
 */
export function cellRows(doc: Data | undefined): { profile: string; state: CellState; row: Data }[] | undefined {
  if (!Array.isArray(doc?.profiles)) return;
  const seen = new Set<string>();
  return doc.profiles.flatMap(raw => {
    const row = record(raw);
    const profile = row?.profile;
    const state = row?.state;
    if (!row || typeof profile !== 'string' || !profileName.test(profile) || seen.has(profile) || typeof state !== 'string' ||
        !cellStates.has(state)) return [];
    seen.add(profile);
    return [{ profile, state: state as CellState, row }];
  });
}

/** A Cell file's hash as `pf config list` reports it, `absent` when there is no file; undefined when not reported. */
export function fileHash(doc: Data | undefined): string | undefined {
  const file = record(doc?.file);
  if (file?.exists === false) return 'absent';
  if (file?.exists === true && typeof file.sha256 === 'string' && /^[a-f0-9]{64}$/.test(file.sha256)) return file.sha256;
}

/** A registry server as a URL reads it: pf prints an IPv6 host without brackets (and always with a port). */
export function serverUrl(server: string): string {
  const ipv6 = /^(https?:\/\/)([0-9a-f:.]+):(\d+)$/.exec(server);
  return ipv6 && isIP(ipv6[2]) === 6 ? `${ipv6[1]}[${ipv6[2]}]:${ipv6[3]}` : server;
}
