// Antigravity's quota: `agy usage --json`, which starts no conversation and spends none of it. Its JSON is undocumented,
// so an answer of another shape is a failed query.
import { object } from '@polyforge/contract';
import type { QuotaMeter } from '@polyforge/contract';
import { agyAccountArgs } from '../../agy-account.ts';
import { agyCommandEnv } from '../../runtime/proc/env.ts';
import { quotaAnswer, windowReading } from './command.ts';
import type { QuotaSource } from './index.ts';

const labels: Readonly<Record<string, string>> = { '5h': '5 小时', weekly: '每周' };

const list = (value: unknown): Record<string, unknown>[] => {
  if (!Array.isArray(value) || value.some(item => !object(item))) throw new Error('The usage answer has no such list.');
  return value;
};

/** Each group of models has its own windows; the answer gives what is left of one, not what is used. */
export function antigravityMeters(stdout: string): QuotaMeter[] {
  const data = object(object(object(JSON.parse(stdout))?.command)?.data);
  return list(data?.groups).flatMap(({ name: group, buckets }) => list(buckets).map(bucket => {
    const { id, window, remaining_fraction: left, reset_time: resetsAt } = bucket;
    if (typeof group !== 'string' || typeof id !== 'string' || typeof window !== 'string') throw new Error('A usage window has no name.');
    return { type: 'limit' as const, id, label: `${group} ${Object.hasOwn(labels, window) ? labels[window]! : window}`,
      ...windowReading(typeof left === 'number' ? (1 - left) * 100 : undefined, resetsAt) };
  }));
}

/** `select`: the Antigravity command to run; none when it answers undefined. */
export const antigravityQuota = (select: () => string | undefined): QuotaSource => ({
  interval: 60,
  read: async ({ id }, { signal }) =>
    antigravityMeters(await quotaAnswer(select(), [...agyAccountArgs(id), 'usage', '--json'], { env: agyCommandEnv(), signal })),
});
