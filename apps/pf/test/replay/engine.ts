import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { samePath, sameBody } from './compare.ts';
import type { ReqRec } from './golden.ts';

const TRANSPORT_HEADERS = new Set(['accept-encoding', 'user-agent', 'content-length', 'connection', 'date', 'host', 'transfer-encoding', 'keep-alive']);
const VOLATILE_HEADERS = new Set(['x-pf-signature', 'x-pf-timestamp', 'x-pf-nonce']);

export interface SeenRequest {
  method: string;
  path: string;
  body: string;
  seq: number | null;
  headers: Record<string, string>;
  headerProblem: string | null;
  status: number;
  response: string;
  responseHeaders: Record<string, string>;
  socket: string;
}

export interface EngineIO {
  fill: (s: string) => string;
  norm: (s: string) => string;
}

export class FakeEngine {
  private readonly pending: ReqRec[];
  private readonly io: EngineIO;
  private readonly socket: string;
  private readonly servers: Server[] = [];
  readonly seen: SeenRequest[] = [];
  readonly problems: string[] = [];

  constructor(recorded: readonly ReqRec[], io: EngineIO, socket: string) {
    this.pending = [...recorded].sort((a, b) => a.seq - b.seq);
    this.io = io;
    this.socket = socket;
  }

  unanswered(): readonly ReqRec[] {
    return this.pending;
  }

  async listen(socketPath: string): Promise<void> {
    const srv = createServer((req, res) => {
      this.serve(req, res).catch((err: unknown) => {
        this.problems.push(`engine: ${(err as Error).message}`);
        if (!res.headersSent) res.writeHead(599);
        res.end();
      });
    });
    srv.keepAliveTimeout = 1000;
    await new Promise<void>((resolve, reject) => {
      srv.once('error', reject);
      srv.listen(socketPath, () => {
        srv.off('error', reject);
        resolve();
      });
    });
    this.servers.push(srv);
  }

  async close(): Promise<void> {
    await Promise.all(
      this.servers.map(
        (srv) =>
          new Promise<void>((resolve) => {
            srv.close(() => resolve());
            srv.closeAllConnections();
          }),
      ),
    );
    this.servers.length = 0;
    for (const r of this.pending) {
      this.problems.push(`recorded ${r.kind} request never made: ${r.method} ${r.path}${r.body ? ' body ' + clip(r.body) : ''}`);
    }
  }

  private async serve(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const method = req.method ?? '';
    const path = this.io.norm(req.url ?? '');
    const body = this.io.norm(Buffer.concat(chunks).toString('utf8'));
    const reqHeaders = this.recordedSpelling(req);
    const { socket } = this;
    const i = this.pending.findIndex((r) => r.method === method && samePath(r.path, path) && sameBody(r.body, body));
    if (i < 0) {
      const response = JSON.stringify({ code: 'REPLAY-UNRECORDED', detail: `the cli-unit replay has no recorded answer for ${method} ${path}` });
      const responseHeaders = { 'Content-Type': 'application/json' };
      this.seen.push({ method, path, body, seq: null, headers: reqHeaders, headerProblem: null, status: 599, response, responseHeaders, socket });
      this.problems.push(`unrecorded request: ${method} ${path}${body ? ' body ' + clip(body) : ''}${this.nearest(method, path)}`);
      res.writeHead(599, responseHeaders);
      res.end(response);
      return;
    }
    const rec = this.pending.splice(i, 1)[0] as ReqRec;
    const hdrProblem = this.headerProblem(rec, req);
    this.seen.push({ method, path, body, seq: rec.seq, headers: reqHeaders, headerProblem: hdrProblem, status: rec.status, response: rec.response, responseHeaders: rec.response_headers, socket });
    if (hdrProblem) this.problems.push(`${method} ${path}: ${hdrProblem}`);
    const payload = Buffer.from(this.io.fill(rec.response), 'utf8');
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(rec.response_headers)) headers[k] = this.io.fill(v);
    headers['Content-Length'] = String(payload.length);
    res.writeHead(rec.status, headers);
    res.end(payload);
  }

  private recordedSpelling(req: IncomingMessage): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.headers)) {
      const key = k.toLowerCase();
      if (v === undefined || (key !== 'content-type' && !key.startsWith('x-pf-'))) continue;
      out[canonicalKey(key)] = VOLATILE_HEADERS.has(key) ? '<volatile>' : this.io.norm(Array.isArray(v) ? v.join(', ') : v);
    }
    return out;
  }

  private headerProblem(rec: ReqRec, req: IncomingMessage): string | null {
    const want = new Map<string, string>();
    for (const [k, v] of Object.entries(rec.headers)) want.set(k.toLowerCase(), v);
    const got = new Map<string, string>();
    for (const [k, v] of Object.entries(req.headers)) {
      const key = k.toLowerCase();
      if (TRANSPORT_HEADERS.has(key) || v === undefined) continue;
      got.set(key, VOLATILE_HEADERS.has(key) ? '<volatile>' : this.io.norm(Array.isArray(v) ? v.join(', ') : v));
    }
    const diffs: string[] = [];
    for (const [k, v] of want) {
      const g = got.get(k);
      if (g === undefined) diffs.push(`header ${k} missing (want ${JSON.stringify(v)})`);
      else if (g !== v) diffs.push(`header ${k}: want ${JSON.stringify(v)}, got ${JSON.stringify(g)}`);
    }
    for (const [k, v] of got) {
      if (k.startsWith('x-pf-') && !want.has(k)) diffs.push(`unexpected header ${k}: ${JSON.stringify(v)}`);
    }
    return diffs.length ? diffs.join('; ') : null;
  }

  private nearest(method: string, path: string): string {
    const same = this.pending.find((r) => r.method === method && samePath(r.path, path));
    return same ? ` (recorded body for it: ${clip(same.body)})` : '';
  }
}

function canonicalKey(k: string): string {
  return k
    .split('-')
    .map((w) => (w === '' ? w : w[0]!.toUpperCase() + w.slice(1)))
    .join('-');
}

function clip(s: string): string {
  return s.length > 200 ? JSON.stringify(s.slice(0, 197) + '...') : JSON.stringify(s);
}
