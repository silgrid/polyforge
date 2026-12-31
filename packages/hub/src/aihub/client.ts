// Station code and the CLI's own process only: a step agent holds no AIHub key.

import type { KeyObject } from 'node:crypto';
import { GoRawJSON } from '@polyforge/kernel';
import { api, decode, go, GoTyped as GoTypedBody, marshal, ERROR_CODES, type GoType } from '@polyforge/contract/host';
import { asPfError, PfError } from '@polyforge/kernel';
import { HEADER_MACHINE_ID, HEADER_NONCE, HEADER_SIGNATURE, HEADER_TIMESTAMP, newNonce, sign } from '../machinesign/index.ts';
import { headerName, pathBytes, query, queryPart, responseText, segment, target, waitDuration } from './target.ts';
import { CreateWorkItemRequest, WorkItemEvent, type FleetLiveQuery, type FollowupFilter, type MemorySearch, type NoteFilter, type WorkItemFilter } from './types.ts';

export const MAX_ANSWER_BYTES = 32 << 20;
export const DEFAULT_TIMEOUT_MS = 60_000;
export const SEARCH_EXCERPT_RUNES = 120;
const LIST_CHILDREN_LIMIT = 1000;
const MAX_REDIRECTS = 10;

export class AihubError extends PfError {
  retryAfterMs?: number;
  constructor(code: string, detail: string, extra?: GoRawJSON) {
    super(code, detail, extra);
    this.name = 'AihubError';
  }
}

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
  header?: Record<string, string | string[]>;
  timeoutMs?: number;
  now?: () => number;
  nonce?: () => string;
  transport: HubTransport;
}

export interface HubExchange {
  method: string;
  scheme: string;
  hostname: string;
  port: string;
  requestURI: string;
  headers: string[];
  body: Buffer | null;
  gzip: boolean;
  signal: AbortSignal;
}

export interface HubAnswer {
  status: number;
  headers: Record<string, string[]>;
  body: Buffer;
}

export interface HubTransport {
  send(x: HubExchange): Promise<HubAnswer>;
}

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
      gz.on('error', (e) => {
        if (done) return;
        done = true;
        reject(e);
      });
      gz.on('end', () => {
        if (done) return;
        done = true;
        resolve(Buffer.concat(chunks, size));
      });
      gz.end(raw);
    });
  }
  return { status, headers, body: body.length > MAX_ANSWER_BYTES ? body.subarray(0, MAX_ANSWER_BYTES) : body };
}

export interface CallOptions {
  signal?: AbortSignal;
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

function errURL(u: URL): string {
  const safe = new URL(u);
  if (safe.password) safe.password = '***';
  return safe.href;
}

export function op(method: string): string {
  if (method === '') return 'Get';
  return method[0] + method.slice(1).toLowerCase();
}

const JSON_WS = new Set([0x20, 0x09, 0x0a, 0x0d]);

function rawJSON(data: Buffer): Buffer {
  try {
    JSON.parse(responseText(data));
  } catch (e) {
    throw new AihubDecodeError((e as Error).message, { cause: e });
  }
  let a = 0;
  let b = data.length;
  while (a < b && JSON_WS.has(data[a]!)) a++;
  while (b > a && JSON_WS.has(data[b - 1]!)) b--;
  return data.subarray(a, b);
}

function decodeAs<T>(t: GoType<T>, data: Buffer): T {
  if (data.length === 0) return (t.kind === 'struct' ? {} : null) as T;
  try {
    const v = decode(t, responseText(data));
    return (v === undefined && t.kind === 'struct' ? {} : v) as T;
  } catch (e) {
    throw new AihubDecodeError((e as Error).message, { cause: e });
  }
}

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

/** The text must agree with verifyMachine's in the server's machineface.go. */
export function machineNotRegistered(detail: string): boolean {
  return /^machine \S+ is not registered$/.test(detail);
}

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

const listOf = <T>(t: GoType<T>): GoType<{ items?: T[] | null }> => go.struct('itemList', () => [go.field('items', go.slice(t))]);

const workItems = (data: Buffer): api.WorkItem[] | null => decodeAs(listOf(api.WorkItem), data).items ?? null;

interface ReadyFacts {
  content_facts?: api.ContentFacts;
  components?: string[] | null;
  foundational?: boolean;
  required_capabilities?: string[] | null;
  waited_by?: number;
  held_by?: string;
}
const ReadyFacts: GoType<ReadyFacts> = go.struct('aihubclient.ReadyFacts', () => [
  go.field('content_facts', api.ContentFacts),
  go.field('components', go.slice(go.string)),
  go.field('foundational', go.bool),
  go.field('required_capabilities', go.slice(go.string)),
  go.field('waited_by', go.int),
  go.field('held_by', go.string),
]);

const ItemEvents: GoType<{ attrs?: { events?: WorkItemEvent[] | null } }> = go.struct('aihubclient.ItemEvents', () => [
  go.field('attrs', go.struct('', () => [go.field('events', go.slice(WorkItemEvent))])),
]);

export interface ReadyItem {
  item: api.WorkItem;
  facts: api.ContentFacts;
  claim: { waitedBy: number; capabilities: string[]; heldBy: string };
  analysis?: AnalysisFacts;
}

export interface AnalysisFacts {
  components: string[];
  foundational: boolean;
}


const p = segment;
const wi = escapeWorkItemRef;
const messageImage = (message: string, image: string) => '/api/v1/messages/' + p(message) + '/images/' + p(image);

export class AihubClient {
  readonly baseURL: string;
  readonly header: Header = new Map();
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
            : 'timed out waiting for the AIHub'
          : (e as Error).message;
        throw new AihubTransportError(`${op(method)} ${JSON.stringify(errURL(url))}: ${why}`, { cause: e });
      }
      hops++;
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
    // Node adds no Host to an array of headers.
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
      raw = Buffer.from(JSON.stringify(body));
      hset(h, 'Content-Type', 'application/json');
    }
    const ans = await this.#roundTrip(method, path, raw, h, opts?.signal);
    if (ans.status < 200 || ans.status >= 300) throw this.#fail(ans);
    return ans.body;
  }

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

  doRaw(method: string, path: string, body?: unknown, opts?: CallOptions): Promise<Buffer | null> {
    return this.#raw(method, path, body, opts);
  }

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

  async #signedAnswer(method: string, path: string, body: unknown): Promise<Answer> {
    if (!this.machineKey || this.machineID === '') throw new AihubError(ERROR_CODES.ErrAuthUnauthorized, 'machine identity is not loaded');
    const raw = body !== undefined && body !== null ? Buffer.from(JSON.stringify(body)) : Buffer.alloc(0);
    const h = this.#stamp();
    if (body !== undefined && body !== null) hset(h, 'Content-Type', 'application/json');
    this.#signHeaders(h, method, path, raw);
    return this.#roundTrip(method, path, raw, h);
  }

  /** Signed: AIHub files an unsigned create as human, whatever source it names. */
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

  async getWorkItemEvents(idOrSlug: string): Promise<WorkItemEvent[] | null> {
    const data = await this.#call('GET', '/api/v1/work-items/' + wi(idOrSlug) + '?include=events', undefined);
    return decodeAs(ItemEvents, data).attrs?.events ?? null;
  }

  async queue(project: string): Promise<api.WorkItem[] | null> {
    return workItems(await this.#call('GET', '/api/v1/projects/' + p(project) + '/ready-queue', undefined));
  }

  async readyItems(project: string, machine: string): Promise<ReadyItem[]> {
    const q = new URLSearchParams({ view: 'items' });
    if (machine !== '') q.set('machine', machine);
    const data = await this.#call('GET', '/api/v1/projects/' + p(project) + '/ready-queue?' + query(q), undefined);
    const facts = decodeAs(listOf(ReadyFacts), data).items ?? [];
    return (workItems(data) ?? []).map((item, i) => {
      const { content_facts, components, foundational = false, required_capabilities, waited_by = 0, held_by = '' } = facts[i]!;
      return {
        item,
        facts: content_facts ?? { acceptance: false, analysis: false },
        claim: { waitedBy: waited_by, capabilities: required_capabilities ?? [], heldBy: held_by },
        ...(components ? { analysis: { components, foundational } } : {}),
      };
    });
  }

  createWorkItem(req: CreateWorkItemRequest): Promise<Buffer | null> {
    return this.#raw('POST', '/api/v1/work-items', new GoTypedBody(CreateWorkItemRequest, req));
  }

  getWorkItemRaw(idOrSlug: string, events = false): Promise<Buffer | null> {
    return this.#raw('GET', '/api/v1/work-items/' + wi(idOrSlug) + (events ? '?include=events' : ''));
  }

  patchWorkItem(id: string, body: Record<string, unknown> | null, opts?: WriteOptions): Promise<Buffer | null> {
    return this.#raw('PATCH', '/api/v1/work-items/' + wi(id), body ?? new GoRawJSON('null'), opts);
  }

  addComment(id: string, req: api.AddCommentRequest, opts?: WriteOptions): Promise<Buffer | null> {
    return this.#raw('POST', '/api/v1/work-items/' + wi(id) + '/comments', new GoTypedBody(api.AddCommentRequest, req), opts);
  }

  commentWorkItem(id: string, req: api.ThreadCommentRequest): Promise<Buffer | null> {
    return this.#raw('POST', '/api/v1/work-items/' + wi(id) + '/thread', new GoTypedBody(api.ThreadCommentRequest, req));
  }

  commentMemory(id: string, req: api.ThreadCommentRequest): Promise<Buffer | null> {
    return this.#raw('POST', '/api/v1/memories/' + p(id) + '/thread', new GoTypedBody(api.ThreadCommentRequest, req));
  }

  cancelWorkItem(id: string): Promise<Buffer | null> {
    return this.#raw('POST', '/api/v1/work-items/' + wi(id) + '/cancel', {});
  }

  wrapWorkItem(id: string, req: api.WrapRequest): Promise<Buffer | null> {
    return this.#raw('POST', '/api/v1/work-items/' + wi(id) + '/wrap', new GoTypedBody(api.WrapRequest, req));
  }

  listWorkItemsRaw(project: string, status: string, limit: number): Promise<Buffer | null> {
    return this.listWorkItemsFilteredRaw({ project, status, limit });
  }

  async listChildren(parentID: string): Promise<api.WorkItem[] | null> {
    const items = await this.listWorkItems({ parent: parentID, limit: LIST_CHILDREN_LIMIT });
    return items === null ? null : items.filter((w) => w.parent_id === parentID);
  }

  async listWorkItems(f: WorkItemFilter): Promise<api.WorkItem[] | null> {
    return workItems(await this.#call('GET', filterPath('/api/v1/work-items', f), undefined));
  }

  listWorkItemsFilteredRaw(f: WorkItemFilter | URLSearchParams): Promise<Buffer | null> {
    const base = '/api/v1/work-items';
    return this.#raw('GET', f instanceof URLSearchParams ? base + '?' + f.toString() : filterPath(base, f));
  }

  listWorkItemSummariesRaw(f: WorkItemFilter): Promise<Buffer | null> {
    return this.#raw('GET', filterPath('/api/v1/work-items/summary', f));
  }

  writeAttrs(id: string, req: api.AttrsWriteRequest): Promise<api.WorkItem> {
    return this.#signedTyped(api.WorkItem, 'PATCH', '/api/v1/work-items/' + wi(id) + '/attrs', new GoTypedBody(api.AttrsWriteRequest, req));
  }

  readyQueueRaw(project: string): Promise<Buffer | null> {
    return this.#raw('GET', '/api/v1/projects/' + p(project) + '/ready-queue');
  }

  addDependency(blocking: string, blocked: string, kind: string, opts?: WriteOptions): Promise<Buffer | null> {
    return this.#raw('POST', '/api/v1/work-items/' + wi(blocked) + '/dependencies', { blocking_wi_id: blocking, kind }, opts);
  }

  removeDependency(blocking: string, blocked: string, kind: string): Promise<Buffer | null> {
    return this.#raw('DELETE', '/api/v1/work-items/' + wi(blocked) + '/dependencies/' + wi(blocking) + '/' + segment(kind));
  }

  dependenciesRaw(idOrSlug: string): Promise<Buffer | null> {
    return this.#raw('GET', '/api/v1/work-items/' + wi(idOrSlug) + '/dependencies');
  }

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

  getMemory(id: string): Promise<Buffer | null> {
    return this.#raw('GET', '/api/v1/memories/' + p(id));
  }

  getMemoryContent(id: string): Promise<Buffer> {
    return this.#call('GET', '/api/v1/memories/' + p(id) + '?format=content', undefined);
  }

  slackStatus(): Promise<api.SlackStatus> {
    return this.#typed(api.SlackStatus, 'GET', '/api/v1/slack');
  }
  connectSlack(req: api.SlackTokens): Promise<Buffer | null> {
    return this.#raw('PUT', '/api/v1/slack', new GoTypedBody(api.SlackTokens, req));
  }
  disconnectSlack(): Promise<Buffer | null> {
    return this.#raw('DELETE', '/api/v1/slack');
  }
  slackCode(): Promise<api.SlackCode> {
    return this.#typed(api.SlackCode, 'POST', '/api/v1/slack/bind');
  }
  unbindSlack(): Promise<Buffer | null> {
    return this.#raw('DELETE', '/api/v1/slack/bind');
  }

  jiraStatus(): Promise<api.JiraStatus> {
    return this.#typed(api.JiraStatus, 'GET', '/api/v1/jira');
  }
  connectJira(req: api.JiraApp): Promise<Buffer | null> {
    return this.#raw('PUT', '/api/v1/jira', new GoTypedBody(api.JiraApp, req));
  }
  disconnectJira(): Promise<Buffer | null> {
    return this.#raw('DELETE', '/api/v1/jira');
  }
  linkJira(): Promise<api.JiraLink> {
    return this.#typed(api.JiraLink, 'POST', '/api/v1/jira/link');
  }
  unlinkJira(): Promise<Buffer | null> {
    return this.#raw('DELETE', '/api/v1/jira/link');
  }
  jiraProjects(): Promise<api.JiraProjects> {
    return this.#typed(api.JiraProjects, 'GET', '/api/v1/jira/projects');
  }
  jiraOptions(cloudID: string, jiraID: string): Promise<api.JiraOptions> {
    return this.#typed(api.JiraOptions, 'GET', '/api/v1/jira/projects/' + p(cloudID) + '/' + p(jiraID));
  }
  projectJira(idOrName: string): Promise<api.ProjectJira> {
    return this.#typed(api.ProjectJira, 'GET', '/api/v1/projects/' + p(idOrName) + '/jira');
  }
  setProjectJira(idOrName: string, req: api.ProjectJira): Promise<Buffer | null> {
    return this.#raw('PUT', '/api/v1/projects/' + p(idOrName) + '/jira', new GoTypedBody(api.ProjectJira, req));
  }
  unsetProjectJira(idOrName: string): Promise<Buffer | null> {
    return this.#raw('DELETE', '/api/v1/projects/' + p(idOrName) + '/jira');
  }
  workItemJira(idOrSlug: string): Promise<Buffer | null> {
    return this.#raw('GET', '/api/v1/work-items/' + wi(idOrSlug) + '/jira');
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

  heartbeat(req: api.MachineHeartbeat): Promise<api.MachineHeartbeatResult> {
    return this.#signedTyped(api.MachineHeartbeatResult, 'POST', '/api/v1/machines/heartbeat', new GoTypedBody(api.MachineHeartbeat, req));
  }
  listMachinesRaw(): Promise<Buffer | null> {
    return this.#raw('GET', '/api/v1/machines');
  }
  listMachines(): Promise<api.MachinesList> {
    return this.#typed(api.MachinesList, 'GET', '/api/v1/machines');
  }

  fleetLiveRaw(q: FleetLiveQuery): Promise<Buffer | null> {
    return this.#raw('GET', fleetLivePath(q));
  }

  inbox(faces: string, waitMs: number): Promise<api.MachineInbox> {
    let path = '/api/v1/machines/inbox?faces=' + queryPart(faces);
    if (waitMs > 0) path += '&wait=' + waitDuration(waitMs);
    return this.#signedTyped(api.MachineInbox, 'GET', path);
  }

  reportAgents(req: api.AgentsReport): Promise<api.AgentsReported> {
    return this.#signedTyped(api.AgentsReported, 'PUT', '/api/v1/machines/agents', new GoTypedBody(api.AgentsReport, req));
  }
  listAgents(params: Record<string, string> = {}): Promise<api.AgentsList> {
    const enc = query(new URLSearchParams(params));
    return this.#typed(api.AgentsList, 'GET', '/api/v1/agents' + (enc ? '?' + enc : ''));
  }
  dashboardWorkItems(params: Record<string, string> = {}): Promise<api.DashboardWorkItems> {
    const enc = query(new URLSearchParams(params));
    return this.#typed(api.DashboardWorkItems, 'GET', '/api/v1/dashboard/work-items' + (enc ? '?' + enc : ''));
  }
  dashboardLinks(params: Record<string, string> = {}): Promise<api.DashboardLinks> {
    const enc = query(new URLSearchParams(params));
    return this.#typed(api.DashboardLinks, 'GET', '/api/v1/dashboard/links' + (enc ? '?' + enc : ''));
  }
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
  async setRoundDone(convID: string, done: boolean, agent?: string): Promise<void> {
    const path = '/api/v1/agent-conversations/' + p(convID) + '/done', method = done ? 'POST' : 'DELETE';
    const body = new GoTypedBody(api.AgentDone, { ...(agent && { agent }) });
    await (agent ? this.#signed(method, path, body) : this.#call(method, path, body));
  }

  async answerQuery(qid: string, body: api.QueryAnswerBody): Promise<void> {
    await this.#signed('POST', '/api/v1/queries/' + p(qid) + '/answer', new GoTypedBody(api.QueryAnswerBody, body));
  }

  progressQuery(workItem: string, artifactPath: string): Promise<api.QueryAnswerBody> {
    const path = '/api/v1/work-items/' + wi(workItem) + (artifactPath !== '' ? '/artifact-query' : '/progress-query');
    return this.#signedTyped(api.QueryAnswerBody, 'POST', path, new GoTypedBody(api.ProgressQuery, { work_item: workItem, artifact_path: artifactPath }));
  }

  setPrimaryMachine(machineID: string): Promise<Buffer | null> {
    return this.#raw('PUT', '/api/v1/machines/' + p(machineID) + '/primary');
  }

  async removeMachine(machineID: string): Promise<void> {
    await this.#raw('DELETE', '/api/v1/machines/' + p(machineID));
  }

  rekeyMachine(machineID: string, publicKey: string): Promise<Buffer | null> {
    return this.#raw('POST', '/api/v1/machines/' + p(machineID) + '/rekey', new GoTypedBody(api.RekeyRequest, { public_key: publicKey }));
  }

  sessionClaim(req: api.SessionClaimRequest): Promise<api.SessionClaimResponse> {
    return this.#typed(api.SessionClaimResponse, 'POST', '/api/v1/work-items/' + wi(req.work_item_id ?? '') + '/claim', new GoTypedBody(api.SessionClaimRequest, req));
  }
  sessionAttach(workItem: string, req: api.SessionAttachRequest): Promise<api.SessionClaimResponse> {
    return this.#typed(api.SessionClaimResponse, 'POST', '/api/v1/work-items/' + wi(workItem) + '/session-attach', new GoTypedBody(api.SessionAttachRequest, req));
  }
  async forceEndSession(workItem: string, reason: string, holderOffline?: api.HolderOffline): Promise<void> {
    const req: api.ForceEndSessionRequest = holderOffline !== undefined ? { reason, holder_offline: holderOffline } : { reason };
    await this.#call('POST', '/api/v1/work-items/' + wi(workItem) + '/force-end-session', new GoTypedBody(api.ForceEndSessionRequest, req));
  }
  sessionVerify(workItem: string, sessionID: string): Promise<api.SessionVerifyResponse> {
    return this.#typed(api.SessionVerifyResponse, 'POST', '/api/v1/work-items/' + wi(workItem) + '/session-verify', new GoTypedBody(api.SessionVerifyRequest, { session_id: sessionID }));
  }
  async sessionEnd(workItem: string, req: api.SessionEndRequest): Promise<void> {
    await this.#call('POST', '/api/v1/work-items/' + wi(workItem) + '/session-end', new GoTypedBody(api.SessionEndRequest, req));
  }
  resumeParkedWorkItem(idOrSlug: string, req: api.ResumeParkedRequest): Promise<Buffer | null> {
    return this.#raw('POST', '/api/v1/work-items/' + wi(idOrSlug) + '/resume-parked', new GoTypedBody(api.ResumeParkedRequest, req));
  }
  waiveKnownRed(idOrSlug: string, req: api.KnownRedWaive): Promise<Buffer | null> {
    return this.#raw('POST', '/api/v1/work-items/' + wi(idOrSlug) + '/known-red/waive', new GoTypedBody(api.KnownRedWaive, req));
  }

  transitionWorkItem(idOrSlug: string, req: api.TransitionRequest): Promise<Buffer | null> {
    return this.#raw('POST', '/api/v1/work-items/' + wi(idOrSlug) + '/transition', new GoTypedBody(api.TransitionRequest, req));
  }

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
  setGroupSlack(convID: string, on: boolean): Promise<Buffer | null> {
    return this.#raw('PUT', '/api/v1/conversations/' + p(convID) + '/slack', new GoTypedBody(api.GroupSlack, { on }));
  }
  deleteGroup(convID: string): Promise<Buffer | null> {
    return this.#raw('DELETE', '/api/v1/conversations/' + p(convID));
  }
  async projectContacts(project: string, opts?: CallOptions): Promise<api.ProjectMemberContact[] | null> {
    return (await this.#typed(api.ProjectMemberContacts, 'GET', '/api/v1/projects/' + p(project) + '/members', undefined, opts)).contacts ?? null;
  }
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
  async getMessageImage(message: string, image: string, opts?: CallOptions): Promise<{ mime: string; data: Buffer }> {
    const ans = await this.#roundTrip('GET', messageImage(message, image), null, this.#stamp(), opts?.signal);
    if (ans.status !== 200) throw this.#fail(ans);
    return { mime: hget(ans.headers, 'content-type'), data: ans.body };
  }
  deleteMessageImage(message: string, image: string): Promise<Buffer | null> {
    return this.#raw('DELETE', messageImage(message, image));
  }
  acknowledge(convID: string, seq: number | bigint): Promise<Buffer> {
    return this.#call('POST', '/api/v1/messages/ack', new GoTypedBody(api.AckMessage, { conversation_id: convID, seq: seq as number }));
  }

  addNote(id: string, req: api.RunNoteAdd): Promise<api.RunNote> {
    return this.#signedTyped(api.RunNote, 'POST', '/api/v1/work-items/' + wi(id) + '/notes', new GoTypedBody(api.RunNoteAdd, req));
  }
  markNote(id: string, noteID: string, req: api.RunNoteMark): Promise<api.RunNote> {
    return this.#signedTyped(api.RunNote, 'POST', '/api/v1/work-items/' + wi(id) + '/notes/' + p(noteID) + '/mark', new GoTypedBody(api.RunNoteMark, req));
  }
  workItemNotes(id: string): Promise<api.RunNotesList> {
    return this.#typed(api.RunNotesList, 'GET', '/api/v1/work-items/' + wi(id) + '/notes');
  }
  workItemNotesRaw(id: string): Promise<Buffer | null> {
    return this.#raw('GET', '/api/v1/work-items/' + wi(id) + '/notes');
  }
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

  writeRunSummary(workItem: string, summary: unknown): Promise<api.RunSummaryRecord> {
    return this.#signedTyped(api.RunSummaryRecord, 'PUT', '/api/v1/work-items/' + wi(workItem) + '/run-summary',
      new GoTypedBody(api.RunSummaryWrite, { summary, nonce: this.#nonce() }));
  }

  writeAnalysisFacts(workItem: string, facts: AnalysisFacts): Promise<api.WorkItem> {
    return this.#signedTyped(api.WorkItem, 'PUT', '/api/v1/work-items/' + wi(workItem) + '/analysis-facts',
      { components: facts.components, foundational: facts.foundational, nonce: this.#nonce() || undefined });
  }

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
  addFollowup(req: api.FollowupAdd): Promise<api.FollowupAddResult> {
    return this.#typed(api.FollowupAddResult, 'POST', '/api/v1/followups', new GoTypedBody(api.FollowupAdd, req));
  }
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

  acquireLease(kind: string, req: api.LeaseAcquire): Promise<api.LeaseGrant> {
    return this.#lease(kind, 'acquire', api.LeaseAcquire, { ...req, nonce: this.#nonce() });
  }
  renewLease(kind: string, req: api.LeaseRenew): Promise<api.LeaseGrant> {
    return this.#lease(kind, 'renew', api.LeaseRenew, { ...req, nonce: this.#nonce() });
  }
  releaseLease(kind: string, req: api.LeaseRelease): Promise<api.LeaseGrant> {
    return this.#lease(kind, 'release', api.LeaseRelease, { ...req, nonce: this.#nonce() });
  }
  lookupLease(requestID: string, workItem: string): Promise<api.LeaseGrant> {
    return this.#signedTyped(api.LeaseGrant, 'GET', '/api/v1/leases/requests/' + p(requestID) + '?work_item=' + queryPart(workItem));
  }
  #lease<T>(kind: string, verb: string, t: GoType<T>, body: T): Promise<api.LeaseGrant> {
    return this.#signedTyped(api.LeaseGrant, 'POST', '/api/v1/leases/' + p(kind) + '/' + verb, new GoTypedBody(t, body));
  }

  listShares(kind?: string, opts?: CallOptions): Promise<api.SharedItems> {
    const enc = kind ? '?kind=' + queryPart(kind) : '';
    return this.#typed(api.SharedItems, 'GET', '/api/v1/shares' + enc, undefined, opts);
  }
  getShare(kind: string, user: string, item: string, opts?: CallOptions): Promise<api.SharedItem> {
    return this.#typed(api.SharedItem, 'GET', '/api/v1/shares/' + p(kind) + '/' + p(user) + '/' + p(item), undefined, opts);
  }
  putShare(kind: string, item: string, req: api.ShareRequest, opts?: CallOptions): Promise<api.SharedItem> {
    return this.#typed(api.SharedItem, 'PUT', '/api/v1/shares/' + p(kind) + '/' + p(item), new GoTypedBody(api.ShareRequest, req), opts);
  }
  async deleteShare(kind: string, user: string, item: string, opts?: CallOptions): Promise<void> {
    await this.#call('DELETE', '/api/v1/shares/' + p(kind) + '/' + p(user) + '/' + p(item), undefined, opts);
  }
}

function isDomainOrSubdomain(sub: string, parent: string): boolean {
  if (sub === parent) return true;
  if (/[:%]/.test(sub)) return false;
  return sub.endsWith(parent) && sub[sub.length - parent.length - 1] === '.';
}
