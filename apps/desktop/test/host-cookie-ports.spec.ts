// carries: packages/identity/src/auth.ts, apps/station/src/station.ts, packages/identity/src/devices.ts
// A browser keeps cookies by host name, not by port (RFC 6265 §8.5): with one plain pi_web_session, two hosts at one
// address would sign each other out, and a phone browser's 30-day pairing, which is only a cookie, would go with it.
// The host therefore names a browser's login pi_web_session_<port> (packages/identity/src/auth.ts);
// apps/station/test/faces/accounts-session-cookie-ports.test.ts pins the cookies themselves.
import { once } from 'node:events';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import type { Adapter } from '@polyforge/session/service';
import { readConfig } from '@polyforge/settings/service';
import { createStation } from '../../station/src/station.ts';

const fixturePort = Number(process.env.CLIENT_FIXTURE_PORT || 31866);
const adapter: Adapter = { available: async () => true, async start() { throw new Error('No agent in these tests.'); } };
type Host = Awaited<ReturnType<typeof host>>;
const hosts: Host[] = [];

/** As the Linux installer runs one per Compose project: its own key and state. */
async function host(port: number, password: string) {
  const root = await mkdtemp(join(tmpdir(), 'pf-cookie-ports-'));
  await mkdir(join(root, 'work'));
  const origin = `http://localhost:${port}`;
  const config = readConfig({ PF_STATION_PASSWORD: password, PF_STATION_ORIGIN: origin, PF_STATION_STATE: join(root, 'state'),
    PF_STATION_WORKSPACE: join(root, 'work'), PF_STATION_PF: join(root, 'absent-pf') });
  const served = createStation({ config, adapters: { pi: adapter, claude: adapter } });
  served.server.listen(port, '127.0.0.1');
  await once(served.server, 'listening');
  const close = async () => { await served.close(); await rm(root, { recursive: true, force: true }); };
  return { origin, port, password, close };
}

test.beforeAll(async () => {
  hosts.push(await host(fixturePort + 17, 'office-key-0123456789'), await host(fixturePort + 18, 'lab-key-0123456789'));
});
// The next file of this worker slot starts a server of its own, so these must be gone.
test.afterAll(async () => { for (const each of hosts.splice(0)) await each.close(); });

/** GET /api/web-auth, which a page makes each time it opens. */
async function status(page: Page, at: Host): Promise<Record<string, unknown>> {
  await page.goto(`${at.origin}/api/web-auth`);
  return JSON.parse(await page.locator('body').innerText());
}

async function signIn(page: Page, at: Host): Promise<void> {
  await page.goto(`${at.origin}/api/web-auth`);
  expect(await page.evaluate(async password => (await fetch('/api/web-auth', { method: 'POST',
    headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password }) })).status, at.password)).toBe(200);
}

test('two hosts at one address on two ports: signing in to one keeps the other signed in', async ({ browser }) => {
  const [office, lab] = hosts;
  const context = await browser.newContext();
  const page = await context.newPage();
  await signIn(page, office);
  await signIn(page, lab);
  // The plain name holds the last login: it is the native clients' cookie.
  expect((await context.cookies()).map(cookie => cookie.name).sort())
    .toEqual(['pi_web_session', `pi_web_session_${lab.port}`, `pi_web_session_${office.port}`].sort());
  expect((await status(page, office)).authenticated, 'the office host is still signed in after signing in to the lab host').toBe(true);
  expect((await status(page, lab)).authenticated).toBe(true);
  await signIn(page, office);
  expect((await status(page, lab)).authenticated, 'and the other way round').toBe(true);
  await context.close();
});
