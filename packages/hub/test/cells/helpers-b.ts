import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { TokenRegistry } from '@polyforge/identity';
import { Router } from '@polyforge/identity';
import { type Identity } from '@polyforge/contract/host';
import { fixtureSocket } from '../../../../test/ts/station.mts';
import { registerHubs, type HubCore } from '../../src/cells/index.ts';
import { configOf, tempDir, testHubContext, testHost, type TestHubContext } from './harness.ts';

export { recordingHub, deadHubURL, udsCall, type HubSeen, type HubReply } from '../../../../test/ts/hub.mts';

export interface HostHubSpec {
  profile: string;
  machineID: string;
  server?: string;
  workflowsDir?: string;
}

/** default comes first. */
export function cellsHost(t: TestContext, specs: HostHubSpec[]) {
  const h = testHost(t);
  const hubs = new Map<string, TestHubContext>();
  for (const s of specs) {
    const isDefault = s.profile === 'default';
    const configPath = h.hostPath;
    const server = s.server ?? `http://${s.profile}.test:8420`;
    const toml = `server = "${server}"\napi_key = "k-${s.profile}"\n`;
    const file = isDefault ? configOf(`[hub.default]\n${toml}`, configPath) : h.writeHub(s.profile, toml);
    mkdirSync(join(h.data, 'cells', s.profile), { recursive: true, mode: 0o755 });
    const tc = testHubContext({
      profile: s.profile,
      dataDir: join(h.data, 'cells', s.profile),
      configPath,
      server,
      apiKey: `k-${s.profile}`,
      machineID: s.machineID,
      file,
      workflowsDir: s.workflowsDir,
    });
    h.reg.install({ profile: s.profile, file: configPath, hub: tc.hubRef, invalid: '', removed: false });
    hubs.set(s.profile, tc);
  }
  const router = new Router({ hubs: h.reg });
  registerHubs(router, { registry: h.reg, stampSessionWriter: () => null });
  const hub = (profile: string): TestHubContext => {
    const c = hubs.get(profile);
    if (c === undefined) throw new Error(`no test Cell ${profile}`);
    return c;
  };
  /** profile "" = none. */
  const call = async (profile: string, method: string, path: string, body = '', headers: Record<string, string> = {}) => {
    const id: Identity = { kind: 'user', profile };
    const res = await router.dispatch({ method, path, headers, body: Buffer.from(body) }, id);
    return { status: res.status, headers: res.headers, text: Buffer.from(res.body).toString('utf8') };
  };
  return { ...h, router, hub, call };
}

export async function stationSocket(t: TestContext, router: Router): Promise<string> {
  const sock = join(tempDir(t, 'e5b-'), 'pf.sock');
  const srv = await fixtureSocket(t, { socket: sock, router, tokens: new TokenRegistry() });
  return sock;
}

/** The harness builds every Cell with the heartbeat disabled. */
export function setHeartbeatEvery(core: HubCore, ms: number): void {
  (core as { heartbeatEveryMs: number }).heartbeatEveryMs = ms;
}

export async function waitFor(what: string, ms: number, cond: () => boolean): Promise<void> {
  const deadline = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for: ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}
