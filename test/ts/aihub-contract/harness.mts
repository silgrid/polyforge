import assert from 'node:assert/strict';
import { createHash, createPublicKey, verify as edVerify, type KeyObject } from 'node:crypto';
import { createServer, type Server, type Socket } from 'node:net';
import {
  AihubClient,
  AihubDecodeError,
  AihubError,
  AihubTransportError,
  privateKeyFromSeed,
  publicKeyRaw,
  type ClientOptions,
} from '@polyforge/hub';

export type HeaderPair = [string, string];

export interface CannedResponse {
  status: number;
  headers?: HeaderPair[];
  body?: string | Buffer;
}

export interface RecordedRequest {
  method: string;
  uri: string;
  headers: HeaderPair[];
  body: Buffer;
}

export interface ClientConfig {
  apiKey?: string;
  basePath?: string;
  header?: Record<string, string | string[]>;
  machineID?: string;
  seed?: Buffer;
  now?: () => number;
  nonce?: () => string;
}

export interface ContractFixture {
  readonly origin: string;
  readonly originAlt: string;
  reset(responses: CannedResponse[]): void;
  recorded(): RecordedRequest[];
  remaining(): number;
  client(cfg?: ClientConfig): AihubClient;
}

export interface CaptureServer {
  readonly server: Server;
  origin: string;
  originAlt: string;
  reset(responses: CannedResponse[]): void;
  recorded(): RecordedRequest[];
  remaining(): number;
  close(): Promise<void>;
}

export interface ExpectedRequest {
  method: string;
  uri: string;
  body?: unknown;
  rawBody?: string | Buffer;
  contentType?: string;
  headers?: Record<string, string | string[]>;
  absentHeaders?: string[];
  signed?: {
    machineID: string;
    timestamp: string;
    nonce: string;
    seed?: Buffer;
  };
}

export type ExpectedResult =
  | { kind: 'void' }
  | { kind: 'null' }
  | { kind: 'raw'; value: string | Buffer }
  | { kind: 'json'; value: unknown }
  | { kind: 'deep'; value: unknown }
  | { kind: 'forward'; status: number; contentType: string; body: string | Buffer }
  | { kind: 'apiError'; code: string; detail: string; extra?: unknown }
  | { kind: 'decodeError' }
  | { kind: 'transportError'; messageIncludes?: string };

export interface ContractCase {
  name: string;
  client?: ClientConfig;
  responses: CannedResponse[];
  call: (c: AihubClient) => Promise<unknown>;
  requests: ExpectedRequest[];
  expect: ExpectedResult;
}

export type TestFn = (name: string, fn: () => Promise<void>) => void;

export const DEFAULT_KEY = 'pfk_test_key';
export const DEFAULT_SEED = Buffer.alloc(32, 0x3a);
export const FIXED_NOW = 1_798_466_455_250;
export const FIXED_TS = '1798466455';
export const NONCE_1 = '00000000000000000000000000000001';
export const NONCE_2 = '00000000000000000000000000000002';

export const SAMPLE_WI_OBJ = {
  id: 'wi_1',
  slug: 'p#1',
  seq: 1,
  project_id: 'prj_1',
  project: 'p',
  goal: 'g <&>',
  content: 'c',
  parent_id: null,
  status: 'ready',
  priority: 'normal',
  milestone: null,
  labels: ['b', 'a'],
  attrs: { z: 1, a: { n: [1.5, 'x'] } },
  reporter: 'usr_1',
  assignee: null,
  waiting_on: null,
  bundle_name: 'develop',
  created_at: '2026-12-01T00:00:00Z',
  updated_at: '2026-12-01T00:00:01Z',
  closed_at: null,
};

export const SAMPLE_WI_JSON = JSON.stringify({ ...SAMPLE_WI_OBJ, unknown_field: { k: true } });

export const ok = (
  body: string | Buffer,
  status = 200,
  headers: HeaderPair[] = [['Content-Type', 'application/json']],
): CannedResponse => ({ status, headers, body });

export const redirect = (status: number, loc: string): CannedResponse => ({
  status,
  headers: [['Location', loc], ['Content-Type', 'text/html']],
  body: 'moved',
});

const STATUS_TEXT: Record<number, string> = {
  200: 'OK',
  201: 'Created',
  204: 'No Content',
  301: 'Moved Permanently',
  302: 'Found',
  303: 'See Other',
  304: 'Not Modified',
  307: 'Temporary Redirect',
  308: 'Permanent Redirect',
  400: 'Bad Request',
  401: 'Unauthorized',
  403: 'Forbidden',
  404: 'Not Found',
  409: 'Conflict',
  418: 'Teapot',
  500: 'Internal Server Error',
  502: 'Bad Gateway',
  503: 'Service Unavailable',
};

export function createCaptureServer(opts: { closeAfterResponse?: boolean } = {}): CaptureServer {
  let queue: CannedResponse[] = [];
  let got: RecordedRequest[] = [];
  const sockets = new Set<Socket>();
  const state: CaptureServer = {
    server: null as unknown as Server,
    origin: '',
    originAlt: '',
    reset(responses) {
      queue = [...responses];
      got = [];
    },
    recorded: () => got,
    remaining: () => queue.length,
    async close() {
      for (const s of sockets) s.destroy();
      await new Promise((res) => state.server.close(res));
    },
  };
  const server = createServer((sock) => {
    sockets.add(sock);
    sock.on('close', () => sockets.delete(sock));
    sock.on('error', () => {});
    let buf = Buffer.alloc(0);
    sock.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      for (;;) {
        const end = buf.indexOf('\r\n\r\n');
        if (end < 0) return;
        const lines = buf.subarray(0, end).toString('latin1').split('\r\n');
        let length = 0;
        const headers: HeaderPair[] = [];
        for (const h of lines.slice(1)) {
          const i = h.indexOf(':');
          const name = h.slice(0, i).toLowerCase();
          const value = h.slice(i + 1).trim();
          if (name === 'content-length') length = Number(value);
          if (name === 'user-agent' || name === 'connection') continue;
          headers.push([name, Buffer.from(value, 'latin1').toString('utf8')]);
        }
        if (buf.length < end + 4 + length) return;
        const body = Buffer.from(buf.subarray(end + 4, end + 4 + length));
        buf = buf.subarray(end + 4 + length);
        const [method, uri] = lines[0]!.split(' ');
        headers.sort((x, y) => (x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : 0));
        got.push({ method: method!, uri: uri!, headers, body });
        const resp = queue.shift() ?? { status: 599, headers: [['Content-Type', 'text/plain']], body: 'no canned response' };
        let out = `HTTP/1.1 ${resp.status} ${STATUS_TEXT[resp.status] ?? 'Status'}\r\n`;
        for (const [k, v] of resp.headers ?? []) {
          out += `${k}: ${v.replaceAll('{{origin_alt}}', state.originAlt).replaceAll('{{origin}}', state.origin)}\r\n`;
        }
        const b = resp.body === undefined ? Buffer.alloc(0) : typeof resp.body === 'string' ? Buffer.from(resp.body) : resp.body;
        if (resp.status !== 204 && resp.status !== 304) out += `Content-Length: ${b.length}\r\n`;
        const payload = Buffer.concat([
          Buffer.from(out + '\r\n', 'latin1'),
          method !== 'HEAD' && resp.status !== 204 && resp.status !== 304 ? b : Buffer.alloc(0),
        ]);
        if (opts.closeAfterResponse) sock.end(payload);
        else sock.write(payload);
      }
    });
  });
  (state as { server: Server }).server = server;
  return state;
}

export function buildClientOptions(cfg: ClientConfig = {}): {
  apiKey: string;
  basePath: string;
  opts: Omit<ClientOptions, 'transport'>;
  seed?: Buffer;
  machineID?: string;
} {
  return {
    apiKey: cfg.apiKey ?? DEFAULT_KEY,
    basePath: cfg.basePath ?? '',
    opts: {
      header: cfg.header ?? { 'X-PF-Profile': 'p1' },
      now: cfg.now ?? (() => FIXED_NOW),
      nonce: cfg.nonce,
    },
    seed: cfg.seed,
    machineID: cfg.machineID,
  };
}

export function attachIdentity(c: AihubClient, cfg: ClientConfig = {}): AihubClient {
  if (cfg.seed) c.setMachineIdentity(cfg.machineID ?? 'mach-1', privateKeyFromSeed(cfg.seed));
  else if (cfg.machineID) c.machineID = cfg.machineID;
  return c;
}

const headerValues = (req: RecordedRequest, name: string): string[] =>
  req.headers.filter(([k]) => k === name.toLowerCase()).map(([, v]) => v);

const headerOne = (req: RecordedRequest, name: string): string | undefined => headerValues(req, name)[0];

const resolvePlaceholders = (s: string, fx: ContractFixture): string =>
  s
    .replaceAll('{{origin_alt}}', fx.originAlt)
    .replaceAll('{{origin}}', fx.origin)
    .replaceAll('{{host_alt}}', fx.originAlt.slice('http://'.length))
    .replaceAll('{{host}}', fx.origin.slice('http://'.length));

function unescapePath(uri: string): Buffer {
  const path = uri.split('?')[0]!;
  return Buffer.from(path.replace(/%[\da-f]{2}/gi, (hex) => String.fromCharCode(parseInt(hex.slice(1), 16))), 'latin1');
}

function publicKeyOf(seed: Buffer): KeyObject {
  const raw = publicKeyRaw(privateKeyFromSeed(seed));
  return createPublicKey({ key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), raw]), format: 'der', type: 'spki' });
}

function verifyLiteralSignature(req: RecordedRequest, spec: NonNullable<ExpectedRequest['signed']>, label: string): void {
  assert.equal(headerOne(req, 'x-pf-machine-id'), spec.machineID, `${label}: machine id`);
  assert.equal(headerOne(req, 'x-pf-timestamp'), spec.timestamp, `${label}: timestamp`);
  assert.equal(headerOne(req, 'x-pf-nonce'), spec.nonce, `${label}: nonce`);
  const sig = headerOne(req, 'x-pf-signature');
  assert.ok(sig && /^[0-9a-f]+$/.test(sig), `${label}: signature hex`);
  const bodyHash = createHash('sha256').update(req.body).digest('hex');
  const nl = Buffer.from('\n');
  const literal = Buffer.concat([
    Buffer.from(req.method, 'utf8'),
    nl,
    unescapePath(req.uri),
    nl,
    Buffer.from(bodyHash, 'utf8'),
    nl,
    Buffer.from(spec.timestamp, 'utf8'),
    nl,
    Buffer.from(spec.machineID, 'utf8'),
    nl,
    Buffer.from(spec.nonce, 'utf8'),
  ]);
  assert.ok(edVerify(null, literal, publicKeyOf(spec.seed ?? DEFAULT_SEED), Buffer.from(sig, 'hex')), `${label}: signature mismatch`);
}

function checkRequest(req: RecordedRequest, exp: ExpectedRequest, fx: ContractFixture, label: string): void {
  assert.equal(req.method, exp.method, `${label}: method`);
  assert.equal(req.uri, exp.uri, `${label}: uri`);
  if (exp.rawBody !== undefined) {
    const want = typeof exp.rawBody === 'string' ? Buffer.from(exp.rawBody) : exp.rawBody;
    assert.ok(req.body.equals(want), `${label}: raw body ${req.body.toString('utf8')} !== ${want.toString('utf8')}`);
    assert.equal(Number(headerOne(req, 'content-length')), want.length, `${label}: content-length`);
    if (exp.contentType !== undefined) assert.equal(headerOne(req, 'content-type'), exp.contentType, `${label}: content-type`);
  } else if (exp.body !== undefined) {
    assert.deepEqual(JSON.parse(req.body.toString('utf8')), exp.body, `${label}: json body`);
    assert.equal(Number(headerOne(req, 'content-length')), req.body.length, `${label}: content-length`);
    assert.equal(headerOne(req, 'content-type'), exp.contentType ?? 'application/json', `${label}: content-type`);
  } else {
    assert.equal(req.body.length, 0, `${label}: expected empty body`);
  }
  for (const [k, raw] of Object.entries(exp.headers ?? {})) {
    const want = (Array.isArray(raw) ? raw : [raw]).map((v) => resolvePlaceholders(v, fx));
    assert.deepEqual(headerValues(req, k), want, `${label}: header ${k}`);
  }
  for (const k of exp.absentHeaders ?? []) {
    assert.deepEqual(headerValues(req, k), [], `${label}: expected absent header ${k}`);
  }
  if (exp.signed) verifyLiteralSignature(req, exp.signed, label);
}

function checkResult(res: unknown, exp: ExpectedResult, served: CannedResponse, label: string): void {
  switch (exp.kind) {
    case 'void':
      assert.equal(res, undefined, `${label}: expected void`);
      return;
    case 'null':
      assert.equal(res, null, `${label}: expected null`);
      return;
    case 'raw': {
      const want = typeof exp.value === 'string' ? Buffer.from(exp.value) : exp.value;
      assert.ok(Buffer.isBuffer(res) && res.equals(want), `${label}: raw result mismatch`);
      return;
    }
    case 'json':
      assert.ok(Buffer.isBuffer(res), `${label}: expected Buffer`);
      assert.deepEqual(JSON.parse(res.toString('utf8')), exp.value, `${label}: json result`);
      assert.ok(res.equals(Buffer.from(served.body ?? '')), `${label}: response bytes changed`);
      return;
    case 'deep':
      assert.deepEqual(res, exp.value, `${label}: deep result`);
      return;
    case 'forward': {
      const f = res as { status: number; contentType: string; body: Buffer };
      const want = typeof exp.body === 'string' ? Buffer.from(exp.body) : exp.body;
      assert.equal(f.status, exp.status, `${label}: forward status`);
      assert.equal(f.contentType, exp.contentType, `${label}: forward contentType`);
      assert.ok(Buffer.isBuffer(f.body) && f.body.equals(want), `${label}: forward body`);
      return;
    }
    default:
      assert.fail(`${label}: unexpected success for ${exp.kind}`);
  }
}

function checkError(err: unknown, exp: ExpectedResult, label: string): void {
  if (exp.kind === 'apiError') {
    assert.ok(err instanceof AihubError, `${label}: expected AihubError, got ${err}`);
    assert.equal(err.code, exp.code, `${label}: error code`);
    assert.equal(err.detail, exp.detail, `${label}: error detail`);
    if (exp.extra !== undefined) {
      assert.ok(err.extra !== undefined, `${label}: missing error extra`);
      assert.deepEqual(JSON.parse(err.extra.text), exp.extra, `${label}: error extra`);
    } else {
      assert.equal(err.extra, undefined, `${label}: unexpected error extra`);
    }
    return;
  }
  if (exp.kind === 'decodeError') {
    assert.ok(err instanceof AihubDecodeError, `${label}: expected AihubDecodeError, got ${err}`);
    return;
  }
  if (exp.kind === 'transportError') {
    assert.ok(err instanceof AihubTransportError, `${label}: expected AihubTransportError, got ${err}`);
    if (exp.messageIncludes) assert.ok(err.message.includes(exp.messageIncludes), `${label}: message ${err.message}`);
    return;
  }
  assert.fail(`${label}: unexpected error ${err}`);
}

export async function runContractCases(fx: ContractFixture, cases: ContractCase[]): Promise<void> {
  for (const tc of cases) {
    fx.reset(tc.responses);
    let seq = 0;
    const c = fx.client({
      machineID: 'mach-1',
      seed: DEFAULT_SEED,
      nonce: () => (++seq).toString(16).padStart(32, '0'),
      ...tc.client,
    });
    const expectsErr = tc.expect.kind === 'apiError' || tc.expect.kind === 'decodeError' || tc.expect.kind === 'transportError';
    if (expectsErr) {
      let caught: unknown;
      let threw = false;
      try {
        await tc.call(c);
      } catch (e) {
        threw = true;
        caught = e;
      }
      assert.ok(threw, `${tc.name}: expected rejection`);
      checkError(caught, tc.expect, tc.name);
    } else {
      const res = await tc.call(c);
      checkResult(res, tc.expect, tc.responses.at(-1)!, tc.name);
    }
    assert.equal(fx.remaining(), 0, `${tc.name}: unconsumed responses`);
    const got = fx.recorded();
    assert.equal(got.length, tc.requests.length, `${tc.name}: request count`);
    for (let i = 0; i < tc.requests.length; i++) {
      checkRequest(got[i]!, tc.requests[i]!, fx, `${tc.name}[${i}]`);
    }
  }
}
