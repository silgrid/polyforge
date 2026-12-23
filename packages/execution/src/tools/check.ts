import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { LaneStep } from '@polyforge/contract';
import { oweKey } from '@polyforge/workflow';
import type { Run } from '../guard/index.ts';
import { plan, type PlanCommand } from './plan.ts';
import { auditEnabled, frozenLane, heads } from './snapshot.ts';
import { evidence, handoffs, type Evidence, type Heads } from './records.ts';

export function oweParts(key: string) {
  const at = key.indexOf(':');
  return { kind: key.slice(0, at), name: key.slice(at + 1) };
}
export const owesOf = (step: LaneStep) => (step.owes ?? []).map(oweKey);
export const isFresh = (current: Heads, at: Heads) => Object.entries(current).every(([name, state]) => state.head === at[name]?.head);
export const hasFile = (dir: string, name: string) => existsSync(join(dir, name));

/** A plan command and an evidence row are the same check when directory and command both match. */
export const checkKey = ({ cwd, argv }: Pick<Evidence, 'cwd' | 'argv'>) => JSON.stringify([cwd, argv]);

/** What the plan evidence `label` asks for right now; undefined when the label is not a plan tier. */
export async function planFor(run: Run, dir: string, step: string, label: string): Promise<{ commands: PlanCommand[]; deferred: unknown[] } | undefined> {
  const tier = /^plan-(fast|light|full)$/.exec(label)?.[1] as 'fast' | 'light' | 'full' | undefined;
  return tier && plan(frozenLane(run.lane).repos, dir, { tier }, auditEnabled(run, step));
}

export async function check(run: Run, dir: string, step: string) {
  const spec = frozenLane(run.lane).header.steps.find(s => s.id === step);
  if (!spec) throw new Error(`Unknown step: ${step}`);
  const current = await heads(run);
  const last = handoffs(dir).findLast(h => h.step === step);
  const rows = evidence(dir, { step });
  return Promise.all(owesOf(spec).map(async owe => {
    const { kind, name } = oweParts(owe);
    let status: 'missing' | 'ok' | 'stale' = 'missing';
    if (kind === 'evidence') {
      const selected = rows.filter(e => e.label === name);
      const valid = selected.filter(e => isFresh(current, e.heads));
      if (selected.length) status = valid.length ? 'ok' : 'stale';
      const planned = await planFor(run, dir, step, name);
      if (planned) {
        const { commands, deferred } = planned;
        const ran = new Set(valid.map(checkKey));
        if (!commands.length && deferred.length) status = 'ok';
        else if (valid.length && !commands.every(c => ran.has(checkKey(c)))) status = 'missing';
      }
    } else if (kind === 'file' ? hasFile(dir, name) : last?.header[name]) {
      status = last && !isFresh(current, last.heads) ? 'stale' : 'ok';
    }
    return { owe, status };
  }));
}
