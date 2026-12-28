// The file panel's tests: a station under `dir` with one session in work/project, logged in as its page is.
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { readConfig } from '@polyforge/settings/service';
import { forgetFolder, registeredFolders } from '../fixtures/workspaces.ts';
import { cookieOf, send, serve } from './http-station.ts';

export const password = 'fixture only';
export const origin = 'https://station.test';

/** `more`: further registered workspaces beside project. `deleted`: the owner deleted project (its folder stays), so the session is read-only history. */
export async function fileSession(t: TestContext, dir: string, { more = [] as string[], deleted = false } = {}) {
  const workspace = join(dir, 'work'), state = join(dir, 'state'), cwd = join(workspace, 'project');
  const folders = [cwd, ...more.map(name => join(workspace, name))];
  for (const path of [state, ...folders]) await mkdir(path, { recursive: true });
  const config = readConfig({ PF_STATION_PASSWORD: password, PF_STATION_ORIGIN: origin, PF_STATION_STATE: state,
    PF_STATION_WORKSPACE: workspace, PF_STATION_PF: join(dir, 'absent-pf') });
  config.pfCalls = await registeredFolders(state, folders);
  let { port, close } = await serve(t, config);
  const fetchAll = async (path: string, { method = 'GET', headers = {}, body }: { method?: string; headers?: Record<string, string>; body?: string | Buffer } = {}) => {
    const reply = await send(port, method, path, { host: 'station.test', ...headers }, body);
    return { ...reply, json: (): Record<string, unknown> => JSON.parse(reply.text) };
  };
  const login = async () => {
    const reply = await fetchAll('/api/web-auth', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password }) });
    assert.equal(reply.status, 200);
    return cookieOf(reply);
  };
  let cookie = await login();
  const created = await fetchAll('/api/agent/new', { method: 'POST', headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'ensure_session', harness: 'pi', cwd }) });
  assert.equal(created.status, 200, created.text);
  const id = created.json().sessionId as string;
  if (deleted) {
    await close();
    await forgetFolder(state, config.workspace, cwd);
    ({ port, close } = await serve(t, config));
    cookie = await login();
  }
  return { workspace, cwd, port, id, cookie, login, fetchAll };
}
