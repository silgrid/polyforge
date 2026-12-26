import type { IncomingMessage, ServerResponse } from 'node:http';
import { gzipSync } from 'node:zlib';
import { failure } from '@polyforge/kernel';

export type Data = Record<string, unknown>;

export function record(value: unknown): Data | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Data : undefined;
}

export class HttpError extends Error {
  readonly status: number;
  readonly extra: Data;

  constructor(status: number, message: string, extra: Data = {}) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

const answers = new WeakMap<ServerResponse, (status: number, value: Data | null) => void>();

/** Tells `listener` the JSON answer `json` writes to `res` (request-ids.ts keeps a write's answer by its request ID). */
export function onAnswer(res: ServerResponse, listener: (status: number, value: Data | null) => void): void {
  answers.set(res, listener);
}

export function json(res: ServerResponse, status: number, value: Data | null): void {
  answers.get(res)?.(status, value);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(value));
}

/** Whether Accept-Encoding allows `coding` (q > 0, by name or by `*`). */
export function accepts(header: string | undefined, coding: 'br' | 'gzip'): boolean {
  let any = false;
  for (const part of (header ?? '').toLowerCase().split(',')) {
    const [name, ...params] = part.split(';').map(item => item.trim());
    const q = params.find(param => param.startsWith('q='));
    const allowed = q === undefined || Number(q.slice(2)) > 0;
    if (name === coding) return allowed;
    if (name === '*') any = allowed;
  }
  return any;
}

// Below this a compressed answer saves less than the time compressing it takes.
const minCompressed = 8 * 1024;

/** As json(), gzip-compressed for a request that accepts it when the answer is large enough to gain from it. */
export function compressedJson(req: IncomingMessage, res: ServerResponse, status: number, value: Data): void {
  answers.get(res)?.(status, value);
  const body = JSON.stringify(value);
  const gzip = body.length >= minCompressed && accepts(req.headers['accept-encoding'], 'gzip');
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', vary: 'accept-encoding', ...(gzip && { 'content-encoding': 'gzip' }) });
  res.end(gzip ? gzipSync(body) : body);
}

/** A write refused before anything was written: `{ok: false, outcome: 'refused'}` beside the message. */
export function refused(status: number, message: string, extra: Data = {}): HttpError {
  return new HttpError(status, message, { ...extra, ok: false, outcome: 'refused' });
}

/**
 * A write's error that names no outcome yet is a refusal: it came before the write ran (a request check, the scope,
 * the preflight, the login check). Errors after the write ran name their outcome themselves.
 */
export function writeError(error: unknown): unknown {
  if (!(error instanceof HttpError) || error.extra.outcome !== undefined) return error;
  return refused(error.status, error.message, error.extra);
}

/** Runs a page check, keeping its HttpError's status, detail and extra in a PfError refusal. */
export function verifyRefusal(verify: () => void): void {
  try { verify(); } catch (error) {
    if (!(error instanceof HttpError)) throw error;
    throw failure(error.status, error.message, error.extra);
  }
}

/** Aborts when the response's connection closes before the answer was sent (the client gave up or timed out). */
export function requestAborted(res: ServerResponse): AbortSignal {
  const gone = new AbortController();
  if (res.destroyed && !res.writableFinished) gone.abort();
  else res.once('close', () => { if (!res.writableFinished) gone.abort(); });
  return gone.signal;
}

/** The body of a request, refused with 413 past `limit` bytes; `onChunk` runs before each chunk's size is checked. */
export async function readBody(req: IncomingMessage, limit: number, message: string, onChunk?: () => void): Promise<Buffer> {
  if (Number(req.headers['content-length']) > limit) throw new HttpError(413, message);
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
    onChunk?.();
    size += chunk.length;
    if (size > limit) throw new HttpError(413, message);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

/** Refuses a query naming a key outside `allowed` or repeating any key. */
export function queryKeys(query: URLSearchParams, allowed: readonly string[]): void {
  for (const key of query.keys()) {
    if (!allowed.includes(key) || query.getAll(key).length !== 1) throw new HttpError(400, '查询参数无效。');
  }
}

export async function readJson(req: IncomingMessage, limit = 640 * 1024): Promise<Data> {
  const type = req.headers['content-type']?.split(';', 1)[0].trim().toLowerCase();
  if (type !== 'application/json') throw new HttpError(415, 'Expected application/json.');
  const body = await readBody(req, limit, 'Request body is too large.');
  try {
    const value = record(JSON.parse(body.toString('utf8')));
    if (value) return value;
  } catch { /* invalid JSON */ }
  throw new HttpError(400, 'Expected a JSON object.');
}

import { pfStatus, type PfRefusal } from '@polyforge/contract/host';

export function pfHttpError(refusal: PfRefusal, message: string, options: { write?: boolean; extra?: Data; status?: number } = {}): HttpError {
  return new HttpError(options.status ?? pfStatus(refusal), message, {
    ...(refusal.code ? { code: refusal.code } : {}), ...options.extra,
    ...(options.write ? { ok: false, outcome: refusal.declined ? 'refused' : 'unknown' } : {}),
  });
}
