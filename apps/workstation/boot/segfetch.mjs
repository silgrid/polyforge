// Segmented parallel downloader (plan-distribution v2 §5.1): the Node implementation used by stage 1 (the Bundle's
// launcher, station/launcher/). Zero dependencies (Node 24 stdlib only), imported by release.mjs as './segfetch.mjs'.
// Its POSIX twin is workstation/channel/segfetch.sh; the two must behave the same (conformance cases in
// test/segfetch.test.mjs and channel/test/).
//
// Why node:http(s) and not fetch: fetch is undici, whose Agent (connection count, per-socket idle timeout) is not
// reachable from the stdlib, and undici's pool may reuse one socket for several requests. Here every request runs on
// a dedicated Agent with keepAlive off, so each segment (and each retry) is its own TCP connection, and TLS offers
// only ALPN 'http/1.1', so a server that prefers h2 (dl.polyforge.silgrid.ai does) can never multiplex the segments.
//
// Behaviour:
// - probe `GET Range: bytes=0-0`; segmented only on 206 whose Content-Range total equals the expected size,
//   otherwise (200, other total, no Range) one plain stream. Files under 4 MiB always use one stream.
// - N segments (default 10, each ≥ 1 MiB). Segment i is the file <dest>.d/<sha256>/<i>; its length is its progress,
//   so a restarted process resumes at start+length. plan.json beside them records the plan; a different plan,
//   or another sha256 directory under <dest>.d, is discarded.
// - every request has an idle timeout (no byte for stallMs, default 30 s); there is no whole-download time limit.
// - a failed request is retried up to 6 times per segment (1/2/4/8/16/30 s backoff), each retry on the next origin.
//   A 4xx answer other than 408 and 429 is final (owner ruling 12-02): it fails at once as download-http-status.
// - a segment answered with 200, or a 206 whose Content-Range differs from the request, drops to one stream.
// - redirects are refused (never followed, never retried).
// - the proxy variables are read as Node's own http(s).Agent `proxyEnv` reads them (see requestAgent below): an https:
//   origin goes through a CONNECT tunnel, an http: one as an absolute-form request; NO_PROXY matches go directly.
//   A proxy that refuses with 407, or refuses a tunnel with another final 4xx, fails at once as download-proxy-refused.
// - the parts are joined in order into <dest>.d/<sha256>/out while hashing; size and sha256 are checked, the file
//   is fsynced and renamed onto dest. dest is never written before that. A mismatch deletes everything and runs one
//   plain stream once more; a second mismatch fails.
// - on failure or abort, dest is untouched; <dest>.d stays for resume except after a digest or size mismatch.
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createReadStream } from 'node:fs';
import { mkdir, open, readdir, readFile, rename, rm, stat, truncate, writeFile } from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import { basename, dirname, join } from 'node:path';
import { Transform, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const MiB = 1024 * 1024;
const singleBelow = 4 * MiB;
const minSegment = MiB;
const defaultBackoff = [1000, 2000, 4000, 8000, 16000, 30000];

/** Fixed reason codes: the error's message and `code` are one of these, never user data. */
export const reasons = Object.freeze([
  'download-input-invalid', // bad arguments (url, size, sha256, dest)
  'download-too-large', // expected size above maxSize; nothing was requested
  'download-redirect', // a 3xx answer; not retried
  'download-http-status', // a non-2xx answer on every attempt, or once a final 4xx (not 408/429)
  'download-stalled', // no byte for stallMs on the last attempt
  'download-network', // connection error or short body on the last attempt
  'download-size-mismatch', // the server's length differs from the expected size
  'download-digest-mismatch', // sha256 differs, also after one more plain stream
  'download-io', // local file system error
  'download-aborted', // the caller's AbortSignal fired
  'download-proxy-invalid', // a proxy variable Node cannot parse (its value, with any user:pass, is never shown)
  'download-proxy-refused', // the proxy answered 407, or refused the CONNECT tunnel with a final 4xx; not retried
]);

export class SegfetchError extends Error {
  constructor(code, final = false) {
    super(code);
    this.code = code;
    this.final = final;
  }
}

const fail = code => new SegfetchError(code);

const proxyVariables = ['https_proxy', 'HTTPS_PROXY', 'http_proxy', 'HTTP_PROXY', 'no_proxy', 'NO_PROXY'];

/**
 * The Agent of one request family ('http:' or 'https:'): keep-alive off, so each request is its own TCP connection
 * (through a proxy: its own tunnel), and TLS offers only ALPN 'http/1.1'. The proxy comes from `env` the way Node's own
 * http(s).Agent option `proxyEnv` reads it (Node 24.5 and later; every base level has 24.22.2): https_proxy, then
 * HTTPS_PROXY for https: origins, http_proxy, then HTTP_PROXY for http: ones; no_proxy / NO_PROXY entries `*`, host,
 * host:port, `.suffix`, `*.suffix` and IPv4 ranges go directly; a proxy URL that is not http(s) is ignored. A proxy URL
 * Node cannot parse throws download-proxy-invalid: Node's own error would quote the URL with its user:pass.
 */
export function requestAgent(protocol, { env = process.env, maxSockets = Infinity } = {}) {
  const proxyEnv = Object.fromEntries(proxyVariables.filter(name => typeof env[name] === 'string').map(name => [name, env[name]]));
  try {
    return protocol === 'https:' ? new https.Agent({ keepAlive: false, maxSockets, ALPNProtocols: ['http/1.1'], proxyEnv })
      : new http.Agent({ keepAlive: false, maxSockets, proxyEnv });
  } catch { throw fail('download-proxy-invalid'); }
}
// 4xx except 408 (request timeout) and 429 (too many requests) will not change on a retry.
const finalStatus = code => code >= 400 && code < 500 && code !== 408 && code !== 429;
// 407 can only come from a proxy (Proxy Authentication Required): its credentials are missing or wrong.
const statusFailure = code => code === 407 ? new SegfetchError('download-proxy-refused', true)
  : new SegfetchError('download-http-status', finalStatus(code));
/**
 * True for Node's error when the proxy refused the CONNECT tunnel of an https: origin with a final 4xx (407 above all):
 * ERR_PROXY_TUNNEL with the proxy's statusCode. A retry gets the same answer. (A 5xx stays a network failure.)
 */
export const proxyRefused = error => error?.code === 'ERR_PROXY_TUNNEL' && finalStatus(error.statusCode);
// Internal: the server stopped honouring Range; fall back to one stream.
class RangeLost extends Error {}

function retryable(error) {
  return error instanceof SegfetchError && !error.final &&
    ['download-http-status', 'download-stalled', 'download-network'].includes(error.code);
}

function classify(error, signal) {
  if (signal.aborted) return fail('download-aborted');
  if (error instanceof SegfetchError || error instanceof RangeLost) return error;
  if (proxyRefused(error)) return new SegfetchError('download-proxy-refused', true);
  return fail('download-network');
}

function plan(size, connections) {
  if (connections <= 1 || size < singleBelow) return null;
  const count = Math.max(1, Math.min(connections, Math.floor(size / minSegment)));
  const base = Math.floor(size / count);
  const segments = [];
  for (let i = 0, start = 0; i < count; i++) {
    const length = i === count - 1 ? size - start : base;
    segments.push([start, start + length - 1]);
    start += length;
  }
  return segments;
}

async function length(file) {
  try { return (await stat(file)).size; }
  catch (error) { if (error.code === 'ENOENT') return 0; throw error; }
}

async function fsyncPath(path) {
  const handle = await open(path, 'r');
  try { await handle.sync(); } finally { await handle.close(); }
}

// A file sink whose own failures are download-io. (A fs.WriteStream re-emits the network error that pipeline
// destroys it with, so its 'error' event cannot tell a reset connection from a full disk.)
function writer(file, flags) {
  const io = () => fail('download-io');
  let handle;
  return new Writable({
    construct(callback) { open(file, flags, 0o600).then(opened => { handle = opened; callback(); }, () => callback(io())); },
    async write(chunk, encoding, callback) {
      try {
        for (let at = 0; at < chunk.length;) at += (await handle.write(chunk, at, chunk.length - at)).bytesWritten;
        callback();
      } catch { callback(io()); }
    },
    destroy(error, callback) {
      if (!handle) return callback(error);
      handle.close().then(() => callback(error), () => callback(error ?? io()));
    },
  });
}

class Download {
  constructor(options) {
    const { urls, size, sha256, dest, connections = 10, maxSize = 256 * MiB, signal, onProgress,
      stallMs = 30_000, backoffMs = defaultBackoff, proxyEnv = process.env } = options;
    const list = (Array.isArray(urls) ? urls : [urls]).map(url => {
      const parsed = new URL(url);
      if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) throw new Error();
      return parsed;
    });
    if (!list.length || !Number.isSafeInteger(size) || size < 0 || typeof sha256 !== 'string' ||
        !/^[0-9a-f]{64}$/.test(sha256) || typeof dest !== 'string' || !dest || !Number.isSafeInteger(connections) ||
        connections < 1 || connections > 64 || !Number.isSafeInteger(stallMs) || stallMs < 1 ||
        !Number.isSafeInteger(maxSize) || !Array.isArray(backoffMs) ||
        !backoffMs.every(ms => Number.isSafeInteger(ms) && ms >= 0) || typeof proxyEnv !== 'object' || !proxyEnv) throw new Error();
    Object.assign(this, { urls: list, size, sha256, dest, connections, maxSize, onProgress, stallMs, backoffMs });
    this.agents = {};
    for (const { protocol } of list) this.agents[protocol] ??= requestAgent(protocol, { env: proxyEnv, maxSockets: connections + 1 });
    this.controller = new AbortController();
    this.signal = signal ? AbortSignal.any([signal, this.controller.signal]) : this.controller.signal;
    this.userSignal = signal;
    this.base = `${dest}.d`;
    this.dir = join(this.base, sha256);
    this.received = 0;
    this.samples = [];
    this.lastEmit = 0;
    this.started = Date.now();
    this.stats = { mode: 'single', segments: 1, connectionsOpened: 0, fetchedBytes: 0, resumedBytes: 0 };
  }

  aborted() { return !!this.userSignal?.aborted; }

  progress(bytes, force = false) {
    this.received += bytes;
    this.stats.fetchedBytes += Math.max(0, bytes);
    const now = Date.now();
    if (bytes > 0) this.samples.push([now, bytes]);
    while (this.samples.length && now - this.samples[0][0] > 5000) this.samples.shift();
    if (!this.onProgress || (!force && now - this.lastEmit < 200)) return;
    this.lastEmit = now;
    const windowBytes = this.samples.reduce((sum, [, n]) => sum + n, 0);
    const span = Math.max(1, Math.min(5000, now - this.started)) / 1000;
    try { this.onProgress({ received: this.received, total: this.size, bytesPerSecond: Math.round(windowBytes / span) }); }
    catch { /* a progress callback never breaks the download */ }
  }

  // One HTTP/1.1 request on its own TCP connection, with an idle timeout; resolves with the response head.
  request(url, headers, signal) {
    const transport = url.protocol === 'https:' ? https : http;
    return new Promise((resolve, reject) => {
      const req = transport.request(url, { method: 'GET', agent: this.agents[url.protocol], signal,
        headers: { 'accept-encoding': 'identity', 'user-agent': 'polyforge-segfetch/1', ...headers } });
      this.stats.connectionsOpened++;
      req.setTimeout(this.stallMs, () => req.destroy(fail('download-stalled')));
      req.once('error', reject);
      req.once('response', response => {
        // Body errors (stall, reset) surface on the response stream that pipeline reads.
        req.on('error', error => response.destroy(error));
        resolve(response);
      });
      req.end();
    });
  }

  status(response) {
    const code = response.statusCode;
    if (code >= 300 && code < 400) throw fail('download-redirect');
    if (code < 200 || code >= 300) throw statusFailure(code);
  }

  counter(limit, overflow) {
    let seen = 0;
    return new Transform({
      transform: (chunk, encoding, callback) => {
        seen += chunk.length;
        if (seen > limit) return callback(overflow());
        this.progress(chunk.length);
        callback(null, chunk);
      },
    });
  }

  async retrying(task, signal) {
    for (let failures = 0, origin = 0; ; origin++) {
      try { return await task(this.urls[origin % this.urls.length]); }
      catch (raw) {
        const error = classify(raw, signal);
        if (!retryable(error) || signal.aborted || failures >= this.backoffMs.length) throw signal.aborted && this.aborted() ? fail('download-aborted') : error;
        try { await delay(this.backoffMs[failures++], undefined, { signal }); }
        catch { throw this.aborted() ? fail('download-aborted') : error; }
      }
    }
  }

  // GET Range: bytes=0-0 → true only for 206 with total == size.
  async probe() {
    return this.retrying(async url => {
      const response = await this.request(url, { range: 'bytes=0-0' }, this.signal);
      response.destroy();
      this.status(response);
      if (response.statusCode !== 206) return false;
      const match = /^bytes 0-0\/(\d+)$/.exec(response.headers['content-range'] ?? '');
      return !!match && Number(match[1]) === this.size;
    }, this.signal);
  }

  async prepare(segments) {
    await mkdir(this.base, { recursive: true, mode: 0o700 });
    for (const name of await readdir(this.base)) {
      if (name !== this.sha256) await rm(join(this.base, name), { recursive: true, force: true });
    }
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    const state = { version: 1, size: this.size, sha256: this.sha256, segments };
    const wanted = JSON.stringify(state);
    let saved;
    try { saved = await readFile(join(this.dir, 'plan.json'), 'utf8'); } catch { saved = undefined; }
    if (saved?.trim() !== wanted) {
      for (const name of await readdir(this.dir)) await rm(join(this.dir, name), { recursive: true, force: true });
      await writeFile(join(this.dir, 'plan.json'), `${wanted}\n`, { mode: 0o600 });
    }
  }

  async segment(index, [start, end], signal) {
    const file = join(this.dir, String(index));
    const total = end - start + 1;
    let have = await length(file);
    if (have > total) { await truncate(file, 0); have = 0; }
    this.stats.resumedBytes += have;
    this.received += have;
    await this.retrying(async url => {
      const done = await length(file);
      if (done >= total) return;
      const from = start + done;
      const response = await this.request(url, { range: `bytes=${from}-${end}` }, signal);
      try { this.status(response); } catch (error) { response.destroy(); throw error; }
      const match = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(response.headers['content-range'] ?? '');
      const want = end - from + 1;
      if (response.statusCode !== 206 || !match || Number(match[1]) !== from || Number(match[2]) !== end ||
          Number(match[3]) !== this.size ||
          (response.headers['content-length'] !== undefined && Number(response.headers['content-length']) !== want)) {
        response.destroy();
        throw new RangeLost();
      }
      await pipeline(response, this.counter(want, () => new RangeLost()), writer(file, 'a'), { signal });
      if (await length(file) !== total) throw fail('download-network');
    }, signal);
  }

  async segmented(segments) {
    this.stats.mode = 'segmented';
    this.stats.segments = segments.length;
    await this.prepare(segments);
    const inner = new AbortController();
    const signal = AbortSignal.any([this.signal, inner.signal]);
    let first;
    const results = await Promise.allSettled(segments.map((range, i) => this.segment(i, range, signal).catch(error => {
      first ??= error;
      inner.abort();
      throw error;
    })));
    if (results.some(result => result.status === 'rejected')) {
      if (this.aborted()) throw fail('download-aborted');
      throw first;
    }
    this.stats.transferMs = Date.now() - this.started;
    // Join in order while hashing.
    const out = join(this.dir, 'out');
    const hash = createHash('sha256');
    const sink = writer(out, 'w');
    try {
      for (let i = 0; i < segments.length; i++) {
        for await (const chunk of createReadStream(join(this.dir, String(i)), { signal: this.signal })) {
          hash.update(chunk);
          if (!sink.write(chunk)) await once(sink, 'drain');
        }
      }
      await new Promise((resolve, reject) => { sink.once('error', reject); sink.end(resolve); });
    } catch (error) {
      sink.destroy();
      if (this.aborted()) throw fail('download-aborted');
      throw fail('download-io');
    }
    return { file: out, digest: hash.digest('hex') };
  }

  async single() {
    this.stats.mode = 'single';
    this.stats.segments = 1;
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    const file = join(this.dir, 'stream');
    let digest;
    await this.retrying(async url => {
      this.progress(-this.received);
      const response = await this.request(url, {}, this.signal);
      try { this.status(response); } catch (error) { response.destroy(); throw error; }
      const declared = response.headers['content-length'];
      if (response.statusCode !== 200 || declared !== undefined && Number(declared) !== this.size) {
        response.destroy();
        throw response.statusCode !== 200 ? statusFailure(response.statusCode) : fail('download-size-mismatch');
      }
      const hash = createHash('sha256');
      const tap = new Transform({ transform(chunk, encoding, callback) { hash.update(chunk); callback(null, chunk); } });
      await pipeline(response, this.counter(this.size, () => fail('download-size-mismatch')), tap, writer(file, 'w'), { signal: this.signal });
      if (await length(file) !== this.size) throw fail(declared === undefined ? 'download-size-mismatch' : 'download-network');
      digest = hash.digest('hex');
    }, this.signal);
    this.stats.transferMs = Date.now() - this.started;
    return { file, digest };
  }

  async commit({ file, digest }) {
    if (await length(file) !== this.size) throw fail('download-size-mismatch');
    if (digest !== this.sha256) throw fail('download-digest-mismatch');
    try {
      await fsyncPath(file);
      await rename(file, this.dest);
      await fsyncPath(dirname(this.dest));
    } catch { throw fail('download-io'); }
    await rm(this.base, { recursive: true, force: true }).catch(() => {});
  }

  async run() {
    if (this.size > this.maxSize) throw fail('download-too-large');
    if (this.aborted()) throw fail('download-aborted');
    try {
      let result;
      const segments = plan(this.size, this.connections);
      if (segments && await this.probe()) {
        try { result = await this.segmented(segments); }
        catch (error) {
          if (!(error instanceof RangeLost)) throw error;
          await rm(this.base, { recursive: true, force: true });
          this.progress(-this.received);
        }
      }
      result ??= await this.single();
      try { await this.commit(result); }
      catch (error) {
        if (!['download-digest-mismatch', 'download-size-mismatch'].includes(error.code)) throw error;
        // Delete everything; one more plain stream; a second mismatch fails.
        await rm(this.base, { recursive: true, force: true });
        this.progress(-this.received);
        await this.commit(await this.single());
      }
      this.progress(0, true);
      return { ...this.stats, ms: Date.now() - this.started };
    } catch (error) {
      const code = this.aborted() ? 'download-aborted' : error instanceof SegfetchError ? error.code : error?.syscall ? 'download-io' : 'download-network';
      if (code === 'download-digest-mismatch' || code === 'download-size-mismatch') await rm(this.base, { recursive: true, force: true }).catch(() => {});
      throw fail(code);
    } finally {
      this.controller.abort();
      for (const agent of Object.values(this.agents)) agent.destroy();
    }
  }
}

/**
 * Download one file to `dest`, verified against `size` and `sha256` (from a signed manifest or a pinned value).
 * Resolves with stats `{mode, segments, connectionsOpened, fetchedBytes, resumedBytes, transferMs, ms}`; rejects with a
 * SegfetchError whose `code` is one of `reasons`. `dest` is written only by the final rename.
 *
 * @param {{urls: string|string[], size: number, sha256: string, dest: string, connections?: number, maxSize?: number,
 *   signal?: AbortSignal, onProgress?: (p: {received: number, total: number, bytesPerSecond: number}) => void,
 *   stallMs?: number, backoffMs?: number[], proxyEnv?: object}} options  `proxyEnv`: where the proxy variables are read
 *   (default process.env), see requestAgent
 */
export async function segfetch(options) {
  let download;
  try { download = new Download(options ?? {}); }
  catch (error) { throw error instanceof SegfetchError ? error : fail('download-input-invalid'); }
  return download.run();
}

// CLI: node segfetch.mjs <url> <size> <sha256> <dest> [connections]. Exit 0 with one JSON stats line;
// exit 1 with the reason code as the last stderr line.
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1] && basename(process.argv[1]) === 'segfetch.mjs') {
  const [url, size, sha256, dest, connections = '10'] = process.argv.slice(2);
  let last = 0;
  segfetch({ urls: [url], size: Number(size), sha256, dest, connections: Number(connections), maxSize: 4096 * MiB,
    onProgress: p => {
      if (Date.now() - last < 1000 && p.received !== p.total) return;
      last = Date.now();
      process.stderr.write(`progress ${p.received}/${p.total} ${p.bytesPerSecond} B/s\n`);
    } }).then(stats => { process.stdout.write(`${JSON.stringify(stats)}\n`); },
    error => { process.stderr.write(`${error.code ?? 'download-network'}\n`); process.exitCode = 1; });
}
