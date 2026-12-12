// spawnjournal.ts — the capsule spawn journal (polyforge#286 dev.29 B3; Go:
// internal/common/capsule/spawnjournal.go): one JSON line per step-process
// derivation under runtime-state/, appended by the driver's spawn adapter.

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { decode, go, type GoType } from '../../../contract/index.ts';
import { goDecodeUTF8, trimSpace } from '../../../pf-core/src/gostd/text.ts';
import { DirRuntimeState, type GoInt } from './layout.ts';

/** The journal's file name under DirRuntimeState. */
export const SpawnJournalFile = 'spawn-journal.jsonl';

/**
 * A dispatch's access as it took effect (polyforge#286 dev.31; workflow-contract.md "The prompt"): the step's
 * layered `access` with every key filled from the built-in default (files any, network off, no deny) — deny in its
 * canonical order — and each value this harness could not enforce (degraded and recorded, never refused). Recorded
 * only for a step that declares access; the hand-off section header stamps it.
 */
export interface SpawnAccess {
  files?: string;
  network?: string;
  deny?: string[] | null;
  degraded?: SpawnDegradation[] | null;
}
/** One value the dispatch's harness could not enforce: its key, its value and the reason code. */
export interface SpawnDegradation {
  key?: string;
  value?: string;
  reason?: string;
}
export const SpawnDegradation: GoType<SpawnDegradation> = go.struct('capsule.SpawnDegradation', () => [
  go.field('key', go.string),
  go.field('value', go.string),
  go.field('reason', go.string),
]);
export const SpawnAccess: GoType<SpawnAccess> = go.struct('capsule.SpawnAccess', () => [
  go.field('files', go.string),
  go.field('network', go.string),
  go.field('deny', go.slice(go.string), 'omitempty'),
  go.field('degraded', go.slice(SpawnDegradation), 'omitempty'),
]);

/** One parsed journal line; fields a line does not carry stay zero. */
export interface SpawnJournalEntry {
  at?: string;
  work_item?: string;
  step_id?: string;
  spawn_token?: string;
  pid?: GoInt;
  started_at?: string;
  session_handle?: string;
  spawn_n?: GoInt;
  resume?: boolean;
  transcript?: string;
  harness?: string;
  harness_session?: string;
  language?: string;
  params?: Record<string, string> | null;
  round?: GoInt;
  /** the step's access in effect (null/absent: the step declares none — every line dev.30 wrote) */
  access?: SpawnAccess | null;
}
export const SpawnJournalEntry: GoType<SpawnJournalEntry> = go.struct('capsule.SpawnJournalEntry', () => [
  go.field('at', go.string),
  go.field('work_item', go.string),
  go.field('step_id', go.string),
  go.field('spawn_token', go.string),
  go.field('pid', go.int),
  go.field('started_at', go.string),
  go.field('session_handle', go.string),
  go.field('spawn_n', go.int),
  go.field('resume', go.bool),
  go.field('transcript', go.string),
  go.field('harness', go.string, 'omitempty'),
  go.field('harness_session', go.string, 'omitempty'),
  go.field('language', go.string, 'omitempty'),
  go.field('params', go.map(go.string), 'omitempty'),
  go.field('round', go.int, 'omitempty'),
  go.field('access', go.ptr(SpawnAccess), 'omitempty'),
]);

/**
 * The one reader of the spawn journal. Loose: a torn or unparsable line is
 * skipped. An absent journal answers []; any other read failure is an
 * error — a partly readable ledger is never treated as fresh.
 */
export async function readSpawnJournal(capsuleDir: string): Promise<SpawnJournalEntry[]> {
  let raw: Buffer;
  try {
    raw = await readFile(join(capsuleDir, DirRuntimeState, SpawnJournalFile));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw e;
  }
  const out: SpawnJournalEntry[] = [];
  for (const part of goDecodeUTF8(raw).split('\n')) {
    const line = trimSpace(part);
    if (line === '') continue;
    try {
      // json.Unmarshal of null into the struct succeeds with the zero entry
      out.push(decode(SpawnJournalEntry, line) ?? {});
    } catch {
      // torn or foreign: skipped
    }
  }
  return out;
}

/** The highest spawn_n the journal records (0 when absent). */
export async function spawnJournalMaxN(capsuleDir: string): Promise<number> {
  let max = 0;
  for (const e of await readSpawnJournal(capsuleDir)) if (Number(e.spawn_n ?? 0) > max) max = Number(e.spawn_n);
  return max;
}

// The agent languages (`[daemon] agent_language`).
export const LangEN = 'en';
export const LangZhCN = 'zh-CN';
export const DefaultLanguage = LangEN;

/** Whether v is one of the agent languages (exact spelling). */
export function isLanguage(v: string): boolean {
  return v === LangEN || v === LangZhCN;
}

/**
 * The agent language the journal records for the dispatch (step, spawnN):
 * the last line of the dispatch wins; no line, no or an unknown language,
 * or an unreadable journal answer DefaultLanguage.
 */
export async function dispatchLanguage(capsuleDir: string, step: string, spawnN: GoInt): Promise<string> {
  let entries: SpawnJournalEntry[] = [];
  try {
    entries = await readSpawnJournal(capsuleDir);
  } catch {
    // unreadable: the default
  }
  let lang = '';
  for (const e of entries) if ((e.step_id ?? '') === step && BigInt.asIntN(64, BigInt(e.spawn_n ?? 0)) === BigInt(spawnN)) lang = e.language ?? '';
  return isLanguage(lang) ? lang : DefaultLanguage;
}

/**
 * The access the journal records for the dispatch (step, spawnN) (polyforge#286 dev.31): the last line of the
 * dispatch wins; no line, a line without one (the step declares no access) or an unreadable journal answer null.
 */
export async function dispatchAccess(capsuleDir: string, step: string, spawnN: GoInt): Promise<SpawnAccess | null> {
  let entries: SpawnJournalEntry[] = [];
  try {
    entries = await readSpawnJournal(capsuleDir);
  } catch {
    // unreadable: none
  }
  let access: SpawnAccess | null = null;
  for (const e of entries) {
    if ((e.step_id ?? '') === step && BigInt.asIntN(64, BigInt(e.spawn_n ?? 0)) === BigInt(spawnN)) access = e.access ?? null;
  }
  return access;
}
