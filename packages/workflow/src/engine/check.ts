import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { scriptOf, type LaneStep } from '@polyforge/contract';
import { lastRound, type LedgerEntry, type Run } from '../model/run.ts';
import { oweKey } from '../model/header.ts';
import { evidence, handoffs, type Evidence, type Heads } from './records.ts';
import { frozenLane } from './snapshot.ts';
import type { RunParts } from './step.ts';

export function oweParts(key: string) {
  const at = key.indexOf(':');
  return { kind: key.slice(0, at), name: key.slice(at + 1) };
}
export const owesOf = (step: LaneStep) => (step.owes ?? []).map(oweKey);
export const isFresh = (current: Heads, at: Heads) => Object.entries(current).every(([name, state]) => state.head === at[name]?.head);
export const hasFile = (dir: string, name: string) => existsSync(join(dir, name));

export const checkKey = ({ cwd, argv }: Pick<Evidence, 'cwd' | 'argv'>) => JSON.stringify([cwd, argv]);

export async function check({ heads, plan }: Pick<RunParts, 'heads' | 'plan'>, run: Run, ledger: readonly LedgerEntry[], dir: string, step: string) {
  const spec = frozenLane(run.lane).header.steps.find(s => s.id === step);
  if (!spec) throw new Error(`Unknown step: ${step}`);
  const current = await heads(run);
  const last = scriptOf(spec) && lastRound(run.wi, ledger, id => id === step);
  const counts = ({ round }: { round: number }) => last === undefined || round === last;
  const handed = handoffs(dir).findLast(h => h.step === step && counts(h));
  const rows = evidence(dir, { step }).filter(counts);
  return Promise.all(owesOf(spec).map(async owe => {
    const { kind, name } = oweParts(owe);
    let status: 'missing' | 'ok' | 'stale' = 'missing';
    if (kind === 'evidence') {
      const selected = rows.filter(e => e.label === name);
      const valid = selected.filter(e => isFresh(current, e.heads));
      if (selected.length) status = valid.length ? 'ok' : 'stale';
      const planned = await plan(run, dir, step, name);
      if (planned) {
        const { commands, deferred } = planned;
        const ran = new Set(valid.map(checkKey));
        if (!commands.length && deferred.length) status = 'ok';
        else if (valid.length && !commands.every(c => ran.has(checkKey(c)))) status = 'missing';
      }
    } else if (kind === 'file' ? hasFile(dir, name) : handed?.header[name]) {
      status = handed && !isFresh(current, handed.heads) ? 'stale' : 'ok';
    }
    return { owe, status };
  }));
}
