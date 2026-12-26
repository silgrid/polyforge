// The production service graph with its pages, on a HOME whose Claude Code or Antigravity keeps several accounts.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { TestContext } from 'node:test';
import type { AccountAction, HarnessAccounts, SignInAction } from '@polyforge/contract';
import { readConfig } from '@polyforge/settings/service';
import { agyAccounts } from '../../../../test/fixtures/agy-accounts.mts';
import { claudeAccounts } from '../../../../test/fixtures/claude-accounts.mts';
import { later } from '../../../../test/fixtures/teardown.ts';
import { defaultLaunch } from '../../src/engine/index.ts';
import { production } from '../../src/production.ts';

export const accountsPath = '/api/settings/accounts/claude';
export const signInPath = `${accountsPath}/sign-in`;

/** Puts these in the environment until the test is over. */
export function setEnv(t: TestContext, env: Record<string, string>) {
  for (const [name, value] of Object.entries(env)) {
    const before = process.env[name];
    process.env[name] = value;
    later(t, () => { if (before === undefined) delete process.env[name]; else process.env[name] = before; });
  }
}

type Fixture = { home: string; state: string; workspace: string; binary: string };

export const claudeStation = (t: TestContext) => {
  const h = claudeAccounts(t);
  return stationOf(t, h, 'claude', { PF_STATION_CLAUDE: h.binary });
};

export const agyStation = (t: TestContext) => {
  const h = agyAccounts(t);
  return stationOf(t, h, 'antigravity', { PF_STATION_AGY: h.binary });
};

async function stationOf<H extends Fixture>(t: TestContext, h: H, harness: 'claude' | 'antigravity', command: Record<string, string>) {
  setEnv(t, { ...command, PF_STATION_PASSWORD: 'fixture-secret' });
  const config = readConfig({ PF_STATION_PASSWORD: 'fixture password', PF_STATION_ORIGIN: 'http://127.0.0.1',
    PF_STATION_STATE: h.state, PF_STATION_WORKSPACE: h.workspace });
  const logged: string[] = [];
  const station = production(config, { ...defaultLaunch(), ...(harness === 'claude' && { claudeBin: h.binary }) },
    { home: h.home, cwd: h.workspace, env: {}, log: line => { logged.push(line); } });
  later(t, () => station.close());
  station.server.listen(0, '127.0.0.1');
  await once(station.server, 'listening');
  const address = station.server.address();
  assert.ok(address && typeof address === 'object');
  config.origin.port = String(address.port);
  const { origin } = config.origin;
  const api = async (path: string, body?: unknown, headers: Record<string, string> = { cookie: owner }) => {
    const response = await fetch(origin + path, { method: body === undefined ? 'GET' : 'POST', body: body === undefined ? undefined : JSON.stringify(body),
      headers: { origin, ...headers, ...(body !== undefined && { 'content-type': 'application/json' }) } });
    const raw = await response.text();
    return { status: response.status, body: JSON.parse(raw), raw, cookie: response.headers.get('set-cookie')?.split(';')[0] ?? '' };
  };
  const owner: string = (await api('/api/web-auth', { password: 'fixture password' }, {})).cookie;
  assert.ok(owner);
  const ok = async (path: string, body?: unknown) => {
    const reply = await api(path, body);
    assert.equal(reply.status, 200, reply.raw);
    return reply.body;
  };
  return { ...h, station, logged, api, ok, owner,
    act: (body: AccountAction | SignInAction): Promise<HarnessAccounts> => ok(`/api/settings/accounts/${harness}/sign-in`, body) };
}
