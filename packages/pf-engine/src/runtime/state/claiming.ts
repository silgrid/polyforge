// claiming.ts — the pre-claim durable journal claiming.json
// (polyforge#286 dev.29 D1a; Go: internal/polyforge/runtime/claiming.go).
//
// BEFORE the claim call the minted session secret is journaled; the entry
// is cleared once the start settles (live job, session ended blocked —
// or kept end_pending in runtime-state.json — or the claim refused). An
// uncleared entry is a start still under way: the next start of the work
// item, and the next daemon start, finish it from the SAME secret. A
// claim whose answer is lost keeps the entry: it is the only copy of the
// secret. The file is a map keyed by the canonical work-item id; claimMu
// serializes every read-modify-write.

import { readFile, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { decode, go, marshalIndent, type GoType, type api } from '@polyforge/pf-core/contract';
import { writeAsync } from '@polyforge/pf-core/atomicfile';
import { stateFilePerm, type RuntimeCore } from './core.ts';
import { isNotExist } from './state.ts';

/** One journaled, not-yet-settled claim intention; the secret is the replay anchor. */
export interface claimingRec {
  /** the claimed id (an older entry: the submitted spelling) */
  work_item_id: string;
  /** the minted SECRET */
  session_id: string;
  /** the manual `pf submit --models` list of this start */
  models?: string[] | null;
}
export const claimingRec: GoType<claimingRec> = go.struct('runtime.claimingRec', () => [
  go.field('work_item_id', go.string),
  go.field('session_id', go.string),
  go.field('models', go.slice(go.string), 'omitempty'),
]);

/** The journal's on-disk shape. */
export interface claimingFile {
  version: number;
  items: Record<string, claimingRec | null> | ReadonlyMap<string, claimingRec | null> | null;
}
export const claimingFile: GoType<claimingFile> = go.struct('runtime.claimingFile', () => [
  go.field('version', go.int),
  go.field('items', go.map(go.ptr(claimingRec))),
]);

/** The journal in memory: canonical id → entry (null = a nil entry the file carried). */
export type ClaimingItems = Map<string, claimingRec | null>;

/** Runtime.claimingPath: <dataDir>/claiming.json. */
export function claimingPath(r: RuntimeCore): string {
  return join(r.cfg.dataDir ?? '', 'claiming.json');
}

/** Go's os error text of a failed read (`open <path>: <reason>`), as the journal's stderr line prints it. */
function readErrorText(path: string, err: unknown): string {
  const e = err as NodeJS.ErrnoException;
  const reason: Record<string, string> = {
    EACCES: 'permission denied',
    EISDIR: 'is a directory',
    ENOTDIR: 'not a directory',
    ELOOP: 'too many levels of symbolic links',
    EIO: 'input/output error',
  };
  return e?.code && reason[e.code] ? `open ${path}: ${reason[e.code]}` : `open ${path}: ${e?.message ?? String(err)}`;
}

/**
 * Runtime.loadClaiming: the journal (an empty one when missing). An
 * unreadable journal starts empty with one stderr line; an unparsable one
 * (or one with no items object) is QUARANTINED beside the journal as
 * claiming.json.corrupt.<UnixNano base 36> and logged: its entries are
 * lost, never silently ignored, and never block a start.
 */
export async function loadClaiming(r: RuntimeCore, now: () => Date = () => new Date()): Promise<ClaimingItems> {
  const path = claimingPath(r);
  let raw: Buffer;
  try {
    raw = await readFile(path);
  } catch (err) {
    if (!isNotExist(err)) {
      process.stderr.write(`runtime: claiming journal unreadable (${readErrorText(path, err)}); starting empty\n`);
    }
    return new Map();
  }
  let cf: claimingFile | null | undefined;
  try {
    cf = decode(claimingFile, raw.toString('utf8'));
  } catch {
    cf = null;
  }
  if (!cf || cf.items === null || cf.items === undefined) {
    process.stderr.write(
      `runtime: claiming journal unparsable (${raw.length} bytes): the pre-claim entries it carried are LOST (D5's window; requires fs corruption)\n`,
    );
    const ts = (BigInt(now().getTime()) * 1_000_000n).toString(36);
    try {
      await rename(path, `${path}.corrupt.${ts}`);
      process.stderr.write(`runtime: corrupt claiming journal quarantined as claiming.json.corrupt.${ts}\n`);
    } catch (err) {
      process.stderr.write(`runtime: claiming journal quarantine failed: ${(err as Error).message}\n`);
    }
    return new Map();
  }
  return new Map(Object.entries(cf.items as Record<string, claimingRec | null>));
}

/** Runtime.writeClaiming: the whole journal, atomically (0600, version 2). */
export async function writeClaiming(r: RuntimeCore, items: ClaimingItems | null): Promise<void> {
  const blob = marshalIndent(claimingFile, { version: 2, items: items ?? new Map() }, '', '  ');
  await writeAsync(claimingPath(r), Buffer.from(blob), stateFilePerm);
}

/**
 * Runtime.noteClaiming: journals one claim intention BEFORE the claim
 * call. A failed write is the caller's refusal to claim: a claim it cannot
 * journal is the dangling-session risk this file exists to close.
 */
export function noteClaiming(r: RuntimeCore, wi: string, sessionID: string, models: string[] | null): Promise<void> {
  return r.claimMu.run(async () => {
    const items = await loadClaiming(r);
    items.set(wi, { work_item_id: wi, session_id: sessionID, models });
    await writeClaiming(r, items);
  });
}

/** Runtime.clearClaiming: settles wi's entry; a missing one is a no-op, a failed write one stderr line. */
export function clearClaiming(r: RuntimeCore, wi: string): Promise<void> {
  return clearClaimingSession(r, wi, '');
}

/**
 * Runtime.clearClaimingSession: clearClaiming that, with sessionID set,
 * only drops an entry still journaling that session — a close settling in
 * the background never drops the entry a newer start wrote meanwhile.
 */
export function clearClaimingSession(r: RuntimeCore, wi: string, sessionID: string): Promise<void> {
  return r.claimMu.run(async () => {
    const items = await loadClaiming(r);
    if (!items.has(wi)) return;
    const rec = items.get(wi) ?? null;
    if (sessionID !== '' && rec?.session_id !== sessionID) return;
    items.delete(wi);
    try {
      await writeClaiming(r, items);
    } catch (err) {
      process.stderr.write(`runtime: ${wi}: claiming journal clear failed: ${(err as Error).message}\n`);
    }
  });
}

/** claimAnswerID: the canonical work-item id a claim answer carries. */
export function claimAnswerID(resp: api.SessionClaimResponse): string {
  return resp.work_item?.id || resp.claim?.work_item_id || '';
}
