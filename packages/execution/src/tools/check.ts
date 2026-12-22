import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { Run } from '../guard/index.ts';
import { plan } from './plan.ts';
import { auditEnabled, frozenLane, heads } from './snapshot.ts';
import { evidence, handoffs, type Heads } from './records.ts';

export async function check(run: Run, dir: string, step: string) {
  const { header, repos } = frozenLane(run.lane);
  const spec = header.steps.find(s => s.id === step);
  if (!spec) throw new Error(`Unknown step: ${step}`);
  const current = await heads(run);
  const fresh = (value: Heads) => Object.entries(current).every(([name, state]) => state.head === value[name]?.head);
  const last = handoffs(dir).findLast(h => h.step === step);
  const rows = evidence(dir, { step });
  return Promise.all((spec.owes ?? []).map(async item => {
    const owe = typeof item === 'string' ? item : Object.entries(item)[0].join(':');
    const kind = owe.split(':')[0], key = owe.slice(kind.length + 1).trim();
    let status: 'missing' | 'ok' | 'stale' = 'missing';
    if (kind === 'evidence') {
      const selected = rows.filter(e => e.label === key);
      const valid = selected.filter(e => fresh(e.heads));
      if (selected.length) status = valid.length ? 'ok' : 'stale';
      const tier = /^plan-(fast|light|full)$/.exec(key)?.[1] as 'fast' | 'light' | 'full' | undefined;
      if (tier) {
        const { commands, deferred } = await plan(repos, dir, { tier }, auditEnabled(run, step));
        if (!commands.length && deferred.length) status = 'ok';
        else if (valid.length && !commands.every(c => valid.some(e => e.cwd === c.cwd && JSON.stringify(e.argv) === JSON.stringify(c.argv)))) status = 'missing';
      }
    } else if (kind === 'file' ? existsSync(join(dir, key)) : kind === 'handoff' && last?.header[key]) {
      status = last && !fresh(last.heads) ? 'stale' : 'ok';
    }
    return { owe, status };
  }));
}
