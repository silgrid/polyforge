import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { join } from 'node:path';

export interface Seen {
  method: string;
  path: string;
  profile: string;
}

export type HubHandler = (req: { method: string; path: string; query: URLSearchParams; profile: string; body: string }) => { status?: number; body: string; hijack?: boolean } | undefined;

export interface StationOptions {
  status?: (profile: string, harnesses: boolean) => string | undefined;
  hub?: HubHandler;
}

export interface Station {
  socket: string;
  seen: Seen[];
}
export async function fakeStation(t: { dir(prefix: string): string; server(s: Server): void }, opts: StationOptions): Promise<Station> {
  const dir = t.dir('c8-sock-');
  const socket = join(dir, 's.sock');
  const seen: Seen[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const url = new URL(req.url ?? '/', 'http://daemon');
      const profile = String(req.headers['x-pf-profile'] ?? '');
      seen.push({ method: req.method ?? '', path: url.pathname + url.search, profile });
      const send = (status: number, body: string) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(body);
      };
      if (url.pathname.startsWith('/aihub/')) {
        const a = opts.hub?.({ method: req.method ?? '', path: url.pathname.slice('/aihub'.length), query: url.searchParams, profile, body: Buffer.concat(chunks).toString('utf8') });
        if (a === undefined) return send(404, '{"code":"CORE-404","detail":"not found"}');
        if (a.hijack) return void req.socket.destroy();
        return send(a.status ?? 200, a.body);
      }
      if (req.method === 'GET' && url.pathname === '/status') {
        const body = opts.status?.(profile, url.searchParams.get('harnesses') === '1');
        if (body === undefined) return send(404, '{"code":"DAEMON-404","detail":"no such Cell"}');
        return send(200, body);
      }
      send(404, '404 page not found\n');
    });
  });
  await new Promise<void>((res) => server.listen(socket, () => res()));
  t.server(server);
  return { socket, seen };
}
