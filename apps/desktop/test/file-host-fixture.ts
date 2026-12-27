// The fixture host for the specs that open real files: its session file routes are the host's own
// (packages/files/src/files.ts) over a temporary directory of each test.
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { expect, test } from '@playwright/test';
import type { Page, TestInfo } from '@playwright/test';
import { readSessionFiles, searchSessionFiles, searchWorkspaces } from '@polyforge/files';
import { download as transfer } from '../../station/src/faces/files.ts';
import { pageFailure } from '../../station/src/faces/http.ts';
import { HttpError } from '../../station/src/http.ts';
import { json } from './page-fixture.ts';
// @ts-expect-error The existing workstation fixture is JavaScript.
import { createFixture, fixtureAssets } from './fixture.mjs';

/**
 * `root` is the host's workspace, `work` in it the directory of the fixture's session seed-pi; both are new for each test.
 * `places`: the host's registered workspaces, read by their ids and searched. `assets`: a page built for the spec.
 */
export function fileHost({ places = () => [], assets = async () => fixtureAssets() }: {
  places?: () => { id: string; name: string; path: string }[]; assets?: (info: TestInfo) => Promise<string> } = {}) {
  const host = {
    origin: '', root: '', work: '',
    /** The path of every file-download request. */
    downloads: [] as string[],
    /** Writes a file under `work`, its directories with it. */
    put(path: string, content: string | Buffer) {
      mkdirSync(dirname(join(host.work, path)), { recursive: true });
      writeFileSync(join(host.work, path), content);
    },
    async reset(page: Page, data: object = {}) {
      expect((await page.request.post(`${host.origin}/__fixture/reset`, { data })).ok()).toBe(true);
    },
  };
  let server: Server | undefined;
  test.beforeAll(async ({}, info) => {
    test.setTimeout(180_000);
    const http: Server = server = createFixture({ assets: await assets(info) });
    const fallback = http.listeners('request')[0] as (request: IncomingMessage, response: ServerResponse) => void;
    http.removeListener('request', fallback);
    http.on('request', async (req, res) => {
      const url = new URL(req.url ?? '/', host.origin);
      const { root, work } = host;
      const [, id, endpoint] = /^\/api\/sessions\/(seed-pi|workspace-[0-9a-f]{32})\/(files|file-preview|file-image|file-download|file-search|workspace-search)$/
        .exec(url.pathname) ?? [];
      const cwd = id === 'seed-pi' ? work : places().find(place => place.id === id)?.path;
      if (!cwd) return fallback.call(http, req, res);
      try {
        // As station.ts: no-store on every answer (a cached one-byte read would skip the host), behind the host login.
        res.setHeader('cache-control', 'no-store');
        const verify = () => { if (!(req.headers.cookie ?? '').includes('pi_web_session=fixture.token')) throw new HttpError(401, '主机登录已失效，请重新登录。', { accepted: false }); };
        verify();
        if (endpoint === 'file-download') {
          host.downloads.push(url.searchParams.get('path') ?? '');
          await transfer({ req, res, url, verify, principal: { kind: 'user' } }, root, cwd);
        } else if (endpoint === 'file-search') json(res, await searchSessionFiles(root, cwd, url.search));
        else if (endpoint === 'workspace-search') json(res, await searchWorkspaces(root, places(), url.search, cwd));
        else json(res, await readSessionFiles(root, cwd, url.search, endpoint as 'files' | 'file-preview' | 'file-image'));
      } catch (error) {
        if (res.headersSent) { res.destroy(); return; }
        const { status, value } = pageFailure(error);
        json(res, value, status);
      }
    });
    http.listen(0, '127.0.0.1');
    await once(http, 'listening');
    host.origin = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
  });
  test.afterAll(async () => {
    if (!server) return;
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
  });
  test.beforeEach(() => {
    host.root = mkdtempSync(join(tmpdir(), 'pf-file-host-'));
    host.work = join(host.root, 'work');
    host.downloads.length = 0;
  });
  test.afterEach(() => { rmSync(host.root, { recursive: true, force: true }); });
  return host;
}
