// Test harness of the data route factories (memory, work items, team messages):
// one route served alone with a stub WorkspaceScope, the way station.ts
// serves it after its login and same-origin checks.
import { once } from 'node:events';
import { createServer, request, type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { TestContext } from 'node:test';
import { HttpError, json } from '../src/http.ts';
import type { Pair, WorkspaceScope } from '@polyforge/workspace';
import type { RouteHandler } from '../src/faces/page.ts';

export const unregistered = '未登记的工作空间。';

/** pairs undefined = pf unreadable; a workspace outside the registered ones is a 404, as the real scope answers it. */
export function stubScope(pairs: Pair[] | undefined, registered = [...new Set(pairs?.map(pair => pair.workspace))]) {
  const state = { pairs, asked: [] as (string | undefined)[] };
  const scope: WorkspaceScope = {
    async pairs(workspace) {
      state.asked.push(workspace);
      if (workspace !== undefined && !registered.includes(workspace)) throw new HttpError(404, unregistered);
      return state.pairs?.filter(pair => workspace === undefined || pair.workspace === workspace);
    },
  };
  return { scope, state };
}

export type Reply = { status: number | undefined; body: any };

export async function serveRoute(t: TestContext, handler: RouteHandler) {
  let session = 'session-1';
  const revoked = new Set<string>();
  const origin = new URL('https://station.test');
  const server = createServer((req, res) => {
    const token = session;
    const url = new URL(req.url ?? '/', origin);
    const verify = () => {
      if (revoked.has(token)) throw new HttpError(401, '主机登录已失效，请重新登录。', { accepted: false });
    };
    void handler(req, res, url, { token, verify, origin }).then(answered => {
      if (!answered) json(res, 404, { error: 'Not found.' });
    }).catch(error => {
      if (res.headersSent) { res.destroy(); return; }
      if (error instanceof HttpError) json(res, error.status, { error: error.message, ...error.extra });
      else json(res, 500, { error: String(error) });
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); }));
  const port = (server.address() as AddressInfo).port;

  /** `signal`: the client gives up (its connection closes) when it aborts. */
  function bytes(path: string, { method = 'GET', body, headers = {}, signal }:
    { method?: string; body?: unknown; headers?: Record<string, string>; signal?: AbortSignal } = {}) {
    return new Promise<{ status?: number; headers: IncomingHttpHeaders; body: Buffer }>((resolve, reject) => {
      const all: Record<string, string> = { ...headers };
      if (body !== undefined) all['content-type'] = 'application/json';
      const req = request({ host: '127.0.0.1', port, path, method, headers: all, signal }, res => {
        const chunks: Buffer[] = [];
        res.on('data', chunk => chunks.push(chunk));
        res.on('error', reject);
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
      });
      req.on('error', reject);
      req.end(body === undefined ? undefined : JSON.stringify(body));
    });
  }

  async function raw(...input: Parameters<typeof bytes>): Promise<Reply> {
    const { status, body } = await bytes(...input);
    return { status, body: JSON.parse(body.toString()) };
  }

  return {
    raw, bytes,
    /** Logs the current session out: its pending requests fail their next verify. */
    logout() { revoked.add(session); session = `${session}+`; },
    /** Later requests come from another login session. */
    switchSession(name: string) { session = name; },
  };
}
