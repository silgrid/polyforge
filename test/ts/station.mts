import type { TestContext } from 'node:test';
import { listenStation, type StationOptions } from '../../apps/station/src/faces/socket.ts';

export async function fixtureSocket(t: TestContext, options: StationOptions) {
  const server = await listenStation(options);
  t.after(() => server.close());
  return server;
}
