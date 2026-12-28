import { TokenRegistry } from '@polyforge/identity';
import { Router } from '@polyforge/identity';
import { listenStation } from '../../../src/faces/socket.ts';

const router = new Router({ hubs: { resolve: (profile: string) => ({ profile }) } });
await listenStation({ socket: process.argv[2]!, router, tokens: new TokenRegistry() });
process.stdout.write('ready\n');
setInterval(() => {}, 1 << 30);
