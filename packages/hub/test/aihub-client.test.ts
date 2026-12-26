// AIHub client: conformance/tables/aihubclient-vectors.json (written by the
// frozen Go client, see conformance/go/aihubcall) replayed through the TS
// client against the same raw-TCP capture server: the same calls put the
// same requests on the wire (method, request URI, headers, body bytes,
// machine signature — the vector's own clock and nonces are replayed)
// and make the same results of the same canned answers. Also: the lease
// journal, and the transport behaviors a vector cannot carry (the 32 MiB
// bound, the timeout, a refused connection). (Its url, values and durations
// vectors pin pf-core gostd: test/gostd-vectors.test.ts.)

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server, type Socket } from 'node:net';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync, existsSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { GoRawJSON } from '@polyforge/kernel';
import { compact } from '@polyforge/contract/host';
import { listValues, objectFields } from '../src/aihub/fields.ts';
import { httpHub } from '../../../test/ts/http-hub.mts';
import { AihubClient, AihubError, AihubTransportError, LeaseJournal } from '../src/aihub/index.ts';
import { canonical, privateKeyFromSeed, publicKeyRaw } from '../src/machinesign/index.ts';
import { createPublicKey, verify as edVerify } from 'node:crypto';
import { invoke, type Call } from '../../../conformance/aihub-invoke.mts';
import { pathBytes, query, queryPart, segment, target } from '../src/aihub/target.ts';

const vectorText = readFileSync(join(import.meta.dirname, '../../../conformance/tables/aihubclient-vectors.json'), 'utf8');
const file = JSON.parse(vectorText);
// the calls again with each argument's exact text (JSON.parse rewrites number literals: 2.5e3, -0.0)
const rawCalls = listValues(objectFields(vectorText.trim()).vectors)!.map(vector =>
  listValues(objectFields(vector).calls)!.map(call => {
    const fields = objectFields(call);
    return { call: JSON.parse(fields.call!), args: listValues(fields.args)?.map(raw => new GoRawJSON(raw)) ?? null };
  }));

type Pair = [string, string];
interface Body {
  text?: string;
  b64?: string;
}
interface Canned {
  status: number;
  headers?: Pair[];
  body: Body;
}
interface Recorded {
  method: string;
  uri: string;
  headers: Pair[];
  body: Body;
}

const bytesOf = (b: Body): Buffer => (b.text !== undefined ? Buffer.from(b.text) : b.b64 !== undefined ? Buffer.from(b.b64, 'base64') : Buffer.alloc(0));
const bodyOf = (b: Buffer): Body => {
  const s = b.toString('utf8');
  return Buffer.from(s).equals(b) ? { text: s } : { b64: b.toString('base64') };
};

const STATUS_TEXT: Record<number, string> = { 200: 'OK', 201: 'Created', 204: 'No Content', 301: 'Moved Permanently', 302: 'Found', 303: 'See Other', 304: 'Not Modified', 307: 'Temporary Redirect', 308: 'Permanent Redirect' };

/** The raw-TCP capture server: records each request as sent, answers the next canned response. */
class Capture {
  queue: Canned[] = [];
  got: Recorded[] = [];
  origin = '';
  originAlt = '';
  readonly server: Server;
  readonly sockets = new Set<Socket>();

  constructor() {
    this.server = createServer((sock) => this.conn(sock));
  }

  async listen(): Promise<void> {
    await new Promise<void>((res) => this.server.listen(0, '127.0.0.1', res));
    const port = (this.server.address() as { port: number }).port;
    this.origin = `http://127.0.0.1:${port}`;
    this.originAlt = `http://localhost:${port}`;
  }

  async close(): Promise<void> {
    for (const s of this.sockets) s.destroy();
    await new Promise((res) => this.server.close(res));
  }

  private placeholders(s: string): string {
    return s
      .replaceAll(this.origin, '{{origin}}')
      .replaceAll(this.originAlt, '{{origin_alt}}')
      .replaceAll(this.origin.slice('http://'.length), '{{host}}')
      .replaceAll(this.originAlt.slice('http://'.length), '{{host_alt}}');
  }

  private conn(sock: Socket): void {
    this.sockets.add(sock);
    sock.on('close', () => this.sockets.delete(sock));
    sock.on('error', () => {});
    let buf = Buffer.alloc(0);
    sock.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      for (;;) {
        const end = buf.indexOf('\r\n\r\n');
        if (end < 0) return;
        const head = buf.subarray(0, end).toString('latin1').split('\r\n');
        let length = 0;
        const headers: Pair[] = [];
        for (const h of head.slice(1)) {
          const i = h.indexOf(':');
          const name = h.slice(0, i).toLowerCase();
          const value = h.slice(i + 1).trim();
          if (name === 'content-length') length = Number(value);
          if (name === 'user-agent' || name === 'connection') continue;
          headers.push([name, this.placeholders(Buffer.from(value, 'latin1').toString('utf8'))]);
        }
        if (buf.length < end + 4 + length) return;
        const body = buf.subarray(end + 4, end + 4 + length);
        buf = buf.subarray(end + 4 + length);
        const [method, uri] = head[0]!.split(' ');
        headers.sort((x, y) => (x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : 0));
        this.got.push({ method: method!, uri: uri!, headers, body: bodyOf(Buffer.from(body)) });
        const resp = this.queue.shift() ?? { status: 599, headers: [['Content-Type', 'text/plain']], body: { text: 'no canned response' } };
        let out = `HTTP/1.1 ${resp.status} ${STATUS_TEXT[resp.status] ?? 'Status'}\r\n`;
        for (const [k, v] of resp.headers ?? []) out += `${k}: ${v.replaceAll('{{origin_alt}}', this.originAlt).replaceAll('{{origin}}', this.origin)}\r\n`;
        const b = bytesOf(resp.body);
        if (resp.status !== 204 && resp.status !== 304) out += `Content-Length: ${b.length}\r\n`;
        sock.write(Buffer.concat([Buffer.from(out + '\r\n', 'latin1'), method !== 'HEAD' && resp.status !== 204 && resp.status !== 304 ? b : Buffer.alloc(0)]));
      }
    });
  }
}

interface ClientCfg {
  api_key: string;
  header?: Pair[];
  machine_id?: string;
  seed_hex?: string;
  base_path?: string;
}

function client(cfg: ClientCfg, origin: string, recorded: Recorded[]): AihubClient {
  const header: Record<string, string[]> = {};
  for (const [k, v] of cfg.header ?? []) (header[k] ??= []).push(v);
  // the vector's own signing clock and nonces, in the order the client draws them: a request's body nonce (the lease
  // verbs) before its signing nonce
  const ts = recorded.flatMap((r) => r.headers).find(([k]) => k === 'x-pf-timestamp')?.[1];
  const nonces = recorded.flatMap((r) => [
    /"nonce":"([0-9a-f]{32})"/.exec(r.body.text ?? '')?.[1],
    r.headers.find(([k]) => k === 'x-pf-nonce')?.[1],
  ]).filter((x): x is string => x !== undefined);
  const c = httpHub(origin + (cfg.base_path ?? ''), cfg.api_key, {
    header,
    now: ts ? () => Number(ts) * 1000 + 250 : undefined,
    nonce: nonces.length > 0 ? () => nonces.shift() ?? 'f'.repeat(32) : undefined,
  });
  if (cfg.seed_hex) c.setMachineIdentity(cfg.machine_id ?? '', privateKeyFromSeed(Buffer.from(cfg.seed_hex, 'hex')));
  else if (cfg.machine_id) c.machineID = cfg.machine_id;
  return c;
}


test('status-only writes ignore successful bodies but still reject typed errors', async () => {
  let status = 200;
  const client = new AihubClient('http://hub.invalid', 'k', { transport: { async send() {
    const body = status === 200 ? 'accepted' : '{"code":"CORE-409","detail":"stale"}';
    return { status, headers: {}, body: Buffer.from(body) };
  } } });
  await client.patchWorkItem('p#1', {}, { discard: true });
  await client.addComment('p#1', { body: 'ask' }, { discard: true });
  await client.addDependency('p#2', 'p#1', 'blocks', { discard: true });
  await assert.rejects(client.patchWorkItem('p#1', {}));
  status = 409;
  await assert.rejects(client.patchWorkItem('p#1', {}, { discard: true }), { code: 'CORE-409', detail: 'stale' });
});

test('request targets preserve the signed path and raw query, including a trailing question mark', () => {
  for (const row of file.url) {
    assert.equal(segment(row.in), row.path_escape);
    assert.equal(queryPart(row.in), row.query_escape);
    if (row.path_unescape === null) assert.throws(() => pathBytes(row.in));
    else assert.equal(pathBytes(row.in).toString('base64'), row.path_unescape);
  }
  for (const row of file.values) assert.equal(query(new URLSearchParams(row.pairs ?? [])), row.encode);
  for (const uri of ['/a/../b?', '/a/%2e%2e/b?x=1', "/a?q=a'b"]) {
    assert.equal(target('https://fixture.invalid' + uri).requestURI, uri);
  }
});

const cap = new Capture();
test.before(() => cap.listen());
test.after(() => cap.close());

test('aihub client: every Go vector — same requests on the wire, same results', async () => {
  assert.ok(file.vectors.length >= 150, `only ${file.vectors.length} vectors`);
  const bad: string[] = [];
  for (const [vi, v] of (file.vectors as { name: string; client: ClientCfg; calls: Call[]; responses: Canned[]; requests: Recorded[]; results: unknown[] }[]).entries()) {
    cap.queue = [...(v.responses ?? [])];
    cap.got = [];
    const c = client(v.client, cap.origin, v.requests);
    const results = [];
    assert.equal(rawCalls[vi]!.length, v.calls.length);
    for (const call of rawCalls[vi]!) results.push(await invoke(c, call));
    try {
      assert.deepEqual(cap.got, v.requests);
    } catch (e) {
      bad.push(`${v.name}: requests\n${(e as Error).message}`);
    }
    try {
      assert.deepEqual(results, v.results);
    } catch (e) {
      bad.push(`${v.name}: results\n${(e as Error).message}`);
    }
    if (cap.queue.length) bad.push(`${v.name}: ${cap.queue.length} canned responses left over`);
  }
  assert.equal(bad.length, 0, bad.join('\n\n'));
});

test('aihub client: listMessages keeps bigint cursors exact', async () => {
  const uris: string[] = [];
  const client = new AihubClient('http://hub.invalid', 'k', { transport: { async send(x: { requestURI: string }) {
    uris.push(x.requestURI);
    return { status: 200, headers: {}, body: Buffer.from('{"messages":[]}') };
  } } });
  const max = (1n << 63n) - 1n;
  await client.listMessages('conv/a b', max, 9n, 20);
  await client.listMessages('conv_1', 0, -1n, 0);
  await client.listMessages('conv_1', 3, 9, 20);
  assert.deepEqual(uris, [
    '/api/v1/conversations/conv%2Fa%20b/messages?after=9223372036854775807&before=9&limit=20',
    '/api/v1/conversations/conv_1/messages',
    '/api/v1/conversations/conv_1/messages?after=3&before=9&limit=20',
  ]);
});

test('aihub client: the lease journal writes and reads as Go’s', async () => {
  const roots: string[] = [];
  try {
    for (const v of file.lease_journal) {
      const dir = mkdtempSync(join(tmpdir(), 'pf-core-journal-'));
      roots.push(dir);
      const path = join(dir, 'sub', 'lease-journal.json');
      if (v.initial) {
        mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
        writeFileSync(path, bytesOf(v.initial), { mode: 0o600 });
      }
      const j = new LeaseJournal(path);
      for (const op of v.ops) {
        let err = false;
        try {
          if (op.op === 'add') await j.add(op.entry);
          else if (op.op === 'remove') await j.remove(op.id);
        } catch {
          err = true;
        }
        const what = `${v.name}: ${op.op} ${op.id || op.entry?.request_id || ''}`;
        assert.equal(err, op.err, `${what}: error`);
        assert.deepEqual(existsSync(path) ? bodyOf(readFileSync(path)) : null, op.after, `${what}: file`);
        if (existsSync(path) && op.op === 'add' && !op.err) assert.equal(statSync(path).mode & 0o777, 0o600, `${what}: mode`);
        // Go's Entries answers nil for no file and an empty slice for "[]": an
        // in-memory distinction no caller reads, so both are compared as []
        let entries: string;
        try {
          entries = compact(JSON.stringify((await j.entries()).map(e => ({
            request_id: e.request_id ?? '', kind: e.kind ?? '', key: e.key ?? '', work_item: e.work_item ?? '', cycle: e.cycle || undefined,
          }))));
        } catch {
          entries = 'error';
        }
        assert.equal(entries, op.entries === 'null' ? '[]' : op.entries, `${what}: entries`);
      }
    }
  } finally {
    for (const d of roots) rmSync(d, { recursive: true, force: true });
  }
});


// ---- transport behaviors no vector carries --------------------------------

/** A one-shot HTTP server answering every request with handler(sock, head). */
async function rawServer(handler: (sock: Socket) => void): Promise<{ origin: string; close: () => Promise<void> }> {
  const socks = new Set<Socket>();
  const srv = createServer((s) => {
    socks.add(s);
    s.on('error', () => {});
    let seen = '';
    s.on('data', (d) => {
      seen += d.toString('latin1');
      if (seen.includes('\r\n\r\n')) {
        seen = '';
        handler(s);
      }
    });
  });
  await new Promise<void>((res) => srv.listen(0, '127.0.0.1', res));
  return {
    origin: `http://127.0.0.1:${(srv.address() as { port: number }).port}`,
    close: async () => {
      for (const s of socks) s.destroy();
      await new Promise((res) => srv.close(res));
    },
  };
}

test('aihub client: a body over 32 MiB is cut at 32 MiB, as Go’s LimitReader cuts it', async () => {
  const big = Buffer.alloc((32 << 20) + 10, 0x61);
  const srv = await rawServer((s) => s.write(Buffer.concat([Buffer.from(`HTTP/1.1 200 OK\r\nContent-Type: text/markdown\r\nContent-Length: ${big.length}\r\n\r\n`), big])));
  try {
    const got = await httpHub(srv.origin, 'k').getMemoryContent('m');
    assert.equal(got.length, 32 << 20);
  } finally {
    await srv.close();
  }
});

test('aihub client: a gzip body is cut at 32 MiB decompressed', async () => {
  const gz = gzipSync(Buffer.alloc((32 << 20) + 5, 0x62));
  const srv = await rawServer((s) => s.write(Buffer.concat([Buffer.from(`HTTP/1.1 200 OK\r\nContent-Type: text/markdown\r\nContent-Encoding: gzip\r\nContent-Length: ${gz.length}\r\n\r\n`), gz])));
  try {
    const got = await httpHub(srv.origin, 'k').getMemoryContent('m');
    assert.equal(got.length, 32 << 20);
  } finally {
    await srv.close();
  }
});

test('aihub client: the client timeout bounds the whole call (Go: Client.Timeout)', async () => {
  const srv = await rawServer(() => {});
  try {
    const c = httpHub(srv.origin, 'k', { timeoutMs: 200 });
    const t0 = Date.now();
    await assert.rejects(c.me(), (e: unknown) => e instanceof AihubTransportError && /Client\.Timeout exceeded/.test(e.message) && e.message.startsWith(`Get "${srv.origin}/api/v1/me": `));
    assert.ok(Date.now() - t0 < 5000);
  } finally {
    await srv.close();
  }
});

test('aihub client: a refused connection is a transport error naming the call', async () => {
  const srv = await rawServer(() => {});
  const origin = srv.origin;
  await srv.close();
  await assert.rejects(httpHub(origin, 'k').cancelWorkItem('p#1'), (e: unknown) => e instanceof AihubTransportError && e.message.startsWith(`Post "${origin}/api/v1/work-items/p%231/cancel": `));
});

test('aihub client: a caller’s abort ends the call', async () => {
  const srv = await rawServer(() => {});
  try {
    const ac = new AbortController();
    const p = httpHub(srv.origin, 'k').doRaw('GET', '/api/v1/x', null, { signal: ac.signal });
    setTimeout(() => ac.abort(), 50);
    await assert.rejects(p, AihubTransportError);
    const ac2 = new AbortController();
    const list = httpHub(srv.origin, 'k').listMessages('conv_1', 0, 0, 0, { signal: ac2.signal });
    setTimeout(() => ac2.abort(), 50);
    await assert.rejects(list, AihubTransportError);
  } finally {
    await srv.close();
  }
});

test('aihub client: two identical signed requests in one second carry their own nonce and signature', { timeout: 10_000 }, async () => {
  const sent: { headers: Map<string, string>; body: Buffer | null; uri: string; method: string }[] = [];
  const transport = {
    async send(x: { method: string; requestURI: string; headers: string[]; body: Buffer | null }) {
      const headers = new Map<string, string>();
      for (let i = 0; i < x.headers.length; i += 2) headers.set(x.headers[i]!.toLowerCase(), x.headers[i + 1]!);
      sent.push({ headers, body: x.body, uri: x.requestURI, method: x.method });
      return { status: 200, headers: { 'content-type': ['application/json'] }, body: Buffer.from('{}') };
    },
  };
  const key = privateKeyFromSeed(Buffer.alloc(32, 7));
  const c = new AihubClient('http://hub.invalid', 'k', { transport, now: () => 1_764_800_000_250 });
  c.setMachineIdentity('m1', key);
  await c.createWorkItemStamped({ goal: 'same' }, 'butler');
  await c.createWorkItemStamped({ goal: 'same' }, 'butler');
  await c.forward('POST', '/api/v1/work-items?x=1', Buffer.from('{"goal":"same"}'), 'application/json', { sign: true });
  await c.forward('POST', '/api/v1/work-items?x=1', Buffer.from('{"goal":"same"}'), 'application/json', { sign: true });
  assert.equal(sent.length, 4);
  const pub = createPublicKey({ key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), publicKeyRaw(key)]), format: 'der', type: 'spki' });
  for (const r of sent) {
    assert.equal(r.headers.get('x-pf-timestamp'), '1764800000');
    const nonce = r.headers.get('x-pf-nonce') ?? '';
    assert.match(nonce, /^[0-9a-f]{32}$/);
    const msg = canonical(r.method, '/api/v1/work-items', r.body, 1_764_800_000n, 'm1', nonce);
    assert.ok(edVerify(null, msg, pub, Buffer.from(r.headers.get('x-pf-signature') ?? '', 'hex')), 'the signature covers the nonce');
  }
  assert.equal(new Set(sent.map((r) => r.headers.get('x-pf-nonce'))).size, 4, 'every request draws its own nonce');
  assert.equal(new Set(sent.map((r) => r.headers.get('x-pf-signature'))).size, 4, 'same second, same bytes, different signatures');
});

test('aihub client: project settings read and write carry settings and revision', async () => {
  const sent: { method: string; uri: string; body: string }[] = [];
  const answers = [
    { status: 200, body: JSON.stringify({ id: 'p1', settings: { models: ['pi:m'], step: { work: { skip: true } } }, settings_rev: 3 }) },
    { status: 200, body: JSON.stringify({ id: 'p1', settings: { models: ['pi:n'] }, settings_rev: 4 }) },
    { status: 200, body: JSON.stringify({ id: 'p1' }) },
    { status: 409, body: JSON.stringify({ code: 'CORE-409', detail: 'stale settings_rev' }) },
  ];
  const c = new AihubClient('http://hub.invalid', 'k', { transport: { async send(x) {
    sent.push({ method: x.method, uri: x.requestURI, body: x.body?.toString('utf8') ?? '' });
    const answer = answers.shift()!;
    return { status: answer.status, headers: { 'content-type': ['application/json'] }, body: Buffer.from(answer.body) };
  } } });
  assert.deepEqual(await c.getProjectSettings('p1'), { settings: { models: ['pi:m'], step: { work: { skip: true } } }, settings_rev: 3 });
  assert.deepEqual(await c.putProjectSettings('p1', { settings: { models: ['pi:n'] }, expected_rev: 3 }),
    { settings: { models: ['pi:n'] }, settings_rev: 4 });
  assert.deepEqual(await c.getProjectSettings('p1'), { settings: {}, settings_rev: 0 });
  await assert.rejects(c.putProjectSettings('p1', { settings: {}, expected_rev: 0 }),
    (error: unknown) => error instanceof AihubError && error.code === 'CORE-409' && error.httpStatus === 409);
  assert.deepEqual(sent, [
    { method: 'GET', uri: '/api/v1/projects/p1', body: '' },
    { method: 'PUT', uri: '/api/v1/projects/p1/settings', body: '{"settings":{"models":["pi:n"]},"expected_rev":3}' },
    { method: 'GET', uri: '/api/v1/projects/p1', body: '' },
    { method: 'PUT', uri: '/api/v1/projects/p1/settings', body: '{"settings":{},"expected_rev":0}' },
  ]);
});

test('an AUTH-401 for an unregistered machine asks for a heartbeat; other refusals do not', async () => {
  let status = 401;
  let body = '{"code":"AUTH-401","detail":"machine m-1 is not registered"}';
  const client = new AihubClient('http://hub.invalid', 'k', { transport: { async send() {
    return { status, headers: {}, body: Buffer.from(body) };
  } } });
  let asked = 0;
  client.onMachineNotRegistered = () => { asked++; };
  await assert.rejects(client.getWorkItem('p#1'), { code: 'AUTH-401', detail: 'machine m-1 is not registered' });
  assert.equal(asked, 1);
  body = '{"code":"AUTH-401","detail":"machine m-1 has no bound public key"}';
  await assert.rejects(client.getWorkItem('p#1'), { code: 'AUTH-401' });
  assert.equal(asked, 1, 'another 401 does not ask');
  status = 403;
  body = '{"code":"AUTH-403","detail":"machine m-1 is not registered"}';
  await assert.rejects(client.getWorkItem('p#1'), { code: 'AUTH-403' });
  assert.equal(asked, 1, 'only AUTH-401 asks');
  status = 401;
  body = '{"code":"AUTH-401","detail":"machine m-1 is not registered"}';
  const answer = await client.forward('GET', '/api/v1/projects', null, 'application/json');
  assert.equal(answer.status, 401);
  assert.equal(asked, 2, 'a forwarded refusal asks too');
});

test('aihub client: images go with a chat message, come back as their bytes and are deleted one by one', async () => {
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(2 << 20, 0xc3)]);
  const sent: { method: string; uri: string; body: string }[] = [];
  let answer: { status: number; type: string; body: Buffer | string } = { status: 200, type: 'application/json', body: '{"id":"msg_1"}' };
  const c = new AihubClient('http://hub.invalid', 'k', { transport: { async send(x) {
    if (x.signal.aborted) throw x.signal.reason;
    sent.push({ method: x.method, uri: x.requestURI, body: x.body?.toString('utf8') ?? '' });
    return { status: answer.status, headers: { 'content-type': [answer.type] }, body: Buffer.from(answer.body as string) };
  } } });
  await c.sendMessage({ to: 'usr_2', text: '[图片]', images: [{ mime: 'image/png', data: png }, { mime: 'image/gif', data: 'R0lGODlh' }] });
  assert.deepEqual(JSON.parse(sent.pop()!.body), { to: 'usr_2', text: '[图片]',
    images: [{ mime: 'image/png', data: png.toString('base64') }, { mime: 'image/gif', data: 'R0lGODlh' }] });

  answer = { status: 200, type: 'image/png', body: png };
  const image = await c.getMessageImage('msg_1', 'img_1');
  assert.equal(image.mime, 'image/png');
  assert.ok(image.data.equals(png));
  await assert.rejects(c.getMessageImage('msg_1', 'img_1', { signal: AbortSignal.abort() }), AihubTransportError);
  answer = { status: 200, type: 'application/json', body: '{"ok":true}' };
  await c.deleteMessageImage('msg_1', 'img/1');
  assert.deepEqual(sent, [
    { method: 'GET', uri: '/api/v1/messages/msg_1/images/img_1', body: '' },
    { method: 'DELETE', uri: '/api/v1/messages/msg_1/images/img%2F1', body: '' },
  ]);
  answer = { status: 404, type: 'application/json', body: '{"code":"CORE-404","detail":"image img_1 was deleted by its sender","extra":{"reason":"IMAGE_DELETED"}}' };
  await assert.rejects(c.getMessageImage('msg_1', 'img_1'),
    (error: unknown) => error instanceof AihubError && error.code === 'CORE-404' && error.extra?.text === '{"reason":"IMAGE_DELETED"}');
});
