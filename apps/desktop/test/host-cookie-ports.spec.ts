// carries: packages/identity/src/auth.ts, apps/station/src/station.ts, packages/identity/src/devices.ts
// A browser keeps cookies by host name, not by port (RFC 6265 §8.5).
import { once } from 'node:events';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import type { BrowserContext, Page } from '@playwright/test';
import type { Adapter } from '@polyforge/session/host';
import { readConfig } from '@polyforge/settings/host';
import { createStation } from '../../station/src/station.ts';

const fixturePort = Number(process.env.CLIENT_FIXTURE_PORT || 31866);
const adapter: Adapter = { available: async () => true, async start() { throw new Error('No agent in these tests.'); } };
type Host = Awaited<ReturnType<typeof host>>;

const envKeys = ['HOME', 'XDG_CONFIG_HOME', 'POLYFORGE_DATA_DIR', 'POLYFORGE_CONFIG_DIR'] as const;

function isolateHome(home: string): () => void {
  const saved = new Map<string, string | undefined>();
  for (const key of envKeys) {
    saved.set(key, process.env[key]);
    delete process.env[key];
  }
  process.env.HOME = home;
  return () => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
}

async function host(port: number, password: string, outsideHome: string) {
  const root = await mkdtemp(join(tmpdir(), 'pf-cookie-ports-'));
  const home = join(root, 'home');
  await mkdir(join(root, 'work'));
  await mkdir(home);
  let served: ReturnType<typeof createStation> | undefined;
  const restoreHome = isolateHome(home);
  try {
    expect(homedir()).toBe(home);
    expect(homedir()).not.toBe(outsideHome);
    const origin = `http://localhost:${port}`;
    const config = readConfig({
      PF_STATION_PASSWORD: password,
      PF_STATION_ORIGIN: origin,
      PF_STATION_STATE: join(root, 'state'),
      PF_STATION_WORKSPACE: join(root, 'work'),
      PF_STATION_PF: join(root, 'absent-pf'),
    });
    served = createStation({ config, adapters: { pi: adapter, claude: adapter } });
    served.server.listen(port, '127.0.0.1');
    await once(served.server, 'listening');
  } catch (error) {
    try {
      await served?.close();
    } finally {
      restoreHome();
      await rm(root, { recursive: true, force: true });
    }
    throw error;
  }
  const close = async () => {
    try {
      await served.close();
    } finally {
      restoreHome();
      await rm(root, { recursive: true, force: true });
    }
  };
  return { origin, port, password, close };
}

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
  const outsideHome = homedir();
  const hosts: Host[] = [];
  let context: BrowserContext | undefined;
  try {
    const office = await host(fixturePort + 17, 'office-key-0123456789', outsideHome);
    hosts.push(office);
    const lab = await host(fixturePort + 18, 'lab-key-0123456789', outsideHome);
    hosts.push(lab);
    context = await browser.newContext();
    const page = await context.newPage();
    await signIn(page, office);
    await signIn(page, lab);
    expect((await context.cookies()).map(cookie => cookie.name).sort())
      .toEqual(['pi_web_session', `pi_web_session_${lab.port}`, `pi_web_session_${office.port}`].sort());
    expect((await status(page, office)).authenticated, 'the office host is still signed in after signing in to the lab host').toBe(true);
    expect((await status(page, lab)).authenticated).toBe(true);
    await signIn(page, office);
    expect((await status(page, lab)).authenticated, 'and the other way round').toBe(true);
  } finally {
    try {
      await context?.close();
    } finally {
      let closeError: unknown;
      for (const each of hosts.splice(0).reverse()) {
        try {
          await each.close();
        } catch (error) {
          closeError ??= error;
        }
      }
      if (closeError !== undefined) throw closeError;
    }
  }
  expect(homedir()).toBe(outsideHome);
});
