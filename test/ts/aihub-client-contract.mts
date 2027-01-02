import assert from 'node:assert/strict';
import { createPublicKey, verify as edVerify, type KeyObject } from 'node:crypto';
import { createServer, type Server, type Socket } from 'node:net';
import { gzipSync } from 'node:zlib';
import {
  AihubClient,
  AihubDecodeError,
  AihubError,
  AihubTransportError,
  canonical,
  privateKeyFromSeed,
  publicKeyRaw,
  type ClientOptions,
} from '@polyforge/hub';
import { GoRawJSON } from '@polyforge/kernel';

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

const DEFAULT_KEY = 'pfk_test_key';
const DEFAULT_SEED = Buffer.alloc(32, 0x3a);
const FIXED_NOW = 1_798_466_455_250;

const ok = (body: string | Buffer, status = 200, headers: HeaderPair[] = [['Content-Type', 'application/json']]): CannedResponse => ({
  status,
  headers,
  body,
});

const redirect = (status: number, loc: string): CannedResponse => ({
  status,
  headers: [['Location', loc], ['Content-Type', 'text/html']],
  body: 'moved',
});

const headerValues = (req: RecordedRequest, name: string): string[] =>
  req.headers.filter(([k]) => k === name.toLowerCase()).map(([, v]) => v);

const headerOne = (req: RecordedRequest, name: string): string | undefined => headerValues(req, name)[0];

const jsonBody = (req: RecordedRequest): unknown => JSON.parse(req.body.toString('utf8'));

function unescapePath(uri: string): Buffer {
  const path = uri.split('?')[0]!;
  return Buffer.from(path.replace(/%[\da-f]{2}/gi, (hex) => String.fromCharCode(parseInt(hex.slice(1), 16))), 'latin1');
}

function publicKeyOf(seed: Buffer): KeyObject {
  const raw = publicKeyRaw(privateKeyFromSeed(seed));
  return createPublicKey({ key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), raw]), format: 'der', type: 'spki' });
}

function verifyWireSignature(req: RecordedRequest, seed: Buffer, machineID: string): void {
  const ts = headerOne(req, 'x-pf-timestamp');
  const mid = headerOne(req, 'x-pf-machine-id');
  const nonce = headerOne(req, 'x-pf-nonce');
  const sig = headerOne(req, 'x-pf-signature');
  assert.equal(mid, machineID);
  assert.ok(ts && /^\d+$/.test(ts));
  assert.ok(nonce && /^[0-9a-f]{32}$/.test(nonce));
  assert.ok(sig && /^[0-9a-f]+$/.test(sig));
  const msg = canonical(req.method, unescapePath(req.uri), req.body, BigInt(ts), mid, nonce);
  assert.ok(edVerify(null, msg, publicKeyOf(seed), Buffer.from(sig, 'hex')), `bad signature for ${req.method} ${req.uri}`);
}

const SAMPLE_WI = JSON.stringify({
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
  unknown_field: { k: true },
});

type TestFn = (name: string, fn: () => Promise<void>) => void;

export function buildClientOptions(cfg: ClientConfig = {}): { apiKey: string; basePath: string; opts: Omit<ClientOptions, 'transport'>; seed?: Buffer; machineID?: string } {
  const apiKey = cfg.apiKey ?? DEFAULT_KEY;
  const header = cfg.header ?? { 'X-PF-Profile': 'p1' };
  const opts: Omit<ClientOptions, 'transport'> = {
    header,
    now: cfg.now ?? (() => FIXED_NOW),
    nonce: cfg.nonce,
  };
  return { apiKey, basePath: cfg.basePath ?? '', opts, seed: cfg.seed, machineID: cfg.machineID };
}

export function attachIdentity(c: AihubClient, cfg: ClientConfig = {}): AihubClient {
  if (cfg.seed) c.setMachineIdentity(cfg.machineID ?? 'mach-1', privateKeyFromSeed(cfg.seed));
  else if (cfg.machineID) c.machineID = cfg.machineID;
  return c;
}

export function registerAihubClientContract(test: TestFn, getFixture: () => ContractFixture): void {
  const defaultClient = (extra?: ClientConfig) =>
    getFixture().client({ machineID: 'mach-1', seed: DEFAULT_SEED, ...extra });

  test('contract: core HTTP verbs, empty bodies, HEAD, and context signal', async () => {
    const fx = getFixture();
    const c = defaultClient();
    const cases: Array<{
      run: () => Promise<unknown>;
      resp: CannedResponse;
      method: string;
      uri: string;
      check: (res: unknown, req: RecordedRequest) => void;
    }> = [
      {
        run: () => c.doRaw('GET', '/api/v1/me', null),
        resp: ok('{"id":"usr_1"}'),
        method: 'GET',
        uri: '/api/v1/me',
        check: (res, req) => {
          assert.equal((res as Buffer).toString(), '{"id":"usr_1"}');
          assert.equal(headerOne(req, 'authorization'), `Bearer ${DEFAULT_KEY}`);
          assert.equal(headerOne(req, 'x-pf-profile'), 'p1');
          assert.equal(headerOne(req, 'accept-encoding'), 'gzip');
          assert.equal(headerOne(req, 'content-length'), undefined);
        },
      },
      {
        run: () => c.doRaw('POST', '/api/v1/x', new GoRawJSON('{ "b" : "<&>\u2028", "a": [1, 2.5e3, -0.0] }')),
        resp: ok('  {"ok": true}  \n'),
        method: 'POST',
        uri: '/api/v1/x',
        check: (res, req) => {
          assert.equal((res as Buffer).toString(), '{"ok": true}');
          assert.equal(headerOne(req, 'content-type'), 'application/json');
          assert.deepEqual(jsonBody(req), { b: '<&>\u2028', a: [1, 2500, 0] });
        },
      },
      {
        run: () => c.doRaw('POST', '/api/v1/x', new GoRawJSON('{}')),
        resp: ok('{}'),
        method: 'POST',
        uri: '/api/v1/x',
        check: (res, req) => {
          assert.equal((res as Buffer).toString(), '{}');
          assert.equal(req.body.toString(), '{}');
        },
      },
      {
        run: () => c.do('DELETE', '/api/v1/x', null),
        resp: { status: 204 },
        method: 'DELETE',
        uri: '/api/v1/x',
        check: (res, req) => {
          assert.equal(res, undefined);
          assert.equal(headerOne(req, 'content-length'), undefined);
          assert.equal(headerOne(req, 'content-type'), undefined);
        },
      },
      {
        run: () => c.doRaw('PUT', '/api/v1/x', new GoRawJSON('[1]')),
        resp: ok('', 201),
        method: 'PUT',
        uri: '/api/v1/x',
        check: (res, req) => {
          assert.equal(res, null);
          assert.equal(req.body.toString(), '[1]');
        },
      },
      {
        run: () => c.doRaw('PATCH', '/api/v1/x', null),
        resp: ok('1'),
        method: 'PATCH',
        uri: '/api/v1/x',
        check: (res, req) => {
          assert.equal((res as Buffer).toString(), '1');
          assert.equal(headerOne(req, 'content-length'), '0');
          assert.equal(headerOne(req, 'content-type'), undefined);
        },
      },
      {
        run: () => c.do('HEAD', '/api/v1/x', null),
        resp: ok('', 200),
        method: 'HEAD',
        uri: '/api/v1/x',
        check: (res, req) => {
          assert.equal(res, undefined);
          assert.equal(headerOne(req, 'accept-encoding'), undefined);
          assert.equal(headerOne(req, 'content-length'), undefined);
        },
      },
      {
        run: () => c.doRaw('GET', '/api/v1/ctx', null, { signal: new AbortController().signal }),
        resp: ok('[]'),
        method: 'GET',
        uri: '/api/v1/ctx',
        check: (res) => assert.equal((res as Buffer).toString(), '[]'),
      },
    ];
    for (const tc of cases) {
      fx.reset([tc.resp]);
      const res = await tc.run();
      assert.equal(fx.remaining(), 0);
      assert.equal(fx.recorded().length, 1);
      const req = fx.recorded()[0]!;
      assert.equal(req.method, tc.method);
      assert.equal(req.uri, tc.uri);
      tc.check(res, req);
    }
  });

  test('contract: 2xx JSON validation, invalid UTF-8 preservation, and gzip/deflate decoding', async () => {
    const fx = getFixture();
    const c = defaultClient();
    for (const bad of ['not json', '\ufeff{}', '{} x']) {
      fx.reset([ok(bad)]);
      await assert.rejects(c.doRaw('GET', '/api/v1/x', null), AihubDecodeError);
    }
    for (const [raw, want] of [[' null ', 'null'], ['"s"', '"s"']] as const) {
      fx.reset([ok(raw)]);
      assert.equal((await c.doRaw('GET', '/api/v1/x', null))?.toString(), want);
    }
    const invalidUtf8 = Buffer.concat([Buffer.from('{"t":"a'), Buffer.from([0xff, 0xe2, 0x82]), Buffer.from('b"}')]);
    fx.reset([ok(invalidUtf8)]);
    const kept = await c.doRaw('GET', '/api/v1/x', null);
    assert.ok(kept && kept.equals(invalidUtf8));

    const big = `{"items":[${'{"goal":"x"},'.repeat(200)}{}]}`;
    fx.reset([ok(gzipSync(big), 200, [['Content-Type', 'application/json'], ['Content-Encoding', 'gzip']])]);
    assert.equal((await c.doRaw('GET', '/api/v1/big', null))?.toString(), big);

    fx.reset([ok(gzipSync('{"a":1}'), 200, [['Content-Type', 'application/json'], ['Content-Encoding', 'GZIP']])]);
    assert.equal((await c.doRaw('GET', '/api/v1/big', null))?.toString(), '{"a":1}');

    fx.reset([ok('{"a":1}', 200, [['Content-Type', 'application/json'], ['Content-Encoding', 'gzip']])]);
    await assert.rejects(c.doRaw('GET', '/api/v1/big', null), AihubTransportError);

    fx.reset([ok('{"a":1}', 200, [['Content-Type', 'application/json'], ['Content-Encoding', 'deflate']])]);
    assert.equal((await c.doRaw('GET', '/api/v1/x', null))?.toString(), '{"a":1}');
  });

  test('contract: URL path prefix, escaping, raw query, fragment stripping, and control chars', async () => {
    const fx = getFixture();
    fx.reset([ok('{}')]);
    const prefixed = fx.client({ apiKey: 'k', basePath: '/prefix/', header: {} });
    await prefixed.doRaw('GET', '/api/v1/me', null);
    assert.equal(fx.recorded()[0]!.uri, '/prefix//api/v1/me');

    const c = defaultClient();
    const sent: Array<[string, string]> = [
      ['/api/v1/x?a=b&c=%20d+e#frag', '/api/v1/x?a=b&c=%20d+e'],
      ['/api/v1/x?q=%zz', '/api/v1/x?q=%zz'],
      ['/api/v1/a b/"c"/ü', '/api/v1/a%20b/%22c%22/%C3%BC'],
      ['/api/v1/a b;c,d/%3B?q', '/api/v1/a%20b;c,d/;?q'],
      ['/api/v1/a;b,c/d:e@f/$&+=/%3B%2F%3f', '/api/v1/a;b,c/d:e@f/$&+=/%3B%2F%3f'],
      ['/api/v1/x?', '/api/v1/x?'],
      ['/api/v1/x??', '/api/v1/x??'],
    ];
    for (const [input, want] of sent) {
      fx.reset([ok('{}')]);
      await c.doRaw('GET', input, null);
      assert.equal(fx.recorded()[0]!.uri, want);
    }
    for (const invalid of ['/api/v1/x/%zz', '/api/v1/x#%zz', '/api/v1/x\x01']) {
      fx.reset([]);
      await assert.rejects(c.doRaw('GET', invalid, null), AihubTransportError);
      assert.equal(fx.recorded().length, 0);
    }
  });

  test('contract: API key rotation, empty key omission, and repeated custom headers', async () => {
    const fx = getFixture();
    fx.reset([ok('{}')]);
    await fx.client({ apiKey: '', header: {} }).doRaw('GET', '/api/v1/me', null);
    assert.equal(headerOne(fx.recorded()[0]!, 'authorization'), undefined);

    fx.reset([ok('{}')]);
    const custom = fx.client({ apiKey: 'k', header: { 'x-pf-profile': ['a', 'b'], 'x-custom_name': 'c' } });
    await custom.doRaw('POST', '/api/v1/x', new GoRawJSON('{}'));
    assert.deepEqual(headerValues(fx.recorded()[0]!, 'x-pf-profile'), ['a', 'b']);
    assert.equal(headerOne(fx.recorded()[0]!, 'x-custom_name'), 'c');

    fx.reset([ok('{"id":"usr_1"}'), ok('{}')]);
    const c = defaultClient();
    c.setAPIKey('pfk_rotated');
    assert.equal((await c.me())?.toString(), '{"id":"usr_1"}');
    c.setAPIKey('');
    assert.equal((await c.me())?.toString(), '{}');
    assert.equal(headerOne(fx.recorded()[0]!, 'authorization'), 'Bearer pfk_rotated');
    assert.equal(headerOne(fx.recorded()[1]!, 'authorization'), undefined);
  });

  test('contract: redirect method/body rules, 10-hop limit, cross-host auth strip, and 304', async () => {
    const fx = getFixture();
    const c = defaultClient();

    fx.reset([redirect(302, '/next?q=1'), ok('{"hop":2}')]);
    assert.equal((await c.doRaw('POST', '/api/v1/x', new GoRawJSON('{"a":1}')))?.toString(), '{"hop":2}');
    assert.equal(fx.recorded().length, 2);
    assert.equal(fx.recorded()[1]!.method, 'GET');
    assert.equal(fx.recorded()[1]!.uri, '/next?q=1');
    assert.equal(fx.recorded()[1]!.body.length, 0);
    assert.equal(headerOne(fx.recorded()[1]!, 'content-type'), undefined);
    assert.equal(headerOne(fx.recorded()[1]!, 'referer'), `${fx.origin}/api/v1/x`);

    fx.reset([redirect(301, '{{origin}}/abs'), ok('{}')]);
    await c.doRaw('GET', '/api/v1/x', null);
    assert.equal(fx.recorded()[1]!.uri, '/abs');
    assert.equal(headerOne(fx.recorded()[1]!, 'referer'), `${fx.origin}/api/v1/x`);

    fx.reset([redirect(303, '/next'), ok('{}')]);
    await c.doRaw('PUT', '/api/v1/x', new GoRawJSON('{"a":1}'));
    assert.equal(fx.recorded()[1]!.method, 'GET');
    assert.equal(fx.recorded()[1]!.body.length, 0);

    fx.reset([redirect(307, '/next'), ok('{}')]);
    await c.doRaw('POST', '/api/v1/x', new GoRawJSON('{"a":1}'));
    assert.equal(fx.recorded()[1]!.method, 'POST');
    assert.equal(fx.recorded()[1]!.body.toString(), '{"a":1}');
    assert.equal(headerOne(fx.recorded()[1]!, 'content-type'), 'application/json');

    fx.reset([redirect(308, 'next'), ok('{}')]);
    await c.doRaw('PATCH', '/api/v1/x', new GoRawJSON('{"a":1}'));
    assert.equal(fx.recorded()[1]!.method, 'PATCH');
    assert.equal(fx.recorded()[1]!.uri, '/api/v1/next');
    assert.equal(fx.recorded()[1]!.body.toString(), '{"a":1}');

    fx.reset([redirect(307, '/one'), redirect(302, '/two'), redirect(307, '/three'), ok('{}')]);
    await c.doRaw('POST', '/api/v1/x', new GoRawJSON('{"a":1}'));
    assert.deepEqual(
      fx.recorded().map((r) => [r.method, r.uri, r.body.toString()]),
      [['POST', '/api/v1/x', '{"a":1}'], ['POST', '/one', '{"a":1}'], ['GET', '/two', ''], ['GET', '/three', '']],
    );

    fx.reset([{ status: 302, headers: [['Content-Type', 'text/plain']], body: 'no location' }]);
    await assert.rejects(c.doRaw('GET', '/api/v1/x', null), (e: unknown) => e instanceof AihubError && e.code === 'HTTP-302' && e.detail === 'HTTP 302: no location');

    fx.reset(Array.from({ length: 10 }, () => redirect(302, '/loop')));
    await assert.rejects(c.doRaw('GET', '/api/v1/x', null), (e: unknown) => e instanceof AihubTransportError && e.message.includes('stopped after 10 redirects'));
    assert.equal(fx.recorded().length, 10);

    fx.reset([redirect(307, '{{origin_alt}}/elsewhere'), ok('{}')]);
    await c.doRaw('POST', '/api/v1/x', new GoRawJSON('{"a":1}'));
    assert.equal(headerOne(fx.recorded()[0]!, 'authorization'), `Bearer ${DEFAULT_KEY}`);
    assert.equal(headerOne(fx.recorded()[1]!, 'authorization'), undefined);
    assert.equal(headerOne(fx.recorded()[1]!, 'x-pf-profile'), 'p1');
    assert.equal(headerOne(fx.recorded()[1]!, 'host'), fx.originAlt.slice('http://'.length));
    assert.equal(fx.recorded()[1]!.body.toString(), '{"a":1}');

    fx.reset([redirect(302, '%zz')]);
    await assert.rejects(c.doRaw('GET', '/api/v1/x', null), AihubTransportError);

    fx.reset([{ status: 304, headers: [['Location', '/elsewhere']] }]);
    await assert.rejects(c.doRaw('GET', '/api/v1/x', null), (e: unknown) => e instanceof AihubError && e.code === 'HTTP-304' && e.detail === 'HTTP 304: ');
    assert.equal(fx.recorded().length, 1);
  });

  test('contract: API error envelopes, non-JSON fallbacks, 200-rune truncation, and typed empty/invalid bodies', async () => {
    const fx = getFixture();
    const c = defaultClient();

    fx.reset([ok('{"code":"CORE-404","detail":"no such work item"}', 404)]);
    await assert.rejects(c.getWorkItemRaw('wi_404'), { code: 'CORE-404', detail: 'no such work item', extra: undefined });

    fx.reset([ok('{"code":"CORE-409","detail":"stale","extra":{ "current" : {"a": 1} },"other":1}', 409)]);
    await assert.rejects(c.getWorkItemRaw('wi_1'), (e: unknown) => e instanceof AihubError && e.code === 'CORE-409' && e.detail === 'stale' && JSON.stringify(JSON.parse(e.extra!.text)) === '{"current":{"a":1}}');

    fx.reset([ok(' {"code":"CORE-400","extra":[1, 2]} ', 400)]);
    await assert.rejects(c.getWorkItemRaw('wi_1'), (e: unknown) => e instanceof AihubError && e.code === 'CORE-400' && e.detail === '' && JSON.stringify(JSON.parse(e.extra!.text)) === '[1,2]');

    const html = `<html><head><title>502 Bad Gateway</title></head><body><center><h1>502 Bad Gateway</h1></center>${'<p>上游服务暂不可用 — upstream unavailable</p>'.repeat(8)}</body></html>`;
    const fallbacks: Array<[number, string | Buffer, string, string]> = [
      [502, html, 'HTTP-502', `HTTP 502: ${Array.from(html).slice(0, 200).join('')}`],
      [500, '', 'HTTP-500', 'HTTP 500: '],
      [403, '{"code":"","detail":"x"}', 'HTTP-403', 'HTTP 403: {"code":"","detail":"x"}'],
      [400, '"bad"', 'HTTP-400', 'HTTP 400: "bad"'],
      [401, '{"code":5,"detail":"x"}', 'HTTP-401', 'HTTP 401: {"code":5,"detail":"x"}'],
      [401, '{"code":"AUTH-401","detail":5}', 'HTTP-401', 'HTTP 401: {"code":"AUTH-401","detail":5}'],
      [418, 'null', 'HTTP-418', 'HTTP 418: null'],
      [500, 'é'.repeat(200), 'HTTP-500', `HTTP 500: ${'é'.repeat(200)}`],
      [500, 'é'.repeat(201), 'HTTP-500', `HTTP 500: ${'é'.repeat(200)}`],
    ];
    for (const [status, body, code, detail] of fallbacks) {
      fx.reset([{ status, headers: [['Content-Type', 'text/plain']], body }]);
      await assert.rejects(c.getWorkItemRaw('wi_1'), (e: unknown) => e instanceof AihubError && e.code === code && e.detail === detail);
    }

    const badPage = Buffer.concat([Buffer.from('é'.repeat(150)), Buffer.from([0xff, 0xe2, 0x82]), Buffer.from('ü'.repeat(100))]);
    fx.reset([{ status: 503, headers: [['Content-Type', 'text/plain']], body: badPage }]);
    await assert.rejects(c.getWorkItemRaw('wi_1'), (e: unknown) =>
      e instanceof AihubError && e.code === 'HTTP-503' && e.detail === `HTTP 503: ${'é'.repeat(150)}\ufffd\ufffd\ufffd${'ü'.repeat(47)}`);

    const badDetail = Buffer.concat([Buffer.from('{"code":"CORE-400","detail":"a'), Buffer.from([0xe2, 0x82]), Buffer.from('b'), Buffer.from([0xed, 0xa0, 0x80]), Buffer.from('c"}')]);
    fx.reset([ok(badDetail, 400)]);
    await assert.rejects(c.getWorkItemRaw('wi_1'), (e: unknown) =>
      e instanceof AihubError && e.code === 'CORE-400' && e.detail === 'a\ufffd\ufffdb\ufffd\ufffd\ufffdc');

    fx.reset([ok('{"id":5}')]);
    await assert.rejects(c.getWorkItem('wi_1'), AihubDecodeError);

    fx.reset([ok('')]);
    assert.deepEqual(await c.getWorkItem('wi_1'), {});

    fx.reset([ok('{"code":"CORE-404","detail":"gone"}', 404)]);
    await assert.rejects(c.getWorkItem('wi_1'), { code: 'CORE-404', detail: 'gone' });

    fx.reset([{ status: 599, headers: [['Content-Type', 'text/plain']], body: 'x' }]);
    await assert.rejects(c.me(), { code: 'HTTP-599', detail: 'HTTP 599: x' });
  });

  test('contract: signed machine endpoints, waitDuration encoding, and Ed25519 wire signatures', async () => {
    const fx = getFixture();
    let seq = 0;
    const c = defaultClient({ nonce: () => (++seq).toString(16).padStart(32, '0') });

    fx.reset([ok('{"registered":true,"machine_id":"mach-1","operator_id":"usr_1","machine_face_version":2,"role":"interactive","extra":1}')]);
    const hb = await c.heartbeat({
      machine_id: 'mach-1',
      runtime_version: '0.3.0-dev.29',
      live_wi_ids: [],
      public_key: 'cGs=',
      role: 'interactive',
      capability: { version: 0, methods: ['progress_query'] },
      questions: null,
    });
    assert.equal(hb.registered, true);
    assert.equal(hb.machine_face_version, 2);
    assert.equal(fx.recorded()[0]!.uri, '/api/v1/machines/heartbeat');
    verifyWireSignature(fx.recorded()[0]!, DEFAULT_SEED, 'mach-1');

    fx.reset([ok('{"registered":false}')]);
    const hbMin = await c.heartbeat({ machine_id: 'mach-1', live_wi_ids: null, questions: null });
    assert.equal(hbMin.registered, false);
    assert.deepEqual(jsonBody(fx.recorded()[0]!), { machine_id: 'mach-1', live_wi_ids: null, questions: null });
    verifyWireSignature(fx.recorded()[0]!, DEFAULT_SEED, 'mach-1');

    const attrsCases: Array<[string, string, Parameters<AihubClient['writeAttrs']>[1], string]> = [
      ['p#1', '/api/v1/work-items/p%231/attrs', { key: 'landing', value: { pr: 'https://x/1' }, if: { landing: null }, owner_message: { words: 'ok', by: 'usr_1', at: 't' } }, SAMPLE_WI],
      ['p%231', '/api/v1/work-items/p%231/attrs', { key: 'k', value: 1 }, SAMPLE_WI],
      ['项目#7', '/api/v1/work-items/%E9%A1%B9%E7%9B%AE%237/attrs', { key: 'k', value: 'v' }, '{}'],
    ];
    for (const [ref, wantUri, reqBody, respBody] of attrsCases) {
      fx.reset([ok(respBody)]);
      await c.writeAttrs(ref, reqBody);
      assert.equal(fx.recorded()[0]!.method, 'PATCH');
      assert.equal(fx.recorded()[0]!.uri, wantUri);
      verifyWireSignature(fx.recorded()[0]!, DEFAULT_SEED, 'mach-1');
    }

    const inboxCases: Array<[string, number, string, string]> = [
      ['queries', 25_000, '/api/v1/machines/inbox?faces=queries&wait=25s', '{"queries":[{"id":"q1","kind":"progress","work_item":"wi_1"}],"messages":null}'],
      ['a b&c', 0, '/api/v1/machines/inbox?faces=a+b%26c', '{}'],
      ['messages', 1_500, '/api/v1/machines/inbox?faces=messages&wait=1.5s', '{}'],
      ['queries', 90_000, '/api/v1/machines/inbox?faces=queries&wait=1m30s', '{}'],
    ];
    for (const [faces, waitMs, wantUri, respBody] of inboxCases) {
      fx.reset([ok(respBody)]);
      const res = await c.inbox(faces, waitMs);
      assert.equal(fx.recorded()[0]!.uri, wantUri);
      verifyWireSignature(fx.recorded()[0]!, DEFAULT_SEED, 'mach-1');
      if (waitMs === 25_000) assert.equal(res.queries?.[0]?.id, 'q1');
    }

    fx.reset([{ status: 204 }]);
    await c.answerQuery('q/1', { holder_machine: 'mach-1', local: true, snapshot: new GoRawJSON('{"s":1}'), error: { code: 'CORE-404' } });
    assert.equal(fx.recorded()[0]!.uri, '/api/v1/queries/q%2F1/answer');
    verifyWireSignature(fx.recorded()[0]!, DEFAULT_SEED, 'mach-1');

    fx.reset([ok('{"holder_machine":"m2","snapshot":{"step":"build"}}')]);
    const pq = await c.progressQuery('p#1', '');
    assert.equal(pq.holder_machine, 'm2');
    assert.equal(fx.recorded()[0]!.uri, '/api/v1/work-items/p%231/progress-query');
    assert.deepEqual(jsonBody(fx.recorded()[0]!), { work_item: 'p#1' });
    verifyWireSignature(fx.recorded()[0]!, DEFAULT_SEED, 'mach-1');

    fx.reset([ok('{"holder_machine":"m2","artifact":{"path":"a"}}')]);
    const aq = await c.progressQuery('wi_1', 'artifacts/a b.md');
    assert.equal(aq.artifact?.path, 'a');
    assert.equal(fx.recorded()[0]!.uri, '/api/v1/work-items/wi_1/artifact-query');
    assert.deepEqual(jsonBody(fx.recorded()[0]!), { work_item: 'wi_1', artifact_path: 'artifacts/a b.md' });
    verifyWireSignature(fx.recorded()[0]!, DEFAULT_SEED, 'mach-1');
  });

  test('contract: signed lease acquire, renew, release, and lookup endpoints', async () => {
    const fx = getFixture();
    let seq = 0;
    const nextNonce = () => (++seq).toString(16).padStart(32, '0');
    const c = defaultClient({ nonce: nextNonce });

    fx.reset([ok('{"kind":"landing","key":"polyforge@main","request_id":"req_1","status":"granted","token":"tok","held_since":"t"}')]);
    const acquired = await c.acquireLease('landing', { repo: 'polyforge', branch: 'main', request_id: 'req_1', work_item: 'wi_1', nonce: 'ignored' });
    assert.equal(acquired.status, 'granted');
    assert.equal(fx.recorded()[0]!.uri, '/api/v1/leases/landing/acquire');
    assert.equal((jsonBody(fx.recorded()[0]!) as { nonce: string }).nonce, '00000000000000000000000000000001');
    verifyWireSignature(fx.recorded()[0]!, DEFAULT_SEED, 'mach-1');

    fx.reset([ok('{"kind":"landing","key":"k","request_id":"req_1","status":"granted"}')]);
    const renewed = await c.renewLease('landing', { key: 'k', request_id: 'req_1', work_item: 'wi_1', token: 'tok' });
    assert.equal(renewed.status, 'granted');
    assert.equal(fx.recorded()[0]!.uri, '/api/v1/leases/landing/renew');
    assert.match((jsonBody(fx.recorded()[0]!) as { nonce: string }).nonce, /^[0-9a-f]{32}$/);
    verifyWireSignature(fx.recorded()[0]!, DEFAULT_SEED, 'mach-1');

    fx.reset([ok('{"status":"released"}')]);
    const released = await c.releaseLease('land ing', { key: 'k', request_id: 'req_1', work_item: 'wi_1' });
    assert.equal(released.status, 'released');
    assert.equal(fx.recorded()[0]!.uri, '/api/v1/leases/land%20ing/release');
    assert.match((jsonBody(fx.recorded()[0]!) as { nonce: string }).nonce, /^[0-9a-f]{32}$/);
    verifyWireSignature(fx.recorded()[0]!, DEFAULT_SEED, 'mach-1');

    fx.reset([ok('{"status":"queued","position":2,"queued_ms":1500}')]);
    const looked = await c.lookupLease('req/1', 'p#1');
    assert.equal(looked.position, 2);
    assert.equal(looked.queued_ms, 1500);
    assert.equal(fx.recorded()[0]!.uri, '/api/v1/leases/requests/req%2F1?work_item=p%231');
    verifyWireSignature(fx.recorded()[0]!, DEFAULT_SEED, 'mach-1');
  });

  test('contract: work item CRUD, ref escaping, list/summary filters, ListChildren parent filter, and dependencies', async () => {
    const fx = getFixture();
    const c = defaultClient();

    const refEscapes: Array<[string, string]> = [
      ['task#1', '/api/v1/work-items/task%231'],
      ['workbench%231', '/api/v1/work-items/workbench%231'],
      ['a%zz#1', '/api/v1/work-items/a%25zz%231'],
      ['a/b c?d', '/api/v1/work-items/a%2Fb%20c%3Fd'],
      ['a+b%2Bc', '/api/v1/work-items/a+b+c'],
    ];
    for (const [ref, wantUri] of refEscapes) {
      fx.reset([ok(ref === 'task#1' ? SAMPLE_WI : '{}')]);
      const item = await c.getWorkItem(ref);
      assert.equal(fx.recorded()[0]!.uri, wantUri);
      if (ref === 'task#1') {
        assert.equal(item.id, 'wi_1');
        assert.equal(item.goal, 'g <&>');
      }
    }

    fx.reset([ok('{"id":"wi_1","attrs":{"events":[{"id":1,"created_at":"t","actor":"usr_1","type":"session.claimed","payload":{"a":[1]}},{"id":2,"created_at":"t2","type":"x","payload":null}]}}')]);
    const events = await c.getWorkItemEvents('wi_1');
    assert.equal(fx.recorded()[0]!.uri, '/api/v1/work-items/wi_1?include=events');
    assert.equal(events?.length, 2);
    assert.equal(events?.[0]?.actor, 'usr_1');

    fx.reset([ok('{"id":"wi_1"}')]);
    assert.equal(await c.getWorkItemEvents('wi_1'), null);

    fx.reset([ok(`{"items":[${SAMPLE_WI}]}`)]);
    const q = await c.queue('my proj/x');
    assert.equal(fx.recorded()[0]!.uri, '/api/v1/projects/my%20proj%2Fx/ready-queue');
    assert.equal(q?.[0]?.id, 'wi_1');

    fx.reset([ok('{"id":"wi_9"}', 201)]);
    await c.createWorkItem({
      project: 'p',
      goal: 'build <it> & ship',
      content: 'body',
      parent_id: 'wi_parent',
      priority: 'high',
      milestone: 'm1',
      labels: ['x', 'y'],
      attrs: { b: 2, a: { deep: [true, null, 1e21] } },
      bundle_name: 'develop',
      repo_inventory: new GoRawJSON('[{"name":"polyforge"}]'),
      after: ['p#1', 'wi_2'],
      exclusive: true,
      status: 'ready',
      source: 'butler',
      relations: [{ kind: 'fixes', from: 'p#7' }, { kind: 'follows_up', from: 'wi_3' }],
    });
    assert.equal(fx.recorded()[0]!.method, 'POST');
    assert.equal(fx.recorded()[0]!.uri, '/api/v1/work-items');
    assert.equal((jsonBody(fx.recorded()[0]!) as { exclusive: boolean }).exclusive, true);

    fx.reset([ok('{"id":"wi_9"}', 201)]);
    await c.createWorkItem({ project: 'p', goal: 'g', content: null, labels: [], attrs: undefined, after: [], exclusive: false });
    assert.deepEqual(jsonBody(fx.recorded()[0]!), { project: 'p', goal: 'g' });

    fx.reset([ok('{"id":"wi_9"}', 201)]);
    await c.createWorkItem({ project: 'p', goal: '', content: '', repo_inventory: new GoRawJSON('null') });
    assert.deepEqual(jsonBody(fx.recorded()[0]!), { project: 'p', goal: '', content: '', repo_inventory: null });

    fx.reset([ok(SAMPLE_WI)]);
    assert.ok((await c.getWorkItemRaw('workbench%231'))?.toString().includes('"wi_1"'));
    assert.equal(fx.recorded()[0]!.uri, '/api/v1/work-items/workbench%231');

    fx.reset([ok(SAMPLE_WI), ok(SAMPLE_WI)]);
    await c.patchWorkItem('wi_1', { goal: 'g', labels: ['x'], z: null });
    await c.patchWorkItem('wi_1', null);
    assert.deepEqual(jsonBody(fx.recorded()[0]!), { goal: 'g', labels: ['x'], z: null });
    assert.equal(fx.recorded()[1]!.body.toString(), 'null');

    fx.reset([ok('{"id":"cmt_2"}', 201), ok(SAMPLE_WI), ok(SAMPLE_WI), ok(SAMPLE_WI)]);
    await c.addComment('p#1', { body: 'looks good <3', reply_to: 'cmt_1' });
    await c.cancelWorkItem('p#1');
    await c.wrapWorkItem('p#1', { note: 'n' });
    await c.wrapWorkItem('p#1', {});
    assert.deepEqual(
      fx.recorded().map((r) => [r.method, r.uri, r.body.toString()]),
      [
        ['POST', '/api/v1/work-items/p%231/comments', '{"body":"looks good <3","reply_to":"cmt_1"}'],
        ['POST', '/api/v1/work-items/p%231/cancel', '{}'],
        ['POST', '/api/v1/work-items/p%231/wrap', '{"note":"n"}'],
        ['POST', '/api/v1/work-items/p%231/wrap', '{}'],
      ],
    );

    fx.reset([ok('{"items":[]}'), ok('{"items":[]}')]);
    await c.listWorkItemsRaw('p q', 'ready', 50);
    await c.listWorkItemsRaw('', '', 0);
    assert.deepEqual(fx.recorded().map((r) => r.uri), ['/api/v1/work-items?limit=50&project=p+q&status=ready', '/api/v1/work-items?']);

    fx.reset([
      ok('{"items":[{"id":"a","parent_id":"wi_parent"},{"id":"b","parent_id":"other"},{"id":"c"},{"id":"d","parent_id":"wi_parent"}]}'),
      ok('{"items":[{"id":"b","parent_id":"other"}]}'),
    ]);
    const children = await c.listChildren('wi_parent');
    const noChildren = await c.listChildren('wi_parent');
    assert.equal(fx.recorded()[0]!.uri, '/api/v1/work-items?limit=1000&parent=wi_parent');
    assert.deepEqual(children?.map((w) => w.id), ['a', 'd']);
    assert.deepEqual(noChildren, []);

    fx.reset([ok(`{"items":[${SAMPLE_WI}],"next_cursor":"x"}`), ok('{"items":[]}'), ok('{"items":[]}'), ok('{"items":[]}'), ok('{"items":[]}')]);
    const listed = await c.listWorkItems({
      project: 'p',
      status: 'running',
      bundle: 'develop',
      parent: 'wi_p',
      attrs: ['landing.state:open', 'a:b c&d'],
      limit: 5,
      after: 'cur sor',
    });
    assert.equal(listed?.[0]?.id, 'wi_1');
    await c.listWorkItemsFilteredRaw({ status: 'ready', limit: -1 });
    await c.listWorkItemsFilteredRaw({ project: 'p', source: 'butler' });
    await c.listWorkItemSummariesRaw({ project: 'p', attrs: ['z:1', 'a:2'] });
    await c.readyQueueRaw('p');
    assert.deepEqual(fx.recorded().map((r) => r.uri), [
      '/api/v1/work-items?after=cur+sor&attr=landing.state%3Aopen&attr=a%3Ab+c%26d&bundle=develop&limit=5&parent=wi_p&project=p&status=running',
      '/api/v1/work-items?status=ready',
      '/api/v1/work-items?project=p&source=butler',
      '/api/v1/work-items/summary?attr=z%3A1&attr=a%3A2&project=p',
      '/api/v1/projects/p/ready-queue',
    ]);

    fx.reset([ok('{"blocked_by":[]}', 201), ok('{"blocked_by":[]}', 201), ok('{}'), ok('{}'), ok('{}')]);
    await c.addDependency('p#2', 'p#3', 'blocks');
    await c.addDependency('p#2', 'p#3', 'fixes');
    await c.removeDependency('p#2', 'p%233', 'blocks');
    await c.removeDependency('p#2', 'p#3', 'follows_up');
    await c.dependenciesRaw('p#3');
    assert.deepEqual(fx.recorded().map((r) => [r.method, r.uri]), [
      ['POST', '/api/v1/work-items/p%233/dependencies'],
      ['POST', '/api/v1/work-items/p%233/dependencies'],
      ['DELETE', '/api/v1/work-items/p%233/dependencies/p%232/blocks'],
      ['DELETE', '/api/v1/work-items/p%233/dependencies/p%232/follows_up'],
      ['GET', '/api/v1/work-items/p%233/dependencies'],
    ]);
    assert.deepEqual(jsonBody(fx.recorded()[0]!), { blocking_wi_id: 'p#2', kind: 'blocks' });
    assert.deepEqual(jsonBody(fx.recorded()[1]!), { blocking_wi_id: 'p#2', kind: 'fixes' });
  });

  test('contract: memory search keyword/browse, get, and raw content', async () => {
    const fx = getFixture();
    const c = defaultClient();
    fx.reset([
      ok('{"items":[]}'),
      ok('{"items":[],"total":0}'),
      ok('{"id":"mem_1"}'),
      { status: 200, headers: [['Content-Type', 'text/markdown; charset=utf-8']], body: '# Title\n\nbody  \n' },
      { status: 200, headers: [['Content-Type', 'text/markdown']], body: '' },
    ]);
    await c.searchMemories({ project: 'p', q: 'landing lock', type: 'doc.design', tags: ['a', 'b c'], limit: 20, match: 'any', writerKind: 'step' });
    await c.searchMemories({ project: 'p', sort: 'updated', after: 'cur' });
    await c.getMemory('mem/1');
    const md = await c.getMemoryContent('mem 1');
    const empty = await c.getMemoryContent('mem_1');
    assert.equal(md.toString(), '# Title\n\nbody  \n');
    assert.equal(empty.length, 0);
    assert.deepEqual(fx.recorded().map((r) => r.uri), [
      '/api/v1/memories/search?excerpt=120&limit=20&match=any&project=p&q=landing+lock&tags=a%2Cb+c&type=doc.design&writer_kind=step',
      '/api/v1/memories/search?after=cur&excerpt=120&project=p&sort=updated',
      '/api/v1/memories/mem%2F1',
      '/api/v1/memories/mem%201?format=content',
      '/api/v1/memories/mem_1?format=content',
    ]);
  });

  test('contract: users, API keys, projects lifecycle, admin backup, and machines endpoints', async () => {
    const fx = getFixture();
    const c = defaultClient();
    const calls: Array<{
      run: () => Promise<unknown>;
      resp: CannedResponse;
      method: string;
      uri: string;
      body?: unknown;
      contentLength?: string;
    }> = [
      { run: () => c.createUser({ display_name: 'Ann', email: 'a@x', user_type: 'human', role: 'writer' }), resp: ok('{"id":"usr_2"}', 201), method: 'POST', uri: '/api/v1/users', body: { display_name: 'Ann', email: 'a@x', user_type: 'human', role: 'writer' } },
      { run: () => c.listUsers(), resp: ok('{"items":[]}'), method: 'GET', uri: '/api/v1/users' },
      { run: () => c.getUser('usr 2'), resp: ok('{}'), method: 'GET', uri: '/api/v1/users/usr%202' },
      { run: () => c.patchUser('usr_2', { role: 'admin' }), resp: ok('{}'), method: 'PATCH', uri: '/api/v1/users/usr_2', body: { role: 'admin' } },
      { run: () => c.searchUsers('a b&c'), resp: ok('{"items":[]}'), method: 'GET', uri: '/api/v1/users/search?q=a+b%26c' },
      { run: () => c.me(), resp: ok('{"id":"usr_1"}'), method: 'GET', uri: '/api/v1/me' },
      { run: () => c.createApiKey({ user_id: 'usr_2', name: 'ci', project_id: 'prj_1' }), resp: ok('{"key":"pfk_x"}', 201), method: 'POST', uri: '/api/v1/api-keys', body: { user_id: 'usr_2', name: 'ci', project_id: 'prj_1' } },
      { run: () => c.createApiKey({ user_id: 'usr_2', project_id: null }), resp: ok('{}', 201), method: 'POST', uri: '/api/v1/api-keys', body: { user_id: 'usr_2' } },
      { run: () => c.listApiKeys(), resp: ok('[]'), method: 'GET', uri: '/api/v1/api-keys' },
      { run: () => c.revokeApiKey('key_1'), resp: ok('{}'), method: 'DELETE', uri: '/api/v1/api-keys/key_1' },
      { run: () => c.createProject({ name: 'p', description: 'd', repos: [{ name: 'r', url: 'https://x/r.git' }] }), resp: ok('{}', 201), method: 'POST', uri: '/api/v1/projects' },
      { run: () => c.listProjects(false), resp: ok('[]'), method: 'GET', uri: '/api/v1/projects' },
      { run: () => c.listProjects(true), resp: ok('[]'), method: 'GET', uri: '/api/v1/projects?include_deactivated=1' },
      { run: () => c.listDeletedProjects(), resp: ok('[]'), method: 'GET', uri: '/api/v1/projects?deleted=1' },
      { run: () => c.getProject('p/q'), resp: ok('{}'), method: 'GET', uri: '/api/v1/projects/p%2Fq' },
      { run: () => c.patchProject('p', { description: '', members: [{ user_id: 'usr_2', role: 'writer' }], remove_members: [], repos: null }), resp: ok('{}'), method: 'PATCH', uri: '/api/v1/projects/p', body: { description: '', members: [{ user_id: 'usr_2', role: 'writer' }], remove_members: [] } },
      { run: () => c.patchProject('p', {}), resp: ok('{}'), method: 'PATCH', uri: '/api/v1/projects/p', body: {} },
      { run: () => c.deleteProject('p', true), resp: ok('{}'), method: 'DELETE', uri: '/api/v1/projects/p?dry_run=1' },
      { run: () => c.deleteProject('p', false), resp: ok('{}'), method: 'DELETE', uri: '/api/v1/projects/p' },
      { run: () => c.softDeleteProject('p'), resp: ok('{}'), method: 'POST', uri: '/api/v1/projects/p/delete', contentLength: '0' },
      { run: () => c.softDeleteProject('p/q', true), resp: ok('{}'), method: 'POST', uri: '/api/v1/projects/p%2Fq/delete?dry_run=1', contentLength: '0' },
      { run: () => c.deactivateProject('p'), resp: ok('{}'), method: 'POST', uri: '/api/v1/projects/p/deactivate', contentLength: '0' },
      { run: () => c.restoreProject('p'), resp: ok('{}'), method: 'POST', uri: '/api/v1/projects/p/restore', contentLength: '0' },
      { run: () => c.backup(), resp: ok('{"path":"/x"}'), method: 'POST', uri: '/api/v1/admin/backup', body: {} },
      { run: () => c.listMachinesRaw(), resp: ok('{"machines":[]}'), method: 'GET', uri: '/api/v1/machines' },
    ];
    for (const tc of calls) {
      fx.reset([tc.resp]);
      await tc.run();
      const req = fx.recorded()[0]!;
      assert.equal(req.method, tc.method);
      assert.equal(req.uri, tc.uri);
      if (tc.body !== undefined) assert.deepEqual(jsonBody(req), tc.body);
      if (tc.contentLength !== undefined) assert.equal(headerOne(req, 'content-length'), tc.contentLength);
    }
  });

  test('contract: session lifecycle, resume-parked, transition, and machine rekey', async () => {
    const fx = getFixture();
    const c = defaultClient();

    fx.reset([ok(`{"claim":{"work_item_id":"wi_1","session_fingerprint":"fp","machine_id":"mach-1","bundle_name":"develop","claimed_at":"t"},"work_item":${SAMPLE_WI}}`)]);
    const claimed = await c.sessionClaim({ work_item_id: 'p#1', session_id: 'sess', machine_id: 'mach-1' });
    assert.equal(claimed.claim?.session_fingerprint, 'fp');
    assert.equal(claimed.work_item?.id, 'wi_1');
    assert.equal(fx.recorded()[0]!.uri, '/api/v1/work-items/p%231/claim');

    fx.reset([ok('{}')]);
    await c.sessionAttach('wi_1', { work_item_id: 'wi_1', session_id: 's', machine_id: 'm' });
    assert.equal(fx.recorded()[0]!.uri, '/api/v1/work-items/wi_1/session-attach');

    fx.reset([ok('{}')]);
    await c.forceEndSession('wi_1', 'stuck <machine>');
    assert.equal(fx.recorded()[0]!.uri, '/api/v1/work-items/wi_1/force-end-session');
    assert.deepEqual(jsonBody(fx.recorded()[0]!), { reason: 'stuck <machine>' });

    fx.reset([ok('{"work_item_id":"wi_1","matches":true,"status":"running","clean_pause":false}')]);
    const verified = await c.sessionVerify('wi_1', 'sess');
    assert.equal(verified.matches, true);
    assert.equal(fx.recorded()[0]!.uri, '/api/v1/work-items/wi_1/session-verify');

    fx.reset([{ status: 204 }]);
    await c.sessionEnd('wi_1', { session_id: 's', status: 'paused', clean_pause: true, head_sha: 'abc', attrs: { z: 1, a: 2 } });
    assert.equal(fx.recorded()[0]!.uri, '/api/v1/work-items/wi_1/session-end');
    assert.deepEqual(jsonBody(fx.recorded()[0]!), { session_id: 's', status: 'paused', clean_pause: true, head_sha: 'abc', attrs: { z: 1, a: 2 } });

    fx.reset([ok('{}'), ok('{}'), ok('{}'), ok('{}'), ok('{}')]);
    await c.resumeParkedWorkItem('p#1', { to: 'ready' });
    await c.resumeParkedWorkItem('p#1', { to: 'draft', accept_lost_work: true });
    await c.transitionWorkItem('p#1', { from: 'draft', to: 'ready', note: 'filed' });
    await c.rekeyMachine('mach 1', 'cGs=');
    await c.rekeyMachine('mach/1', 'cGs=');
    assert.deepEqual(fx.recorded().map((r) => [r.method, r.uri, jsonBody(r)]), [
      ['POST', '/api/v1/work-items/p%231/resume-parked', { to: 'ready' }],
      ['POST', '/api/v1/work-items/p%231/resume-parked', { to: 'draft', accept_lost_work: true }],
      ['POST', '/api/v1/work-items/p%231/transition', { from: 'draft', to: 'ready', note: 'filed' }],
      ['POST', '/api/v1/machines/mach%201/rekey', { public_key: 'cGs=' }],
      ['POST', '/api/v1/machines/mach%2F1/rekey', { public_key: 'cGs=' }],
    ]);
  });

  test('contract: messaging, group membership nil serialization, and verbatim/empty Acknowledge', async () => {
    const fx = getFixture();
    const c = defaultClient();

    fx.reset([ok('{}', 201), ok('{}'), ok('{"items":[]}'), ok('{}'), ok('{}', 201)]);
    await c.sendMessage({ to: 'usr_2', text: 'hi & bye', about_wi: 'p#1' });
    await c.sendMessage({ conversation_id: 'conv_1', text: '[图片]', images: [{ mime: 'image/png', data: 'iVBORw0KGgo=' }, { mime: 'image/gif', data: 'R0lGODlh' }] });
    await c.listConversations();
    await c.getConversation('conv_1');
    await c.createGroup({ name: 'g', members: null });
    assert.deepEqual(fx.recorded().map((r) => [r.method, r.uri]), [
      ['POST', '/api/v1/messages'],
      ['POST', '/api/v1/messages'],
      ['GET', '/api/v1/conversations'],
      ['GET', '/api/v1/conversations/conv_1'],
      ['POST', '/api/v1/conversations'],
    ]);
    assert.equal(fx.recorded()[4]!.body.toString(), '{"name":"g","members":null}');

    fx.reset([ok('{}'), ok('{}'), ok('{}'), ok('{}')]);
    await c.addGroupMembers('conv_1', ['usr_2', 'usr_3']);
    await c.addGroupMembers('conv_1', null);
    await c.leaveGroup('conv_1');
    await c.deleteGroup('conv_1');
    assert.equal(fx.recorded()[0]!.body.toString(), '{"members":["usr_2","usr_3"]}');
    assert.equal(fx.recorded()[1]!.body.toString(), '{"members":null}');
    assert.equal(fx.recorded()[2]!.uri, '/api/v1/conversations/conv_1/leave');
    assert.equal(headerOne(fx.recorded()[2]!, 'content-length'), '0');
    assert.equal(fx.recorded()[3]!.method, 'DELETE');

    fx.reset([ok('{"contacts":[{"user_id":"usr_2","display_name":"Ann"}]}')]);
    const contacts = await c.projectContacts('p');
    assert.equal(fx.recorded()[0]!.uri, '/api/v1/projects/p/members');
    assert.equal(contacts?.[0]?.display_name, 'Ann');

    fx.reset([ok('{"items":[]}'), ok('{"items":[]}'), ok('{}')]);
    await c.listMessages('conv_1', 3, 9, 20);
    await c.listMessages('conv_1', 0, -1, 0);
    await c.getMessage('msg_1');
    assert.deepEqual(fx.recorded().map((r) => r.uri), [
      '/api/v1/conversations/conv_1/messages?after=3&before=9&limit=20',
      '/api/v1/conversations/conv_1/messages',
      '/api/v1/messages/msg_1',
    ]);

    fx.reset([ok(' {"seq": 7}\n'), { status: 204 }]);
    const verbatim = await c.acknowledge('conv_1', 7);
    const empty = await c.acknowledge('conv_1', 7);
    assert.equal(verbatim.toString(), ' {"seq": 7}\n');
    assert.ok(Buffer.isBuffer(empty) && empty.length === 0);
    assert.equal(fx.recorded()[0]!.uri, '/api/v1/messages/ack');
  });

  test('contract: forward passthrough for verbs, refusals, gzip, multi Content-Type, redirect, and bad escape', async () => {
    const fx = getFixture();
    const c = defaultClient();

    fx.reset([ok(' {"id":"wi_1"} ', 201)]);
    const post = await c.forward('POST', '/api/v1/work-items?x=1', Buffer.from('{"goal":"g"}'), 'application/json; charset=utf-8');
    assert.equal(post.status, 201);
    assert.equal(post.contentType, 'application/json');
    assert.equal(post.body.toString(), ' {"id":"wi_1"} ');
    assert.equal(headerOne(fx.recorded()[0]!, 'content-type'), 'application/json; charset=utf-8');

    fx.reset([ok('{}'), { status: 204 }]);
    const get = await c.forward('GET', '/api/v1/me', Buffer.alloc(0), '');
    const del = await c.forward('DELETE', '/api/v1/x', null, '');
    assert.equal(get.status, 200);
    assert.equal(headerOne(fx.recorded()[0]!, 'content-type'), undefined);
    assert.equal(del.status, 204);
    assert.equal(del.contentType, '');
    assert.equal(del.body.length, 0);

    fx.reset([ok('{"code":"CORE-404"}', 404)]);
    const refusal = await c.forward('GET', '/api/v1/x', null, '');
    assert.equal(refusal.status, 404);
    assert.equal(refusal.body.toString(), '{"code":"CORE-404"}');

    fx.reset([ok(gzipSync('{"a":1}'), 200, [['Content-Type', 'application/json'], ['Content-Encoding', 'gzip']])]);
    assert.equal((await c.forward('GET', '/api/v1/x', null, '')).body.toString(), '{"a":1}');

    fx.reset([{ status: 200, headers: [['Content-Type', 'text/plain'], ['Content-Type', 'text/html']], body: 'x' }]);
    const multi = await c.forward('GET', '/api/v1/x', null, '');
    assert.equal(multi.contentType, 'text/plain');
    assert.equal(multi.body.toString(), 'x');

    fx.reset([redirect(307, '/next'), ok('{}')]);
    const redir = await c.forward('POST', '/api/v1/x', Buffer.from('raw'), 'text/plain');
    assert.equal(redir.status, 200);
    assert.deepEqual(
      fx.recorded().map((r) => [r.method, r.uri, headerOne(r, 'content-type'), r.body.toString()]),
      [['POST', '/api/v1/x', 'text/plain', 'raw'], ['POST', '/next', 'text/plain', 'raw']],
    );

    fx.reset([]);
    await assert.rejects(c.forward('GET', '/api/v1/%zz', null, ''), AihubTransportError);
    assert.equal(fx.recorded().length, 0);
  });
}
