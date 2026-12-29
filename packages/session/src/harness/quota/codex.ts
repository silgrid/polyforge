import type { QuotaMeter } from '@polyforge/contract';
import { codexCall } from '../../codex-rpc.ts';
import type { QuotaSource } from './index.ts';

type Window = { usedPercent: number; windowDurationMins: number | null; resetsAt: number | null };
type Bucket = { limitId: string | null; limitName: string | null; primary: Window | null; secondary: Window | null };
type RateLimits = { rateLimits: Bucket; rateLimitsByLimitId: Record<string, Bucket> | null };

const readMs = 30_000;
const dayMinutes = 24 * 60;

function length(minutes: number | null): string {
  if (!minutes) return '额度';
  if (minutes === 7 * dayMinutes) return '每周';
  return minutes % dayMinutes ? `${Math.round(minutes / 60)} 小时` : `${minutes / dayMinutes} 天`;
}

export function codexMeters({ rateLimits, rateLimitsByLimitId }: RateLimits): QuotaMeter[] {
  const more = Object.values(rateLimitsByLimitId ?? {}).filter(({ limitId }) => limitId !== rateLimits.limitId);
  return [rateLimits, ...more].flatMap(({ limitId, limitName, ...bucket }) => (['primary', 'secondary'] as const).flatMap(which => {
    const window = bucket[which];
    if (!window) return [];
    const { usedPercent, windowDurationMins, resetsAt } = window;
    return { type: 'limit' as const, id: `${limitId ?? 'codex'}:${which}`, label: [length(windowDurationMins), limitName].filter(Boolean).join(' '),
      usedPercent, ...(resetsAt !== null && { resetsAt: new Date(resetsAt * 1000).toISOString() }) };
  }));
}

export const codexQuota = (select: () => string | undefined): QuotaSource => ({
  interval: 60,
  async read({ credential }, { signal }) {
    if (credential !== 'login') return undefined;
    const binary = select();
    if (!binary) throw new Error('The command is not installed.');
    return codexMeters(await codexCall(binary, rpc => rpc.call<RateLimits>('account/rateLimits/read', { excludeResetCreditDetails: true }),
      { signal, timeoutMs: readMs }));
  },
});
