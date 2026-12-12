// A station face in its own process (server.test.ts kills it -9 to leave a stale socket): listens on argv[2],
// prints "ready", waits.
import { TokenRegistry } from '../../../../../packages/identity/src/index.ts';
import { Router } from '../../../src/routes/index.ts';
import { listenStation } from '../../../src/server/index.ts';

const router = new Router({ hubs: { resolve: (profile: string) => ({ profile }) } });
await listenStation({ socket: process.argv[2]!, router, tokens: new TokenRegistry() });
process.stdout.write('ready\n');
setInterval(() => {}, 1 << 30);
