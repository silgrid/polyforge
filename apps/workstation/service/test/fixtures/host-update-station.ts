// A station in a process of its own for host-update.test.ts, so the test can kill it as the Bundle supervisor stops a
// station during an update. Configured like src.ts from the environment; it runs the fake bootstrap named by
// HOST_UPDATE_BOOTSTRAP and prints `{port, sentinel}` once it listens: `sentinel` is a plain child in the station's
// process group, which a kill of that group must end (the test checks that its kill reached the group).
import { spawn } from 'node:child_process';
import type { Adapter } from '../../adapters/types.ts';
import { readConfig } from '../../config.ts';
import { createStation } from '../../station.ts';

const adapter: Adapter = {
  available: async () => true,
  async start() { throw new Error('The host update fixture never starts an agent.'); },
};
const config = { ...readConfig(), bootstrap: process.env.HOST_UPDATE_BOOTSTRAP };
const station = createStation(config, { pi: adapter, claude: adapter });
const sentinel = spawn('sleep', ['120'], { stdio: 'ignore' });
station.server.listen(0, '127.0.0.1', () => {
  const address = station.server.address();
  if (!address || typeof address === 'string') throw new Error('Expected a loopback HTTP fixture.');
  // The page's origin is the port the station got: Host and Origin are checked against it.
  config.origin.port = String(address.port);
  process.stdout.write(`${JSON.stringify({ port: address.port, sentinel: sentinel.pid })}\n`);
});
