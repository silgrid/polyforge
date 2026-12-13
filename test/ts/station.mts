import type { TestContext } from 'node:test';
import { listenStation, type StationOptions } from '../../apps/station/src/faces/socket.ts';

/** One real listener per fixture, including when a test fails mid-exchange. */
export async function fixtureSocket(t: TestContext, options: StationOptions) {
  const server = await listenStation(options);
  t.after(() => server.close());
  return server;
}
