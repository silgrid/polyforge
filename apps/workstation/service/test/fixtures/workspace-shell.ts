import { lstatSync, mkdirSync, writeFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { basename, join } from 'node:path';
import type { Adapter } from '../../../../../packages/session/src/adapters/types.ts';
import { contains, readConfig } from '../../../../../packages/settings/index.ts';
import { createStation } from '../../station.ts';
import { SessionStore } from '../../../../../packages/session/src/store.ts';

export const fixturePassword = 'shell-fixture-password';
type Frontend = (req: IncomingMessage, res: ServerResponse) => void;
const adapter: Adapter = {
  available: async () => true,
  async start() { throw new Error('The shell fixture never starts an agent.'); },
};

export async function serveWorkspaceShellFixture(root: string, workspace: string, sessions: Map<string, string>, frontend?: Frontend) {
  const config = readConfig({ PF_STATION_PASSWORD: fixturePassword, PF_STATION_ORIGIN: 'http://127.0.0.1',
    PF_STATION_STATE: join(root, 'station-state'), PF_STATION_WORKSPACE: workspace });
  // A session's directory is a registered workspace: each real folder inside the root is one; the rest stay outside.
  const registered = [...new Set(sessions.values())].filter(cwd => cwd !== config.workspace && contains(config.workspace, cwd) &&
    lstatSync(cwd).isDirectory());
  mkdirSync(config.state, { recursive: true });
  writeFileSync(join(config.state, 'workspaces.json'), JSON.stringify({ version: 1, workspaces: registered.map(path =>
    ({ path, name: basename(path), addedAt: '2026-12-01T00:00:00.000Z' })) }), { mode: 0o600 });
  const store = new SessionStore(config.state);
  const ids = new Map([...sessions].map(([label, cwd]) => [label, store.create('pi', cwd).id]));
  const station = createStation(config, { pi: adapter, claude: adapter });
  if (frontend) {
    const handler = station.server.listeners('request')[0] as Frontend;
    station.server.off('request', handler);
    station.server.on('request', (req, res) => {
      if (req.url?.startsWith('/api/')) handler.call(station.server, req, res);
      else frontend(req, res);
    });
  }
  // The page event streams' connections, for a test that drops them as a network blip would.
  const streams = new Set<ServerResponse>();
  station.server.on('request', (req: IncomingMessage, res: ServerResponse) => {
    if (req.method !== 'GET' || req.url !== '/api/stream') return;
    streams.add(res);
    res.once('close', () => streams.delete(res));
  });
  await new Promise<void>(resolve => station.server.listen(0, '127.0.0.1', resolve));
  const address = station.server.address();
  if (!address || typeof address === 'string') throw new Error('Expected a loopback HTTP fixture.');
  config.origin.port = String(address.port);
  /** Cuts every open event stream's connection; returns how many. */
  const dropStreams = () => {
    const count = streams.size;
    for (const res of streams) res.socket?.destroy();
    return count;
  };
  return { origin: config.origin.origin, ids, close: station.close, dropStreams };
}
