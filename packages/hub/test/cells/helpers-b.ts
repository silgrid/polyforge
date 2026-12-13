// helpers-b.ts — fixtures of the Go-test reproductions (polyforge#286 dev.29 E5): a recording AIHub on 127.0.0.1, a
// dead hub URL, a Host with several named Cells behind E0's Router, the station socket (listenStation) and a raw
// client over it, and the E1 session-writer stamp as the station wires it. Go: daemon/helpers_test.go newTestHost,
// fakeHub; proxy_test.go's httptest hubs.

import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { TokenRegistry } from '../../../identity/src/index.ts';
import { Router } from '@polyforge/identity';
import { type Identity } from '@polyforge/contract/host';
import { fixtureSocket } from '../../../../test/ts/station.mts';
import { registerHubs, type HubCore, type SessionWriterStamp } from '../../src/cells/index.ts';
import { configOf, tempDir, testHubContext, testHost, type TestHubContext } from './harness.ts';

export { recordingHub, deadHubURL, udsCall, type HubSeen, type HubReply } from '../../../../test/ts/hub.mts';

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
  const srv = await fixtureSocket(t, { socket: sock, router, tokens: new TokenRegistry() });
  return sock;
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
