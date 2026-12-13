import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { connect } from 'node:net';
import { serve } from './butler.mjs';

const [, , home, ...args] = process.argv;
const arg = name => args[args.indexOf(name) + 1];
if (args.includes('--version')) {
  const result = spawnSync('pi', ['--offline', '--version'], { cwd: home, stdio: 'inherit',
    env: { HOME: home, PATH: process.env.PATH.split(':').filter(p => p !== join(home, 'bin')).join(':') } });
  process.exit(result.status ?? 1);
}
if (process.env.PF_ACTOR !== 'butler' || !args.includes('--session-id') || !args.includes('--session-dir')) {
  throw Error('Isolated Pi requires a butler session');
}
const id = arg('--session-id');
const cli = join(home, `cli-${id}.sock`);
const server = await serve(cli, { env: process.env, pf: join(home, 'bin/pf'), root: join(home, 'data/cells/default/capsules') });
const socket = connect(process.env.SC_RELAY);
socket.on('close', () => { server.close(); process.stdin.unref(); });
socket.write(JSON.stringify({ home, id, state: arg('--session-dir'), cli }) + '\n');
process.stdin.pipe(socket).pipe(process.stdout);
