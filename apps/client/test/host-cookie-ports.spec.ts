// carries: apps/workstation/service/auth.ts, apps/workstation/service/station.ts, apps/workstation/service/devices.ts
// Two hosts at one address on two ports (one server, two Docker hosts: apps/workstation/README.md 同一台服务器上的多台主机),
// two real host services opened in one browser. A browser keeps cookies by host name, not by port (RFC 6265 §8.5), so
// each login used to overwrite the other host's pi_web_session: signing in to one signed the other out, and a phone
// browser's 30-day pairing (a cookie and nothing else) was lost. The host now also sets a browser's login as
// pi_web_session_<port> (apps/workstation/service/auth.ts); the station's own unit tests pin the cookies themselves
// (apps/workstation/service/test/session-cookie-ports.test.ts).
import { once } from 'node:events';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import type { Adapter } from '../../workstation/service/adapters/types.ts';
import { readConfig } from '../../workstation/service/config.ts';
import { createStation } from '../../workstation/service/station.ts';

const fixturePort = Number(process.env.CLIENT_FIXTURE_PORT || 31866);
const adapter: Adapter = { available: async () => true, async start() { throw new Error('No agent in these tests.'); } };
const day = 24 * 3600_000;
type Host = Awaited<ReturnType<typeof host>>;
const hosts: Host[] = [];

/** A host at http://localhost:<port> with its own key and state, as the Linux installer runs one per Compose project. */
async function host(port: number, password: string) {
  const root = await mkdtemp(join(tmpdir(), 'pf-cookie-ports-'));
  await mkdir(join(root, 'work'));
  const origin = `http://localhost:${port}`;
  const config = readConfig({ PF_STATION_PASSWORD: password, PF_STATION_ORIGIN: origin, PF_STATION_STATE: join(root, 'state'),
    PF_STATION_WORKSPACE: join(root, 'work'), PF_STATION_PF: join(root, 'absent-pf') });
  config.bootstrap = join(root, 'absent-bundle.mjs');
  const served = createStation(config, { pi: adapter, claude: adapter });
  served.server.listen(port, '127.0.0.1');
  await once(served.server, 'listening');
  /** A request the way a phone app or a dev.30 page's login left it: no Fetch Metadata. */
  const native = (method: string, path: string, body?: unknown, cookie?: string) =>
    new Promise<{ status: number; setCookie: string[]; body: Record<string, unknown> }>((resolve, reject) => {
      const data = body === undefined ? undefined : JSON.stringify(body);
      const req = request({ host: '127.0.0.1', port, method, path, headers: { host: `localhost:${port}`,
        ...(data !== undefined && { 'content-type': 'application/json' }), ...(cookie && { cookie }) } }, res => {
        const chunks: Buffer[] = [];
        res.on('data', chunk => chunks.push(chunk));
        res.on('end', () => resolve({ status: res.statusCode!, setCookie: res.headers['set-cookie'] ?? [],
          body: JSON.parse(Buffer.concat(chunks).toString() || '{}') }));
      });
      req.on('error', reject);
      req.end(data);
    });
  const close = async () => { await served.close(); await rm(root, { recursive: true, force: true }); };
  return { origin, port, password, native, close };
}

test.describe.configure({ mode: 'serial' });

test.beforeAll(async () => {
  hosts.push(await host(fixturePort + 17, 'office-key-0123456789'), await host(fixturePort + 18, 'lab-key-0123456789'));
});
// Gone before the next file of this worker slot starts a server of its own.
test.afterAll(async () => { for (const each of hosts.splice(0)) await each.close(); });

/** The page's own view of its login (GET /api/web-auth, which a page makes each time it opens). */
async function status(page: Page, at: Host): Promise<Record<string, unknown>> {
  await page.goto(`${at.origin}/api/web-auth`);
  return JSON.parse(await page.locator('body').innerText());
}

/** The host key typed into the page's login form: a same-origin POST /api/web-auth. */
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
  // Each host's login under its port's name too; the plain name holds the last one (the native clients' cookie).
  expect((await context.cookies()).map(cookie => cookie.name).sort())
    .toEqual(['pi_web_session', `pi_web_session_${lab.port}`, `pi_web_session_${office.port}`].sort());
  expect((await status(page, office)).authenticated, 'the office host is still signed in after signing in to the lab host').toBe(true);
  expect((await status(page, lab)).authenticated).toBe(true);
  await signIn(page, office);
  expect((await status(page, lab)).authenticated, 'and the other way round').toBe(true);
  await context.close();
});

test('a phone browser paired before dev.31 (the old cookie only) stays paired, and the other host at the address no longer ends it', async ({ browser }) => {
  const [office, lab] = hosts;
  // The 30-day web device cookie as a dev.30 host set it: pi_web_session, nothing else.
  const login = await office.native('POST', '/api/web-auth', { password: office.password });
  const pairing = await office.native('POST', '/api/devices/pairing', {}, login.setCookie[0].split(';', 1)[0]);
  const ticket = /#v1\.([A-Za-z0-9_-]{43})$/.exec(String(pairing.body.url))![1];
  const claimed = await office.native('POST', '/api/devices/claim', { ticket, name: 'iPhone · Safari', platform: 'web' });
  expect(claimed.status).toBe(200);
  expect(claimed.setCookie).toHaveLength(1);
  const [name, value] = claimed.setCookie[0].split(';', 1)[0].split('=');
  expect(name).toBe('pi_web_session');
  const context = await browser.newContext();
  await context.addCookies([{ name, value, domain: 'localhost', path: '/', httpOnly: true, sameSite: 'Strict',
    expires: Math.floor((Date.now() + 30 * day) / 1000) }]);
  const page = await context.newPage();
  const before = await status(page, office);
  expect(before.authenticated, 'the old cookie is still accepted').toBe(true);
  expect(before.device).toEqual({ id: claimed.body.deviceId, name: 'iPhone · Safari' });
  await signIn(page, lab);
  const after = await status(page, office);
  expect(after.authenticated, 'the pairing survives a login to the other host at the same address').toBe(true);
  expect(after.device).toEqual(before.device);
  await context.close();
});
