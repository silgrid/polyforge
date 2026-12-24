// uds.ts — one HTTP/1.1 exchange over the station's unix socket, by hand
// over node:net (A1 spike/pf/pf.ts:42-92).
// node:net is in Node's startup snapshot, node:http is not (+20 ms per cold
// start, A1 H2). The request is written whole with `Connection: close` and
// the socket is never half-closed (a FIN makes Node's server abort a
// pending answer, A1 S1); the answer is framed by Content-Length, chunked
// transfer coding or the server's close, and the socket is destroyed as
// soon as the framed body is complete.

import { connect, type Socket } from 'node:net';
import { getSystemErrorMap } from 'node:util';

/** One exchange: the request head's parts (binary strings: UTF-8 bytes as latin1) and the body. */
export interface UdsExchange {
  socket: string;
  method: string;
  /** the request target (path and query, escaped) */
  target: string;
  /** header lines in write order */
  headers: readonly (readonly [string, string])[];
  body: Uint8Array | null;
  signal?: AbortSignal;
  /** answer on the first part of an answer the station keeps open, and leave the connection to `release` */
  hold?: boolean;
}

/** The answer: status, headers (lower-cased names → values in order), the transfer-decoded body. */
export interface UdsAnswer {
  status: number;
  headers: Record<string, string[]>;
  body: Buffer;
  /** ends an answer still open (`hold`) */
  release?: () => void;
}

// Keep the socket and file refusals stable where libuv names the error differently.
const errors = new Map([...getSystemErrorMap().values()]);
errors.set('EIO', 'input/output error');
errors.set('EISDIR', 'is a directory');
errors.set('ELOOP', 'too many levels of symbolic links');
errors.set('ENAMETOOLONG', 'file name too long');
errors.set('ENFILE', 'too many open files in system');
errors.set('EDQUOT', 'disk quota exceeded');

export function errnoText(code: string | undefined): string {
  return code === undefined ? 'unknown error' : errors.get(code) ?? code.toLowerCase();
}

/** The socket could not be dialled (Go: *net.OpError Op "dial"): "dial unix <sock>: connect: <strerror>". */
export class DialError extends Error {
  readonly socket: string;
  /** Go's syscall error text, e.g. "connect: no such file or directory" */
  readonly reason: string;
  constructor(socket: string, reason: string, options?: ErrorOptions) {
    super(`dial unix ${socket}: ${reason}`, options);
    this.name = 'DialError';
    this.socket = socket;
    this.reason = reason;
  }
}

/** The exchange was cut by its signal (Go: the request context's end). */
export class ExchangeAbortedError extends Error {
  /** true = a timeout signal (Go's Client.Timeout); false = the caller's cancel */
  readonly timeout: boolean;
  /** the status line was already read when it was cut */
  readonly headersRead: boolean;
  constructor(timeout: boolean, headersRead: boolean) {
    super(timeout
      ? headersRead
        ? 'context deadline exceeded (Client.Timeout or context cancellation while reading body)'
        : 'context deadline exceeded (Client.Timeout exceeded while awaiting headers)'
      : 'context canceled');
    this.name = 'ExchangeAbortedError';
    this.timeout = timeout;
    this.headersRead = headersRead;
  }
}

const CRLF = Buffer.from('\r\n');
const HEAD_END = Buffer.from('\r\n\r\n');

/** The incremental HTTP/1.1 answer reader. */
class Reader {
  buf: Buffer = Buffer.alloc(0);
  status = 0;
  headers: Record<string, string[]> = {};
  /** body framing once the head is read */
  mode: 'head' | 'none' | 'length' | 'chunked' | 'close' = 'head';
  length = 0;
  bodyStart = 0;
  chunks: Buffer[] = [];
  chunkPos = 0;
  done = false;
  readonly method: string;

  constructor(method: string) {
    this.method = method;
  }

  /** Feeds bytes; true once the answer is complete. Throws on a malformed answer. */
  feed(d: Buffer): boolean {
    this.buf = this.buf.length === 0 ? d : Buffer.concat([this.buf, d]);
    if (this.mode === 'head') {
      const end = this.buf.indexOf(HEAD_END);
      if (end < 0) return false;
      const lines = this.buf.subarray(0, end).toString('latin1').split('\r\n');
      const m = /^HTTP\/1\.[01] (\d{3})(?: |$)/.exec(lines[0]!);
      if (!m) throw new Error(`malformed HTTP response ${JSON.stringify(lines[0])}`);
      this.status = Number(m[1]);
      for (const l of lines.slice(1)) {
        const i = l.indexOf(':');
        if (i <= 0) throw new Error(`malformed MIME header line: ${l}`);
        (this.headers[l.slice(0, i).trim().toLowerCase()] ??= []).push(l.slice(i + 1).trim());
      }
      this.bodyStart = end + 4;
      if (this.status >= 100 && this.status < 200) {
        // an interim answer (never asked for: no Expect is sent) — skip it
        this.buf = this.buf.subarray(this.bodyStart);
        this.headers = {};
        return this.feed(Buffer.alloc(0));
      }
      const te = (this.headers['transfer-encoding']?.join(',') ?? '').toLowerCase();
      if (this.method === 'HEAD' || this.status === 204 || this.status === 304) this.mode = 'none';
      else if (te.includes('chunked')) {
        this.mode = 'chunked';
        this.chunkPos = this.bodyStart;
      } else if (this.headers['content-length']) {
        const n = Number(this.headers['content-length'][0]);
        if (!Number.isSafeInteger(n) || n < 0) throw new Error(`bad Content-Length ${JSON.stringify(this.headers['content-length'][0])}`);
        this.mode = 'length';
        this.length = n;
      } else this.mode = 'close';
    }
    switch (this.mode) {
      case 'none':
        return (this.done = true);
      case 'length':
        return (this.done = this.buf.length - this.bodyStart >= this.length);
      case 'chunked':
        for (;;) {
          const eol = this.buf.indexOf(CRLF, this.chunkPos);
          if (eol < 0) return false;
          const sizeText = this.buf.subarray(this.chunkPos, eol).toString('latin1').split(';')[0]!.trim();
          if (!/^[0-9a-fA-F]+$/.test(sizeText)) throw new Error('invalid byte in chunk length');
          const n = Number.parseInt(sizeText, 16);
          if (n === 0) return (this.done = true);
          if (this.buf.length < eol + 2 + n + 2) return false;
          this.chunks.push(this.buf.subarray(eol + 2, eol + 2 + n));
          this.chunkPos = eol + 2 + n + 2;
        }
      default:
        return false;
    }
  }

  body(): Buffer {
    switch (this.mode) {
      case 'length':
        return this.buf.subarray(this.bodyStart, this.bodyStart + this.length);
      case 'chunked':
        return Buffer.concat(this.chunks);
      case 'close':
        return this.buf.subarray(this.bodyStart);
      default:
        return Buffer.alloc(0);
    }
  }
}

/** One exchange over the socket. Rejects with DialError, ExchangeAbortedError, or an Error carrying Go's text ("EOF", "unexpected EOF", …). */
export function udsExchange(x: UdsExchange): Promise<UdsAnswer> {
  return new Promise<UdsAnswer>((resolve, reject) => {
    const sig = x.signal;
    let settled = false;
    let connected = false;
    let sock: Socket | null = null;
    const r = new Reader(x.method);
    const settle = (err: Error | null, ans?: UdsAnswer) => {
      if (settled) return;
      settled = true;
      sig?.removeEventListener('abort', onAbort);
      sock?.destroy();
      if (err) reject(err);
      else resolve(ans!);
    };
    const onAbort = () => settle(new ExchangeAbortedError((sig?.reason as Error | undefined)?.name === 'TimeoutError', r.mode !== 'head'));
    if (sig?.aborted) return onAbort();
    sig?.addEventListener('abort', onAbort, { once: true });
    sock = connect(x.socket);
    sock.on('connect', () => {
      connected = true;
      let head = `${x.method} ${x.target} HTTP/1.1\r\n`;
      for (const [k, v] of x.headers) head += `${k}: ${v}\r\n`;
      head += '\r\n';
      const h = Buffer.from(head, 'latin1');
      // write, never end(): the server ends the exchange (Connection: close)
      sock!.write(x.body && x.body.length > 0 ? Buffer.concat([h, x.body]) : h);
    });
    sock.on('data', (d: Buffer) => {
      try {
        if (settled) return;
        const complete = r.feed(d);
        if (!complete && !(x.hold && r.chunks.length)) return;
        const answer = { status: r.status, headers: r.headers, body: r.body() };
        if (complete) settle(null, answer);
        else {
          settled = true;
          sig?.removeEventListener('abort', onAbort);
          resolve({ ...answer, release: () => sock!.destroy() });
        }
      } catch (e) {
        settle(e as Error);
      }
    });
    sock.on('error', (e: NodeJS.ErrnoException) => {
      if (!connected) settle(new DialError(x.socket, `${e.syscall ?? 'connect'}: ${errnoText(e.code)}`, { cause: e }));
      else settle(new Error(`${e.syscall === 'write' ? 'write' : 'read'} unix @->${x.socket}: ${errnoText(e.code)}`, { cause: e }));
    });
    sock.on('close', () => {
      if (settled) return;
      if (r.mode === 'close') return settle(null, { status: r.status, headers: r.headers, body: r.body() });
      settle(new Error(r.mode === 'head' && r.buf.length === 0 ? 'EOF' : 'unexpected EOF'));
    });
  });
}
