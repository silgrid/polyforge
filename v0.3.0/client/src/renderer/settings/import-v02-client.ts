// The sidebar 「导入」 dialog's side of workstation/service/import-v02-upload.ts (lanes/D26-dist/MIG-UP/interface.md,
// 增量 2): the chunked, resumable upload of a v0.2 export package and the sha256 the host checks it against. The page's
// own sha256 is plain JavaScript: crypto.subtle has no incremental hash, and a host page served over plain HTTP on a
// LAN address has no crypto.subtle at all.

export const uploadsPath = '/api/import-v02/uploads';
export const kitPath = '/api/import-v02/kit';
export const exportPath = '/api/import-v02/export';

const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be,
  0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa,
  0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85,
  0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3,
  0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f,
  0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

/** SHA-256 fed in pieces (FIPS 180-4). */
export class Sha256 {
  private readonly state = new Uint32Array([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]);
  private readonly block = new Uint8Array(64);
  private readonly words = new Uint32Array(64);
  private filled = 0;
  private length = 0;

  update(data: Uint8Array): this {
    this.length += data.length;
    let at = 0;
    if (this.filled) {
      at = Math.min(64 - this.filled, data.length);
      this.block.set(data.subarray(0, at), this.filled);
      this.filled += at;
      if (this.filled < 64) return this;
      this.compress(this.block, 0);
      this.filled = 0;
    }
    for (; at + 64 <= data.length; at += 64) this.compress(data, at);
    if (at < data.length) {
      this.block.set(data.subarray(at), 0);
      this.filled = data.length - at;
    }
    return this;
  }

  /** The digest in lowercase hex; the hash is spent afterwards. */
  digest(): string {
    const tail = new Uint8Array((this.filled + 9 + 63) & ~63);
    tail.set(this.block.subarray(0, this.filled));
    tail[this.filled] = 0x80;
    const view = new DataView(tail.buffer);
    view.setUint32(tail.length - 8, Math.floor(this.length / 0x20000000));
    view.setUint32(tail.length - 4, (this.length * 8) >>> 0);
    for (let at = 0; at < tail.length; at += 64) this.compress(tail, at);
    return Array.from(this.state, word => word.toString(16).padStart(8, '0')).join('');
  }

  private compress(data: Uint8Array, offset: number): void {
    const w = this.words;
    for (let t = 0; t < 16; t++) {
      const j = offset + t * 4;
      w[t] = (data[j] << 24) | (data[j + 1] << 16) | (data[j + 2] << 8) | data[j + 3];
    }
    for (let t = 16; t < 64; t++) {
      const x = w[t - 15];
      const y = w[t - 2];
      const s0 = ((x >>> 7) | (x << 25)) ^ ((x >>> 18) | (x << 14)) ^ (x >>> 3);
      const s1 = ((y >>> 17) | (y << 15)) ^ ((y >>> 19) | (y << 13)) ^ (y >>> 10);
      w[t] = w[t - 16] + s0 + w[t - 7] + s1;
    }
    let [a, b, c, d, e, f, g, h] = this.state;
    for (let t = 0; t < 64; t++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const t1 = (h + S1 + ((e & f) ^ (~e & g)) + K[t] + w[t]) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const t2 = (S0 + ((a & b) ^ (a & c) ^ (b & c))) >>> 0;
      h = g; g = f; f = e; e = (d + t1) >>> 0; d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    const s = this.state;
    s[0] += a; s[1] += b; s[2] += c; s[3] += d; s[4] += e; s[5] += f; s[6] += g; s[7] += h;
  }
}

/** A refusal of the host, with its words and code (interface.md 增量 2). */
export class UploadError extends Error {
  readonly status: number;
  readonly code?: string;
  readonly received?: number;

  constructor(status: number, message: string, code?: string, received?: number) {
    super(message);
    this.status = status;
    this.code = code;
    this.received = received;
  }
}

export type Send = (path: string, init?: RequestInit) => Promise<Response>;
export type Upload = { id: string; workspace: string; name: string; size: number; lastModified: number; createdAt: number; received: number; chunkBytes: number };
export type Kit = { file: string; size: number; sha256: string; dirs: string[] };
export type Conversation = { id: string; title: string; harness: 'pi' | 'claude' } | { error: string };
export type Imported = { import: { importId: string; dir: string; importJson: string; package: { path: string; name: string; size: number; sha256: string } };
  duplicate: boolean; session: Conversation };
export type UploadProgress =
  | { phase: 'hashing' | 'uploading' | 'verifying'; done: number; total: number }
  | { phase: 'retrying'; done: number; total: number; attempt: number; waitMs: number; reason: string };

const object = (value: unknown): Record<string, any> | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, any> : undefined;

/** One request to the host: the JSON answer, or an UploadError with the host's words (a network failure is status 0). */
export async function hostCall(send: Send, path: string, init: RequestInit = {}): Promise<Record<string, any>> {
  let response: Response;
  try { response = await send(path, { credentials: 'same-origin', redirect: 'error', cache: 'no-store', ...init }); }
  catch (error) {
    if ((error as Error)?.name === 'AbortError' && init.signal?.aborted) throw error;
    throw new UploadError(0, '无法连接主机。');
  }
  // A connection that breaks while the answer is still coming is a network failure too (the request may not have taken).
  let text: string;
  try { text = await response.text(); }
  catch (error) {
    if ((error as Error)?.name === 'AbortError' && init.signal?.aborted) throw error;
    throw new UploadError(0, '无法连接主机。');
  }
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { parsed = undefined; }
  const data = object(parsed);
  if (!response.ok) {
    throw new UploadError(response.status, typeof data?.error === 'string' && data.error ? data.error : `主机请求失败（HTTP ${response.status}）。`,
      typeof data?.code === 'string' ? data.code : undefined, typeof data?.received === 'number' ? data.received : undefined);
  }
  if (!data) throw new UploadError(response.status, '主机的回答无法识别。');
  return data;
}

const postJson = (body: unknown, signal?: AbortSignal): RequestInit => ({ method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body), signal });

/** The workspace's unfinished uploads, the limits and the export kit (null on a host without one). */
export async function readUploads(send: Send, workspace: string): Promise<{ uploads: Upload[]; limits: { maxBytes: number; chunkBytes: number }; kit: Kit | null }> {
  const data = await hostCall(send, `${uploadsPath}?workspace=${encodeURIComponent(workspace)}`);
  if (!Array.isArray(data.uploads) || !object(data.limits)) throw new UploadError(200, '主机的回答无法识别。');
  return { uploads: data.uploads, limits: data.limits, kit: object(data.kit) ? data.kit as Kit : null };
}

export async function dropUpload(send: Send, id: string): Promise<void> {
  await hostCall(send, `${uploadsPath}/${id}`, { method: 'DELETE' });
}

/** 「导出」: the host opens the export conversation in `workspace`. */
export async function startExport(send: Send, workspace: string): Promise<{ id: string; title: string; harness: 'pi' | 'claude' }> {
  const data = await hostCall(send, exportPath, postJson({ workspace }));
  const session = object(data.session);
  if (typeof session?.id !== 'string') throw new UploadError(200, '主机的回答无法识别。');
  return session as { id: string; title: string; harness: 'pi' | 'claude' };
}

const minChunk = 256 * 1024;
/** Each chunk is sized to take about this long: well within the station's 30 s request timeout. */
const chunkSeconds = 8;
const retryWaits = [1, 2, 4, 8, 15, 30, 30, 30].map(seconds => seconds * 1000);
const retryable = (error: unknown) => error instanceof UploadError &&
  (error.status === 0 || error.status === 408 || error.status === 429 || (error.status >= 500 && error.status !== 507) || error.code === 'busy');

function aborted(): Error {
  return Object.assign(new Error('已取消。'), { name: 'AbortError' });
}

/**
 * Uploads `file` into `workspace`'s v02-import/ and completes it: the host continues a partial upload of the same file
 * (name, size, modification time), whose bytes are hashed first; each chunk is sized to the measured speed; a dropped
 * connection, a busy upload or a 5xx waits and resumes from the bytes the host has. `signal` cancels between chunks
 * and drops the partial upload. The answer is the host's: the import and its conversation (or why none was opened).
 */
export async function uploadPackage({ file, workspace, send, onProgress, signal, sleep = ms => new Promise(done => setTimeout(done, ms)) }: {
  file: File; workspace: string; send: Send; onProgress?: (progress: UploadProgress) => void; signal?: AbortSignal;
  sleep?: (ms: number) => Promise<void>;
}): Promise<Imported> {
  const begun = await hostCall(send, uploadsPath, postJson({ workspace, name: file.name, size: file.size, lastModified: Math.max(0, Math.floor(file.lastModified)) }, signal));
  const upload = object(begun.upload);
  if (typeof upload?.id !== 'string' || typeof upload.received !== 'number') throw new UploadError(200, '主机的回答无法识别。');
  const id: string = upload.id;
  const limit = typeof upload.chunkBytes === 'number' ? upload.chunkBytes : 8 * 1024 * 1024;
  let received: number = upload.received;
  const hash = new Sha256();
  let hashed = 0;
  const read = async (from: number, to: number) => new Uint8Array(await file.slice(from, to).arrayBuffer());
  /** Hashes the file up to `to`, in pieces (the part a resumed upload already has on the host). */
  async function feed(to: number) {
    while (hashed < to) {
      const end = Math.min(to, hashed + limit);
      hash.update(await read(hashed, end));
      hashed = end;
      onProgress?.({ phase: 'hashing', done: hashed, total: to });
    }
  }
  try {
    await feed(received);
    let chunk = 1024 * 1024;
    let failures = 0;
    while (received < file.size) {
      if (signal?.aborted) throw aborted();
      const end = Math.min(file.size, received + chunk);
      const bytes = await read(received, end);
      if (received <= hashed && end > hashed) {
        hash.update(bytes.subarray(hashed - received));
        hashed = end;
      }
      const started = performance.now();
      try {
        const reply = await hostCall(send, `${uploadsPath}/${id}`, { method: 'PUT', body: bytes as Uint8Array<ArrayBuffer>,
          headers: { 'content-type': 'application/octet-stream', 'x-upload-offset': String(received) },
          signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(60_000)]) : AbortSignal.timeout(60_000) });
        received = reply.upload.received;
        failures = 0;
        const seconds = Math.max(0.05, (performance.now() - started) / 1000);
        chunk = Math.min(limit, Math.max(minChunk, Math.floor(bytes.length / seconds * chunkSeconds / 65536) * 65536));
        onProgress?.({ phase: 'uploading', done: received, total: file.size });
      } catch (error) {
        if (signal?.aborted) throw aborted();
        if (error instanceof UploadError && error.code === 'offset-mismatch' && typeof error.received === 'number') {
          received = error.received;
        } else if (retryable(error) || (error as Error)?.name === 'TimeoutError') {
          const waitMs = retryWaits[failures];
          failures++;
          if (waitMs === undefined) throw error;
          chunk = Math.max(minChunk, Math.floor(chunk / 2));
          onProgress?.({ phase: 'retrying', done: received, total: file.size, attempt: failures, waitMs,
            reason: error instanceof Error ? error.message : String(error) });
          await sleep(waitMs);
          if (signal?.aborted) throw aborted();
          const status = await hostCall(send, `${uploadsPath}/${id}`).catch(() => undefined);
          if (typeof status?.upload?.received === 'number') received = status.upload.received;
        } else throw error;
        await feed(received);
      }
    }
    await feed(file.size);
  } catch (error) {
    if ((error as Error)?.name === 'AbortError') await dropUpload(send, id).catch(() => undefined);
    throw error;
  }
  onProgress?.({ phase: 'verifying', done: file.size, total: file.size });
  const done = await hostCall(send, `${uploadsPath}/${id}/complete`, postJson({ sha256: hash.digest() }));
  if (!object(done.import) || !object(done.session)) throw new UploadError(200, '主机的回答无法识别。');
  return done as Imported;
}
