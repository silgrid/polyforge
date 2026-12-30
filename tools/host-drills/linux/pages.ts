import { createRequire } from 'node:module';
import { join } from 'node:path';
import { REPO, sleep } from './lib.ts';
const { chromium } = createRequire(join(REPO, 'package.json'))('playwright-core') as any;

export async function browser() {
  const b = await chromium.launch({ args: ['--no-sandbox'] });
  return {
    close: () => b.close(),
    async open(origin: string, cookie: string, { phone = false }: { phone?: boolean } = {}) {
      const context = await b.newContext({ ignoreHTTPSErrors: true, ...(phone ? { viewport: { width: 412, height: 915 }, hasTouch: true, isMobile: true } : { viewport: { width: 1440, height: 900 } }) });
      const at = cookie.indexOf('=');
      await context.addCookies([{ name: cookie.slice(0, at), value: cookie.slice(at + 1), url: origin }]);
      const page = await context.newPage(), texts: string[] = [], streams: { url: string; at: number }[] = [], errors: string[] = [], stateReads: any[] = []; let loads = 0;
      page.on('load', () => { loads++; });
      page.on('pageerror', (e: Error) => errors.push(e.message));
      page.on('response', (r: any) => { if ((r.headers()['content-type'] ?? '').includes('event-stream')) streams.push({ url: new URL(r.url()).pathname, at: Date.now() }); });
      page.on('response', (r: any) => { if (r.request().method() === 'GET' && new URL(r.url()).pathname === '/api/client-state') stateReads.push(r); });
      await page.goto(origin + '/app/', { waitUntil: 'load' });
      const nav = page.getByRole('button', { name: /^会话导航/ }), card = page.locator('.native-host-update-card');
      return {
        page, texts, streams, errors, stateReads, card, nav, loads: () => loads, close: () => context.close(),
        async showCard(timeout = 25_000) { if (phone && await nav.getAttribute('aria-expanded') !== 'true') await nav.tap(); await card.waitFor({ state: 'visible', timeout }); return ((await card.innerText()) as string).replace(/\s+/g, ' '); },
        click: () => card.getByRole('button', { name: '更新', exact: true }).click(),
        async follow(done: () => boolean) { while (!done()) { const t = await page.locator('.native-host-update-card [role=status]').first().innerText({ timeout: 200 }).catch(() => ''); if (t && t !== texts.at(-1)) texts.push(t); await sleep(80); } },
        shot: (file: string) => page.screenshot({ path: file, animations: 'disabled' }).catch(() => {}),
      };
    },
  };
}
export type Tab = Awaited<ReturnType<Awaited<ReturnType<typeof browser>>['open']>>;
