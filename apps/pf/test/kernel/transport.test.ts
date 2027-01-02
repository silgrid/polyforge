import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer as createHttpServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from 'node:http';
import { createServer, type Server, type Socket } from 'node:net';
import { mkdtempSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GoRawJSON } from '@polyforge/kernel';
import { decode, go } from '@polyforge/contract/host';
import { AihubClient } from '@polyforge/hub';
import { asPfError, PfError } from '@polyforge/kernel';
import { privateKeyFromSeed } from '@polyforge/hub';
import { DialError, newProxyClient, udsHubTransport, udsTransport } from '../../src/transport/index.ts';
import { RequestError, callEngine, parseWireError } from '@polyforge/execution';
import { invoke, type Call } from '../../../../conformance/aihub-invoke.mts';
import {
  attachIdentity,
  buildClientOptions,
  createCaptureServer,
  registerAihubClientContract,
  type ContractFixture,
} from '../../../../test/ts/aihub-client-contract.mts';

const dir = mkdtempSync(join(tmpdir(), 'c0-transport-'));
let n = 0;
const sockPath = () => join(dir, `s${++n}.sock`);
const udsContractCap = createCaptureServer({ closeAfterResponse: true });
let udsFixture: ContractFixture;
test.before(async () => {
  const sock = sockPath();
  await new Promise<void>((res) => udsContractCap.server.listen(sock, res));
  udsContractCap.origin = 'http://127.0.0.1:41234';
  udsContractCap.originAlt = 'http://localhost:41234';
  udsFixture = {
    get origin() {
      return udsContractCap.origin;
    },
    get originAlt() {
      return udsContractCap.originAlt;
    },
    reset: (r) => udsContractCap.reset(r),
    recorded: () => udsContractCap.recorded(),
    remaining: () => udsContractCap.remaining(),
    client(cfg = {}) {
      const { apiKey, basePath, opts } = buildClientOptions(cfg);
      return attachIdentity(
        new AihubClient(udsContractCap.origin + basePath, apiKey, { ...opts, transport: udsHubTransport({ socket: sock }) }),
        cfg,
      );
    },
  };
});
test.after(async () => {
  await udsContractCap.close();
  rmSync(dir, { recursive: true, force: true });
});
registerAihubClientContract(test, () => udsFixture);

async function httpOn(handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<{ sock: string; close: () => Promise<void> }> {
  const sock = sockPath();
  const srv: HttpServer = createHttpServer(handler);
  await new Promise<void>((res) => srv.listen(sock, res));
  return { sock, close: () => new Promise((res) => srv.close(() => res())) };
}

async function rawOn(handler: (head: string, sock: Socket, body: Buffer) => void): Promise<{ sock: string; close: () => Promise<void> }> {
  const sock = sockPath();
  const socks = new Set<Socket>();
  const srv: Server = createServer((s) => {
    socks.add(s);
    s.on('error', () => {});
    let buf = Buffer.alloc(0);
    s.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      const end = buf.indexOf('\r\n\r\n');
      if (end < 0) return;
      const head = buf.subarray(0, end).toString('latin1');
      const m = /content-length: (\d+)/i.exec(head);
      const len = m ? Number(m[1]) : 0;
      if (buf.length < end + 4 + len) return;
      handler(head, s, buf.subarray(end + 4, end + 4 + len));
    });
  });
  await new Promise<void>((res) => srv.listen(sock, res));
  return {
    sock,
    close: async () => {
      for (const s of socks) s.destroy();
      await new Promise((res) => srv.close(res));
    },
  };
}

test('transport: Content-Length, chunked and close-delimited answers', { timeout: 10_000 }, async () => {
  const bodies = ['{"a":1}', '{"chunked":true}', 'until close'];
  let i = 0;
  const srv = await rawOn((_h, s) => {
    const b = bodies[i++]!;
    if (i === 1) s.end(`HTTP/1.1 200 OK\r\nContent-Length: ${b.length}\r\n\r\n${b}`);
    else if (i === 2) s.end(`HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n5\r\n${b.slice(0, 5)}\r\n${(b.length - 5).toString(16)};ext=1\r\n${b.slice(5)}\r\n0\r\n\r\n`);
    else s.end(`HTTP/1.1 201 Created\r\n\r\n${b}`);
  });
  try {
    const t = udsTransport({ socket: srv.sock });
    for (const want of bodies) {
      const r = await t.request({ method: 'GET', path: '/x' });
      assert.equal(Buffer.from(r.body).toString(), want);
    }
  } finally {
    await srv.close();
  }
});

test('transport: the request is never half-closed — a late answer from node:http still arrives', { timeout: 10_000 }, async () => {
  const srv = await httpOn((req, res) => {
    let body = '';
    req.on('data', (c: Buffer) => (body += c));
    req.on('end', () => setTimeout(() => res.end(JSON.stringify({ echo: body, conn: req.headers.connection })), 150));
  });
  try {
    const raw = await callEngine(udsTransport({ socket: srv.sock }), 'POST', '/step/call', { body: { verb: 'handoff' } });
    assert.equal(raw.toString(), '{"echo":"{\\"verb\\":\\"handoff\\"}","conn":"close"}');
  } finally {
    await srv.close();
  }
});

test('transport: headers — Host, Content-Length, X-Pf-Profile, Bearer, Connection: close', { timeout: 10_000 }, async () => {
  const heads: string[] = [];
  const srv = await rawOn((h, s) => {
    heads.push(h);
    s.end('HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n{}');
  });
  try {
    await callEngine(udsTransport({ socket: srv.sock, profile: 'alpha' }), 'POST', '/jobs/wi_a/pause');
    const step = udsTransport({ socket: srv.sock, token: 'pfst_abc' });
    await step.request({ method: 'GET', path: '/status?harnesses=1', headers: { 'X-PF-User': 'u1' } });
    await callEngine(step, 'GET', '/status', { query: 'harnesses=1' });
    assert.deepEqual(heads[0]!.split('\r\n'), ['POST /jobs/wi_a/pause HTTP/1.1', 'Host: daemon', 'Content-Length: 0', 'X-Pf-Profile: alpha', 'Connection: close']);
    assert.deepEqual(heads[1]!.split('\r\n'), ['GET /status?harnesses=1 HTTP/1.1', 'Host: daemon', 'X-Pf-User: u1', 'Authorization: Bearer pfst_abc', 'Connection: close']);
    assert.deepEqual(heads[2]!.split('\r\n'), ['GET /status?harnesses=1 HTTP/1.1', 'Host: daemon', 'Authorization: Bearer pfst_abc', 'Connection: close']);
  } finally {
    await srv.close();
  }
});

test('transport: Go’s error texts — dial, envelope, HTTP-<status>', { timeout: 10_000 }, async () => {
  const missing = join(dir, 'nope', 'polyforge.sock');
  await assert.rejects(callEngine(udsTransport({ socket: missing }), 'GET', '/profiles'), (e: unknown) =>
    e instanceof RequestError && e.message === `Get "http://daemon/profiles": dial unix ${missing}: connect: no such file or directory` && (e.cause as Error) instanceof DialError);
  const live = sockPath();
  const dead = sockPath();
  const srv0 = createServer();
  await new Promise<void>((res) => srv0.listen(live, res));
  renameSync(live, dead);
  await new Promise((res) => srv0.close(res));
  await assert.rejects(callEngine(udsTransport({ socket: dead }), 'POST', '/jobs/x/pause'), (e: unknown) => e instanceof RequestError && e.message === `Post "http://daemon/jobs/x/pause": dial unix ${dead}: connect: connection refused`);
  const ans = (status: string, body: string) => `HTTP/1.1 ${status}\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`;
  const answers = [ans('409 Conflict', '{"code":"DAEMON-409","detail":"already running","extra":{"a":1}}'), ans('502 Bad Gateway', '  proxy garbage\n ')];
  let i = 0;
  const srv = await rawOn((_h, s) => s.end(answers[i++]!));
  try {
    const t = udsTransport({ socket: srv.sock });
    await assert.rejects(callEngine(t, 'POST', '/x'), (e: unknown) => e instanceof PfError && e.code === 'DAEMON-409' && e.detail === 'already running' && (e.extra as GoRawJSON).text === '{"a":1}');
    await assert.rejects(callEngine(t, 'GET', '/x'), (e: unknown) => e instanceof PfError && e.code === 'HTTP-502' && e.detail === 'proxy garbage' && e.httpStatus === 502);
  } finally {
    await srv.close();
  }
  assert.equal(parseWireError(404, Buffer.from('{"code":""}')).code, 'HTTP-404');
});

test('transport: a refusal is answered before any dial; the /aihub face maps a dial failure to DAEMON-410', { timeout: 10_000 }, async () => {
  const refusal = new PfError('DAEMON-410', 'index unreadable');
  await assert.rejects(callEngine(udsTransport({ socket: '/nonexistent/x.sock', refusal }), 'GET', '/status'), (e: unknown) => e === refusal);
  const missing = join(dir, 'gone.sock');
  await assert.rejects(newProxyClient(missing, 'default').cancelWorkItem('wi_x'), (e: unknown) => {
    const pe = asPfError(e);
    return pe !== null && pe.code === 'DAEMON-410' && pe.detail === `the daemon does not answer (dial unix ${missing}: connect: no such file or directory): AIHub business goes through the daemon's Cell connection and never dials a Hub directly — start the station (open the Polyforge app and connect to this host); pf doctor works without it`;
  });
  await assert.rejects(newProxyClient(missing, '', { refusal }).me(), (e: unknown) => asPfError(e) === refusal);
});

type Pair = [string, string];
interface Body {
  text?: string;
  b64?: string;
}
const bytesOf = (b: Body): Buffer => (b.text !== undefined ? Buffer.from(b.text) : b.b64 !== undefined ? Buffer.from(b.b64, 'base64') : Buffer.alloc(0));
const bodyOf = (b: Buffer): Body => {
  const s = b.toString('utf8');
  return Buffer.from(s).equals(b) ? { text: s } : { b64: b.toString('base64') };
};
const valueOf = (text: string): unknown => {
  try {
    return JSON.parse(text, (_, v) => (v === 0 ? 0 : v));
  } catch {
    return text;
  }
};
const byValue = (r: { body: Body; headers: Pair[] }) => ({
  ...r, body: r.body?.text === undefined ? r.body : valueOf(r.body.text),
  headers: r.headers.map(([k, v]) => [k, k === 'x-pf-signature' || k === 'content-length' ? '' : v]),
});
const resultByValue = (r: any) => (typeof r.ok?.json === 'string' ? { ok: { json: valueOf(r.ok.json) } } : r);
const STATUS_TEXT: Record<number, string> = { 200: 'OK', 201: 'Created', 204: 'No Content', 301: 'Moved Permanently', 302: 'Found', 303: 'See Other', 304: 'Not Modified', 307: 'Temporary Redirect', 308: 'Permanent Redirect' };

test('transport: every AIHub client vector, through the station socket, puts the same requests and makes the same results', { timeout: 60_000 }, async () => {
  const vectorText = readFileSync(new URL('../../../../conformance/tables/aihubclient-vectors.json', import.meta.url), 'utf8');
  const file = JSON.parse(vectorText);
  const rawCalls = decode(
    go.struct<{ vectors?: { calls?: { call?: string; args?: GoRawJSON[] | null }[] | null }[] | null }>('vecFile', () => [
      go.field('vectors', go.slice(go.struct('vec', () => [go.field('calls', go.slice(go.struct('call', () => [go.field('call', go.string), go.field('args', go.slice(go.raw))])))]))),
    ]),
    vectorText,
  );
  const origin = 'http://127.0.0.1:41234';
  const originAlt = 'http://localhost:41234';
  const ph = (s: string) => s.replaceAll(origin, '{{origin}}').replaceAll(originAlt, '{{origin_alt}}').replaceAll('127.0.0.1:41234', '{{host}}').replaceAll('localhost:41234', '{{host_alt}}');
  let queue: { status: number; headers?: Pair[]; body: Body }[] = [];
  let got: { method: string; uri: string; headers: Pair[]; body: Body }[] = [];
  const srv = await rawOn((head, s, body) => {
    const lines = head.split('\r\n');
    const headers: Pair[] = [];
    for (const h of lines.slice(1)) {
      const i = h.indexOf(':');
      const name = h.slice(0, i).toLowerCase();
      if (name === 'user-agent' || name === 'connection') continue;
      headers.push([name, ph(Buffer.from(h.slice(i + 1).trim(), 'latin1').toString('utf8'))]);
    }
    headers.sort((x, y) => (x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : 0));
    const [method, uri] = lines[0]!.split(' ');
    got.push({ method: method!, uri: uri!, headers, body: bodyOf(Buffer.from(body)) });
    const resp = queue.shift() ?? { status: 599, headers: [['Content-Type', 'text/plain']], body: { text: 'no canned response' } };
    let out = `HTTP/1.1 ${resp.status} ${STATUS_TEXT[resp.status] ?? 'Status'}\r\n`;
    for (const [k, v] of resp.headers ?? []) out += `${k}: ${v.replaceAll('{{origin_alt}}', originAlt).replaceAll('{{origin}}', origin)}\r\n`;
    const b = bytesOf(resp.body);
    if (resp.status !== 204 && resp.status !== 304) out += `Content-Length: ${b.length}\r\n`;
    s.end(Buffer.concat([Buffer.from(out + '\r\n', 'latin1'), method !== 'HEAD' && resp.status !== 204 && resp.status !== 304 ? b : Buffer.alloc(0)]));
  });
  const bad: string[] = [];
  try {
    for (const [vi, v] of (file.vectors as { name: string; client: { api_key: string; header?: Pair[]; machine_id?: string; seed_hex?: string; base_path?: string }; responses: typeof queue; requests: typeof got; results: unknown[] }[]).entries()) {
      queue = [...(v.responses ?? [])];
      got = [];
      const header: Record<string, string[]> = {};
      for (const [k, x] of v.client.header ?? []) (header[k] ??= []).push(x);
      const ts = v.requests.flatMap((r) => r.headers).find(([k]) => k === 'x-pf-timestamp')?.[1];
      const nonces = v.requests
        .flatMap((r) => [/"nonce":"([0-9a-f]{32})"/.exec(r.body.text ?? '')?.[1], r.headers.find(([k]) => k === 'x-pf-nonce')?.[1]])
        .filter((x): x is string => x !== undefined);
      const c = new AihubClient(origin + (v.client.base_path ?? ''), v.client.api_key, {
        header,
        now: ts ? () => Number(ts) * 1000 + 250 : undefined,
        nonce: nonces.length > 0 ? () => nonces.shift() ?? 'f'.repeat(32) : undefined,
        transport: udsHubTransport({ socket: srv.sock }),
      });
      if (v.client.seed_hex) c.setMachineIdentity(v.client.machine_id ?? '', privateKeyFromSeed(Buffer.from(v.client.seed_hex, 'hex')));
      else if (v.client.machine_id) c.machineID = v.client.machine_id;
      const results = [];
      for (const call of rawCalls.vectors![vi]!.calls!) results.push(await invoke(c, { call: call.call!, args: call.args } as Call));
      try {
        assert.deepEqual(got.map(byValue), v.requests.map(byValue));
      } catch (e) {
        bad.push(`${v.name}: requests\n${(e as Error).message}`);
      }
      try {
        assert.deepEqual(results.map(resultByValue), v.results.map(resultByValue));
      } catch (e) {
        bad.push(`${v.name}: results\n${(e as Error).message}`);
      }
    }
    assert.ok(file.vectors.length >= 150, `only ${file.vectors.length} vectors`);
  } finally {
    await srv.close();
  }
  assert.equal(bad.length, 0, bad.slice(0, 5).join('\n\n'));
});
