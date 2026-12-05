// carries: apps/workstation/service/auth.ts apps/workstation/service/station.ts apps/workstation/service/devices.ts
//
// Two hosts at one address on two ports (one server, two Docker hosts: apps/workstation/README.md 同一台服务器上的多台主机),
// opened in one real browser (Playwright's Chromium). A browser keeps cookies by host name, not by port (RFC 6265 §8.5),
// so each login used to overwrite the other host's pi_web_session: signing in to one signed the other out, and a phone
// browser's 30-day pairing (a cookie and nothing else) was lost. Not in the unit suite (it needs Chromium); run it from
// apps/workstation/service as root, inside a network namespace with only loopback:
//
//   unshare -n sh -c 'ip link set lo up && exec node --conditions=source --disable-warning=ExperimentalWarning \
//     --test --test-timeout=120000 test/session-cookie-ports.browser.ts'
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { chromium } from '@playwright/test';
import type { Page } from '@playwright/test';
import type { Adapter } from '../adapters/types.ts';
import { readConfig } from '../config.ts';
import { createStation } from '../station.ts';

const adapter: Adapter = { available: async () => true, async start() { throw new Error('No agent in these tests.'); } };
const day = 24 * 3600_000;

async function freePort(): Promise<number> {
  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address() as AddressInfo;
  await new Promise(resolve => probe.close(resolve));
  return port;
}

/** A host at http://localhost:<port> with its own key and state, as the Linux installer runs one per project. */
async function host(t: TestContext, password: string) {
  const root = await mkdtemp(join(tmpdir(), 'pf-cookie-ports-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'work'));
  const port = await freePort();
  const origin = `http://localhost:${port}`;
  const config = readConfig({ PF_STATION_PASSWORD: password, PF_STATION_ORIGIN: origin, PF_STATION_STATE: join(root, 'state'),
    PF_STATION_WORKSPACE: join(root, 'work'), PF_STATION_PF: join(root, 'absent-pf') });
  config.bootstrap = join(root, 'absent-bundle.mjs');
  const served = createStation(config, { pi: adapter, claude: adapter });
  served.server.listen(port, '127.0.0.1');
  await once(served.server, 'listening');
  t.after(() => served.close());
  /** A request the way a phone app or a dev.30 page's login left it: no Fetch Metadata. */
  const native = (method: string, path: string, body?: unknown, cookie?: string) =>
    new Promise<{ status: number; setCookie: string[]; body: Record<string, any> }>((resolve, reject) => {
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
  return { origin, port, password, native };
}
type Host = Awaited<ReturnType<typeof host>>;

/** The page's own view of its login (GET /api/web-auth, which a page makes each time it opens). */
async function status(page: Page, at: Host): Promise<Record<string, unknown>> {
  await page.goto(`${at.origin}/api/web-auth`);
  return JSON.parse(await page.locator('body').innerText());
}

/** The host key typed into the page's login form: a same-origin POST /api/web-auth. */
async function signIn(page: Page, at: Host): Promise<void> {
  await page.goto(`${at.origin}/api/web-auth`);
  const code = await page.evaluate(async password => (await fetch('/api/web-auth', { method: 'POST',
    headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password }) })).status, at.password);
  assert.equal(code, 200);
}

test('two hosts at one address on two ports: signing in to one in a browser keeps the other signed in', { timeout: 120_000 }, async t => {
  const office = await host(t, 'office-key-0123456789');
  const lab = await host(t, 'lab-key-0123456789');
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const context = await browser.newContext();
  const page = await context.newPage();
  await signIn(page, office);
  await signIn(page, lab);
  // Each host's login under its port's name too; the plain name holds the last one (the native clients' cookie).
  assert.deepEqual((await context.cookies()).map(cookie => cookie.name).sort(),
    ['pi_web_session', `pi_web_session_${lab.port}`, `pi_web_session_${office.port}`].sort());
  assert.equal((await status(page, office)).authenticated, true, 'the office host is still signed in after signing in to the lab host');
  assert.equal((await status(page, lab)).authenticated, true);
  await signIn(page, office);
  assert.equal((await status(page, lab)).authenticated, true, 'and the other way round');
});

test('a phone browser paired before dev.31 (the old cookie only) stays paired, and another host at the address no longer ends it', { timeout: 120_000 }, async t => {
  const office = await host(t, 'office-key-0123456789');
  const lab = await host(t, 'lab-key-0123456789');
  // The 30-day web device cookie as a dev.30 host set it: pi_web_session, nothing else.
  const login = await office.native('POST', '/api/web-auth', { password: office.password });
  const hostCookie = login.setCookie[0].split(';', 1)[0];
  const pairing = await office.native('POST', '/api/devices/pairing', {}, hostCookie);
  const ticket = /#v1\.([A-Za-z0-9_-]{43})$/.exec(String(pairing.body.url))![1];
  const claimed = await office.native('POST', '/api/devices/claim', { ticket, name: 'iPhone · Safari', platform: 'web' });
  assert.equal(claimed.status, 200);
  assert.equal(claimed.setCookie.length, 1);
  const [name, value] = claimed.setCookie[0].split(';', 1)[0].split('=');
  assert.equal(name, 'pi_web_session');
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const context = await browser.newContext();
  await context.addCookies([{ name, value, domain: 'localhost', path: '/', httpOnly: true, sameSite: 'Strict',
    expires: Math.floor((Date.now() + 30 * day) / 1000) }]);
  const page = await context.newPage();
  const before = await status(page, office);
  assert.equal(before.authenticated, true, 'the old cookie is still accepted');
  assert.deepEqual(before.device, { id: claimed.body.deviceId, name: 'iPhone · Safari' });
  await signIn(page, lab);
  const after = await status(page, office);
  assert.equal(after.authenticated, true, 'the pairing survives a login to the other host at the same address');
  assert.deepEqual(after.device, before.device);
});
