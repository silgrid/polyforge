// The fake host a replayed run talks to on a unix socket. A request is matched by method, target and body against the
// recorded ones not yet answered, in any order, and each is answered exactly once; its Content-Type and X-PF-* headers
// must match too. A request nothing matches is answered 599 and is a failure; so is a recorded one the run never made.

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { samePath, sameBody } from './compare.ts';
import type { ReqRec } from './golden.ts';

/** Not in the recording, or added by a transport on its own. */
const TRANSPORT_HEADERS = new Set(['accept-encoding', 'user-agent', 'content-length', 'connection', 'date', 'host', 'transfer-encoding', 'keep-alive']);
/** Recorded as <volatile>. */
const VOLATILE_HEADERS = new Set(['x-pf-signature', 'x-pf-timestamp', 'x-pf-nonce']);

export interface SeenRequest {
  method: string;
  path: string;
  body: string;
  /** the recorded request it answered, or null when nothing matched */
  seq: number | null;
  /** in the recording's spelling: canonical keys, volatile values masked */
  headers: Record<string, string>;
  /** null = alike, or nothing matched */
  headerProblem: string | null;
  status: number;
  response: string;
  responseHeaders: Record<string, string>;
  /** the recorded spelling of the socket it came in on */
  socket: string;
}

export interface EngineIO {
  /** placeholders → the replay's values */
  fill: (s: string) => string;
  /** a live value → its recorded spelling */
  norm: (s: string) => string;
}

export class FakeEngine {
  private readonly pending: ReqRec[];
  private readonly io: EngineIO;
  private readonly socket: string;
  private readonly servers: Server[] = [];
  readonly seen: SeenRequest[] = [];
  readonly problems: string[] = [];

  /** socket: the recorded spelling, stamped on what the engine sees. */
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

  /** Records every recorded request the run never made. */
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

  /** Only the headers the recording keeps (Content-Type, X-PF-*). */
  private recordedSpelling(req: IncomingMessage): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.headers)) {
      const key = k.toLowerCase();
      if (v === undefined || (key !== 'content-type' && !key.startsWith('x-pf-'))) continue;
      out[canonicalKey(key)] = VOLATILE_HEADERS.has(key) ? '<volatile>' : this.io.norm(Array.isArray(v) ? v.join(', ') : v);
    }
    return out;
  }

  /** null = alike. */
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

  /** A hint in the failure text: the closest unanswered recorded request. */
  private nearest(method: string, path: string): string {
    const same = this.pending.find((r) => r.method === method && samePath(r.path, path));
    return same ? ` (recorded body for it: ${clip(same.body)})` : '';
  }
}

/** x-pf-profile → X-Pf-Profile */
function canonicalKey(k: string): string {
  return k
    .split('-')
    .map((w) => (w === '' ? w : w[0]!.toUpperCase() + w.slice(1)))
    .join('-');
}

function clip(s: string): string {
  return s.length > 200 ? JSON.stringify(s.slice(0, 197) + '...') : JSON.stringify(s);
}
