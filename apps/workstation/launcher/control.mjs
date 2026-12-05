// The control socket <c>/control.sock: one JSON line in, one JSON line out ({value} or {error, ...extra}), as in
// dev.25 (the station's supervisor.ts askSupervisor speaks it). Server side for supervise.mjs, client side for cli.mjs.
import { createConnection, createServer } from 'node:net';
import { Failure } from './common.mjs';

// One request line at most: an `aihub purge` names up to 20 quarantine entries of up to 200 characters (dev.31).
const maxRequestBytes = 8192;

/**
 * The server: each connection's single request goes to `dispatch(input)`; `connections` tracks open sockets;
 * `answered()` runs once an answer has been flushed (supervise.mjs leaves after answering a switch request).
 */
export function controlServer(dispatch, connections, answered = () => {}) {
  return createServer(socket => {
    connections.add(socket);
    socket.once('close', () => connections.delete(socket));
    socket.on('error', () => socket.destroy());
    socket.setTimeout(2000, () => socket.destroy());
    let input = '';
    socket.on('data', function receive(chunk) {
      input += chunk.toString('utf8');
      if (input.length > maxRequestBytes) return socket.destroy();
      if (!input.endsWith('\n')) return;
      socket.off('data', receive);
      socket.setTimeout(0);
      void Promise.resolve().then(() => dispatch(JSON.parse(input))).then(
        value => socket.end(`${JSON.stringify({ value })}\n`, answered),
        error => socket.end(`${JSON.stringify(error instanceof Failure ? { error: error.message, ...error.extra } : { error: 'operation-failed' })}\n`),
      );
    });
  });
}

/**
 * One request on the control socket. An upgrade, a revert, a restore and a delete answer when the supervisor's own
 * bounds end them (a snapshot and a migration may take 900 s each; a delete's start may migrate): their CLI waits as
 * long. Any other command gives up once the connection idles for idleMs. A connection never made asked nothing:
 * supervisor-unavailable.
 */
export async function ask(location, input, idleMs = 480_000) {
  const socket = createConnection(location.control);
  if (!['upgrade', 'revert'].includes(input.command) && !(input.command === 'aihub' && ['restore', 'delete'].includes(input.action))) {
    socket.setTimeout(idleMs, () => socket.destroy(new Error('no response')));
  }
  try {
    try { await new Promise((resolve, reject) => { socket.once('connect', resolve); socket.once('error', reject); }); }
    catch { throw new Failure('supervisor-unavailable'); }
    socket.write(`${JSON.stringify(input)}\n`);
    let raw = '';
    for await (const chunk of socket) {
      raw += chunk.toString('utf8');
      if (raw.length > 65_536) throw new Failure('supervisor-response-invalid');
    }
    const answer = JSON.parse(raw);
    if (answer.error) {
      const { error, ...extra } = answer;
      throw new Failure(error, Object.keys(extra).length ? extra : undefined);
    }
    if (!answer.value) throw new Failure('supervisor-response-invalid');
    return answer.value;
  } finally { socket.destroy(); }
}
