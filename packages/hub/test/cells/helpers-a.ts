import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { configFile } from '@polyforge/settings';
import { loadOrCreateMachineKey, setMachineKey, writeIdentity, type ProxyRequest } from '../../src/cells/index.ts';
import { configOf, keyUserHub, realHub, tempDir, testHubContext, type FakeRuntime, type TestHubContext, type TestHubOptions } from './harness.ts';

export function setBusy(rt: FakeRuntime, on: boolean): void {
  rt.queued = on ? 1 : 0;
  rt.idle = !on;
}

export interface ConnectedHub extends TestHubContext {
  url: string;
}

export async function connectedHub(
  t: TestContext,
  o: Partial<TestHubOptions> & { users?: Record<string, string>; onBeat?: (key: string) => void; record?: string } = {},
): Promise<ConnectedHub> {
  const users = o.users ?? { 'k-old': 'usr_1', 'k-new': 'usr_1', 'k-other': 'usr_2' };
  const url = await keyUserHub(t, users, o.onBeat);
  const dataDir = o.dataDir ?? tempDir(t);
  mkdirSync(dataDir, { recursive: true });
  const apiKey = o.apiKey ?? 'k-old';
  const tc = testHubContext({
    ...o,
    dataDir,
    server: url,
    apiKey,
    newHub: realHub,
    file: o.file ?? { host: {}, workspace: {}, hub: { [o.profile ?? 'default']: { server: url, api_key: apiKey } } },
  });
  setMachineKey(tc.core, await loadOrCreateMachineKey(dataDir));
  await writeIdentity(dataDir, { server: url, user: o.record ?? 'usr_1' });
  return { ...tc, url };
}

export interface FileHub extends TestHubContext {
  ws: string;
  path: string;
  write: (extra: string) => void;
}

export function fileHub(t: TestContext, o: { profile?: string } = {}): FileHub {
  const dir = tempDir(t);
  const ws = join(dir, 'ws');
  mkdirSync(ws, { recursive: true });
  const path = join(dir, 'config.toml');
  const profile = o.profile ?? 'default';
  const server = 'http://hub.test:8420';
  const base = `[hub.${profile}]\nserver = "${server}"\napi_key = "k-old"\n[workspace."${ws}"]\nname = "ws"\n[workspace."${ws}".project.proj]\nhub = "${profile}"\n`;
  const tc = testHubContext({ profile, dataDir: join(dir, 'data'), configPath: path, server, file: configOf(base, path) });
  tc.rt.file = () => configFile(path).runtime();
  return { ...tc, ws, path, write: (extra) => writeFileSync(path, base + extra) };
}

export function proxyGet(path = '/api/v1/projects'): ProxyRequest {
  return { method: 'GET', escapedPath: path, path, rawQuery: '', contentType: '', body: new Uint8Array(), signal: new AbortController().signal };
}

export function statusOf(resp: { outcomes?: { key: string; class?: string; status: string }[] | null }): Record<string, string> {
  const out: Record<string, string> = {};
  for (const o of resp.outcomes ?? []) out[o.key] = `${o.status}/${o.class ?? ''}`;
  return out;
}

export { realHub };
