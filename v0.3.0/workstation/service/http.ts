import type { IncomingMessage, ServerResponse } from 'node:http';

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

export function json(res: ServerResponse, status: number, value: Data): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(value));
}

export async function readJson(req: IncomingMessage, limit = 640 * 1024): Promise<Data> {
  const type = req.headers['content-type']?.split(';', 1)[0].trim().toLowerCase();
  if (type !== 'application/json') throw new HttpError(415, 'Expected application/json.');
  if (Number(req.headers['content-length']) > limit) throw new HttpError(413, 'Request body is too large.');
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > limit) throw new HttpError(413, 'Request body is too large.');
    chunks.push(chunk);
  }
  try {
    const value = record(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    if (value) return value;
  } catch { /* invalid JSON */ }
  throw new HttpError(400, 'Expected a JSON object.');
}
