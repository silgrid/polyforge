// helpers-b.ts — fixtures of the Go-test reproductions (polyforge#286 dev.29 E5): a recording AIHub on 127.0.0.1, a
// dead hub URL, a Host with several named Cells behind E0's Router, the station socket (listenStation) and a raw
// client over it, and the E1 session-writer stamp as the station wires it. Go: daemon/helpers_test.go newTestHost,
// fakeHub; proxy_test.go's httptest hubs.

import { createServer, request, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { TokenRegistry } from '../../../identity/src/index.ts';
import { Router, type Identity } from '../../../../apps/station/src/routes/index.ts';
import { listenStation } from '../../../../apps/station/src/server/index.ts';
import { stampSessionWriter } from '../../../execution/src/step/writerstamp.ts';
import { registerHubs, type HubCore, type SessionWriterStamp } from '../../src/cells/index.ts';
import { configOf, tempDir, testHubContext, testHost, type TestHubContext } from './harness.ts';

/** One request a hub served. */
export interface HubSeen {
  method: string;
  /** the request target as received (Go r.URL.RequestURI()) */
  uri: string;
  headers: IncomingMessage['headers'];
  body: Buffer;
}

/** What a hub handler answers. */
export interface HubReply {
  status: number;
  headers?: Record<string, string>;
  body?: string | Buffer;
}

/** A recording AIHub on 127.0.0.1: every request is kept in `seen`; reply answers it. */
export async function recordingHub(t: TestContext, reply: (r: HubSeen) => HubReply | Promise<HubReply>): Promise<{ url: string; seen: HubSeen[] }> {
  const seen: HubSeen[] = [];
  const srv: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const r: HubSeen = { method: req.method ?? '', uri: req.url ?? '', headers: req.headers, body: Buffer.concat(chunks) };
      seen.push(r);
      void Promise.resolve(reply(r)).then((a) => {
        res.writeHead(a.status, a.headers ?? {});
        res.end(a.body ?? '');
      });
    });
  });
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve) => srv.close(() => resolve())));
  const addr = srv.address();
  if (addr === null || typeof addr === 'string') throw new Error('no address');
  return { url: `http://127.0.0.1:${addr.port}`, seen };
}

/** Go: an httptest server started and closed — a URL nothing listens on. */
export async function deadHubURL(): Promise<string> {
  const srv = createServer();
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const addr = srv.address();
  await new Promise<void>((resolve) => srv.close(() => resolve()));
  if (addr === null || typeof addr === 'string') throw new Error('no address');
  return `http://127.0.0.1:${addr.port}`;
}

/** E6's wiring of E1's stamp into the proxy (CellsDeps.stampSessionWriter): the routed Cell's machine id. */
export const sessionStamp: SessionWriterStamp = (core: HubCore, method, path, profile, body) => stampSessionWriter(core.machineID, method, path, profile, body);

/** One Cell of a test Host (Go hostCell). */
export interface HostHubSpec {
  profile: string;
  machineID: string;
  server?: string;
  workflowsDir?: string;
}

/** Go newTestHost(hostCell…): a Host whose Cells (default first) serve behind E0's Router with the cells routes. */
export function cellsHost(t: TestContext, specs: HostHubSpec[], stamp: SessionWriterStamp | null = null) {
  const h = testHost(t);
  const hubs = new Map<string, TestHubContext>();
  for (const s of specs) {
    const isDefault = s.profile === 'default';
    const configPath = isDefault ? h.hostPath : join(h.conf, `cli-${s.profile}.toml`);
    const server = s.server ?? `http://${s.profile}.test:8420`;
    const toml = `server = "${server}"\napi_key = "k-${s.profile}"\n`;
    if (!isDefault) h.writeHub(s.profile, toml);
    // Go cellConfig: MkdirAll(cells/<profile>, 0755) before the Cell runs (E6's assembly: assembleCellIdentity)
    mkdirSync(join(h.data, 'cells', s.profile), { recursive: true, mode: 0o755 });
    const tc = testHubContext({
      profile: s.profile,
      dataDir: join(h.data, 'cells', s.profile),
      configPath,
      server,
      apiKey: `k-${s.profile}`,
      machineID: s.machineID,
      file: configOf(toml, configPath),
      workflowsDir: s.workflowsDir,
    });
    h.reg.install({ profile: s.profile, file: configPath, hub: tc.hubRef, invalid: '', removed: false });
    hubs.set(s.profile, tc);
  }
  const router = new Router({ hubs: h.reg });
  registerHubs(router, { registry: h.reg, stampSessionWriter: stamp });
  const hub = (profile: string): TestHubContext => {
    const c = hubs.get(profile);
    if (c === undefined) throw new Error(`no test Cell ${profile}`);
    return c;
  };
  /** One request through the Router as the user face naming profile ("" = none). */
  const call = async (profile: string, method: string, path: string, body = '', headers: Record<string, string> = {}) => {
    const id: Identity = { kind: 'user', profile };
    const res = await router.dispatch({ method, path, headers, body: Buffer.from(body) }, id);
    return { status: res.status, headers: res.headers, text: Buffer.from(res.body).toString('utf8') };
  };
  return { ...h, router, hub, call };
}

/** The station's socket face over router (listenStation, a fresh temp dir); closed when t ends. */
export async function stationSocket(t: TestContext, router: Router): Promise<string> {
  const sock = join(tempDir(t, 'e5b-'), 'pf.sock');
  const srv = await listenStation({ socket: sock, router, tokens: new TokenRegistry() });
  t.after(() => srv.close());
  return sock;
}

/** A raw HTTP/1.1 exchange over the socket (node:http never decodes a Content-Encoding itself). */
export function udsCall(sock: string, method: string, path: string, headers: Record<string, string> = {}, body?: string) {
  return new Promise<{ status: number; headers: IncomingMessage['headers']; body: Buffer }>((resolve, reject) => {
    const req = request({ socketPath: sock, method, path, headers: { host: 'daemon', ...headers } }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end(body);
  });
}

/** Go Config.HeartbeatEvery for a test Cell (the harness builds every Cell with 0 = disabled). */
export function setHeartbeatEvery(core: HubCore, ms: number): void {
  (core as { heartbeatEveryMs: number }).heartbeatEveryMs = ms;
}

/** Go waitFor: polls cond every 5 ms until it holds or ms passed. */
export async function waitFor(what: string, ms: number, cond: () => boolean): Promise<void> {
  const deadline = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for: ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}
