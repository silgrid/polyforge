// helpers-a.ts — fixtures of the Go-test reproductions (polyforge#286 dev.29 E5): drain.test.ts, reload.test.ts,
// lifecycle.test.ts. Each names the Go helper it stands for (daemon/helpers_test.go newTestDaemon, drain_test.go,
// cells.go LoadFile).

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { loadHubFile, loadFileConfig, type Config } from '../../../settings/src/index.ts';
import { loadOrCreateMachineKey, setMachineKey, writeIdentity, type ProxyRequest } from '../../src/cells/index.ts';
import { configOf, keyUserHub, realHub, tempDir, testHubContext, type FakeRuntime, type TestHubContext, type TestHubOptions } from './harness.ts';

/**
 * Go `td.q.inflight["wi_busy"] = qEntry{}` (on) / its delete (off): one in-flight submit that is no job yet — the queue
 * is not idle and LenQueued counts it.
 */
export function setBusy(rt: FakeRuntime, on: boolean): void {
  rt.queued = on ? 1 : 0;
  rt.idle = !on;
}

/** A Cell over a key-to-user hub: its url and the test Cell. */
export interface ConnectedHub extends TestHubContext {
  url: string;
}

/**
 * Go `newTestDaemon(server=hub.URL, api_key="k-old")` + `<-td.ready` + `writeIdentity(usr_1)`: a Cell whose candidate
 * keys are verified through the real pf-core client against keyUserHub, signing with its own machine key, its
 * identity recorded for usr_1. users defaults to {k-old, k-new: usr_1; k-other: usr_2}.
 */
export async function connectedHub(
  t: TestContext,
  o: Partial<TestHubOptions> & { users?: Record<string, string>; onBeat?: (key: string) => void; record?: string } = {},
): Promise<ConnectedHub> {
  const users = o.users ?? { 'k-old': 'usr_1', 'k-new': 'usr_1', 'k-other': 'usr_2' };
  const url = await keyUserHub(t, users, o.onBeat);
  const dataDir = o.dataDir ?? tempDir(t);
  mkdirSync(dataDir, { recursive: true }); // Go: the daemon's data dir exists before Run loads the machine key
  const apiKey = o.apiKey ?? 'k-old';
  const tc = testHubContext({
    ...o,
    dataDir,
    server: url,
    apiKey,
    newHub: realHub,
    file: o.file ?? configOf(`server = "${url}"\napi_key = "${apiKey}"\n`, o.configPath ?? join(dataDir, 'cli.toml')),
  });
  setMachineKey(tc.core, await loadOrCreateMachineKey(dataDir)); // Go: <-td.ready (the machine key is loaded)
  await writeIdentity(dataDir, { server: url, user: o.record ?? 'usr_1' });
  return { ...tc, url };
}

/** A Cell whose reload reads its file from disk (Go readReloadFile over cfg.ConfigPath). */
export interface FileHub extends TestHubContext {
  /** the mapped workspace (project "proj") */
  ws: string;
  /** the Cell's file */
  path: string;
  /** writes base + extra (Go's `write`) */
  write: (extra: string) => void;
}

/**
 * Go `newTestDaemon(nil)` + `td.cfg.ConfigPath = path` in the reload tests: no server (checkConnectionChange has no
 * identity to keep), one workspace mapping ws → proj (Go mappingFor), the file base = that mapping.
 */
export function fileHub(t: TestContext, o: { profile?: string } = {}): FileHub {
  const dir = tempDir(t);
  const ws = join(dir, 'ws');
  mkdirSync(ws, { recursive: true });
  const path = join(dir, 'cli.toml');
  const base = `[workspace."${ws}"]\nprojects = ["proj"]\n`;
  writeFileSync(path, base);
  const tc = testHubContext({ profile: o.profile, dataDir: join(dir, 'data'), configPath: path, server: '', apiKey: '', file: configOf(base, path) });
  tc.rt.file = () => configOf(readFileSync(path, 'utf8'), path);
  return { ...tc, ws, path, write: (extra) => writeFileSync(path, base + extra) };
}

/** Go cells.go:247-257 cfg.LoadFile: the Host file for default; for a named Cell its file over the Host file's. */
export function diskLoadFile(hostPath: string, profile: string, hubPath: string): () => Config {
  if (profile === 'default') return () => loadFileConfig(hostPath);
  return () => loadHubFile(loadFileConfig(hostPath), hubPath);
}

/** Go `httptest.NewRequest(GET, "/aihub/api/v1/projects")` with its path value. */
export function proxyGet(path = '/api/v1/projects'): ProxyRequest {
  return { method: 'GET', escapedPath: path, path, rawQuery: '', contentType: '', body: new Uint8Array(), signal: new AbortController().signal };
}

/** A reload response's outcomes as key → "status/class" (Go's `status` map). */
export function statusOf(resp: { outcomes?: { key: string; class?: string; status: string }[] | null }): Record<string, string> {
  const out: Record<string, string> = {};
  for (const o of resp.outcomes ?? []) out[o.key] = `${o.status}/${o.class ?? ''}`;
  return out;
}

/** realHub re-exported for the suites that bind a Cell's own client to the hub. */
export { realHub };
