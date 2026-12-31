import { expect } from '@playwright/test';
import type { Page, Request } from '@playwright/test';

export type PageRequest = { method: string; path: string };

export async function installFakeClock(page: Page, { abortTimeout = false } = {}) {
  // Playwright's fake clock drops performance.getEntriesByType, which reload-place.ts reads.
  await page.addInitScript(() => {
    const getEntriesByType = performance.getEntriesByType.bind(performance);
    Object.defineProperty(window, '__pfGetEntriesByType', { value: getEntriesByType, configurable: true });
  });
  await page.clock.install();
  await page.addInitScript(() => {
    const saved = (window as Window & { __pfGetEntriesByType?: typeof performance.getEntriesByType }).__pfGetEntriesByType;
    if (saved) Object.defineProperty(performance, 'getEntriesByType', { value: saved, configurable: true });
    const proto = ReadableStreamDefaultReader.prototype;
    const read = proto.read;
    const decoder = new TextDecoder();
    const host = window as Window & { __pfHeartbeats?: number };
    host.__pfHeartbeats = 0;
    proto.read = function () {
      return read.call(this).then(result => {
        if (!result.done && result.value instanceof Uint8Array && decoder.decode(result.value).includes('"type":"heartbeat"')) {
          host.__pfHeartbeats = (host.__pfHeartbeats ?? 0) + 1;
        }
        return result;
      });
    };
  });
  if (!abortTimeout) return;
  // Playwright's fake clock does not drive AbortSignal.timeout.
  await page.addInitScript(() => {
    AbortSignal.timeout = ms => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(new DOMException('timed out', 'TimeoutError')), ms);
      return controller.signal;
    };
  });
}

export async function flushPage(page: Page) {
  await page.evaluate(() => new Promise<void>(resolve => {
    const channel = new MessageChannel();
    channel.port1.onmessage = () => resolve();
    channel.port2.postMessage(0);
  }));
}

export async function sendHeartbeat(page: Page, url = '/__fixture/heartbeat') {
  const heartbeats = () => page.evaluate(() => (window as Window & { __pfHeartbeats?: number }).__pfHeartbeats);
  const before = await heartbeats();
  const response = await page.request.post(url);
  expect(response.ok(), url).toBe(true);
  const { count } = await response.json() as { count?: number };
  if (before !== undefined && count) {
    await expect.poll(heartbeats).toBeGreaterThan(before);
    await flushPage(page);
  }
}

export async function advanceClock(page: Page, ms: number, { heartbeat = '/__fixture/heartbeat' as string | null, stepMs = 2_500 } = {}) {
  for (let left = ms; left > 0; left -= stepMs) {
    if (heartbeat) await sendHeartbeat(page, heartbeat);
    await page.clock.runFor(Math.min(stepMs, left));
    await flushPage(page);
  }
}

export async function stepUntil(
  page: Page,
  done: () => Promise<boolean> | boolean,
  { stepMs = 500, maxSteps = 20, ignoreNavigation = false } = {},
) {
  for (let step = 0; step < maxSteps; step++) {
    try {
      if (await done()) return;
      await page.clock.runFor(stepMs);
      if (await done()) return;
      await flushPage(page);
    } catch (error) {
      if (!ignoreNavigation) throw error;
      return;
    }
  }
}

export async function stepListPoll(page: Page, { heartbeat = '/__fixture/heartbeat' as string | null } = {}) {
  const response = page.waitForResponse(res => new URL(res.url()).pathname === '/api/sessions' && res.ok());
  for (const ms of [2_500, 2_500]) {
    if (heartbeat) await sendHeartbeat(page, heartbeat);
    await page.clock.runFor(ms);
  }
  await (await response).finished();
  await flushPage(page);
}

export function recorder(page: Page) {
  const seen: PageRequest[] = [];
  const listener = (request: Request) => {
    const path = new URL(request.url()).pathname;
    if (path.startsWith('/api/')) seen.push({ method: request.method(), path });
  };
  page.on('request', listener);
  return { seen, stop: () => page.off('request', listener) };
}

export async function hide(page: Page, hidden: boolean) {
  await page.evaluate(value => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => value ? 'hidden' : 'visible' });
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => value });
    document.dispatchEvent(new Event('visibilitychange'));
  }, hidden);
}

export async function outage(page: Page, matches: (url: URL) => boolean) {
  let down = true;
  await page.route(matches, route => down ? route.abort('internetdisconnected') : route.fallback());
  return {
    async during(open: () => Promise<void>) {
      const failed = page.waitForEvent('requestfailed', { predicate: request => matches(new URL(request.url())) });
      await open();
      await failed;
      await page.waitForTimeout(500);
    },
    restore() { down = false; },
  };
}
