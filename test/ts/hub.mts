import { createServer, request, type IncomingHttpHeaders } from 'node:http';
import type { TestContext } from 'node:test';
import { newProxyClient } from '../../apps/pf/src/transport/index.ts';
import { HubFile } from '@polyforge/pf-engine/stepcall';
import { stepHubSink } from '../../packages/execution/src/step/index.ts';
import { FakeHub } from '../../packages/execution/test/step/fixtures.ts';

export async function keyedFiling(lane: string) {
  const hub = new FakeHub();
  const created: Record<string, unknown>[] = [];
  hub.handler = c => {
    if (c.method === 'GET') return '{"items":[]}';
    created.push(JSON.parse(c.body));
    return '{"id":"wi_fix","slug":"p#101"}';
  };
  await stepHubSink(hub.client).file(null, { verb: HubFile, lane, key: 'k1', project: 'p', goal: 'fix it', content: 'c' }, 'collect');
  return created;
}

export interface HubSeen {
  method: string;
  uri: string;
  headers: IncomingHttpHeaders;
  body: Buffer;
}

export interface HubReply {
  status: number;
  headers?: Record<string, string>;
  body?: string | Buffer;
}

/** A missing reply holds the connection open for timeout and rotation tests. */
export async function recordingHub(t: TestContext, reply: (r: HubSeen) => HubReply | undefined | Promise<HubReply>) {
  const seen: HubSeen[] = [];
  const srv = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const r = { method: req.method ?? '', uri: req.url ?? '', headers: req.headers, body: Buffer.concat(chunks) };
    seen.push(r);
    const answer = await reply(r);
    if (!answer) return;
    res.writeHead(answer.status, answer.headers ?? {});
    res.end(answer.body ?? '');
  });
  await new Promise<void>(resolve => srv.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>(resolve => {
    srv.close(() => resolve());
    srv.closeAllConnections();
  }));
  const addr = srv.address();
  if (!addr || typeof addr === 'string') throw new Error('no address');
  return { url: `http://127.0.0.1:${addr.port}`, seen };
}

export async function deadHubURL(): Promise<string> {
  const srv = createServer();
  await new Promise<void>(resolve => srv.listen(0, '127.0.0.1', resolve));
  const addr = srv.address();
  await new Promise<void>(resolve => srv.close(() => resolve()));
  if (!addr || typeof addr === 'string') throw new Error('no address');
  return `http://127.0.0.1:${addr.port}`;
}

/** The CLI encodes slugs and the socket relay passes those bytes unchanged. */
export async function proxySlug(socket: string, id: string, slug: string, body: string) {
  const cli = newProxyClient(socket, '');
  const goals = [];
  for (const ref of [id, slug.replace('#', '%23'), slug]) goals.push((await cli.getWorkItem(ref)).goal);
  const answer = await cli.addComment(slug, { body });
  return { goals, answer };
}

export function udsCall(sock: string, method: string, path: string, headers: Record<string, string> = {}, body?: string) {
  return new Promise<{ status: number; headers: IncomingHttpHeaders; body: Buffer }>((resolve, reject) => {
    const req = request({ socketPath: sock, method, path, headers: { host: 'daemon', ...headers } }, res => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end(body);
  });
}
