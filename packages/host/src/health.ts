import type { HealthCheck } from '@polyforge/contract';
import type { DoctorRun, RowFn } from './verbs/doctor/ladder.ts';
import type { Row } from './verbs/doctor/report.ts';

type Registered = HealthCheck & { run: RowFn };

function register(checks: readonly HealthCheck[], probes: Record<string, RowFn>): Registered[] {
  const remaining = new Map(Object.entries(probes));
  const rows = checks.map(check => {
    const run = remaining.get(check.name);
    if (!run) throw new Error(`Missing health probe: ${check.name}`);
    remaining.delete(check.name);
    return { ...check, run };
  });
  if (remaining.size) throw new Error(`Unknown health probes: ${[...remaining.keys()].join(', ')}`);
  return rows;
}

function run(check: Registered, r: DoctorRun): Row | Promise<Row> {
  if (check.need === 2 && !r.reachOK) return ['skip', 'not run: ' + r.reachMsg];
  if (check.need >= 1 && r.cfg.mapping.isEmpty()) return ['skip', 'not run: the mapping is absent'];
  return check.run(r);
}

export const health = { register, run };
