// What the browser specs share: signing in, an HTTPS fixture host that answers some routes itself, and the check that a
// settings page fits its width.
import { once } from 'node:events';
import type { IncomingMessage, OutgoingHttpHeaders, ServerResponse } from 'node:http';
import type { Server } from 'node:https';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { HttpError } from '../../station/src/http.ts';
import { selfSigned } from './self-signed.ts';
import { settingsDialog } from './settings-nav.ts';
// @ts-expect-error The existing workstation fixture is JavaScript.
import { createFixture, fixtureAssets } from './fixture.mjs';

/**
 * Signs this browser in with one request, without the sign-in form, and opens the page. `origin`: another host than the
 * slot's fixture server. `ready: false` for a page that opens on a restored session instead of 「选择会话」.
 */
export async function signIn(page: Page, { origin = '', password = 'fixture-secret', ready = true } = {}) {
  expect((await page.request.post(`${origin}/api/web-auth`, { data: { password } })).ok()).toBe(true);
  await page.goto(`${origin}/`);
  if (ready) await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible({ timeout: 30_000 });
}

export function json(response: ServerResponse, body: unknown, status = 200, headers: OutgoingHttpHeaders = {}) {
  response.writeHead(status, { 'content-type': 'application/json', ...headers });
  response.end(JSON.stringify(body));
}

export type FixtureRequest = {
  url: URL;
  origin: string;
  /** The browser is signed in. */
  authenticated: boolean;
  /** Throws the 401 of a browser that is not. */
  verify: () => void;
};

/**
 * The fixture host over HTTPS for a spec file's tests, on a port the system picks; its `origin` is set before they run.
 * `serve` answers the spec's own routes and returns false for a request that is not one of them, which the fixture then
 * answers. What it throws is answered as the host does: an HttpError with its status and extra fields, else a 500.
 */
export function tlsFixture(serve: (request: IncomingMessage, response: ServerResponse, at: FixtureRequest) => unknown) {
  const fixture = { origin: '' };
  let server: Server | undefined;
  test.beforeAll(async () => {
    const https: Server = server = createFixture({ assets: fixtureAssets(), tls: selfSigned() });
    const fallback = https.listeners('request')[0] as (request: IncomingMessage, response: ServerResponse) => void;
    https.removeListener('request', fallback);
    https.on('request', async (request, response) => {
      const { origin } = fixture;
      const authenticated = /(?:^|; )pi_web_session=fixture\.token(?:;|$)/.test(request.headers.cookie ?? '');
      const verify = () => { if (!authenticated) throw new HttpError(401, 'Fixture login required.'); };
      try {
        if (await serve(request, response, { url: new URL(request.url ?? '/', origin), origin, authenticated, verify }) === false) {
          fallback.call(https, request, response);
        }
      } catch (error) {
        json(response, { error: error instanceof Error ? error.message : 'Fixture failed.', ...(error instanceof HttpError ? error.extra : {}) },
          error instanceof HttpError ? error.status : 500);
      }
    });
    https.listen(0, '127.0.0.1');
    await once(https, 'listening');
    fixture.origin = `https://127.0.0.1:${(https.address() as { port: number }).port}`;
  });
  test.afterAll(async () => {
    if (!server) return;
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
  });
  return fixture;
}

/**
 * Nothing on the open settings page sticks out sideways or scrolls sideways, the page or anything in it: at the window's
 * size, or at `at`, the window then put back.
 */
export async function expectFits(page: Page, name?: string, at?: { width: number; height: number }) {
  const before = page.viewportSize()!;
  if (at) await page.setViewportSize(at);
  const fit = await settingsDialog(page).evaluate(dialog => {
    const content = dialog.querySelector('.pf-settings-content')!;
    const bounds = content.getBoundingClientRect();
    const label = (element: Element) => `${element.tagName.toLowerCase()}.${element.getAttribute('class') ?? ''}`;
    const all = [...content.querySelectorAll('*')];
    return {
      dialog: dialog.scrollWidth - dialog.clientWidth,
      content: content.scrollWidth - content.clientWidth,
      sticking: all.filter(element => {
        const rect = element.getBoundingClientRect();
        return rect.width > 1 && (rect.right > bounds.right + 1 || rect.left < bounds.left - 1);
      }).map(label),
      scrolling: all.filter(element => element.scrollWidth > element.clientWidth + 1 &&
        ['auto', 'scroll'].includes(getComputedStyle(element).overflowX)).map(label),
    };
  });
  expect(fit, name).toEqual({ dialog: 0, content: 0, sticking: [], scrolling: [] });
  if (at) await page.setViewportSize(before);
}
