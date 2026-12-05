// AIHub client: conformance/tables/aihubclient-vectors.json (written by the
// frozen Go client, see conformance/go/aihubcall) replayed through the TS
// client against the same raw-TCP capture server: the same calls put the
// same requests on the wire (method, request URI, headers, body bytes,
// machine signature — the vector's own clock and lease nonce are replayed)
// and make the same results of the same canned answers. Also: Go's net/url
// escaping and Values.Encode, time.Duration.String, the lease journal, and
// the transport behaviors a vector cannot carry (the 32 MiB bound, the
// timeout, a refused connection).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server, type Socket } from 'node:net';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync, existsSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { repoRoot } from '../scripts/gen-contract.ts';
import { decode, go, GoRawJSON, marshal } from '../src/contract/index.ts';
import {
  AihubClient,
  AihubTransportError,
  durationString,
  GoValues,
  LeaseJournal,
  LeaseJournalEntry,
  pathEscape,
  pathUnescape,
  queryEscape,
  queryUnescape,
} from '../src/aihub/index.ts';
import { privateKeyFromSeed } from '../src/machinesign/index.ts';
import { invoke, type Call } from './aihub-invoke.ts';

const vectorText = readFileSync(join(repoRoot, 'conformance', 'tables', 'aihubclient-vectors.json'), 'utf8');
const file = JSON.parse(vectorText);
// the calls again with each argument's exact text (JSON.parse rewrites number literals: 2.5e3, -0.0)
const rawCalls = decode(
  go.struct<{ vectors?: { calls?: { call?: string; args?: GoRawJSON[] | null }[] | null }[] | null }>('vecFile', () => [
    go.field('vectors', go.slice(go.struct('vec', () => [go.field('calls', go.slice(go.struct('call', () => [go.field('call', go.string), go.field('args', go.slice(go.raw))])))]))),
  ]),
  vectorText,
);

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
  // the vector's own signing clock and lease nonce
  const ts = recorded.flatMap((r) => r.headers).find(([k]) => k === 'x-pf-timestamp')?.[1];
  const nonce = recorded.map((r) => /"nonce":"([0-9a-f]{32})"/.exec(r.body.text ?? '')?.[1]).find(Boolean);
  const c = new AihubClient(origin + (cfg.base_path ?? ''), cfg.api_key, {
    header,
    now: ts ? () => Number(ts) * 1000 + 250 : undefined,
    nonce: nonce ? () => nonce : undefined,
  });
  if (cfg.seed_hex) c.setMachineIdentity(cfg.machine_id ?? '', privateKeyFromSeed(Buffer.from(cfg.seed_hex, 'hex')));
  else if (cfg.machine_id) c.machineID = cfg.machine_id;
  return c;
}

const go_slice_entry = go.slice(LeaseJournalEntry);

const cap = new Capture();
test.before(() => cap.listen());
test.after(() => cap.close());

/** Go client calls the TS client does not carry (dev.30 D7: the message face's delivery cursor), their vectors skipped. */
const notCarried = new Set(['DeliverMessage']);

test('aihub client: every Go vector — same requests on the wire, same results', async () => {
  assert.ok(file.vectors.length >= 150, `only ${file.vectors.length} vectors`);
  const bad: string[] = [];
  for (const [vi, v] of (file.vectors as { name: string; client: ClientCfg; calls: Call[]; responses: Canned[]; requests: Recorded[]; results: unknown[] }[]).entries()) {
    if (v.calls.some((c) => notCarried.has(c.call))) continue;
    cap.queue = [...(v.responses ?? [])];
    cap.got = [];
    const c = client(v.client, cap.origin, v.requests);
    const results = [];
    for (const call of rawCalls.vectors![vi]!.calls!) results.push(await invoke(c, { call: call.call!, args: call.args }));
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

test('aihub client: net/url escaping and unescaping are Go’s', () => {
  for (const v of file.url) {
    assert.equal(pathEscape(v.in), v.path_escape, `PathEscape ${JSON.stringify(v.in)}`);
    assert.equal(queryEscape(v.in), v.query_escape, `QueryEscape ${JSON.stringify(v.in)}`);
    const pu = (() => {
      try {
        return pathUnescape(v.in).toString('base64');
      } catch {
        return null;
      }
    })();
    assert.equal(pu, v.path_unescape, `PathUnescape ${JSON.stringify(v.in)}`);
    const qu = (() => {
      try {
        return queryUnescape(v.in).toString('base64');
      } catch {
        return null;
      }
    })();
    assert.equal(qu, v.query_unescape, `QueryUnescape ${JSON.stringify(v.in)}`);
  }
  for (const v of file.values) {
    const q = new GoValues();
    for (const [k, x] of v.pairs ?? []) q.add(k, x);
    assert.equal(q.encode(), v.encode, JSON.stringify(v.pairs));
  }
});

test('aihub client: time.Duration.String', () => {
  for (const v of file.durations) assert.equal(durationString(BigInt(v.ns)), v.want, v.ns);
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
          if (op.op === 'add') await j.add(decode(LeaseJournalEntry, JSON.stringify(op.entry)));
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
          entries = marshal(go_slice_entry, await j.entries());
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
    const got = await new AihubClient(srv.origin, 'k').getMemoryContent('m');
    assert.equal(got.length, 32 << 20);
  } finally {
    await srv.close();
  }
});

test('aihub client: a gzip body is cut at 32 MiB decompressed', async () => {
  const gz = gzipSync(Buffer.alloc((32 << 20) + 5, 0x62));
  const srv = await rawServer((s) => s.write(Buffer.concat([Buffer.from(`HTTP/1.1 200 OK\r\nContent-Type: text/markdown\r\nContent-Encoding: gzip\r\nContent-Length: ${gz.length}\r\n\r\n`), gz])));
  try {
    const got = await new AihubClient(srv.origin, 'k').getMemoryContent('m');
    assert.equal(got.length, 32 << 20);
  } finally {
    await srv.close();
  }
});

test('aihub client: the client timeout bounds the whole call (Go: Client.Timeout)', async () => {
  const srv = await rawServer(() => {});
  try {
    const c = new AihubClient(srv.origin, 'k', { timeoutMs: 200 });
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
  await assert.rejects(new AihubClient(origin, 'k').cancelWorkItem('p#1'), (e: unknown) => e instanceof AihubTransportError && e.message.startsWith(`Post "${origin}/api/v1/work-items/p%231/cancel": `));
});

test('aihub client: a caller’s abort ends the call', async () => {
  const srv = await rawServer(() => {});
  try {
    const ac = new AbortController();
    const p = new AihubClient(srv.origin, 'k').doRaw('GET', '/api/v1/x', null, { signal: ac.signal });
    setTimeout(() => ac.abort(), 50);
    await assert.rejects(p, AihubTransportError);
  } finally {
    await srv.close();
  }
});
