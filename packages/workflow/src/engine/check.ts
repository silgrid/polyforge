import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { actionOf, scriptOf, type LaneActionMeta, type LaneStep } from '@polyforge/contract';
import { lastRound, type LedgerEntry, type Run } from '../model/run.ts';
import { oweKey } from '../model/header.ts';
import { evidence, handoffs, type Evidence, type Stamp, type VersionMark } from './records.ts';
import { laneHeader } from './snapshot.ts';
import type { RunParts } from './step.ts';

export type CheckStatus = 'missing' | 'ok' | 'stale';
export type CheckOutcome = { status: CheckStatus; why?: string };
export type CheckRow = {
  run: Run; dir: string; step: string; owe: string; kind: string; name: string;
  current: VersionMark; selected: Evidence[]; valid: Evidence[];
};

export function oweParts(key: string) {
  const at = key.indexOf(':');
  return { kind: key.slice(0, at), name: key.slice(at + 1) };
}
export const owesOf = (step: LaneStep) => (step.owes ?? []).map(oweKey);
export const isFresh = (current: string | undefined, at: string | undefined) => current === undefined || current === at;
export const hasFile = (dir: string, name: string) => existsSync(join(dir, name));

export const checkKey = ({ cwd, argv }: Pick<Evidence, 'cwd' | 'argv'>) => JSON.stringify([cwd, argv]);

export async function check(
  { stamp: markOf, rowVersion, checkOwe, actions }: Pick<RunParts, 'stamp' | 'rowVersion' | 'checkOwe'> & {
    actions?: Readonly<Record<string, LaneActionMeta>>;
  },
  run: Run, ledger: readonly LedgerEntry[], dir: string, step: string,
) {
  const spec = laneHeader(run.lane).steps.find(s => s.id === step);
  if (!spec) throw new Error(`Unknown step: ${step}`);
  const current = await markOf?.(run) ?? {};
  const versionOf = (row: Stamp) => rowVersion?.(row) ?? row.version;
  const actionName = actionOf(spec);
  const scoped = Boolean(scriptOf(spec) || (actionName && actions?.[actionName] && !actions[actionName]!.alone));
  const last = scoped ? lastRound(run.wi, ledger, id => id === step, actions) : undefined;
  const counts = ({ round }: { round: number }) => last === undefined || round === last;
  const handed = handoffs(dir).findLast(h => h.step === step && counts(h));
  const rows = evidence(dir, { step }).filter(counts);
  return Promise.all(owesOf(spec).map(async owe => {
    const { kind, name } = oweParts(owe);
    let status: CheckStatus = 'missing';
    if (kind === 'evidence') {
      const selected = rows.filter(e => e.label === name);
      const valid = selected.filter(e => isFresh(current.version, versionOf(e)));
      const custom = await checkOwe?.({ run, dir, step, owe, kind, name, current, selected, valid });
      if (custom) return { owe, ...custom };
      if (selected.length) status = valid.length ? 'ok' : 'stale';
    } else if (kind === 'file' ? hasFile(dir, name) : handed?.header[name]) {
      status = handed && !isFresh(current.version, versionOf(handed)) ? 'stale' : 'ok';
    }
    return { owe, status };
  }));
}
