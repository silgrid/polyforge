// The owner's release of a set of reds, kept for the whole work item.
//
// A step that hands off on the owner's word with `--accepts <result file>…` has the station read the reds those
// files name and record them beside the cited owner message. A later step of the same work item may then cite that
// message for the same reds — and only for the very same set: a check or a failure signature that differs means the
// owner never saw it, and the station refuses so the step asks again. The station writes the record, never a step.

import { appendFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { go, marshal, type GoType } from '../../../contract/index.ts';
import type { GoInt } from '../../../execution/src/capsule/index.ts';

/** The record, one JSON line per release, under the capsule's runtime-state. */
export const AcceptedRedsFile = 'runtime-state/accepted-reds.jsonl';

/** One red as a result file names it: the check (`<repo>:<command>`) and the failing unit, or the command itself. */
export interface Red {
  check: string;
  signature: string;
}
export const Red: GoType<Red> = go.struct('stepcall.Red', () => [go.field('check', go.string), go.field('signature', go.string)]);

/** One release: the step whose hand-off carried it, the owner message it rests on and the reds it covers. */
export interface AcceptedReds {
  at: string;
  step: string;
  round?: GoInt;
  spawn_n?: GoInt;
  per_owner: string;
  reds: Red[];
}
export const AcceptedReds: GoType<AcceptedReds> = go.struct('stepcall.AcceptedReds', () => [
  go.field('at', go.string),
  go.field('step', go.string),
  go.field('round', go.int, 'omitempty'),
  go.field('spawn_n', go.int, 'omitempty'),
  go.field('per_owner', go.string),
  go.field('reds', go.slice(Red)),
]);

type Doc = Record<string, unknown>;
const obj = (v: unknown): Doc | null => (v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Doc) : null);
const str = (v: unknown): string => (typeof v === 'string' ? v : '');

/**
 * The reds one result file names, sorted and without duplicates. Three shapes are read: a fast-checks result
 * (`details.repo` and `details.reds[]`, each a command and its unit), a verification result (`details.checks[]`, a
 * failing check and its failing units, or the check itself when it names none) and a run of plan lines
 * (`details.runs[]`, each repo and line with its exit code). Throws when the file is none of them.
 */
export function redsOf(doc: unknown): Red[] {
  const details = obj(obj(doc)?.['details']);
  if (details === null) throw new Error('it carries no details object');
  const out: Red[] = [];
  if (Array.isArray(details['reds'])) {
    const repo = str(details['repo']);
    if (repo === '') throw new Error('its details.reds[] name no repo (details.repo)');
    for (const r of details['reds']) {
      const red = obj(r);
      const command = str(red?.['command']);
      if (command === '') throw new Error('a details.reds[] entry names no command');
      out.push({ check: `${repo}:${command}`, signature: str(red?.['unit']) || command });
    }
  } else if (Array.isArray(details['checks'])) {
    for (const c of details['checks']) {
      const check = obj(c);
      if (str(check?.['status']) !== 'fail') continue;
      const id = str(check?.['id']);
      if (id === '') throw new Error('a failing details.checks[] entry names no id');
      // a whole-command red is the command's own unit: named by the check here, by the command in a fast-checks result
      const command = id.slice(id.indexOf(':') + 1);
      const failing = (Array.isArray(check?.['units']) ? check['units'] : []).map(obj).filter(u => u !== null && str(u['status']) === 'fail');
      if (failing.length === 0) out.push({ check: id, signature: command });
      for (const u of failing) out.push({ check: id, signature: str(u!['unit']) === id ? command : str(u!['unit']) });
    }
  } else if (Array.isArray(details['runs'])) {
    for (const r of details['runs']) {
      const run = obj(r);
      if (Number(run?.['exit_code'] ?? 0) === 0) continue;
      const repo = str(run?.['repo']);
      const line = str(run?.['line']);
      if (line === '') throw new Error('a failing details.runs[] entry names no line');
      out.push({ check: `${repo}:${line}`, signature: line });
    }
  } else {
    throw new Error('it is none of a fast-checks result (details.reds), a verification result (details.checks) and a run (details.runs)');
  }
  return uniqueReds(out);
}

/** The reds sorted by check, then signature, each once. */
export function uniqueReds(reds: readonly Red[]): Red[] {
  const seen = new Map<string, Red>();
  for (const r of reds) seen.set(`${r.check}\u0000${r.signature}`, { check: r.check, signature: r.signature });
  return [...seen.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([, r]) => r);
}

/** What differs between the reds a release covers and the reds now: those it never saw and those gone since. */
export function redsDiff(accepted: readonly Red[], now: readonly Red[]): { added: Red[]; gone: Red[] } {
  const key = (r: Red) => `${r.check}\u0000${r.signature}`;
  const was = new Set(accepted.map(key));
  const is = new Set(now.map(key));
  return { added: now.filter(r => !was.has(key(r))), gone: accepted.filter(r => !is.has(key(r))) };
}

/** A red as a person reads it in a refusal. */
export function redText(r: Red): string {
  return r.signature === r.check.slice(r.check.indexOf(':') + 1) ? r.check : `${r.check} (${r.signature})`;
}

/** Every release of the work item, oldest first; none when the record does not exist yet. */
export async function readAcceptedReds(capsuleDir: string): Promise<AcceptedReds[]> {
  let raw: string;
  try {
    raw = await readFile(join(capsuleDir, AcceptedRedsFile), 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw e;
  }
  const out: AcceptedReds[] = [];
  for (const line of raw.split('\n')) {
    if (line.trim() === '') continue;
    const v = obj(JSON.parse(line));
    if (v === null) throw new Error(`${AcceptedRedsFile}: a line is not an object`);
    out.push({
      at: str(v['at']), step: str(v['step']), round: Number(v['round'] ?? 0), spawn_n: Number(v['spawn_n'] ?? 0),
      per_owner: str(v['per_owner']), reds: uniqueReds((Array.isArray(v['reds']) ? v['reds'] : []).map(r => ({ check: str(obj(r)?.['check']), signature: str(obj(r)?.['signature']) }))),
    });
  }
  return out;
}

/** Appends one release to the record. */
export async function appendAcceptedReds(capsuleDir: string, rec: AcceptedReds): Promise<void> {
  await appendFile(join(capsuleDir, AcceptedRedsFile), marshal(AcceptedReds, rec) + '\n', { mode: 0o644 });
}
