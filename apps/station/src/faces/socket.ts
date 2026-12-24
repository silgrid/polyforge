// AF_UNIX, HTTP/1.1, origin-form request targets; every answer but a held one is framed by Content-Length (the clients — pf's
// udsExchange and the launcher's node:http — read it). One station per socket: a live listener refuses the start, a
// dead one (ECONNREFUSED: the predecessor was killed -9) is unlinked. The socket is born 0600 — umask(0o177) on the main thread around the
// bind — so only the station's uid reaches the user face. A client that half-closes after its request still gets a
// slow answer (S1). Each request: the token guard (guard.identify), then Router.dispatch.

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { connect } from 'node:net';
import { lstat, mkdir, unlink } from 'node:fs/promises';
import { dirname } from 'node:path';
import { isMainThread } from 'node:worker_threads';
import { answerErrorOf, type EngineResponse } from '@polyforge/contract/host';
import { identify, parseTarget, MAX_BODY_BYTES, type Router, type TokenResolver } from '@polyforge/identity';

/** listenStation's options. */
export interface StationOptions {
  /** --socket > PF_DAEMON_SOCKET > host.socket > $POLYFORGE_DATA_DIR/daemon.sock */
  socket: string;
  router: Router;
  /** the station's TokenRegistry */
  tokens: TokenResolver;
}

/** A listening station face. */
export interface StationServer {
  readonly socket: string;
  /** stops accepting, ends the open exchanges and removes the socket file */
  close(): Promise<void>;
}

/** Binds the socket (single instance, 0600) and serves it; rejects when another station answers there. Main thread only. */
export async function listenStation(opts: StationOptions): Promise<StationServer> {
  if (!isMainThread) throw new Error('listenStation: the socket is bound on the main thread (process.umask, which makes it 0600, is not available in a worker)');
  const { socket, router, tokens } = opts;
  await claimSocket(socket);
  // made before the umask narrows (Go: MkdirAll 0755)
  await mkdir(dirname(socket), { recursive: true, mode: 0o755 });
  const server = createServer((req, res) => {
    void serve(router, tokens, req, res).catch(() => res.destroy());
  });
  // A1 S1: Node's server ends its side when the client half-closes, before a slow answer is written; with this the
  // answer goes out first (the connection still closes after it). Not in @types/node.
  (server as Server & { httpAllowHalfOpen: boolean }).httpAllowHalfOpen = true;
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    // the bind happens inside listen(), synchronously: the umask is narrowed for exactly that and nothing else
    const old = process.umask(0o177);
    try {
      server.listen(socket, () => {
        server.off('error', reject);
        resolve();
      });
    } finally {
      process.umask(old);
    }
  });
  return {
    socket,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((e) => (e ? reject(e) : resolve()));
        server.closeAllConnections();
      }),
  };
}

/** Go listenHostUDS's first half: a live listener is another station; a dead station's socket is removed. */
async function claimSocket(path: string): Promise<void> {
  try {
    const st = await lstat(path);
    if (!st.isSocket()) throw new Error(`${path} exists and is not a socket; refusing to start (the station removes only a dead station's socket)`);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw e;
  }
  const probe = await new Promise<'live' | 'dead' | Error>((resolve) => {
    const c = connect(path);
    const timer = setTimeout(() => {
      c.destroy();
      resolve(new Error(`${path}: a listener does not answer within 1s`));
    }, 1_000);
    c.once('connect', () => {
      clearTimeout(timer);
      c.destroy();
      resolve('live');
    });
    c.once('error', (e: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      resolve(e.code === 'ECONNREFUSED' || e.code === 'ENOENT' ? 'dead' : e);
    });
  });
  if (probe === 'live') throw new Error(`another station is listening on ${path}`);
  if (probe instanceof Error) throw new Error(`${probe.message}; refusing to start (only a refused connection marks a dead station's socket)`, { cause: probe });
  await unlink(path).catch((e: NodeJS.ErrnoException) => {
    if (e.code !== 'ENOENT') throw e;
  });
}

/** One exchange: the body (bounded), the token guard, the router, the answer. */
async function serve(router: Router, tokens: TokenResolver, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const ac = new AbortController();
  res.once('close', () => {
    if (!res.writableFinished) ac.abort(new Error('the caller is gone'));
  });
  const method = req.method ?? 'GET';
  const target = req.url ?? '/';
  const body = await readBody(req);
  if (waitsForTurn(target, body)) endWithCaller(req, res);
  let answer: EngineResponse;
  try {
    const t = parseTarget(target);
    const identity = identify(method, t?.decoded ?? target, req.headersDistinct['authorization'], req.headersDistinct['x-pf-profile']?.[0], tokens);
    answer = await router.dispatch({ method, path: target, headers: firstValues(req), body, signal: ac.signal }, identity);
  } catch (e) {
    if (ac.signal.aborted) return;
    answer = answerErrorOf(e);
  }
  writeAnswer(req, res, answer);
}

/** The requests that wait for the host's test gate: a caller that is gone must not keep its place. Every other one goes on without its caller. */
function waitsForTurn(target: string, body: Uint8Array): boolean {
  if (target !== '/step/run') return target === '/ops/exclusive';
  try { return JSON.parse(Buffer.from(body).toString())?.phase === 'begin'; }
  catch { return false; }
}

/**
 * A killed caller reads like one that only finished sending. An empty write tells them apart: it puts nothing on the
 * wire, and fails, which ends the exchange, only when nobody is there.
 */
function endWithCaller(req: IncomingMessage, res: ServerResponse): void {
  const finished = () => { req.socket.write(''); };
  if (req.socket.readableEnded) return finished();
  req.socket.once('end', finished);
  res.once('close', () => req.socket.off('end', finished));
}

/** The request's headers, one value each (Go r.Header.Get: the first). */
function firstValues(req: IncomingMessage): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(req.headersDistinct)) if (v !== undefined && v.length > 0) out[k] = v[0]!;
  return out;
}

/** The body, at most MAX_BODY_BYTES kept; the rest is read and dropped. */
async function readBody(req: IncomingMessage): Promise<Uint8Array> {
  const chunks: Buffer[] = [];
  let n = 0;
  for await (const c of req as AsyncIterable<Buffer>) {
    if (n < MAX_BODY_BYTES) chunks.push(c.subarray(0, MAX_BODY_BYTES - n));
    n += c.length;
  }
  return Buffer.concat(chunks);
}

/** Framing is the server's: a handler's hop-by-hop headers are not passed on. */
const HOP_BY_HOP = new Set(['connection', 'keep-alive', 'transfer-encoding', 'content-length', 'te', 'trailer', 'upgrade', 'proxy-connection']);

/** Writes an answer, its body (the router's, whole) framed by Content-Length; HEAD, 1xx, 204 and 304 carry none. */
function writeAnswer(req: IncomingMessage, res: ServerResponse, a: EngineResponse): void {
  res.statusCode = a.status;
  for (const [k, v] of Object.entries(a.headers)) if (!HOP_BY_HOP.has(k.toLowerCase())) res.setHeader(k, v);
  const noBody = req.method === 'HEAD' || a.status === 204 || a.status === 304 || (a.status >= 100 && a.status < 200);
  if (noBody) {
    res.end();
    return;
  }
  if (a.hold) {
    if (req.socket.readableEnded) return void res.destroy();
    req.socket.once('end', () => res.destroy());
    res.write(a.body);
    return;
  }
  res.setHeader('content-length', a.body.length);
  res.end(a.body);
}
