// client.ts — the shared HTTP client for the AIHub server (polyforge#286
// dev.29 B3; Go: internal/polyforge/aihubclient, frozen as the conformance
// oracle conformance/go/oracle/aihubclient). The station's engine (session
// claim/attach/end, the machine face, leases), its data-plane proxy
// (forward) and the CLI verbs use it.
//
// It is held to the Go client request for request and result for result
// (conformance/tables/aihubclient-vectors.json; the live comparison in
// test/aihub-live.test.ts): the same method, request URI, headers and body
// bytes on the wire — net/http's own additions included (Accept-Encoding:
// gzip with transparent decompression, Content-Length: 0 on a bodiless
// POST/PUT/PATCH, the redirect policy: 301/302/303 turn into a bodiless GET,
// 307/308 resend, the credential is dropped on a cross-host hop, a Referer
// is added, ten hops at most) — the same Ed25519 machine signature, the
// same 32 MiB answer bound and 60 s client timeout, and the same mapping of
// a non-2xx answer to an api.Error: the server's envelope, else
// HTTP-<status> with the first 200 runes of the body.
//
// Answers: a "raw" method answers the server's JSON value byte for byte
// (whitespace around it cut, as json.RawMessage keeps it; null for an empty
// body) so `--json` hands it through verbatim; a typed method decodes with
// the contract's Go-semantics decoder. Errors: AihubError (a typed refusal,
// api.Error), AihubTransportError (the request did not complete),
// AihubDecodeError (a 2xx answer that is not the expected JSON).
//
// Reachability: station code and the CLI's own process only. A step agent
// holds no AIHub key (AGENTS.md "No aihub credentials in step agents") and
// reaches AIHub only through the station.

import type { IncomingMessage } from 'node:http';
import type { KeyObject } from 'node:crypto';
import { api, decode, go, GoRawJSON, GoTyped as GoTypedBody, marshal, ERROR_CODES, type GoType } from '../contract/index.ts';
import { goDecodeUTF8, truncateRunes } from '../gostd/text.ts';
import { asPfError, PfError } from '../errors/index.ts';
import { HEADER_MACHINE_ID, HEADER_NONCE, HEADER_SIGNATURE, HEADER_TIMESTAMP, newNonce, sign } from '../machinesign/index.ts';
import {
  canonicalHeaderKey,
  GoValues,
  parseRequestURL,
  pathEscape,
  pathUnescape,
  queryEscape,
  requestURI,
  resolveReference,
  urlString,
  type RequestURL,
} from '../gostd/url.ts';
import { formatDuration } from '../gostd/duration.ts';
import { contentFactsOf } from '../workflow/analysis.ts';
import { CreateWorkItemRequest, WorkItemEvent, type FleetLiveQuery, type FollowupFilter, type MemorySearch, type NoteFilter, type WorkItemFilter } from './types.ts';

/** The answer bound (Go: io.LimitReader 32 MiB): a longer answer is cut, not refused. */
export const MAX_ANSWER_BYTES = 32 << 20;
/** The client timeout (Go: http.Client{Timeout: 60 s}), redirects and the answer's body included. */
export const DEFAULT_TIMEOUT_MS = 60_000;
/** The content excerpt length a keyword search asks for. */
export const SEARCH_EXCERPT_RUNES = 120;
/** The children page a children list names (the server clamps to its own maximum). */
const LIST_CHILDREN_LIMIT = 1000;
const MAX_REDIRECTS = 10;

/** A typed refusal: the server's api.Error envelope, or the status-synthesized HTTP-<status>. */
export class AihubError extends PfError {
  constructor(code: string, detail: string, extra?: GoRawJSON) {
    super(code, detail, extra);
    this.name = 'AihubError';
  }
}

/** The request did not complete (connect, timeout, abort, a malformed URL, a broken body); Go's *url.Error. */
export class AihubTransportError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'AihubTransportError';
  }
}

/** A 2xx answer that is not the JSON the call expects (Go: json.Unmarshal's error). */
export class AihubDecodeError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'AihubDecodeError';
  }
}

export interface ClientOptions {
  /** extra request headers stamped on every call (the CLI's station-mediated client routes with X-PF-Profile) */
  header?: Record<string, string | string[]>;
  /** the client timeout; default 60 s */
  timeoutMs?: number;
  /** the signing clock, unix milliseconds (tests pin it) */
  now?: () => number;
  /** the nonce source of the lease bodies and the machine signature (tests pin it); default machinesign's newNonce */
  nonce?: () => string;
  /**
   * the exchange's carrier (Go: http.Client.Transport); default: TCP/TLS by
   * node:http/node:https, imported on the first call (bin/pf never loads
   * node:http — the CLI plugs its station-socket transport in here)
   */
  transport?: HubTransport;
}

/**
 * One HTTP exchange as net/http's Transport writes it: the client has
 * already decided every header (Host first, Content-Length, its own
 * Accept-Encoding) and the request URI; a transport only carries the bytes
 * and reads the answer.
 */
export interface HubExchange {
  method: string;
  /** "http" | "https" */
  scheme: string;
  /** the URL's host name and port ("" = the scheme's default): where a TCP transport dials */
  hostname: string;
  port: string;
  /** the request line's target (a binary string: UTF-8 bytes as latin1) */
  requestURI: string;
  /** the header lines in write order, flat [name, value, name, value, …] (binary strings); Host first */
  headers: string[];
  body: Buffer | null;
  /** the client added Accept-Encoding: gzip itself: a gzip answer is decoded transparently (Go's DisableCompression=false) */
  gzip: boolean;
  /** the client timeout and the caller's abort, combined */
  signal: AbortSignal;
}

/** The answer of one exchange: status, headers (lower-cased names), and the body content-decoded and cut at MAX_ANSWER_BYTES. */
export interface HubAnswer {
  status: number;
  headers: Record<string, string[]>;
  body: Buffer;
}

/** The pluggable carrier of an AihubClient's exchanges (Go: http.RoundTripper). A rejection is a transport failure (its cause kept). */
export interface HubTransport {
  send(x: HubExchange): Promise<HubAnswer>;
}

/**
 * The default carrier: TCP or TLS by node:http/node:https, the answer read
 * as net/http's Transport reads it (transparent gzip when the client asked
 * for it, cut at MAX_ANSWER_BYTES). The modules are imported on the first
 * exchange, so a process that plugs its own transport never loads them.
 */
// One keep-alive agent per scheme: node's global agent's settings (keep-alive, lifo, a 5 s idle timeout) but one idle
// connection a host. A station holds one call open at all times (the inbox long-poll), so a burst of concurrent calls
// (the schedules beside the heartbeat) leaves it at two connections, the bound the leak probe holds it to.
export const MaxIdleConnsPerHost = 1;
const agents = new Map<string, unknown>();

export const httpTransport: HubTransport = {
  async send(x: HubExchange): Promise<HubAnswer> {
    const mod = x.scheme === 'https' ? await import('node:https') : await import('node:http');
    const { request } = mod;
    let agent = agents.get(x.scheme) as InstanceType<typeof mod.Agent> | undefined;
    if (agent === undefined) {
      agent = new mod.Agent({ keepAlive: true, scheduling: 'lifo', timeout: 5000, maxFreeSockets: MaxIdleConnsPerHost });
      agents.set(x.scheme, agent);
    }
    const createGunzip = x.gzip ? (await import('node:zlib')).createGunzip : null;
    const req = request({
      protocol: x.scheme + ':',
      hostname: x.hostname,
      port: x.port || undefined,
      method: x.method,
      path: x.requestURI,
      headers: x.headers as unknown as Record<string, string>,
      signal: x.signal,
      agent,
    });
    return new Promise<HubAnswer>((resolve, reject) => {
      req.on('error', reject);
      req.on('response', (res: IncomingMessage) => {
        const headers = res.headersDistinct as Record<string, string[]>;
        let stream: NodeJS.ReadableStream = res;
        let gz: NodeJS.ReadWriteStream & { destroy(): void } | null = null;
        if (createGunzip && (headers['content-encoding']?.[0] ?? '').toLowerCase() === 'gzip') {
          gz = createGunzip();
          res.pipe(gz);
          stream = gz;
        }
        const chunks: Buffer[] = [];
        let size = 0;
        let rawSeen = 0;
        let done = false;
        const finish = (err?: Error) => {
          if (done) return;
          done = true;
          if (err) {
            // an empty gzip body reads as no body (Go's gzipReader answers io.EOF)
            if (gz && rawSeen === 0) return resolve({ status: res.statusCode ?? 0, headers, body: Buffer.alloc(0) });
            res.destroy();
            return reject(err);
          }
          resolve({ status: res.statusCode ?? 0, headers, body: Buffer.concat(chunks, size) });
        };
        res.on('data', (c: Buffer) => (rawSeen += c.length));
        res.on('error', finish);
        stream.on('error', (e: Error) => finish(e));
        stream.on('data', (c: Buffer) => {
          if (done) return;
          const room = MAX_ANSWER_BYTES - size;
          if (c.length >= room) {
            chunks.push(c.subarray(0, room));
            size += room;
            finish();
            res.destroy();
            gz?.destroy();
            return;
          }
          chunks.push(c);
          size += c.length;
        });
        stream.on('end', () => finish());
      });
      req.end(x.body ?? undefined);
    });
  },
};

/**
 * An answer read whole by a carrier of its own (the CLI's station socket):
 * the body content-decoded as net/http does — gunzipped when the client
 * asked for gzip and the answer says gzip (an empty gzip body is no body),
 * node:zlib imported only then — and cut at MAX_ANSWER_BYTES.
 */
export async function decodeAnswer(status: number, headers: Record<string, string[]>, raw: Buffer, gzip: boolean): Promise<HubAnswer> {
  let body = raw;
  if (gzip && (headers['content-encoding']?.[0] ?? '').toLowerCase() === 'gzip') {
    if (raw.length === 0) return { status, headers, body: Buffer.alloc(0) };
    const { createGunzip } = await import('node:zlib');
    body = await new Promise<Buffer>((resolve, reject) => {
      const gz = createGunzip();
      const chunks: Buffer[] = [];
      let size = 0;
      let done = false;
      gz.on('data', (c: Buffer) => {
        if (done) return;
        chunks.push(c);
        size += c.length;
        if (size >= MAX_ANSWER_BYTES) {
          done = true;
          gz.destroy();
          resolve(Buffer.concat(chunks, size));
        }
      });
      gz.on('error', (e) => !done && ((done = true), reject(e)));
      gz.on('end', () => !done && ((done = true), resolve(Buffer.concat(chunks, size))));
      gz.end(raw);
    });
  }
  return { status, headers, body: body.length > MAX_ANSWER_BYTES ? body.subarray(0, MAX_ANSWER_BYTES) : body };
}

export interface CallOptions {
  /** bounds this call below the client timeout (Go: DoContext's ctx) */
  signal?: AbortSignal;
  /**
   * forward only: also sign the request with the machine identity (the X-PF-* headers over the body as sent) — a
   * create whose source the station stamped; no identity loaded, no signature.
   */
  sign?: boolean;
}

/** An answer as forward relays it: status, Content-Type and body, unchanged. */
export interface Forwarded {
  status: number;
  contentType: string;
  body: Buffer;
}

type Answer = HubAnswer;

/** Go's http.Header: canonical key → values. */
type Header = Map<string, string[]>;

function hset(h: Header, k: string, v: string): void {
  h.set(canonicalHeaderKey(k), [v]);
}
function hadd(h: Header, k: string, v: string): void {
  const key = canonicalHeaderKey(k);
  const vs = h.get(key);
  if (vs) vs.push(v);
  else h.set(key, [v]);
}
function hget(h: Header | Record<string, string[]>, k: string): string {
  const vs = h instanceof Map ? h.get(canonicalHeaderKey(k)) : h[k.toLowerCase()];
  return vs?.[0] ?? '';
}

/** A string's UTF-8 bytes as a binary (latin1) string: Node writes request lines and headers latin1. */
const binary = (s: string): string => Buffer.from(s, 'utf8').toString('latin1');

/** stripPassword: a URL for an error message, a userinfo password masked. */
function errURL(u: RequestURL): string {
  const s = urlString(u);
  const at = u.authority.lastIndexOf('@');
  const colon = u.authority.indexOf(':');
  if (at < 0 || colon < 0 || colon > at) return s;
  return s.replace(u.authority.slice(0, at + 1), u.authority.slice(0, colon) + ':***@');
}

/** Go's urlErrorOp: "Get", "Post", ... */
function op(method: string): string {
  if (method === '') return 'Get';
  return method[0] + method.slice(1).toLowerCase();
}

const JSON_WS = new Set([0x20, 0x09, 0x0a, 0x0d]);

/** json.RawMessage of a 2xx body: the JSON value's bytes (validated), surrounding whitespace cut. */
function rawJSON(data: Buffer): Buffer {
  try {
    decode(go.raw, goDecodeUTF8(data));
  } catch (e) {
    throw new AihubDecodeError((e as Error).message, { cause: e });
  }
  let a = 0;
  let b = data.length;
  while (a < b && JSON_WS.has(data[a]!)) a++;
  while (b > a && JSON_WS.has(data[b - 1]!)) b--;
  return data.subarray(a, b);
}

/** json.Unmarshal of a 2xx body into a T (an empty body leaves T's zero value). */
function decodeAs<T>(t: GoType<T>, data: Buffer): T {
  if (data.length === 0) return (t.kind === 'struct' ? {} : null) as T;
  try {
    const v = decode(t, goDecodeUTF8(data));
    return (v === undefined && t.kind === 'struct' ? {} : v) as T;
  } catch (e) {
    throw new AihubDecodeError((e as Error).message, { cause: e });
  }
}

/** A non-2xx answer as an api.Error: the typed envelope when present, a status-synthesized code otherwise. */
function typedError(status: number, data: Buffer): AihubError {
  let ae: api.Error | undefined;
  try {
    ae = decode(api.Error, goDecodeUTF8(data));
  } catch {
    ae = undefined;
  }
  if (ae && ae.code) return new AihubError(ae.code, ae.detail ?? '', ae.extra instanceof GoRawJSON ? ae.extra : undefined);
  return new AihubError(`HTTP-${status}`, `HTTP ${status}: ${goDecodeUTF8(truncateRunes(data, 200))}`);
}

/**
 * escapeWorkItemRef: one work-item reference (an id or a "<project>#<seq>"
 * slug) as a single path segment; a pre-encoded spelling is decoded once
 * first (the proxy forwards the escaped path byte for byte), a malformed
 * escape stays literal and is escaped normally.
 */
export function escapeWorkItemRef(ref: string): string {
  let b: Uint8Array;
  try {
    b = pathUnescape(ref);
  } catch {
    b = Buffer.from(ref, 'utf8');
  }
  return pathEscape(b);
}

/** WorkItemFilter.pathAt: the filter's query on a list route. */
function filterPath(base: string, f: WorkItemFilter): string {
  const q = new GoValues();
  for (const [k, v] of [
    ['project', f.project],
    ['status', f.status],
    ['bundle', f.bundle],
    ['parent', f.parent],
    ['after', f.after],
    ['mine', f.mine],
    ['source', f.source],
    ['milestone', f.milestone],
  ] as const) {
    if (v) q.set(k, v);
  }
  for (const a of f.attrs ?? []) q.add('attr', a);
  if ((f.limit ?? 0) > 0) q.set('limit', String(f.limit));
  return base + '?' + q.encode();
}

/** The fleet's live view path: its set parameters, sorted; none, no query. */
function fleetLivePath(f: FleetLiveQuery): string {
  const q = new GoValues();
  for (const [k, v] of [
    ['project', f.project],
    ['mine', f.mine],
    ['machine', f.machine],
  ] as const) {
    if (v) q.set(k, v);
  }
  const enc = q.encode();
  return '/api/v1/fleet/live' + (enc ? '?' + enc : '');
}

const WorkItems = go.struct<{ items?: api.WorkItem[] | null }>('aihubclient.items', () => [go.field('items', go.slice(api.WorkItem))]);
/**
 * The ready queue's items view (polyforge#295): each row is the work item
 * less its content and attrs, plus the content facts AIHub read off the
 * content; `view` echoes the view applied (absent from an AIHub that does
 * not know the parameter — it answers the three-segment queue, full rows).
 */
type ReadyRowWire = api.WorkItem & {
  content_facts?: api.ContentFacts; waited_by?: number; required_capabilities?: string[] | null; claim_for?: string;
  components?: string[] | null; foundational?: boolean; held_by?: string;
};
const ReadyRow = go.struct<ReadyRowWire>('aihubclient.readyRow', () => [
  ...api.WorkItem.fields!(),
  go.field('content_facts', api.ContentFacts),
  go.field('waited_by', go.int),
  go.field('required_capabilities', go.slice(go.string)),
  go.field('claim_for', go.string, 'omitempty'),
  go.field('components', go.slice(go.string)),
  go.field('foundational', go.bool),
  go.field('held_by', go.string, 'omitempty'),
]);
const ReadyRows = go.struct<{ view?: string; items?: ReadyRowWire[] | null }>('aihubclient.readyRows', () => [
  go.field('view', go.string),
  go.field('items', go.slice(ReadyRow)),
]);

/** One executable ready-queue row and the facts of its content (the auto-pull's acceptance and analysis checks). */
export interface ReadyItem {
  item: api.WorkItem;
  facts: api.ContentFacts;
  /**
   * the claim facts: how many wait on it, the capabilities a claiming host must declare, and why AIHub would refuse the
   * asking machine's claim now ('' = nothing holds it)
   */
  claim: { waitedBy: number; capabilities: string[]; heldBy: string };
  /** the analysis facts its analysis round wrote; absent when none were written */
  analysis?: AnalysisFacts;
}

/** What a ticket's analysis round found: its components ("<repo>:<component>") and whether it is foundational. */
export interface AnalysisFacts {
  components: string[];
  foundational: boolean;
}
const AnalysisFactsWrite = go.struct<AnalysisFacts & { nonce?: string }>('aihubclient.analysisFactsWrite', () => [
  go.field('components', go.slice(go.string)),
  go.field('foundational', go.bool),
  go.field('nonce', go.string, 'omitempty'),
]);

const Events = go.struct<{ attrs?: { events?: WorkItemEvent[] | null } }>('aihubclient.events', () => [
  go.field('attrs', go.struct('aihubclient.eventsAttrs', () => [go.field('events', go.slice(WorkItemEvent))])),
]);

const p = pathEscape;
const wi = escapeWorkItemRef;

/** One AIHub server's client. */
export class AihubClient {
  readonly baseURL: string;
  /** extra headers stamped on every call (canonical keys) */
  readonly header: Header = new Map();
  /** the station's cross-machine identity; a null key = the machine face refuses (AUTH-401) */
  machineID = '';
  machineKey: KeyObject | null = null;
  #apiKey: string;
  readonly #timeoutMs: number;
  readonly #transport: HubTransport;
  readonly #now: () => number;
  readonly #nonce: () => string;

  constructor(baseURL: string, apiKey = '', opts: ClientOptions = {}) {
    this.baseURL = baseURL;
    this.#apiKey = apiKey;
    for (const [k, v] of Object.entries(opts.header ?? {})) for (const x of Array.isArray(v) ? v : [v]) hadd(this.header, k, x);
    this.#timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.#transport = opts.transport ?? httpTransport;
    this.#now = opts.now ?? Date.now;
    this.#nonce = opts.nonce ?? newNonce;
  }

  /** The credential every later request carries (a same-identity key rotation). */
  get apiKey(): string {
    return this.#apiKey;
  }
  setAPIKey(key: string): void {
    this.#apiKey = key;
  }

  /** Binds the station's Ed25519 key and machine id to this client. */
  setMachineIdentity(machineID: string, key: KeyObject): void {
    this.machineID = machineID;
    this.machineKey = key;
  }

  // ---- the transport ------------------------------------------------------

  /** stamp: the credential (when held) and the extra headers. */
  #stamp(): Header {
    const h: Header = new Map();
    if (this.#apiKey !== '') hset(h, 'Authorization', 'Bearer ' + this.#apiKey);
    for (const [k, vs] of this.header) for (const v of vs) hadd(h, k, v);
    return h;
  }

  /** One request through Go's http.Client policy: redirects, the timeout, gzip, the answer bound. */
  async #roundTrip(method: string, path: string, body: Buffer | null, header: Header, signal?: AbortSignal): Promise<Answer> {
    const signals = [AbortSignal.timeout(this.#timeoutMs)];
    if (signal) signals.push(signal);
    const sig = AbortSignal.any(signals);
    let url: RequestURL;
    try {
      url = parseRequestURL(this.baseURL + path);
    } catch (e) {
      throw new AihubTransportError(`parse ${JSON.stringify(this.baseURL + path)}: ${(e as Error).message}`, { cause: e });
    }
    const first = url;
    let curMethod = method;
    let includeBody = true;
    let stripSensitive = false;
    let hdr = header;
    let hops = 0;
    for (;;) {
      let ans: Answer;
      try {
        ans = await this.#send(curMethod, url, includeBody ? body : null, hdr, sig);
      } catch (e) {
        const why = sig.aborted
          ? signal?.aborted
            ? 'context canceled'
            : 'context deadline exceeded (Client.Timeout exceeded while awaiting headers)'
          : (e as Error).message;
        throw new AihubTransportError(`${op(method)} ${JSON.stringify(errURL(url))}: ${why}`, { cause: e });
      }
      hops++;
      // redirectBehavior
      let nextMethod = curMethod;
      if (ans.status === 301 || ans.status === 302 || ans.status === 303) {
        if (curMethod !== 'GET' && curMethod !== 'HEAD') nextMethod = 'GET';
        includeBody = false;
      } else if (ans.status !== 307 && ans.status !== 308) {
        return ans;
      }
      const loc = hget(ans.headers, 'location');
      if (loc === '') return ans;
      let next: RequestURL;
      try {
        next = resolveReference(url, loc);
      } catch (e) {
        throw new AihubTransportError(`${op(method)} ${JSON.stringify(errURL(url))}: failed to parse Location header ${JSON.stringify(loc)}: ${(e as Error).message}`, { cause: e });
      }
      if (!stripSensitive && first.host !== next.host && !isDomainOrSubdomain(next.hostname, first.hostname)) stripSensitive = true;
      // makeHeadersCopier: the initial request's headers, less the sensitive ones on a
      // cross-host hop and the body's own once the body is dropped
      const copied: Header = new Map();
      for (const [k, vs] of header) {
        const sensitive = ['Authorization', 'Www-Authenticate', 'Cookie', 'Cookie2', 'Proxy-Authorization', 'Proxy-Authenticate'].includes(k);
        const bodyHeader = ['Content-Encoding', 'Content-Language', 'Content-Location', 'Content-Type'].includes(k);
        if (!(sensitive && stripSensitive) && !(bodyHeader && !includeBody)) copied.set(k, vs);
      }
      if (!(url.scheme === 'https' && next.scheme === 'http')) {
        const explicit = hget(copied, 'Referer');
        hset(copied, 'Referer', explicit || urlString(url));
      }
      if (hops >= MAX_REDIRECTS) throw new AihubTransportError(`${op(method)} ${JSON.stringify(loc)}: stopped after 10 redirects`);
      curMethod = nextMethod;
      url = next;
      hdr = copied;
    }
  }

  /** One HTTP exchange: the request as net/http's Transport writes it, handed to the transport. */
  #send(method: string, url: RequestURL, body: Buffer | null, header: Header, signal: AbortSignal): Promise<Answer> {
    // Node adds no Host to an array of headers: the URL's host, as net/http writes it (an empty port dropped)
    const flat: string[] = ['Host', binary(url.host.endsWith(':') ? url.host.slice(0, -1) : url.host)];
    let ae = false;
    let range = false;
    for (const [k, vs] of header) {
      if (k === 'Accept-Encoding') ae = true;
      if (k === 'Range') range = true;
      for (const v of vs) flat.push(k, binary(v.replace(/[\r\n]/g, ' ')));
    }
    if (body && body.length > 0) flat.push('Content-Length', String(body.length));
    else if (method === 'POST' || method === 'PUT' || method === 'PATCH') flat.push('Content-Length', '0');
    const gzip = !ae && !range && method !== 'HEAD';
    if (gzip) flat.push('Accept-Encoding', 'gzip');
    return this.#transport.send({
      method,
      scheme: url.scheme,
      hostname: url.hostname,
      port: url.port,
      requestURI: binary(requestURI(url)),
      headers: flat,
      body: body && body.length > 0 ? body : null,
      gzip,
      signal,
    });
  }

  /** send: one authenticated request; the body (bounded) of a 2xx answer, a typed error otherwise. */
  async #call(method: string, path: string, body: unknown, opts?: CallOptions): Promise<Buffer> {
    const h = this.#stamp();
    let raw: Buffer | null = null;
    if (body !== undefined && body !== null) {
      raw = Buffer.from(marshal(go.any, body));
      hset(h, 'Content-Type', 'application/json');
    }
    const ans = await this.#roundTrip(method, path, raw, h, opts?.signal);
    if (ans.status < 200 || ans.status >= 300) throw typedError(ans.status, ans.body);
    return ans.body;
  }

  /** A raw-answer call: the JSON value's bytes, null for an empty body. */
  async #raw(method: string, path: string, body?: unknown, opts?: CallOptions): Promise<Buffer | null> {
    const data = await this.#call(method, path, body, opts);
    return data.length === 0 ? null : rawJSON(data);
  }

  /** A typed call. */
  async #typed<T>(t: GoType<T>, method: string, path: string, body?: unknown, opts?: CallOptions): Promise<T> {
    return decodeAs(t, await this.#call(method, path, body, opts));
  }

  // ---- the generic doors ---------------------------------------------------

  /**
   * Do: a request whose body is any JSON-encodable value (a GoTyped keeps
   * its Go type, a GoRawJSON is sent compacted; null/undefined is no body);
   * with out, the answer decoded as Go decodes it.
   */
  async do<T = undefined>(method: string, path: string, body?: unknown, out?: GoType<T>, opts?: CallOptions): Promise<T | undefined> {
    const data = await this.#call(method, path, body, opts);
    return out && data.length > 0 ? decodeAs(out, data) : undefined;
  }

  /** Do with a json.RawMessage out: the answer's JSON value byte for byte (null for an empty body). */
  doRaw(method: string, path: string, body?: unknown, opts?: CallOptions): Promise<Buffer | null> {
    return this.#raw(method, path, body, opts);
  }

  /**
   * forward: relays one raw request (path with query, body, content type)
   * with this client's credential; every HTTP answer, 4xx/5xx included, is a
   * result (the station's data-plane proxy primitive).
   */
  async forward(method: string, pathQuery: string, body: Uint8Array | null, contentType: string, opts?: CallOptions): Promise<Forwarded> {
    const h = this.#stamp();
    if (contentType !== '') hset(h, 'Content-Type', contentType);
    const raw = body && body.length > 0 ? Buffer.from(body) : null;
    if (opts?.sign === true && this.machineKey && this.machineID !== '') {
      const ts = Math.floor(this.#now() / 1000);
      hset(h, HEADER_MACHINE_ID, this.machineID);
      hset(h, HEADER_TIMESTAMP, String(ts));
      const nonce = this.#nonce();
      hset(h, HEADER_NONCE, nonce);
      let signPath: Uint8Array = Buffer.from(pathQuery.split('?')[0]!, 'utf8');
      try {
        signPath = pathUnescape(signPath);
      } catch {
        // a malformed escape is signed as written
      }
      hset(h, HEADER_SIGNATURE, sign(this.machineKey, method, signPath, raw ?? Buffer.alloc(0), ts, this.machineID, nonce));
    }
    const ans = await this.#roundTrip(method, pathQuery, raw, h, opts?.signal);
    return { status: ans.status, contentType: hget(ans.headers, 'content-type'), body: ans.body };
  }

  /** The machine face's signed request: the credential plus the four X-PF-* headers. */
  async #signed(method: string, path: string, body: unknown): Promise<Buffer> {
    const ans = await this.#signedAnswer(method, path, body);
    if (ans.status < 200 || ans.status >= 300) throw typedError(ans.status, ans.body);
    return ans.body;
  }

  /** The signed round trip's whole answer (status, headers, body), a refusal included. */
  async #signedAnswer(method: string, path: string, body: unknown): Promise<Answer> {
    if (!this.machineKey || this.machineID === '') throw new AihubError(ERROR_CODES.ErrAuthUnauthorized, 'machine identity is not loaded');
    const raw = body !== undefined && body !== null ? Buffer.from(marshal(go.any, body)) : Buffer.alloc(0);
    const ts = Math.floor(this.#now() / 1000);
    const h = this.#stamp();
    if (body !== undefined && body !== null) hset(h, 'Content-Type', 'application/json');
    hset(h, HEADER_MACHINE_ID, this.machineID);
    hset(h, HEADER_TIMESTAMP, String(ts));
    const nonce = this.#nonce();
    hset(h, HEADER_NONCE, nonce);
    // the server verifies the decoded request path: a slug escapes its '#' on the wire
    let signPath: Uint8Array = Buffer.from(path.split('?')[0]!, 'utf8');
    try {
      signPath = pathUnescape(signPath);
    } catch {
      // a malformed escape is signed as written
    }
    hset(h, HEADER_SIGNATURE, sign(this.machineKey, method, signPath, raw, ts, this.machineID, nonce));
    return this.#roundTrip(method, path, raw, h);
  }

  /**
   * createWorkItemStamped: the work-item create with the station's source stamp, signed with the machine identity so
   * AIHub takes the stamp (an unsigned create is filed human whatever it says).
   */
  createWorkItemStamped(req: CreateWorkItemRequest, source: string): Promise<Buffer | null> {
    return this.signedDoRaw('POST', '/api/v1/work-items', new GoTypedBody(CreateWorkItemRequest, { ...req, source }));
  }

  /** SignedDo with a raw out. */
  async signedDoRaw(method: string, path: string, body?: unknown): Promise<Buffer | null> {
    const data = await this.#signed(method, path, body);
    return data.length === 0 ? null : rawJSON(data);
  }


  async #signedTyped<T>(t: GoType<T>, method: string, path: string, body?: unknown): Promise<T> {
    return decodeAs(t, await this.#signed(method, path, body));
  }

  // ---- work items ----------------------------------------------------------

  getWorkItem(idOrSlug: string): Promise<api.WorkItem> {
    return this.#typed(api.WorkItem, 'GET', '/api/v1/work-items/' + wi(idOrSlug));
  }

  /** The work item's event history (the durable record of whether a ticket has run before). */
  async getWorkItemEvents(idOrSlug: string): Promise<WorkItemEvent[] | null> {
    const v = await this.#typed(Events, 'GET', '/api/v1/work-items/' + wi(idOrSlug) + '?include=events');
    return v.attrs?.events ?? null;
  }

  /** The ready queue's executable items, full rows (`pf doctor`'s project read; the auto-pull reads readyItems). */
  async queue(project: string): Promise<api.WorkItem[] | null> {
    return (await this.#typed(WorkItems, 'GET', '/api/v1/projects/' + p(project) + '/ready-queue')).items ?? null;
  }

  /**
   * The auto-pull's read of the ready queue (polyforge#295): ?view=items — the
   * executable segment alone, its rows without content but with AIHub's
   * content_facts. An AIHub that does not know the view answers the full
   * queue with no echo; its rows' facts are then read off their content
   * (the protocol's server-before-client negotiation, not a fallback).
   * With machine, each row's held_by is judged as that machine would claim (its executor's primary host only).
   */
  async readyItems(project: string, machine = ''): Promise<ReadyItem[]> {
    const q = new GoValues().set('view', 'items');
    if (machine !== '') q.set('machine', machine);
    const a = await this.#typed(ReadyRows, 'GET', '/api/v1/projects/' + p(project) + '/ready-queue?' + q.encode());
    const slim = a.view === 'items';
    return (a.items ?? []).map(({ content_facts, waited_by, required_capabilities, claim_for: _claimFor, components, foundational, held_by, ...item }) => ({
      item,
      facts: slim ? (content_facts ?? { acceptance: false, analysis: false, analysis_unconfirmed: false }) : contentFactsOf(item.content ?? ''),
      claim: { waitedBy: Number(waited_by ?? 0), capabilities: required_capabilities ?? [], heldBy: held_by ?? '' },
      ...(components ? { analysis: { components, foundational: foundational === true } } : {}),
    }));
  }

  createWorkItem(req: CreateWorkItemRequest): Promise<Buffer | null> {
    return this.#raw('POST', '/api/v1/work-items', new GoTypedBody(CreateWorkItemRequest, req));
  }

  /**
   * An idempotent create (req.idempotency_key set): the work item and whether it was filed now. An AIHub that does not
   * echo the key (it predates idempotent creates and files every time) is refused IDEMPOTENCY_ABSENT — the work item
   * it may just have filed is named in the refusal, so a caller never files twice in a loop.
   */
  async createWorkItemIdempotent(req: CreateWorkItemRequest, source = ''): Promise<{ workItem: api.WorkItem; created: boolean }> {
    if (!req.idempotency_key) throw new Error('createWorkItemIdempotent: the request carries no idempotency_key');
    let ans;
    if (source !== '') {
      // the station's stamp: signed with the machine identity, which alone makes AIHub take it
      ans = await this.#signedAnswer('POST', '/api/v1/work-items', new GoTypedBody(CreateWorkItemRequest, { ...req, source }));
    } else {
      const h = this.#stamp();
      hset(h, 'Content-Type', 'application/json');
      ans = await this.#roundTrip('POST', '/api/v1/work-items', Buffer.from(marshal(CreateWorkItemRequest, req)), h);
    }
    if (ans.status < 200 || ans.status >= 300) throw typedError(ans.status, ans.body);
    const workItem = decodeAs(api.WorkItem, ans.body);
    const echo = hget(ans.headers, 'x-pf-idempotency');
    if (echo !== 'created' && echo !== 'replayed') {
      throw new PfError(ERROR_CODES.ErrCoreConflict, `this AIHub keeps no idempotency keys (it filed ${workItem.slug || workItem.id} anyway): upgrade it`,
        new GoRawJSON(JSON.stringify({ reason: IDEMPOTENCY_ABSENT, work_item: workItem.id })));
    }
    return { workItem, created: echo === 'created' };
  }

  getWorkItemRaw(idOrSlug: string, events = false): Promise<Buffer | null> {
    return this.#raw('GET', '/api/v1/work-items/' + wi(idOrSlug) + (events ? '?include=events' : ''));
  }

  /** PATCH the whitelisted fields (goal, content, labels, priority, milestone, waiting_on, clean_pause, bundle_name). */
  patchWorkItem(id: string, body: Record<string, unknown> | null): Promise<Buffer | null> {
    return this.#raw('PATCH', '/api/v1/work-items/' + wi(id), new GoTypedBody(go.map(go.any), body));
  }

  /** Appends one comment (no edit, no delete). */
  addComment(id: string, req: api.AddCommentRequest): Promise<Buffer | null> {
    return this.#raw('POST', '/api/v1/work-items/' + wi(id) + '/comments', new GoTypedBody(api.AddCommentRequest, req));
  }

  cancelWorkItem(id: string): Promise<Buffer | null> {
    return this.#raw('POST', '/api/v1/work-items/' + wi(id) + '/cancel', {});
  }

  /** The hub's terminal verdict on a work item with no bundle. */
  wrapWorkItem(id: string, req: api.WrapRequest): Promise<Buffer | null> {
    return this.#raw('POST', '/api/v1/work-items/' + wi(id) + '/wrap', new GoTypedBody(api.WrapRequest, req));
  }

  /** limit 0 = the server's default cap. */
  listWorkItemsRaw(project: string, status: string, limit: number): Promise<Buffer | null> {
    return this.listWorkItemsFilteredRaw({ project, status, limit });
  }

  /** The children of parentID, newest first; a row whose parent_id is not parentID never enters the answer. */
  async listChildren(parentID: string): Promise<api.WorkItem[] | null> {
    const items = await this.listWorkItems({ parent: parentID, limit: LIST_CHILDREN_LIMIT });
    return items === null ? null : items.filter((w) => w.parent_id === parentID);
  }

  async listWorkItems(f: WorkItemFilter): Promise<api.WorkItem[] | null> {
    return (await this.#typed(WorkItems, 'GET', filterPath('/api/v1/work-items', f))).items ?? null;
  }

  listWorkItemsFilteredRaw(f: WorkItemFilter): Promise<Buffer | null> {
    return this.#raw('GET', filterPath('/api/v1/work-items', f));
  }

  /** The summary rows (an AIHub before the route answers CORE-404 — the caller's, never a fallback). */
  listWorkItemSummariesRaw(f: WorkItemFilter): Promise<Buffer | null> {
    return this.#raw('GET', filterPath('/api/v1/work-items/summary', f));
  }

  /** One top-level attrs key (workflow contract 1): signed, fenced by req.if. */
  writeAttrs(id: string, req: api.AttrsWriteRequest): Promise<api.WorkItem> {
    return this.#signedTyped(api.WorkItem, 'PATCH', '/api/v1/work-items/' + wi(id) + '/attrs', new GoTypedBody(api.AttrsWriteRequest, req));
  }

  readyQueueRaw(project: string): Promise<Buffer | null> {
    return this.#raw('GET', '/api/v1/projects/' + p(project) + '/ready-queue');
  }

  /**
   * The edge (blocking, blocked, kind) — "blocking blocks blocked" for blocks, "blocked fixes blocking" for fixes,
   * "blocked follows up blocking" for follows_up; answers blocked's dependency view.
   */
  addDependency(blocking: string, blocked: string, kind: string): Promise<Buffer | null> {
    return this.#raw('POST', '/api/v1/work-items/' + wi(blocked) + '/dependencies', { blocking_wi_id: blocking, kind });
  }

  removeDependency(blocking: string, blocked: string, kind: string): Promise<Buffer | null> {
    return this.#raw('DELETE', '/api/v1/work-items/' + wi(blocked) + '/dependencies/' + wi(blocking) + '/' + pathEscape(Buffer.from(kind, 'utf8')));
  }

  dependenciesRaw(idOrSlug: string): Promise<Buffer | null> {
    return this.#raw('GET', '/api/v1/work-items/' + wi(idOrSlug) + '/dependencies');
  }

  // ---- memories ------------------------------------------------------------

  /** The memory retrieval: a keyword search (each hit with a 120-rune excerpt) or, with no q, browse mode. */
  searchMemories(s: MemorySearch): Promise<Buffer | null> {
    const v = new GoValues();
    v.set('project', s.project);
    if (s.q) v.set('q', s.q);
    if (s.match) v.set('match', s.match);
    if (s.sort) v.set('sort', s.sort);
    if (s.after) v.set('after', s.after);
    v.set('excerpt', String(SEARCH_EXCERPT_RUNES));
    if (s.type) v.set('type', s.type);
    if (s.tags && s.tags.length > 0) v.set('tags', s.tags.join(','));
    if ((s.limit ?? 0) > 0) v.set('limit', String(s.limit));
    if (s.writerKind) v.set('writer_kind', s.writerKind);
    return this.#raw('GET', '/api/v1/memories/search?' + v.encode());
  }

  /** One memory's metadata (no content). */
  getMemory(id: string): Promise<Buffer | null> {
    return this.#raw('GET', '/api/v1/memories/' + p(id));
  }

  /** One memory's body: the bare text/markdown bytes, not JSON. */
  getMemoryContent(id: string): Promise<Buffer> {
    return this.#call('GET', '/api/v1/memories/' + p(id) + '?format=content', undefined);
  }

  // ---- admin -----------------------------------------------------------------

  createUser(req: api.UserCreateRequest): Promise<Buffer | null> {
    return this.#raw('POST', '/api/v1/users', new GoTypedBody(api.UserCreateRequest, req));
  }
  listUsers(): Promise<Buffer | null> {
    return this.#raw('GET', '/api/v1/users');
  }
  getUser(id: string): Promise<Buffer | null> {
    return this.#raw('GET', '/api/v1/users/' + p(id));
  }
  patchUser(id: string, req: api.UserPatchRequest): Promise<Buffer | null> {
    return this.#raw('PATCH', '/api/v1/users/' + p(id), new GoTypedBody(api.UserPatchRequest, req));
  }
  /** The member picker's search (an admin or a project maintainer). */
  searchUsers(q: string): Promise<Buffer | null> {
    return this.#raw('GET', '/api/v1/users/search?' + new GoValues().set('q', q).encode());
  }
  /** The calling key's own identity. */
  me(): Promise<Buffer | null> {
    return this.#raw('GET', '/api/v1/me');
  }
  createApiKey(req: api.APIKeyCreateRequest): Promise<Buffer | null> {
    return this.#raw('POST', '/api/v1/api-keys', new GoTypedBody(api.APIKeyCreateRequest, req));
  }
  listApiKeys(): Promise<Buffer | null> {
    return this.#raw('GET', '/api/v1/api-keys');
  }
  revokeApiKey(id: string): Promise<Buffer | null> {
    return this.#raw('DELETE', '/api/v1/api-keys/' + p(id));
  }
  createProject(req: api.ProjectCreateRequest): Promise<Buffer | null> {
    return this.#raw('POST', '/api/v1/projects', new GoTypedBody(api.ProjectCreateRequest, req));
  }
  /** The caller's readable projects; includeDeactivated adds the deactivated ones. */
  listProjects(includeDeactivated: boolean): Promise<Buffer | null> {
    return this.#raw('GET', '/api/v1/projects' + (includeDeactivated ? '?include_deactivated=1' : ''));
  }
  getProject(idOrName: string): Promise<Buffer | null> {
    return this.#raw('GET', '/api/v1/projects/' + p(idOrName));
  }
  patchProject(idOrName: string, req: api.ProjectPatchRequest): Promise<Buffer | null> {
    return this.#raw('PATCH', '/api/v1/projects/' + p(idOrName), new GoTypedBody(api.ProjectPatchRequest, req));
  }
  /** Hard-deletes a project (admin); dryRun runs the checks and writes nothing. */
  deleteProject(idOrName: string, dryRun: boolean): Promise<Buffer | null> {
    return this.#raw('DELETE', '/api/v1/projects/' + p(idOrName) + (dryRun ? '?dry_run=1' : ''));
  }
  deactivateProject(idOrName: string): Promise<Buffer | null> {
    return this.#raw('POST', '/api/v1/projects/' + p(idOrName) + '/deactivate');
  }
  restoreProject(idOrName: string): Promise<Buffer | null> {
    return this.#raw('POST', '/api/v1/projects/' + p(idOrName) + '/restore');
  }
  /** The on-demand snapshot. */
  backup(): Promise<Buffer | null> {
    return this.#raw('POST', '/api/v1/admin/backup', {});
  }

  // ---- machines --------------------------------------------------------------

  /** One signed machine heartbeat (upsert: the first one registers, presenting the key that signs it). */
  heartbeat(req: api.MachineHeartbeat): Promise<api.MachineHeartbeatResult> {
    return this.#signedTyped(api.MachineHeartbeatResult, 'POST', '/api/v1/machines/heartbeat', new GoTypedBody(api.MachineHeartbeat, req));
  }
  listMachinesRaw(): Promise<Buffer | null> {
    return this.#raw('GET', '/api/v1/machines');
  }
  /** The machines read face (an admin's key; any other is AUTH-403). */
  listMachines(): Promise<api.MachinesList> {
    return this.#typed(api.MachinesList, 'GET', '/api/v1/machines');
  }

  /**
   * The fleet's live view (polyforge#286 dev.31): the machines whose last
   * heartbeat summary AIHub keeps, each with the jobs the caller may read
   * (an AIHub before it answers CORE-404 — the caller's, never a fallback).
   */
  fleetLive(q: FleetLiveQuery): Promise<api.FleetLive> {
    return this.#typed(api.FleetLive, 'GET', fleetLivePath(q));
  }
  /** fleetLive's answer byte for byte (`--json`). */
  fleetLiveRaw(q: FleetLiveQuery): Promise<Buffer | null> {
    return this.#raw('GET', fleetLivePath(q));
  }

  /** Long-polls the signed holder feed; waitMs > 0 is sent as a Go duration. */
  inbox(faces: string, waitMs: number): Promise<api.MachineInbox> {
    let path = '/api/v1/machines/inbox?faces=' + queryEscape(faces);
    if (waitMs > 0) path += '&wait=' + formatDuration(BigInt(Math.round(waitMs * 1e6)));
    return this.#signedTyped(api.MachineInbox, 'GET', path);
  }

  /** Answers one pending query from the holder inbox. */
  async answerQuery(qid: string, body: api.QueryAnswerBody): Promise<void> {
    await this.#signed('POST', '/api/v1/queries/' + p(qid) + '/answer', new GoTypedBody(api.QueryAnswerBody, body));
  }

  /** Asks AIHub to relay a progress (or, with an artifact path, an artifact) query. */
  progressQuery(workItem: string, artifactPath: string): Promise<api.QueryAnswerBody> {
    const path = '/api/v1/work-items/' + wi(workItem) + (artifactPath !== '' ? '/artifact-query' : '/progress-query');
    return this.#signedTyped(api.QueryAnswerBody, 'POST', path, new GoTypedBody(api.ProgressQuery, { work_item: workItem, artifact_path: artifactPath }));
  }

  /** Names the caller's primary machine (one they operate); answers their identity. */
  setPrimaryMachine(machineID: string): Promise<Buffer | null> {
    return this.#raw('PUT', '/api/v1/machines/' + p(machineID) + '/primary');
  }

  /** The admin-only public-key rebind. */
  rekeyMachine(machineID: string, publicKey: string): Promise<Buffer | null> {
    return this.#raw('POST', '/api/v1/machines/' + p(machineID) + '/rekey', new GoTypedBody(api.RekeyRequest, { public_key: publicKey }));
  }

  // ---- sessions (the claim/attach/end CAS) -----------------------------------

  sessionClaim(req: api.SessionClaimRequest): Promise<api.SessionClaimResponse> {
    return this.#typed(api.SessionClaimResponse, 'POST', '/api/v1/work-items/' + wi(req.work_item_id ?? '') + '/claim', new GoTypedBody(api.SessionClaimRequest, req));
  }
  sessionAttach(workItem: string, req: api.SessionAttachRequest): Promise<api.SessionClaimResponse> {
    return this.#typed(api.SessionClaimResponse, 'POST', '/api/v1/work-items/' + wi(workItem) + '/session-attach', new GoTypedBody(api.SessionAttachRequest, req));
  }
  /** The recovery door; holderOffline is a writer's evidence that the holder went silent (AIHub checks it). */
  async forceEndSession(workItem: string, reason: string, holderOffline?: api.HolderOffline): Promise<void> {
    const req: api.ForceEndSessionRequest = holderOffline !== undefined ? { reason, holder_offline: holderOffline } : { reason };
    await this.#call('POST', '/api/v1/work-items/' + wi(workItem) + '/force-end-session', new GoTypedBody(api.ForceEndSessionRequest, req));
  }
  /** The compare-only holder check. */
  sessionVerify(workItem: string, sessionID: string): Promise<api.SessionVerifyResponse> {
    return this.#typed(api.SessionVerifyResponse, 'POST', '/api/v1/work-items/' + wi(workItem) + '/session-verify', new GoTypedBody(api.SessionVerifyRequest, { session_id: sessionID }));
  }
  /** The session-fenced terminal verdict (and the paused transition). */
  async sessionEnd(workItem: string, req: api.SessionEndRequest): Promise<void> {
    await this.#call('POST', '/api/v1/work-items/' + wi(workItem) + '/session-end', new GoTypedBody(api.SessionEndRequest, req));
  }
  /** A parked work item's exit (`pf resume`): to ready (another round) or to draft (a new direction). */
  resumeParkedWorkItem(idOrSlug: string, req: api.ResumeParkedRequest): Promise<Buffer | null> {
    return this.#raw('POST', '/api/v1/work-items/' + wi(idOrSlug) + '/resume-parked', new GoTypedBody(api.ResumeParkedRequest, req));
  }
  /** The preparation door: draft, needs_owner and ready move among themselves, compare-and-set on req.from. */
  /** A maintainer waives the known red the fix ticket carries, for a release, until an end. */
  waiveKnownRed(idOrSlug: string, req: api.KnownRedWaive): Promise<Buffer | null> {
    return this.#raw('POST', '/api/v1/work-items/' + wi(idOrSlug) + '/known-red/waive', new GoTypedBody(api.KnownRedWaive, req));
  }

  transitionWorkItem(idOrSlug: string, req: api.TransitionRequest): Promise<Buffer | null> {
    return this.#raw('POST', '/api/v1/work-items/' + wi(idOrSlug) + '/transition', new GoTypedBody(api.TransitionRequest, req));
  }

  // ---- messaging -------------------------------------------------------------

  sendMessage(req: api.SendMessage): Promise<Buffer | null> {
    return this.#raw('POST', '/api/v1/messages', new GoTypedBody(api.SendMessage, req));
  }
  listConversations(): Promise<Buffer | null> {
    return this.#raw('GET', '/api/v1/conversations');
  }
  getConversation(convID: string): Promise<Buffer | null> {
    return this.#raw('GET', '/api/v1/conversations/' + p(convID));
  }
  createGroup(req: api.CreateGroup): Promise<Buffer | null> {
    return this.#raw('POST', '/api/v1/conversations', new GoTypedBody(api.CreateGroup, req));
  }
  addGroupMembers(convID: string, members: string[] | null): Promise<Buffer | null> {
    return this.#raw('POST', '/api/v1/conversations/' + p(convID) + '/members', new GoTypedBody(api.AddMembers, { members }));
  }
  leaveGroup(convID: string): Promise<Buffer | null> {
    return this.#raw('POST', '/api/v1/conversations/' + p(convID) + '/leave');
  }
  deleteGroup(convID: string): Promise<Buffer | null> {
    return this.#raw('DELETE', '/api/v1/conversations/' + p(convID));
  }
  /** One project's member face: the caller's human co-members. */
  async projectContacts(project: string, opts?: CallOptions): Promise<api.ProjectMemberContact[] | null> {
    return (await this.#typed(api.ProjectMemberContacts, 'GET', '/api/v1/projects/' + p(project) + '/members', undefined, opts)).contacts ?? null;
  }
  /** The member face with the caller's own row kept (the spawn-time reporter resolution). */
  async projectContactsWithCaller(project: string, opts?: CallOptions): Promise<api.ProjectMemberContact[] | null> {
    return (await this.#typed(api.ProjectMemberContacts, 'GET', '/api/v1/projects/' + p(project) + '/members?include_caller=true', undefined, opts)).contacts ?? null;
  }
  /** One conversation's history (after/before/limit ≤ 0 are left off). */
  listMessages(convID: string, after: number, before: number, limit: number): Promise<Buffer | null> {
    const v = new GoValues();
    if (after > 0) v.set('after', String(after));
    if (before > 0) v.set('before', String(before));
    if (limit > 0) v.set('limit', String(limit));
    const enc = v.encode();
    return this.#raw('GET', '/api/v1/conversations/' + p(convID) + '/messages' + (enc ? '?' + enc : ''));
  }
  getMessage(id: string): Promise<Buffer | null> {
    return this.#raw('GET', '/api/v1/messages/' + p(id));
  }
  /** Advances the caller's read cursor; the server's answer unchanged (not even trimmed). */
  acknowledge(convID: string, seq: number | bigint): Promise<Buffer> {
    // seq is Go's int64: a bigint is marshalled exactly (go.int takes number | bigint)
    return this.#call('POST', '/api/v1/messages/ack', new GoTypedBody(api.AckMessage, { conversation_id: convID, seq: seq as number }));
  }

  // ---- alerts (api/alerts.go) -------------------------------------------------
  //
  // An AIHub that predates them answers each the router's plain-text 404
  // (AihubError HTTP-404). Opening, clearing and writing the settings need
  // an admin's key. Reachability: station code and the CLI's own process
  // only, as every method here.

  /** The open alert records (all: the cleared ones kept too), newest first. */
  alertsRaw(all: boolean): Promise<Buffer | null> {
    return this.#raw('GET', '/api/v1/alerts' + (all ? '?state=all' : ''));
  }
  alerts(all: boolean): Promise<api.AlertsList> {
    return this.#typed(api.AlertsList, 'GET', '/api/v1/alerts' + (all ? '?state=all' : ''));
  }
  /** Opens the record of req's key unless one is open (changed tells which). */
  openAlert(req: api.AlertOpen): Promise<api.AlertChange> {
    return this.#typed(api.AlertChange, 'POST', '/api/v1/alerts', new GoTypedBody(api.AlertOpen, req));
  }
  /** Clears an open record (changed false: it was cleared already). */
  clearAlert(id: string, req: api.AlertClear): Promise<api.AlertChange> {
    return this.#typed(api.AlertChange, 'POST', '/api/v1/alerts/' + p(id) + '/clear', new GoTypedBody(api.AlertClear, req));
  }
  alertSettings(): Promise<api.AlertSettings> {
    return this.#typed(api.AlertSettings, 'GET', '/api/v1/alerts/settings');
  }
  /** Replaces the settings (group_name, updated_by and updated_at are answered, never sent). */
  putAlertSettings(req: api.AlertSettings): Promise<api.AlertSettings> {
    const body: api.AlertSettings = { group_id: req.group_id, machine_lost_minutes: req.machine_lost_minutes, rate_limit_minutes: req.rate_limit_minutes };
    return this.#typed(api.AlertSettings, 'PUT', '/api/v1/alerts/settings', new GoTypedBody(api.AlertSettings, body));
  }

  // ---- run notes (api/notes.go) ----------------------------------------------
  //
  // An AIHub that predates them answers each the router's plain-text 404
  // (AihubError HTTP-404). The add and the mark are signed: only the
  // machine holding the work item's session may make them.

  /** Stores a note of the work item (an earlier note of the same dedup is answered instead). */
  addNote(id: string, req: api.RunNoteAdd): Promise<api.RunNote> {
    return this.#signedTyped(api.RunNote, 'POST', '/api/v1/work-items/' + wi(id) + '/notes', new GoTypedBody(api.RunNoteAdd, req));
  }
  /** The wrap's mark on a note (only_open: a note already marked stays as it is). */
  markNote(id: string, noteID: string, req: api.RunNoteMark): Promise<api.RunNote> {
    return this.#signedTyped(api.RunNote, 'POST', '/api/v1/work-items/' + wi(id) + '/notes/' + p(noteID) + '/mark', new GoTypedBody(api.RunNoteMark, req));
  }
  workItemNotes(id: string): Promise<api.RunNotesList> {
    return this.#typed(api.RunNotesList, 'GET', '/api/v1/work-items/' + wi(id) + '/notes');
  }
  workItemNotesRaw(id: string): Promise<Buffer | null> {
    return this.#raw('GET', '/api/v1/work-items/' + wi(id) + '/notes');
  }
  /** One page of the notes the filter selects (state: '' every note, 'unresolved', or a state). */
  listNotesRaw(f: NoteFilter): Promise<Buffer | null> {
    const q = new URLSearchParams();
    const set: Record<string, string | undefined> = { after: f.after, milestone: f.milestone, project: f.project, related: f.related ? '1' : '', state: f.state };
    for (const k of Object.keys(set).sort()) if (set[k]) q.set(k, set[k]!);
    const s = q.toString();
    return this.#raw('GET', '/api/v1/notes' + (s ? '?' + s : ''));
  }
  note(noteID: string): Promise<api.RunNote> {
    return this.#typed(api.RunNote, 'GET', '/api/v1/notes/' + p(noteID));
  }
  /** A person agrees with, or defers, a note (a disagreement files its follow-up with resolves_note). */
  resolveNoteRaw(noteID: string, req: api.RunNoteResolve): Promise<Buffer | null> {
    return this.#raw('POST', '/api/v1/notes/' + p(noteID) + '/resolve', new GoTypedBody(api.RunNoteResolve, req));
  }

  // ---- run summaries (api/runsummaries.go) ----------------------------------

  /** A session end's run summary, signed by the machine holding the session (the same end again replaces it). */
  writeRunSummary(workItem: string, summary: unknown): Promise<api.RunSummaryRecord> {
    return this.#signedTyped(api.RunSummaryRecord, 'PUT', '/api/v1/work-items/' + wi(workItem) + '/run-summary',
      new GoTypedBody(api.RunSummaryWrite, { summary: new GoRawJSON(JSON.stringify(summary)), nonce: this.#nonce() }));
  }

  /**
   * The ticket's analysis facts, both at once, signed by the machine holding its analysis lease (any other machine
   * is refused CORE-409 ANALYSIS_LEASE_NOT_HELD). Not reachable by a step agent: it holds no AIHub key.
   */
  writeAnalysisFacts(workItem: string, facts: AnalysisFacts): Promise<api.WorkItem> {
    return this.#signedTyped(api.WorkItem, 'PUT', '/api/v1/work-items/' + wi(workItem) + '/analysis-facts',
      new GoTypedBody(AnalysisFactsWrite, { ...facts, nonce: this.#nonce() }));
  }

  // ---- the follow-up ledger (api/followups.go) -------------------------------
  //
  // An AIHub that predates it answers each the router's plain-text 404
  // (AihubError HTTP-404). Reachability: station code and the CLI's own
  // process only, as every method here.

  /** One page of a project's items, oldest first (state "" or "all" lists every state). */
  followupsRaw(project: string, f: FollowupFilter = {}): Promise<Buffer | null> {
    const v = new GoValues().set('project', project);
    if (f.state) v.set('state', f.state);
    if (f.area) v.set('area', f.area);
    if (f.source) v.set('source', f.source);
    if (f.after) v.set('after', f.after);
    if ((f.limit ?? 0) > 0) v.set('limit', String(f.limit));
    return this.#raw('GET', '/api/v1/followups?' + v.encode());
  }
  async followups(project: string, f: FollowupFilter = {}): Promise<api.FollowupsList> {
    return decodeAs(api.FollowupsList, (await this.followupsRaw(project, f)) ?? Buffer.alloc(0));
  }
  /** A member's report for req.work_item (its reporter, a project maintainer or an admin). */
  addFollowup(req: api.FollowupAdd): Promise<api.FollowupAddResult> {
    return this.#typed(api.FollowupAddResult, 'POST', '/api/v1/followups', new GoTypedBody(api.FollowupAdd, req));
  }
  /** A workflow step's report, signed by the machine holding the work item's session. */
  stepAddFollowup(workItem: string, req: api.FollowupAdd): Promise<api.FollowupAddResult> {
    return this.#signedTyped(api.FollowupAddResult, 'POST', '/api/v1/work-items/' + wi(workItem) + '/followups',
      new GoTypedBody(api.FollowupAdd, { ...req, nonce: this.#nonce() }));
  }
  claimFollowup(id: string, workItem: string): Promise<api.Followup> {
    return this.#typed(api.Followup, 'POST', '/api/v1/followups/' + p(id) + '/claim', new GoTypedBody(api.FollowupClaim, { work_item: workItem }));
  }
  dismissFollowup(id: string, reason: string): Promise<api.Followup> {
    return this.#typed(api.Followup, 'POST', '/api/v1/followups/' + p(id) + '/dismiss', new GoTypedBody(api.FollowupDismiss, { reason }));
  }

  // ---- leases (the landing lock's signed client half) ------------------------

  /** Asks for (or polls) one lease; the plaintext token rides only the poll that granted it. */
  acquireLease(kind: string, req: api.LeaseAcquire): Promise<api.LeaseGrant> {
    return this.#lease(kind, 'acquire', api.LeaseAcquire, { ...req, nonce: this.#nonce() });
  }
  /** Extends the holder's lease with the grant token. */
  renewLease(kind: string, req: api.LeaseRenew): Promise<api.LeaseGrant> {
    return this.#lease(kind, 'renew', api.LeaseRenew, { ...req, nonce: this.#nonce() });
  }
  /** Releases the holder (with its token) or withdraws a queued request (by request id). */
  releaseLease(kind: string, req: api.LeaseRelease): Promise<api.LeaseGrant> {
    return this.#lease(kind, 'release', api.LeaseRelease, { ...req, nonce: this.#nonce() });
  }
  /** The grant or queue position one request id holds for this machine and ticket (never the token). */
  lookupLease(requestID: string, workItem: string): Promise<api.LeaseGrant> {
    return this.#signedTyped(api.LeaseGrant, 'GET', '/api/v1/leases/requests/' + p(requestID) + '?work_item=' + queryEscape(workItem));
  }
  #lease<T>(kind: string, verb: string, t: GoType<T>, body: T): Promise<api.LeaseGrant> {
    return this.#signedTyped(api.LeaseGrant, 'POST', '/api/v1/leases/' + p(kind) + '/' + verb, new GoTypedBody(t, body));
  }

  // ---- the workflow registry (polyforge#286 dev.31; api/workflows.go) --------
  //
  // An AIHub that predates the registry, or one whose store lacks the
  // v0.3.1 schema, answers each of these the router's plain-text 404:
  // AihubError HTTP-404 (registryAbsent tells it apart). The frozen Go
  // client predates them, so no Go vector holds them:
  // test/aihub-registry-client.test.ts pins their wire. Reachability:
  // station code and the CLI's own process only, as every method here.

  /** The public workflows by name (the tombstones too with includeDeleted), each with its newest version. */
  workflowCatalog(includeDeleted = false): Promise<api.WorkflowCatalog> {
    return this.#typed(api.WorkflowCatalog, 'GET', '/api/v1/workflows' + (includeDeleted ? '?include_deleted=1' : ''));
  }
  /**
   * The published schedules by name (the tombstones too with includeDeleted). An AIHub whose answer does not echo the
   * schedule kind keeps no schedules (it answered its lanes): refused SCHEDULES_ABSENT, never read as schedules.
   */
  async scheduleCatalog(includeDeleted = false): Promise<api.WorkflowCatalog> {
    const cat = await this.#typed(api.WorkflowCatalog, 'GET', '/api/v1/workflows?kind=schedule' + (includeDeleted ? '&include_deleted=1' : ''));
    if (cat.kind !== 'schedule') throw schedulesAbsent();
    return cat;
  }
  /** One public workflow (a tombstone included) with every version, ascending (no manifests). */
  getWorkflow(name: string): Promise<api.Workflow> {
    return this.#typed(api.Workflow, 'GET', '/api/v1/workflows/' + p(name));
  }
  /** One version with its manifest (files). */
  getWorkflowVersion(name: string, version: number): Promise<api.WorkflowVersion> {
    return this.#typed(api.WorkflowVersion, 'GET', '/api/v1/workflows/' + p(name) + '/versions/' + String(version));
  }
  /** The archive whose content hash is contentHash ("sha256:<hex>"): the bare bytes, not JSON (workflowarchive.ts decodes them). */
  workflowArchive(contentHash: string): Promise<Buffer> {
    return this.#call('GET', '/api/v1/workflow-archives/' + p(contentHash.replace(/^sha256:/, '')), undefined);
  }
  /** Publishes a version: base 0 creates the name (install: a new lane installed for every project at once), base N adds N+1 (CORE-409 WORKFLOW_BASE_STALE when N is not the newest). */
  publishWorkflow(name: string, req: api.WorkflowPublishRequest): Promise<api.WorkflowVersion> {
    return this.#typed(api.WorkflowVersion, 'POST', '/api/v1/workflows/' + p(name) + '/versions', new GoTypedBody(api.WorkflowPublishRequest, req));
  }
  /** Deletes a workflow: a tombstone (the publisher or an admin); every version stays readable. */
  deleteWorkflow(name: string): Promise<api.Workflow> {
    return this.#typed(api.Workflow, 'DELETE', '/api/v1/workflows/' + p(name));
  }
  /** The AIHub's lane installs by name: every project may choose each at its installed version. */
  laneInstalls(): Promise<api.WorkflowInstallsList> {
    return this.#typed(api.WorkflowInstallsList, 'GET', '/api/v1/lane-installs');
  }
  /** Installs, upgrades or moves one lane for every project (version 0 = the newest); repin_unclaimed re-pins unclaimed work items. */
  installLane(name: string, req: api.WorkflowInstallRequest): Promise<api.WorkflowInstallResult> {
    return this.#typed(api.WorkflowInstallResult, 'PUT', '/api/v1/lane-installs/' + p(name), new GoTypedBody(api.WorkflowInstallRequest, req));
  }
  /** Uninstalls one lane; answers the removed install. */
  uninstallLane(name: string): Promise<api.WorkflowInstall> {
    return this.#typed(api.WorkflowInstall, 'DELETE', '/api/v1/lane-installs/' + p(name));
  }
  /** One project's schedule installs by name; an answer without the schedule kind's echo is refused SCHEDULES_ABSENT. */
  async projectSchedules(project: string): Promise<api.WorkflowInstallsList> {
    const list = await this.#typed(api.WorkflowInstallsList, 'GET', '/api/v1/projects/' + p(project) + '/workflows?kind=schedule');
    if (list.kind !== 'schedule') throw schedulesAbsent();
    return list;
  }
  /** Installs, upgrades or moves one schedule in a project (version 0 = the newest). */
  installWorkflow(project: string, name: string, req: api.WorkflowInstallRequest): Promise<api.WorkflowInstallResult> {
    return this.#typed(api.WorkflowInstallResult, 'PUT', '/api/v1/projects/' + p(project) + '/workflows/' + p(name), new GoTypedBody(api.WorkflowInstallRequest, req));
  }
  /** Uninstalls one schedule from a project; answers the removed install. */
  uninstallWorkflow(project: string, name: string): Promise<api.WorkflowInstall> {
    return this.#typed(api.WorkflowInstall, 'DELETE', '/api/v1/projects/' + p(project) + '/workflows/' + p(name));
  }
  /** Re-pins a BLOCKED work item's public lane to another version of its workflow (`pf resume --lane-version`). */
  repinWorkItem(idOrSlug: string, req: api.LaneRepinRequest): Promise<api.WorkItem> {
    return this.#typed(api.WorkItem, 'POST', '/api/v1/work-items/' + wi(idOrSlug) + '/repin', new GoTypedBody(api.LaneRepinRequest, req));
  }

  // ---- the workflow market ---------------------------------------------------
  //
  // Anonymous and read-only: a client built with no key reads another
  // AIHub's market. While its admin keeps it closed every read but the
  // state answers CORE-404 MARKET_CLOSED (marketClosed); an AIHub without
  // the market answers the plain-text 404 (registryAbsent).

  /** Whether the market is open. */
  marketState(): Promise<api.MarketState> {
    return this.#typed(api.MarketState, 'GET', '/api/v1/market');
  }
  /** Opens or closes the market (an admin). */
  setMarket(open: boolean): Promise<api.MarketState> {
    return this.#typed(api.MarketState, 'PUT', '/api/v1/market', new GoTypedBody(api.MarketState, { open }));
  }
  /** The market's lanes by name, each with its newest version. */
  marketCatalog(): Promise<api.MarketCatalog> {
    return this.#typed(api.MarketCatalog, 'GET', '/api/v1/market/workflows');
  }
  /** One market lane with every version, ascending (no manifests). */
  marketWorkflow(name: string): Promise<api.MarketWorkflow> {
    return this.#typed(api.MarketWorkflow, 'GET', '/api/v1/market/workflows/' + p(name));
  }
  /** One market version with its manifest. */
  marketVersion(name: string, version: number): Promise<api.WorkflowVersion> {
    return this.#typed(api.WorkflowVersion, 'GET', '/api/v1/market/workflows/' + p(name) + '/versions/' + String(version));
  }
  /** A market version's archive by its content hash: the bare bytes, checked by the caller against that hash. */
  marketArchive(contentHash: string): Promise<Buffer> {
    return this.#call('GET', '/api/v1/market/archives/' + p(contentHash.replace(/^sha256:/, '')), undefined);
  }
}

/**
 * The public AIHub whose market a host lists beside its own AIHub's: the product's one default, which a host's
 * settings replace or turn off.
 */
export const DEFAULT_MARKET_URL = 'https://aihub.polyforge.silgrid.ai';

/** extra.reason of a market read on an AIHub whose admin keeps the market closed. */
export const MARKET_CLOSED = 'MARKET_CLOSED';

/** marketClosed: err is the typed CORE-404 of a closed market. */
export function marketClosed(err: unknown): boolean {
  const pe = asPfError(err);
  if (pe?.code !== ERROR_CODES.ErrCoreNotFound || !pe.extra) return false;
  try {
    return (JSON.parse(pe.extra.text) as { reason?: unknown }).reason === MARKET_CLOSED;
  } catch {
    return false;
  }
}

/** extra.reason of the refusal an AIHub that ignores a create's idempotency key earns. */
export const IDEMPOTENCY_ABSENT = 'IDEMPOTENCY_ABSENT';

/** extra.reason of the refusal an AIHub that keeps no schedules earns (its registry answers lanes only). */
export const SCHEDULES_ABSENT = 'SCHEDULES_ABSENT';

function schedulesAbsent(): PfError {
  return new PfError(ERROR_CODES.ErrCoreNotFound, 'this AIHub keeps no schedules (its program or its database predates them): upgrade it',
    new GoRawJSON(JSON.stringify({ reason: SCHEDULES_ABSENT })));
}

/** registryAbsent: err is the plain-text 404 an AIHub without the workflow registry answers a registry route. */
export function registryAbsent(err: unknown): boolean {
  return err instanceof AihubError && err.code === 'HTTP-404';
}

/** isDomainOrSubdomain: whether sub is parent or a subdomain of it (Go's redirect credential rule). */
function isDomainOrSubdomain(sub: string, parent: string): boolean {
  if (sub === parent) return true;
  if (/[:%]/.test(sub)) return false;
  return sub.endsWith(parent) && sub[sub.length - parent.length - 1] === '.';
}
