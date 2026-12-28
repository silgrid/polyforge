// The HTTP client for the AIHub server. Station code and the CLI's own process only: a step agent holds no AIHub key
// (AGENTS.md "No aihub credentials in step agents") and reaches AIHub through the station.
// conformance/tables/aihubclient-vectors.json holds it to Go's client byte for byte on the wire, net/http's own
// behaviour included: headers, gzip, the redirect policy, Content-Length: 0 on a bodiless POST/PUT/PATCH.
// A "raw" method answers the server's JSON value byte for byte, so --json hands it through verbatim.

import type { KeyObject } from 'node:crypto';
import { GoRawJSON } from '@polyforge/kernel';
import { api, decode, GoTyped as GoTypedBody, marshal, ERROR_CODES, type GoType } from '@polyforge/contract/host';
import { listValues, objectFields } from './fields.ts';
import { encodeDocument, parseOrdered } from '@polyforge/contract/host';
import { asPfError, PfError } from '@polyforge/kernel';
import { HEADER_MACHINE_ID, HEADER_NONCE, HEADER_SIGNATURE, HEADER_TIMESTAMP, newNonce, sign } from '../machinesign/index.ts';
import { headerName, pathBytes, query, queryPart, responseText, segment, target, waitDuration } from './target.ts';
import { CreateWorkItemRequest, type WorkItemEvent, type FleetLiveQuery, type FollowupFilter, type MemorySearch, type NoteFilter, type WorkItemFilter } from './types.ts';

/** A longer answer is cut, not refused. */
export const MAX_ANSWER_BYTES = 32 << 20;
/** Covers redirects and the answer's body. */
export const DEFAULT_TIMEOUT_MS = 60_000;
export const SEARCH_EXCERPT_RUNES = 120;
/** The server clamps it to its own maximum. */
const LIST_CHILDREN_LIMIT = 1000;
const MAX_REDIRECTS = 10;

export class AihubError extends PfError {
  /** From the answer's Retry-After. */
  retryAfterMs?: number;
  constructor(code: string, detail: string, extra?: GoRawJSON) {
    super(code, detail, extra);
    this.name = 'AihubError';
  }
}

/** The request did not complete: connect, timeout, abort, a malformed URL, a broken body. */
export class AihubTransportError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'AihubTransportError';
  }
}

export class AihubDecodeError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'AihubDecodeError';
  }
}

export interface ClientOptions {
  /** stamped on every call */
  header?: Record<string, string | string[]>;
  /** default 60 s */
  timeoutMs?: number;
  /** the signing clock, unix milliseconds */
  now?: () => number;
  /** the nonce source of the lease bodies and the machine signature */
  nonce?: () => string;
  /** Only the station connects directly; the CLI uses the station socket. */
  transport: HubTransport;
}

/**
 * The client has decided every header (Host first, Content-Length, its own Accept-Encoding) and the request URI; a
 * transport only carries the bytes and reads the answer.
 */
export interface HubExchange {
  method: string;
  scheme: string;
  /** "" = the scheme's default */
  hostname: string;
  port: string;
  /** a binary string: UTF-8 bytes as latin1 */
  requestURI: string;
  /** flat [name, value, name, value, …] in write order, Host first; binary strings */
  headers: string[];
  body: Buffer | null;
  /** the client added Accept-Encoding: gzip itself, so a gzip answer is decoded transparently */
  gzip: boolean;
  /** the client timeout and the caller's abort, combined */
  signal: AbortSignal;
}

/** Header names are lower-cased; the body is decoded and cut at MAX_ANSWER_BYTES. */
export interface HubAnswer {
  status: number;
  headers: Record<string, string[]>;
  body: Buffer;
}

/** A rejection is a transport failure (its cause kept). */
export interface HubTransport {
  send(x: HubExchange): Promise<HubAnswer>;
}

/**
 * For a carrier that read the answer whole. Decodes as net/http does: only when the client asked for gzip and the
 * answer says gzip; an empty gzip body is no body.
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
  /** bounds this call below the client timeout */
  signal?: AbortSignal;
  /**
   * forward only: also sign the request (over the body as sent), so AIHub takes the source the station stamped. Without
   * a loaded identity it goes unsigned.
   */
  sign?: boolean;
}

/** Status-only writes must not fail decoding an unused success body. */
type WriteOptions = { discard?: boolean };

export interface Forwarded {
  status: number;
  contentType: string;
  body: Buffer;
}

type Answer = HubAnswer;

/** Canonical key → values. */
type Header = Map<string, string[]>;

function hset(h: Header, k: string, v: string): void {
  h.set(headerName(k), [v]);
}
function hadd(h: Header, k: string, v: string): void {
  const key = headerName(k);
  const vs = h.get(key);
  if (vs) vs.push(v);
  else h.set(key, [v]);
}
function hget(h: Header | Record<string, string[]>, k: string): string {
  const vs = h instanceof Map ? h.get(headerName(k)) : h[k.toLowerCase()];
  return vs?.[0] ?? '';
}

/** A string's UTF-8 bytes as latin1: Node writes request lines and headers latin1. */
const binary = (s: string): string => Buffer.from(s, 'utf8').toString('latin1');

/** A URL for an error message, its password masked. */
function errURL(u: URL): string {
  const safe = new URL(u);
  if (safe.password) safe.password = '***';
  return safe.href;
}

/** The method as Go's url.Error names it: "Get", "Post", … */
export function op(method: string): string {
  if (method === '') return 'Get';
  return method[0] + method.slice(1).toLowerCase();
}

const JSON_WS = new Set([0x20, 0x09, 0x0a, 0x0d]);

/** The JSON value's bytes as sent (validated), surrounding whitespace cut. */
function rawJSON(data: Buffer): Buffer {
  try {
    parseOrdered(responseText(data));
  } catch (e) {
    throw new AihubDecodeError((e as Error).message, { cause: e });
  }
  let a = 0;
  let b = data.length;
  while (a < b && JSON_WS.has(data[a]!)) a++;
  while (b > a && JSON_WS.has(data[b - 1]!)) b--;
  return data.subarray(a, b);
}

/** An empty body leaves the type's zero value. */
function decodeAs<T>(t: GoType<T>, data: Buffer): T {
  if (data.length === 0) return (t.kind === 'struct' ? {} : null) as T;
  try {
    const v = decode(t, responseText(data));
    return (v === undefined && t.kind === 'struct' ? {} : v) as T;
  } catch (e) {
    throw new AihubDecodeError((e as Error).message, { cause: e });
  }
}

/** A non-2xx answer: its error envelope when present, else HTTP-<status> with the start of the body. */
function typedError(status: number, data: Buffer): AihubError {
  let ae: api.Error | undefined;
  try {
    ae = decode(api.Error, responseText(data));
  } catch {
    ae = undefined;
  }
  if (ae && ae.code) return new AihubError(ae.code, ae.detail ?? '', ae.extra instanceof GoRawJSON ? ae.extra : undefined);
  return new AihubError(`HTTP-${status}`, `HTTP ${status}: ${Array.from(responseText(data)).slice(0, 200).join('')}`);
}

/**
 * A signed request names a machine absent from AIHub's store (a restored snapshot, for example). The text must agree
 * with verifyMachine's in the server's machineface.go.
 */
export function machineNotRegistered(detail: string): boolean {
  return /^machine \S+ is not registered$/.test(detail);
}

/**
 * A work item's id or slug as one path segment. A pre-encoded spelling is decoded once first; a malformed escape stays
 * literal and is escaped normally.
 */
export function escapeWorkItemRef(ref: string): string {
  let b: Uint8Array;
  try {
    b = pathBytes(ref);
  } catch {
    b = Buffer.from(ref, 'utf8');
  }
  return segment(b);
}

function filterPath(base: string, f: WorkItemFilter): string {
  const q = new URLSearchParams();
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
  for (const a of f.attrs ?? []) q.append('attr', a);
  if ((f.limit ?? 0) > 0) q.set('limit', String(f.limit));
  return base + '?' + query(q);
}

function fleetLivePath(f: FleetLiveQuery): string {
  const q = new URLSearchParams();
  for (const [k, v] of [
    ['project', f.project],
    ['mine', f.mine],
    ['machine', f.machine],
  ] as const) {
    if (v) q.set(k, v);
  }
  const enc = query(q);
  return '/api/v1/fleet/live' + (enc ? '?' + enc : '');
}

function answerFields<T>(data: Buffer, read: (fields: Record<string, string>) => T): T {
  try {
    const text = data.length ? responseText(rawJSON(data)) : '{}';
    return read(objectFields(text));
  } catch (cause) {
    throw new AihubDecodeError((cause as Error).message, { cause });
  }
}

function workItems(data: Buffer): api.WorkItem[] | null {
  return answerFields(data, fields => listValues(fields.items)?.map(raw => decode(api.WorkItem, raw) ?? {} as api.WorkItem) ?? null);
}

function stringField(raw?: string): string | undefined {
  if (!raw || raw === 'null') return undefined;
  if (!raw.startsWith('"')) throw new Error('expected a string');
  return JSON.parse(raw);
}

function integerField(raw?: string): number | bigint | undefined {
  if (!raw || raw === 'null') return undefined;
  if (!/^-?\d+$/.test(raw)) throw new Error('expected an integer');
  const n = BigInt(raw);
  if (BigInt.asIntN(64, n) !== n) throw new Error('integer out of range');
  return Number.isSafeInteger(Number(n)) ? Number(n) : n;
}

export interface ReadyItem {
  item: api.WorkItem;
  facts: api.ContentFacts;
  /**
   * waitedBy: how many wait on it. heldBy: why AIHub would refuse the asking machine's claim now ('' = nothing holds
   * it).
   */
  claim: { waitedBy: number; capabilities: string[]; heldBy: string };
  /** absent when no analysis round wrote any */
  analysis?: AnalysisFacts;
}

/** components are "<repo>:<component>". */
export interface AnalysisFacts {
  components: string[];
  foundational: boolean;
}


const p = segment;
const wi = escapeWorkItemRef;
const messageImage = (message: string, image: string) => '/api/v1/messages/' + p(message) + '/images/' + p(image);

export class AihubClient {
  readonly baseURL: string;
  /** canonical keys, stamped on every call */
  readonly header: Header = new Map();
  /** a null key = signed requests are refused (AUTH-401) */
  machineID = '';
  machineKey: KeyObject | null = null;
  #apiKey: string;
  readonly #timeoutMs: number;
  readonly #transport: HubTransport;
  readonly #now: () => number;
  readonly #nonce: () => string;

  constructor(baseURL: string, apiKey: string, opts: ClientOptions) {
    this.baseURL = baseURL;
    this.#apiKey = apiKey;
    for (const [k, v] of Object.entries(opts.header ?? {})) for (const x of Array.isArray(v) ? v : [v]) hadd(this.header, k, x);
    this.#timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.#transport = opts.transport;
    this.#now = opts.now ?? Date.now;
    this.#nonce = opts.nonce ?? newNonce;
  }

  get apiKey(): string {
    return this.#apiKey;
  }
  setAPIKey(key: string): void {
    this.#apiKey = key;
  }

  setMachineIdentity(machineID: string, key: KeyObject): void {
    this.machineID = machineID;
    this.machineKey = key;
  }

  /** AIHub answered that this machine is not registered: the owner sends a heartbeat now. */
  onMachineNotRegistered?: () => void;

  #noteMissingMachine(error: AihubError): void {
    if (error.code === 'AUTH-401' && machineNotRegistered(error.detail)) this.onMachineNotRegistered?.();
  }

  #fail({ status, body, headers }: Answer): AihubError {
    const error = typedError(status, body);
    const wait = Number(hget(headers, 'retry-after'));
    if (wait > 0) error.retryAfterMs = wait * 1000;
    this.#noteMissingMachine(error);
    return error;
  }

  #stamp(): Header {
    const h: Header = new Map();
    if (this.#apiKey !== '') hset(h, 'Authorization', 'Bearer ' + this.#apiKey);
    for (const [k, vs] of this.header) for (const v of vs) hadd(h, k, v);
    return h;
  }

  /**
   * Signs the body as sent, and the path as the server decodes it (a slug escapes its '#' on the wire; a malformed
   * escape is signed as written). The caller has checked that the identity is loaded.
   */
  #signHeaders(h: Header, method: string, path: string, raw: Buffer): void {
    const ts = Math.floor(this.#now() / 1000);
    hset(h, HEADER_MACHINE_ID, this.machineID);
    hset(h, HEADER_TIMESTAMP, String(ts));
    const nonce = this.#nonce();
    hset(h, HEADER_NONCE, nonce);
    let signPath: Uint8Array = Buffer.from(path.split('?')[0]!, 'utf8');
    try {
      signPath = pathBytes(signPath);
    } catch {
    }
    hset(h, HEADER_SIGNATURE, sign(this.machineKey!, method, signPath, raw, ts, this.machineID, nonce));
  }

  /** Follows redirects as Go's http.Client does. */
  async #roundTrip(method: string, path: string, body: Buffer | null, header: Header, signal?: AbortSignal): Promise<Answer> {
    const signals = [AbortSignal.timeout(this.#timeoutMs)];
    if (signal) signals.push(signal);
    const sig = AbortSignal.any(signals);
    let url: ReturnType<typeof target>;
    try {
      url = target(this.baseURL + path);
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
      // As Go's redirectBehavior: 301/302/303 turn into a bodiless GET, 307/308 resend.
      let nextMethod = curMethod;
      if (ans.status === 301 || ans.status === 302 || ans.status === 303) {
        if (curMethod !== 'GET' && curMethod !== 'HEAD') nextMethod = 'GET';
        includeBody = false;
      } else if (ans.status !== 307 && ans.status !== 308) {
        return ans;
      }
      const loc = hget(ans.headers, 'location');
      if (loc === '') return ans;
      let next: ReturnType<typeof target>;
      try {
        next = target(loc, url);
      } catch (e) {
        throw new AihubTransportError(`${op(method)} ${JSON.stringify(errURL(url))}: failed to parse Location header ${JSON.stringify(loc)}: ${(e as Error).message}`, { cause: e });
      }
      if (!stripSensitive && first.host !== next.host && !isDomainOrSubdomain(next.hostname, first.hostname)) stripSensitive = true;
      // a cross-host hop drops the credentials; a dropped body drops its own headers
      const copied: Header = new Map();
      for (const [k, vs] of header) {
        const sensitive = ['Authorization', 'Www-Authenticate', 'Cookie', 'Cookie2', 'Proxy-Authorization', 'Proxy-Authenticate'].includes(k);
        const bodyHeader = ['Content-Encoding', 'Content-Language', 'Content-Location', 'Content-Type'].includes(k);
        if (!(sensitive && stripSensitive) && !(bodyHeader && !includeBody)) copied.set(k, vs);
      }
      if (!(url.protocol === 'https:' && next.protocol === 'http:')) {
        const explicit = hget(copied, 'Referer');
        hset(copied, 'Referer', explicit || url.href);
      }
      if (hops >= MAX_REDIRECTS) throw new AihubTransportError(`${op(method)} ${JSON.stringify(loc)}: stopped after 10 redirects`);
      curMethod = nextMethod;
      url = next;
      hdr = copied;
    }
  }

  #send(method: string, url: ReturnType<typeof target>, body: Buffer | null, header: Header, signal: AbortSignal): Promise<Answer> {
    // Node adds no Host to an array of headers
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
      scheme: url.protocol.slice(0, -1),
      hostname: url.hostname.replace(/^\[|\]$/g, ''),
      port: url.port,
      requestURI: binary(url.requestURI),
      headers: flat,
      body: body && body.length > 0 ? body : null,
      gzip,
      signal,
    });
  }

  async #call(method: string, path: string, body: unknown, opts?: CallOptions): Promise<Buffer> {
    const h = this.#stamp();
    let raw: Buffer | null = null;
    if (body !== undefined && body !== null) {
      raw = Buffer.from(encodeDocument(body));
      hset(h, 'Content-Type', 'application/json');
    }
    const ans = await this.#roundTrip(method, path, raw, h, opts?.signal);
    if (ans.status < 200 || ans.status >= 300) throw this.#fail(ans);
    return ans.body;
  }

  /** null for an empty body */
  async #raw(method: string, path: string, body?: unknown, opts?: CallOptions & WriteOptions): Promise<Buffer | null> {
    const data = await this.#call(method, path, body, opts);
    return opts?.discard || data.length === 0 ? null : rawJSON(data);
  }

  async #typed<T>(t: GoType<T>, method: string, path: string, body?: unknown, opts?: CallOptions): Promise<T> {
    return decodeAs(t, await this.#call(method, path, body, opts));
  }

  async do(method: string, path: string, body?: unknown): Promise<void> {
    await this.#call(method, path, body);
  }

  /** The answer's JSON value byte for byte (null for an empty body). */
  doRaw(method: string, path: string, body?: unknown, opts?: CallOptions): Promise<Buffer | null> {
    return this.#raw(method, path, body, opts);
  }

  /** Relays one raw request with this client's credential: every HTTP answer, 4xx/5xx included, is a result. */
  async forward(method: string, pathQuery: string, body: Uint8Array | null, contentType: string, opts?: CallOptions): Promise<Forwarded> {
    const h = this.#stamp();
    if (contentType !== '') hset(h, 'Content-Type', contentType);
    const raw = body && body.length > 0 ? Buffer.from(body) : null;
    if (opts?.sign === true && this.machineKey && this.machineID !== '') {
      this.#signHeaders(h, method, pathQuery, raw ?? Buffer.alloc(0));
    }
    const ans = await this.#roundTrip(method, pathQuery, raw, h, opts?.signal);
    if (ans.status === 401) this.#noteMissingMachine(typedError(ans.status, ans.body));
    return { status: ans.status, contentType: hget(ans.headers, 'content-type'), body: ans.body };
  }

  async #signed(method: string, path: string, body: unknown): Promise<Buffer> {
    const ans = await this.#signedAnswer(method, path, body);
    if (ans.status < 200 || ans.status >= 300) throw this.#fail(ans);
    return ans.body;
  }

  /** The whole answer, a refusal included. */
  async #signedAnswer(method: string, path: string, body: unknown): Promise<Answer> {
    if (!this.machineKey || this.machineID === '') throw new AihubError(ERROR_CODES.ErrAuthUnauthorized, 'machine identity is not loaded');
    const raw = body !== undefined && body !== null ? Buffer.from(encodeDocument(body)) : Buffer.alloc(0);
    const h = this.#stamp();
    if (body !== undefined && body !== null) hset(h, 'Content-Type', 'application/json');
    this.#signHeaders(h, method, path, raw);
    return this.#roundTrip(method, path, raw, h);
  }

  /** Signed with the machine identity: AIHub files an unsigned create as human whatever source it names. */
  createWorkItemStamped(req: CreateWorkItemRequest, source: string): Promise<Buffer | null> {
    return this.#signedDoRaw('POST', '/api/v1/work-items', new GoTypedBody(CreateWorkItemRequest, { ...req, source }));
  }

  async #signedDoRaw(method: string, path: string, body?: unknown): Promise<Buffer | null> {
    const data = await this.#signed(method, path, body);
    return data.length === 0 ? null : rawJSON(data);
  }


  async #signedTyped<T>(t: GoType<T>, method: string, path: string, body?: unknown): Promise<T> {
    return decodeAs(t, await this.#signed(method, path, body));
  }

  getWorkItem(idOrSlug: string): Promise<api.WorkItem> {
    return this.#typed(api.WorkItem, 'GET', '/api/v1/work-items/' + wi(idOrSlug));
  }

  /** The durable record of whether a ticket has run before. */
  async getWorkItemEvents(idOrSlug: string): Promise<WorkItemEvent[] | null> {
    const data = await this.#call('GET', '/api/v1/work-items/' + wi(idOrSlug) + '?include=events', undefined);
    return answerFields(data, fields => {
      const attrs = objectFields(fields.attrs ?? '{}');
      return listValues(attrs.events)?.map(raw => {
        const row = objectFields(raw);
        const event: WorkItemEvent = {};
        const id = integerField(row.id);
        if (id !== undefined) event.id = id;
        for (const k of ['created_at', 'actor', 'type'] as const) {
          const s = stringField(row[k]);
          if (s !== undefined) event[k] = s;
        }
        if (row.payload !== undefined) event.payload = new GoRawJSON(row.payload);
        return event;
      }) ?? null;
    });
  }

  /** The ready queue's executable items, full rows. */
  async queue(project: string): Promise<api.WorkItem[] | null> {
    return workItems(await this.#call('GET', '/api/v1/projects/' + p(project) + '/ready-queue', undefined));
  }

  /**
   * The rows carry AIHub's content_facts instead of the content. An AIHub that does not know ?view=items answers the
   * full queue without echoing the view; the facts are then read off each row's content. held_by is judged as `machine`
   * would claim.
   */
  async readyItems(project: string, machine: string, contentFactsOf: (content: string) => ReadyItem['facts']): Promise<ReadyItem[]> {
    const q = new URLSearchParams({ view: 'items' });
    if (machine !== '') q.set('machine', machine);
    const data = await this.#call('GET', '/api/v1/projects/' + p(project) + '/ready-queue?' + query(q), undefined);
    return answerFields(data, fields => {
      const slim = stringField(fields.view) === 'items';
      return (listValues(fields.items) ?? []).map(raw => {
        const item = decode(api.WorkItem, raw) ?? {} as api.WorkItem;
        const row = objectFields(raw);
        const facts = row.content_facts ? decode(api.ContentFacts, row.content_facts) : undefined;
        const components = listValues(row.components)?.map(v => stringField(v) ?? '');
        const capabilities = listValues(row.required_capabilities)?.map(v => stringField(v) ?? '') ?? [];
        const foundational = JSON.parse(row.foundational ?? 'false') ?? false;
        if (typeof foundational !== 'boolean') throw new Error('expected a boolean');
        stringField(row.claim_for);
        return {
          item,
          facts: slim ? facts ?? { acceptance: false, analysis: false } : contentFactsOf(item.content ?? ''),
          claim: { waitedBy: Number(integerField(row.waited_by) ?? 0), capabilities, heldBy: stringField(row.held_by) ?? '' },
          ...(components ? { analysis: { components, foundational } } : {}),
        };
      });
    });
  }

  createWorkItem(req: CreateWorkItemRequest): Promise<Buffer | null> {
    return this.#raw('POST', '/api/v1/work-items', new GoTypedBody(CreateWorkItemRequest, req));
  }

  /**
   * The work item and whether it was filed now. An AIHub that does not echo the key files a new one every time: that is
   * refused IDEMPOTENCY_ABSENT, naming the work item just filed, so a caller never files again in a loop.
   */
  async createWorkItemIdempotent(req: CreateWorkItemRequest, source = ''): Promise<{ workItem: api.WorkItem; created: boolean }> {
    if (!req.idempotency_key) throw new Error('createWorkItemIdempotent: the request carries no idempotency_key');
    let ans;
    if (source !== '') {
      // AIHub takes the source only off a signed request
      ans = await this.#signedAnswer('POST', '/api/v1/work-items', new GoTypedBody(CreateWorkItemRequest, { ...req, source }));
    } else {
      const h = this.#stamp();
      hset(h, 'Content-Type', 'application/json');
      ans = await this.#roundTrip('POST', '/api/v1/work-items', Buffer.from(marshal(CreateWorkItemRequest, req)), h);
    }
    if (ans.status < 200 || ans.status >= 300) throw this.#fail(ans);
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

  /** AIHub refuses any field outside its whitelist. */
  patchWorkItem(id: string, body: Record<string, unknown> | null, opts?: WriteOptions): Promise<Buffer | null> {
    return this.#raw('PATCH', '/api/v1/work-items/' + wi(id), body ?? new GoRawJSON('null'), opts);
  }

  addComment(id: string, req: api.AddCommentRequest, opts?: WriteOptions): Promise<Buffer | null> {
    return this.#raw('POST', '/api/v1/work-items/' + wi(id) + '/comments', new GoTypedBody(api.AddCommentRequest, req), opts);
  }

  cancelWorkItem(id: string): Promise<Buffer | null> {
    return this.#raw('POST', '/api/v1/work-items/' + wi(id) + '/cancel', {});
  }

  /** Closes a work item with no bundle, or a parked one, as done. */
  wrapWorkItem(id: string, req: api.WrapRequest): Promise<Buffer | null> {
    return this.#raw('POST', '/api/v1/work-items/' + wi(id) + '/wrap', new GoTypedBody(api.WrapRequest, req));
  }

  /** limit 0 = the server's default cap. The conformance tests' door; production reads use listWorkItemsFilteredRaw. */
  listWorkItemsRaw(project: string, status: string, limit: number): Promise<Buffer | null> {
    return this.listWorkItemsFilteredRaw({ project, status, limit });
  }

  /** A row whose parent_id is not parentID never enters the answer, whatever the server sent. */
  async listChildren(parentID: string): Promise<api.WorkItem[] | null> {
    const items = await this.listWorkItems({ parent: parentID, limit: LIST_CHILDREN_LIMIT });
    return items === null ? null : items.filter((w) => w.parent_id === parentID);
  }

  async listWorkItems(f: WorkItemFilter): Promise<api.WorkItem[] | null> {
    return workItems(await this.#call('GET', filterPath('/api/v1/work-items', f), undefined));
  }

  /** URLSearchParams keep the caller's query order and form encoding. */
  listWorkItemsFilteredRaw(f: WorkItemFilter | URLSearchParams): Promise<Buffer | null> {
    const base = '/api/v1/work-items';
    return this.#raw('GET', f instanceof URLSearchParams ? base + '?' + f.toString() : filterPath(base, f));
  }

  /** An AIHub without this route answers CORE-404, which the caller handles. */
  listWorkItemSummariesRaw(f: WorkItemFilter): Promise<Buffer | null> {
    return this.#raw('GET', filterPath('/api/v1/work-items/summary', f));
  }

  /** One top-level attrs key, fenced by req.if. */
  writeAttrs(id: string, req: api.AttrsWriteRequest): Promise<api.WorkItem> {
    return this.#signedTyped(api.WorkItem, 'PATCH', '/api/v1/work-items/' + wi(id) + '/attrs', new GoTypedBody(api.AttrsWriteRequest, req));
  }

  readyQueueRaw(project: string): Promise<Buffer | null> {
    return this.#raw('GET', '/api/v1/projects/' + p(project) + '/ready-queue');
  }

  /**
   * "blocking blocks blocked" for blocks, "blocked fixes blocking" for fixes, "blocked follows up blocking" for
   * follows_up; answers blocked's dependency view.
   */
  addDependency(blocking: string, blocked: string, kind: string, opts?: WriteOptions): Promise<Buffer | null> {
    return this.#raw('POST', '/api/v1/work-items/' + wi(blocked) + '/dependencies', { blocking_wi_id: blocking, kind }, opts);
  }

  removeDependency(blocking: string, blocked: string, kind: string): Promise<Buffer | null> {
    return this.#raw('DELETE', '/api/v1/work-items/' + wi(blocked) + '/dependencies/' + wi(blocking) + '/' + segment(kind));
  }

  dependenciesRaw(idOrSlug: string): Promise<Buffer | null> {
    return this.#raw('GET', '/api/v1/work-items/' + wi(idOrSlug) + '/dependencies');
  }

  /** With no q, browse mode instead of a keyword search. */
  searchMemories(s: MemorySearch): Promise<Buffer | null> {
    const v = new URLSearchParams({ project: s.project });
    if (s.q) v.set('q', s.q);
    if (s.match) v.set('match', s.match);
    if (s.sort) v.set('sort', s.sort);
    if (s.after) v.set('after', s.after);
    v.set('excerpt', String(SEARCH_EXCERPT_RUNES));
    if (s.type) v.set('type', s.type);
    if (s.tags && s.tags.length > 0) v.set('tags', s.tags.join(','));
    if ((s.limit ?? 0) > 0) v.set('limit', String(s.limit));
    if (s.writerKind) v.set('writer_kind', s.writerKind);
    return this.#raw('GET', '/api/v1/memories/search?' + query(v));
  }

  /** The claim-time snapshot's search: its excerpts run longer than a search answer's, so the caller sets the bound. */
  recallMemories(q: string, project: string, limit: number, excerptRunes: number): Promise<Buffer | null> {
    const v = new URLSearchParams({ q, match: 'any' });
    if (project !== '') v.set('project', project);
    if (limit > 0) v.set('limit', String(limit));
    v.set('excerpt', String(excerptRunes));
    return this.#raw('GET', '/api/v1/memories/search?' + query(v));
  }

  createMemory(body: Record<string, unknown>): Promise<Buffer | null> {
    return this.#raw('POST', '/api/v1/memories', body);
  }

  /** The metadata only, no content. */
  getMemory(id: string): Promise<Buffer | null> {
    return this.#raw('GET', '/api/v1/memories/' + p(id));
  }

  /** The bare text/markdown bytes, not JSON. */
  getMemoryContent(id: string): Promise<Buffer> {
    return this.#call('GET', '/api/v1/memories/' + p(id) + '?format=content', undefined);
  }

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
  /** For an admin or a project maintainer. */
  searchUsers(q: string): Promise<Buffer | null> {
    return this.#raw('GET', '/api/v1/users/search?' + query(new URLSearchParams({ q })));
  }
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
  listProjects(includeDeactivated: boolean): Promise<Buffer | null> {
    return this.#raw('GET', '/api/v1/projects' + (includeDeactivated ? '?include_deactivated=1' : ''));
  }
  getProject(idOrName: string): Promise<Buffer | null> {
    return this.#raw('GET', '/api/v1/projects/' + p(idOrName));
  }
  patchProject(idOrName: string, req: api.ProjectPatchRequest): Promise<Buffer | null> {
    return this.#raw('PATCH', '/api/v1/projects/' + p(idOrName), new GoTypedBody(api.ProjectPatchRequest, req));
  }
  /** Admin only; dryRun runs the checks and writes nothing. */
  deleteProject(idOrName: string, dryRun: boolean): Promise<Buffer | null> {
    return this.#raw('DELETE', '/api/v1/projects/' + p(idOrName) + (dryRun ? '?dry_run=1' : ''));
  }
  deactivateProject(idOrName: string): Promise<Buffer | null> {
    return this.#raw('POST', '/api/v1/projects/' + p(idOrName) + '/deactivate');
  }
  restoreProject(idOrName: string): Promise<Buffer | null> {
    return this.#raw('POST', '/api/v1/projects/' + p(idOrName) + '/restore');
  }
  backup(): Promise<Buffer | null> {
    return this.#raw('POST', '/api/v1/admin/backup', {});
  }

  /** An upsert: the first one registers the machine with the key that signs it. */
  heartbeat(req: api.MachineHeartbeat): Promise<api.MachineHeartbeatResult> {
    return this.#signedTyped(api.MachineHeartbeatResult, 'POST', '/api/v1/machines/heartbeat', new GoTypedBody(api.MachineHeartbeat, req));
  }
  listMachinesRaw(): Promise<Buffer | null> {
    return this.#raw('GET', '/api/v1/machines');
  }
  /** Needs an admin's key. */
  listMachines(): Promise<api.MachinesList> {
    return this.#typed(api.MachinesList, 'GET', '/api/v1/machines');
  }

  /** An AIHub without this route answers CORE-404, which the caller handles. */
  fleetLiveRaw(q: FleetLiveQuery): Promise<Buffer | null> {
    return this.#raw('GET', fleetLivePath(q));
  }

  /** waitMs > 0 is sent as a Go duration. */
  inbox(faces: string, waitMs: number): Promise<api.MachineInbox> {
    let path = '/api/v1/machines/inbox?faces=' + queryPart(faces);
    if (waitMs > 0) path += '&wait=' + waitDuration(waitMs);
    return this.#signedTyped(api.MachineInbox, 'GET', path);
  }

  /** The answer names those another person's machine holds. */
  reportAgents(req: api.AgentsReport): Promise<api.AgentsReported> {
    return this.#signedTyped(api.AgentsReported, 'PUT', '/api/v1/machines/agents', new GoTypedBody(api.AgentsReport, req));
  }
  /** Most recently active first. */
  listAgents(params: Record<string, string> = {}): Promise<api.AgentsList> {
    const enc = query(new URLSearchParams(params));
    return this.#typed(api.AgentsList, 'GET', '/api/v1/agents' + (enc ? '?' + enc : ''));
  }
  /** The same id sent again answers the letter first stored. */
  sendAgentLetter(req: api.AgentLetter): Promise<api.Message> {
    return this.#signedTyped(api.Message, 'POST', '/api/v1/agent-messages', new GoTypedBody(api.AgentLetter, req));
  }
  async reportMail(receipts: api.MailReceipt[]): Promise<void> {
    await this.#signed('POST', '/api/v1/machines/messages/received', new GoTypedBody(api.MailReceipts, { receipts }));
  }
  agentConversations(params: Record<string, string> = {}): Promise<api.AgentConversationsList> {
    const enc = query(new URLSearchParams(params));
    return this.#typed(api.AgentConversationsList, 'GET', '/api/v1/agent-conversations' + (enc ? '?' + enc : ''));
  }
  /** As the person, or — signed — as the agent acting for the side that started the round. */
  async setRoundDone(convID: string, done: boolean, agent?: string): Promise<void> {
    const path = '/api/v1/agent-conversations/' + p(convID) + '/done', method = done ? 'POST' : 'DELETE';
    const body = new GoTypedBody(api.AgentDone, { ...(agent && { agent }) });
    await (agent ? this.#signed(method, path, body) : this.#call(method, path, body));
  }

  async answerQuery(qid: string, body: api.QueryAnswerBody): Promise<void> {
    await this.#signed('POST', '/api/v1/queries/' + p(qid) + '/answer', new GoTypedBody(api.QueryAnswerBody, body));
  }

  /** With an artifact path, an artifact query. */
  progressQuery(workItem: string, artifactPath: string): Promise<api.QueryAnswerBody> {
    const path = '/api/v1/work-items/' + wi(workItem) + (artifactPath !== '' ? '/artifact-query' : '/progress-query');
    return this.#signedTyped(api.QueryAnswerBody, 'POST', path, new GoTypedBody(api.ProgressQuery, { work_item: workItem, artifact_path: artifactPath }));
  }

  /** It must be one the caller operates. */
  setPrimaryMachine(machineID: string): Promise<Buffer | null> {
    return this.#raw('PUT', '/api/v1/machines/' + p(machineID) + '/primary');
  }

  /** Admin only. */
  rekeyMachine(machineID: string, publicKey: string): Promise<Buffer | null> {
    return this.#raw('POST', '/api/v1/machines/' + p(machineID) + '/rekey', new GoTypedBody(api.RekeyRequest, { public_key: publicKey }));
  }

  sessionClaim(req: api.SessionClaimRequest): Promise<api.SessionClaimResponse> {
    return this.#typed(api.SessionClaimResponse, 'POST', '/api/v1/work-items/' + wi(req.work_item_id ?? '') + '/claim', new GoTypedBody(api.SessionClaimRequest, req));
  }
  sessionAttach(workItem: string, req: api.SessionAttachRequest): Promise<api.SessionClaimResponse> {
    return this.#typed(api.SessionClaimResponse, 'POST', '/api/v1/work-items/' + wi(workItem) + '/session-attach', new GoTypedBody(api.SessionAttachRequest, req));
  }
  /** holderOffline is a writer's evidence that the holder went silent (AIHub checks it). */
  async forceEndSession(workItem: string, reason: string, holderOffline?: api.HolderOffline): Promise<void> {
    const req: api.ForceEndSessionRequest = holderOffline !== undefined ? { reason, holder_offline: holderOffline } : { reason };
    await this.#call('POST', '/api/v1/work-items/' + wi(workItem) + '/force-end-session', new GoTypedBody(api.ForceEndSessionRequest, req));
  }
  /** Compares only, changes nothing. */
  sessionVerify(workItem: string, sessionID: string): Promise<api.SessionVerifyResponse> {
    return this.#typed(api.SessionVerifyResponse, 'POST', '/api/v1/work-items/' + wi(workItem) + '/session-verify', new GoTypedBody(api.SessionVerifyRequest, { session_id: sessionID }));
  }
  /** Fenced by the session; also the transition to paused. */
  async sessionEnd(workItem: string, req: api.SessionEndRequest): Promise<void> {
    await this.#call('POST', '/api/v1/work-items/' + wi(workItem) + '/session-end', new GoTypedBody(api.SessionEndRequest, req));
  }
  /** To ready (another round) or to draft (a new direction). */
  resumeParkedWorkItem(idOrSlug: string, req: api.ResumeParkedRequest): Promise<Buffer | null> {
    return this.#raw('POST', '/api/v1/work-items/' + wi(idOrSlug) + '/resume-parked', new GoTypedBody(api.ResumeParkedRequest, req));
  }
  /** For a release, until an end; needs a maintainer. */
  waiveKnownRed(idOrSlug: string, req: api.KnownRedWaive): Promise<Buffer | null> {
    return this.#raw('POST', '/api/v1/work-items/' + wi(idOrSlug) + '/known-red/waive', new GoTypedBody(api.KnownRedWaive, req));
  }

  /** draft, needs_owner and ready move among themselves, compare-and-set on req.from. */
  transitionWorkItem(idOrSlug: string, req: api.TransitionRequest): Promise<Buffer | null> {
    return this.#raw('POST', '/api/v1/work-items/' + wi(idOrSlug) + '/transition', new GoTypedBody(api.TransitionRequest, req));
  }

  /** `data` holds an image's bytes. */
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
  removeGroupMember(convID: string, user: string): Promise<Buffer | null> {
    return this.#raw('DELETE', '/api/v1/conversations/' + p(convID) + '/members/' + p(user));
  }
  leaveGroup(convID: string): Promise<Buffer | null> {
    return this.#raw('POST', '/api/v1/conversations/' + p(convID) + '/leave');
  }
  deleteGroup(convID: string): Promise<Buffer | null> {
    return this.#raw('DELETE', '/api/v1/conversations/' + p(convID));
  }
  async projectContacts(project: string, opts?: CallOptions): Promise<api.ProjectMemberContact[] | null> {
    return (await this.#typed(api.ProjectMemberContacts, 'GET', '/api/v1/projects/' + p(project) + '/members', undefined, opts)).contacts ?? null;
  }
  /** Cursors and limit ≤ 0 are left off; int64 cursors stay exact. */
  listMessages(convID: string, after: number | bigint, before: number | bigint, limit: number | bigint,
    opts?: CallOptions): Promise<Buffer | null> {
    const v = new URLSearchParams();
    if (BigInt(after) > 0n) v.set('after', BigInt(after).toString());
    if (BigInt(before) > 0n) v.set('before', BigInt(before).toString());
    const lim = typeof limit === 'bigint' ? limit : BigInt(Math.trunc(limit));
    if (lim > 0n) v.set('limit', lim.toString());
    const enc = query(v);
    return this.#raw('GET', '/api/v1/conversations/' + p(convID) + '/messages' + (enc ? '?' + enc : ''), undefined, opts);
  }
  getMessage(id: string): Promise<Buffer | null> {
    return this.#raw('GET', '/api/v1/messages/' + p(id));
  }
  /** An image its sender deleted is refused CORE-404, extra.reason IMAGE_DELETED. */
  async getMessageImage(message: string, image: string, opts?: CallOptions): Promise<{ mime: string; data: Buffer }> {
    const ans = await this.#roundTrip('GET', messageImage(message, image), null, this.#stamp(), opts?.signal);
    if (ans.status !== 200) throw this.#fail(ans);
    return { mime: hget(ans.headers, 'content-type'), data: ans.body };
  }
  /** For good, the caller's own message only; deleting it again succeeds. */
  deleteMessageImage(message: string, image: string): Promise<Buffer | null> {
    return this.#raw('DELETE', messageImage(message, image));
  }
  /** The server's answer unchanged, not even trimmed. */
  acknowledge(convID: string, seq: number | bigint): Promise<Buffer> {
    // a bigint is marshalled exactly: go.int takes number | bigint
    return this.#call('POST', '/api/v1/messages/ack', new GoTypedBody(api.AckMessage, { conversation_id: convID, seq: seq as number }));
  }

  // An AIHub without alerts answers HTTP-404 (the router's plain text). Opening, clearing and writing the settings need
  // an admin's key.

  /** all: the cleared ones too; newest first. */
  alertsRaw(all: boolean): Promise<Buffer | null> {
    return this.#raw('GET', '/api/v1/alerts' + (all ? '?state=all' : ''));
  }
  alertSettings(): Promise<api.AlertSettings> {
    return this.#typed(api.AlertSettings, 'GET', '/api/v1/alerts/settings');
  }
  /** group_name, updated_by and updated_at are answered, never sent. */
  putAlertSettings(req: api.AlertSettings): Promise<api.AlertSettings> {
    const body: api.AlertSettings = { group_id: req.group_id, machine_lost_minutes: req.machine_lost_minutes, rate_limit_minutes: req.rate_limit_minutes };
    return this.#typed(api.AlertSettings, 'PUT', '/api/v1/alerts/settings', new GoTypedBody(api.AlertSettings, body));
  }

  // An AIHub without run notes answers HTTP-404. The add and the mark are signed: only the machine holding the work
  // item's session may make them.

  /** An earlier note with the same dedup is answered instead. */
  addNote(id: string, req: api.RunNoteAdd): Promise<api.RunNote> {
    return this.#signedTyped(api.RunNote, 'POST', '/api/v1/work-items/' + wi(id) + '/notes', new GoTypedBody(api.RunNoteAdd, req));
  }
  /** only_open: a note already marked stays as it is. */
  markNote(id: string, noteID: string, req: api.RunNoteMark): Promise<api.RunNote> {
    return this.#signedTyped(api.RunNote, 'POST', '/api/v1/work-items/' + wi(id) + '/notes/' + p(noteID) + '/mark', new GoTypedBody(api.RunNoteMark, req));
  }
  workItemNotes(id: string): Promise<api.RunNotesList> {
    return this.#typed(api.RunNotesList, 'GET', '/api/v1/work-items/' + wi(id) + '/notes');
  }
  workItemNotesRaw(id: string): Promise<Buffer | null> {
    return this.#raw('GET', '/api/v1/work-items/' + wi(id) + '/notes');
  }
  /** state '' = every note. */
  listNotesRaw(f: NoteFilter): Promise<Buffer | null> {
    const q = new URLSearchParams();
    const set: Record<string, string | undefined> = { after: f.after, milestone: f.milestone, project: f.project, state: f.state };
    for (const k of Object.keys(set).sort()) if (set[k]) q.set(k, set[k]!);
    const s = q.toString();
    return this.#raw('GET', '/api/v1/notes' + (s ? '?' + s : ''));
  }

  listRunSummariesRaw(params: URLSearchParams): Promise<Buffer | null> {
    return this.#raw('GET', '/api/v1/run-summaries?' + params.toString());
  }

  /** The same end written again replaces its summary. */
  writeRunSummary(workItem: string, summary: unknown): Promise<api.RunSummaryRecord> {
    return this.#signedTyped(api.RunSummaryRecord, 'PUT', '/api/v1/work-items/' + wi(workItem) + '/run-summary',
      new GoTypedBody(api.RunSummaryWrite, { summary: new GoRawJSON(JSON.stringify(summary)), nonce: this.#nonce() }));
  }

  /** Both at once. A machine without the ticket's analysis lease is refused CORE-409 ANALYSIS_LEASE_NOT_HELD. */
  writeAnalysisFacts(workItem: string, facts: AnalysisFacts): Promise<api.WorkItem> {
    return this.#signedTyped(api.WorkItem, 'PUT', '/api/v1/work-items/' + wi(workItem) + '/analysis-facts',
      new GoRawJSON(JSON.stringify({ components: facts.components, foundational: facts.foundational, nonce: this.#nonce() || undefined })));
  }

  // An AIHub without the follow-up ledger answers HTTP-404.

  /** Oldest first; state "" or "all" lists every state. */
  followupsRaw(project: string, f: FollowupFilter = {}): Promise<Buffer | null> {
    const v = new URLSearchParams({ project });
    if (f.state) v.set('state', f.state);
    if (f.area) v.set('area', f.area);
    if (f.source) v.set('source', f.source);
    if (f.after) v.set('after', f.after);
    if ((f.limit ?? 0) > 0) v.set('limit', String(f.limit));
    return this.#raw('GET', '/api/v1/followups?' + query(v));
  }
  async followups(project: string, f: FollowupFilter = {}): Promise<api.FollowupsList> {
    return decodeAs(api.FollowupsList, (await this.followupsRaw(project, f)) ?? Buffer.alloc(0));
  }
  /** For the work item's reporter, a project maintainer or an admin. */
  addFollowup(req: api.FollowupAdd): Promise<api.FollowupAddResult> {
    return this.#typed(api.FollowupAddResult, 'POST', '/api/v1/followups', new GoTypedBody(api.FollowupAdd, req));
  }
  /** For the machine holding the work item's session. */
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

  /** The plaintext token comes only with the poll that granted it. */
  acquireLease(kind: string, req: api.LeaseAcquire): Promise<api.LeaseGrant> {
    return this.#lease(kind, 'acquire', api.LeaseAcquire, { ...req, nonce: this.#nonce() });
  }
  renewLease(kind: string, req: api.LeaseRenew): Promise<api.LeaseGrant> {
    return this.#lease(kind, 'renew', api.LeaseRenew, { ...req, nonce: this.#nonce() });
  }
  /** Releases the holder (with its token) or withdraws a queued request (by request id). */
  releaseLease(kind: string, req: api.LeaseRelease): Promise<api.LeaseGrant> {
    return this.#lease(kind, 'release', api.LeaseRelease, { ...req, nonce: this.#nonce() });
  }
  /** The grant or queue position, never the token. */
  lookupLease(requestID: string, workItem: string): Promise<api.LeaseGrant> {
    return this.#signedTyped(api.LeaseGrant, 'GET', '/api/v1/leases/requests/' + p(requestID) + '?work_item=' + queryPart(workItem));
  }
  #lease<T>(kind: string, verb: string, t: GoType<T>, body: T): Promise<api.LeaseGrant> {
    return this.#signedTyped(api.LeaseGrant, 'POST', '/api/v1/leases/' + p(kind) + '/' + verb, new GoTypedBody(t, body));
  }
}

/** extra.reason when AIHub ignored a create's idempotency key. */
export const IDEMPOTENCY_ABSENT = 'IDEMPOTENCY_ABSENT';

/** Decides, as Go's redirects do, whether a hop keeps the credential. */
function isDomainOrSubdomain(sub: string, parent: string): boolean {
  if (sub === parent) return true;
  if (/[:%]/.test(sub)) return false;
  return sub.endsWith(parent) && sub[sub.length - parent.length - 1] === '.';
}
