// socket.test.ts — the analysis face over the station's real socket:
// E0's listenStation, raw HTTP/1.1 requests over node:net (C0 F6's wire), the Authorization header carrying a
// task or step token from the station's TokenRegistry.

import assert from 'node:assert/strict';
import { connect } from 'node:net';
import { join } from 'node:path';
import { test } from 'node:test';
import { TokenRegistry } from '@polyforge/identity';
import { DEFAULT_PROFILE } from '@polyforge/contract/host';
import { fixtureSocket } from '../../../../test/ts/station.mts';
import { T, World } from './fixtures.ts';

/** One raw HTTP/1.1 exchange over the unix socket: write, no end; Connection: close (chunked answers decoded). */
function rawExchange(sock: string, method: string, path: string, body: string, bearer: string | null): Promise<{ status: number; body: string }> {
  const payload = Buffer.from(body);
  const head =
    `${method} ${path} HTTP/1.1\r\nHost: daemon\r\n` +
    (bearer === null ? '' : `Authorization: Bearer ${bearer}\r\n`) +
    `Content-Type: application/json\r\nContent-Length: ${payload.length}\r\nConnection: close\r\n\r\n`;
  return new Promise((resolve, reject) => {
    const c = connect(sock);
    const chunks: Buffer[] = [];
    c.on('connect', () => c.write(Buffer.concat([Buffer.from(head), payload])));
    c.on('data', (d) => chunks.push(d));
    c.on('error', reject);
    c.on('close', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const at = raw.indexOf('\r\n\r\n');
      if (at < 0) return reject(new Error('no answer head: ' + JSON.stringify(raw)));
      const h = raw.slice(0, at);
      let b = raw.slice(at + 4);
      if (/\r\ntransfer-encoding: chunked/i.test(h)) {
        let out = '';
        for (;;) {
          const nl = b.indexOf('\r\n');
          const n = parseInt(b.slice(0, nl), 16);
          if (!n) break;
          out += b.slice(nl + 2, nl + 2 + n);
          b = b.slice(nl + 2 + n + 2);
        }
        b = out;
      }
      resolve({ status: Number(h.split(' ')[1]), body: b });
    });
  });
}

test('enqueue from the user face answers failed without an analysis; task and dead tokens are refused', T, async (t) => {
  const w = await new World().start();
  t.after(() => w.dispose());
  const tokens = new TokenRegistry();
  const server = await fixtureSocket(t, { socket: join(w.root, 'daemon.sock'), router: w.router, tokens });
  w.hub.ticket('wi_sock', '## 背景\n\nthe body before the write\n\n## Acceptance\n\n- AC1 x — carried by build\n', { status: 'draft' });
  let a = await rawExchange(server.socket, 'POST', '/analysis/enqueue', JSON.stringify({ work_item_id: 'wi_sock', project: 'proj' }), null);
  assert.equal(a.status, 200, a.body);
  const res = JSON.parse(a.body) as { state: string; detail: string };
  assert.equal(res.state, 'failed');
  assert.match(res.detail, /先在会话里写好分析/);
  const secret = tokens.mint({ cell: DEFAULT_PROFILE, wi: 'wi_sock', step: 'task_0123456789abcdef', round: 0, spawnN: 1, kind: 'task' });
  a = await rawExchange(server.socket, 'POST', '/analysis/enqueue', JSON.stringify({ work_item_id: 'wi_sock', project: 'proj' }), secret);
  assert.equal(a.status, 403, a.body);
  assert.match(a.body, /belongs to the task process tree of task_0123456789abcdef/);
  tokens.revokeDispatch('wi_sock', 'task_0123456789abcdef', 1);
  a = await rawExchange(server.socket, 'POST', '/analysis/enqueue', JSON.stringify({ work_item_id: 'wi_sock', project: 'proj' }), secret);
  assert.equal(a.status, 403, a.body);
  assert.match(a.body, /names no live dispatch/);
  assert.equal(w.hub.tickets.get('wi_sock')!.status, 'draft');
});
