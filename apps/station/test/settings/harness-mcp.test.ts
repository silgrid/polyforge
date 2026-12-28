// carries: apps/station/src/faces/settings.ts, apps/station/src/station.ts, packages/session/src/harness/mcp.ts
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import { readConfig } from '@polyforge/settings/host';
import { mcpHome } from '../../../../test/fixtures/harness-mcp.mts';
import { later } from '../../../../test/fixtures/teardown.ts';
import { createStation } from '../../src/station.ts';
import { setEnv } from '../session/claude-station.ts';
import { idleAdapter, settingsRequests } from './settings-requests.ts';

test('the page reads, adds, checks and removes each harness\'s MCP servers through the station, and no secret comes back', { timeout: 30_000 }, async t => {
  const h = mcpHome(t);
  setEnv(t, { PF_STATION_PI: h.binaries.pi, PF_STATION_CLAUDE: h.binaries.claude });
  const config = readConfig({ PF_STATION_PASSWORD: 'fixture password', PF_STATION_ORIGIN: 'http://127.0.0.1',
    PF_STATION_STATE: h.state, PF_STATION_WORKSPACE: h.home });
  const station = createStation({ config, adapters: { pi: idleAdapter, claude: idleAdapter } });
  later(t, () => station.close());
  await once(station.server.listen(0, '127.0.0.1'), 'listening');
  const request = settingsRequests(config.origin, station.server.address());
  const url = (harness: string) => `/api/settings/harness-mcp/${harness}`;
  assert.equal((await request(url('pi'))).status, 401);
  assert.equal((await request('/api/web-auth', { password: 'fixture password' })).status, 200);
  h.states({ pi: { docs: 'needs-auth' }, claude: { docs: 'connected' } });
  const docs = { name: 'docs', address: 'docs.example.test' };
  for (const [harness, state] of [['pi', { state: 'sign-in', signIn: 'pi mcp login docs' }], ['claude', { state: 'connected' }]] as const) {
    const replies = [await request(url(harness)),
      await request(url(harness), { action: 'add', name: 'docs', url: 'https://docs.example.test/mcp?api_key=S-QUERY', secrets: 'X-Key: S-HEADER' }),
      await request(url(harness)), await request(url(harness), { action: 'check' }), await request(url(harness), { action: 'remove', name: 'docs' })];
    assert.deepEqual(replies, [[], [docs], [docs], [{ ...docs, ...state }], []].map(servers => ({ status: 200, value: { servers } })));
    assert.deepEqual(await request(url(harness), { action: 'remove', name: 'docs' }),
      { status: 502, value: { error: 'No MCP server named "docs"' } });
  }
  for (const input of [undefined, { action: 'check' }]) assert.equal((await request(url('antigravity'), input)).status, 404);
});
