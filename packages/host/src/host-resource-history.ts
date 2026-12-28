// The 主机资源 curves: the host samples while it runs, so a panel opened now draws its whole window. In memory only: a
// restarted service starts again from nothing (`since`).
import { hostFineSamples, hostMinuteMs, hostMinuteSamples, hostResourceWindowMs, hostSampleMs } from '@polyforge/contract';
import type { HostResourceHistory, HostResourcePoint, HostResourceWindow } from '@polyforge/contract';
import { readHostCounters } from './host-resources.ts';
import type { HostCounters, ResourceRoots } from './host-resources.ts';

/** A stalled or suspended host: a break in the curves, not one averaged point. */
const gapMs = 2.5 * hostSampleMs;
type Rate = Exclude<keyof HostResourcePoint, 'at' | 'seconds'>;
const rates: Rate[] = ['cpuCores', 'rxPerSec', 'txPerSec', 'readPerSec', 'writePerSec'];
const counterOf: Record<Rate, Exclude<keyof HostCounters, 'at'>> = {
  cpuCores: 'usageUsec', rxPerSec: 'rxBytes', txPerSec: 'txBytes', readPerSec: 'readBytes', writePerSec: 'writeBytes',
};
// Keeps a 24-hour answer at a few hundred KB.
const rounded = (rate: Rate, value: number) => rate === 'cpuCores' ? Math.round(value * 1000) / 1000 : Math.round(value);

export type ResourceHistory = ReturnType<typeof createResourceHistory>;

export function createResourceHistory(since: number) {
  const fine: HostResourcePoint[] = [];
  const minutes: HostResourcePoint[] = [];
  let last: HostCounters | undefined;
  let minute: { end: number; points: HostResourcePoint[] } | undefined;

  function push(ring: HostResourcePoint[], point: HostResourcePoint, max: number) {
    ring.push(point);
    if (ring.length > max) ring.splice(0, ring.length - max);
  }

  function closeMinute() {
    if (!minute) return;
    const point = { at: minute.end, seconds: hostMinuteMs / 1000 } as HostResourcePoint;
    for (const rate of rates) {
      const known = minute.points.map(item => item[rate]).filter((value): value is number => value !== null);
      point[rate] = known.length ? rounded(rate, known.reduce((sum, value) => sum + value, 0) / known.length) : null;
    }
    push(minutes, point, hostMinuteSamples);
    minute = undefined;
  }

  return {
    /** No point for the first sample, after a gap, or when the clock went back. */
    add(counters: HostCounters): void {
      const before = last;
      last = counters;
      const elapsed = before ? counters.at - before.at : 0;
      if (!before || elapsed <= 0 || elapsed > gapMs) return;
      const seconds = elapsed / 1000;
      const point = { at: counters.at, seconds } as HostResourcePoint;
      for (const rate of rates) {
        const [now, then] = [counters[counterOf[rate]], before[counterOf[rate]]];
        const perSecond = now === null || then === null || now < then ? null : (now - then) / seconds;
        point[rate] = perSecond === null ? null : rounded(rate, rate === 'cpuCores' ? perSecond / 1e6 : perSecond);
      }
      push(fine, point, hostFineSamples);
      const end = Math.ceil(point.at / hostMinuteMs) * hostMinuteMs;
      if (minute && minute.end !== end) closeMinute();
      minute ??= { end, points: [] };
      minute.points.push(point);
    },
    /** The minutes before the oldest 5 s point, then the 5 s points. */
    window(window: HostResourceWindow, now: number): HostResourceHistory {
      const from = now - hostResourceWindowMs[window];
      const fineFrom = fine.length ? fine[0].at - fine[0].seconds * 1000 : Infinity;
      const older = minutes.filter(point => point.at > from && point.at <= fineFrom);
      return { span: window, since, points: [...older, ...fine.filter(point => point.at > from)] };
    },
    size: () => ({ fine: fine.length, minutes: minutes.length }),
  };
}

/** A read still running skips that tick. */
export function startResourceSampler(roots?: ResourceRoots, { intervalMs = hostSampleMs, now = Date.now }: { intervalMs?: number; now?: () => number } = {}) {
  const history = createResourceHistory(now());
  let reading = false;
  let stopped = false;
  const tick = async () => {
    if (reading || stopped) return;
    reading = true;
    try {
      const counters = await readHostCounters(roots, now());
      if (!stopped) history.add(counters);
    } finally { reading = false; }
  };
  void tick();
  const timer = setInterval(() => void tick(), intervalMs);
  timer.unref();
  return {
    history,
    stop(): void {
      stopped = true;
      clearInterval(timer);
    },
  };
}
