// socket.test.ts — the analysis face over the station's real socket (polyforge#286 dev.29 E7; G2 前置 and G6 on the
// wire): E0's listenStation, raw HTTP/1.1 requests over node:net (C0 F6's wire), the Authorization header carrying a
// task or step token from the station's TokenRegistry (claims.step = the task id for a task token).

import assert from 'node:assert/strict';
import { connect } from 'node:net';
import { join } from 'node:path';
import { test } from 'node:test';
import { TokenRegistry } from '../../../identity/src/index.ts';
import { DEFAULT_PROFILE } from '../../../../apps/station/src/routes/index.ts';
import { listenStation } from '../../../../apps/station/src/server/index.ts';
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

test('G2 前置: enqueue from the user face, the draft from the task token, refusals for a step token and a dead token — over the socket', T, async (t) => {
  const w = await new World().start();
  t.after(() => w.dispose());
  const tokens = new TokenRegistry();
  const server = await listenStation({ socket: join(w.root, 'daemon.sock'), router: w.router, tokens });
  t.after(() => server.close());
  w.hub.ticket('wi_sock', '## 背景\n\nthe body before the write\n\n## Acceptance\n\n- AC1 x — carried by build\n');
  let a = await rawExchange(server.socket, 'POST', '/analysis/enqueue', JSON.stringify({ work_item_id: 'wi_sock', project: 'proj' }), null);
  assert.equal(a.status, 200, a.body);
  const res = JSON.parse(a.body) as { state: string; task_id: string };
  assert.equal(res.state, 'scheduled');
  const secret = tokens.mint({ cell: DEFAULT_PROFILE, wi: 'wi_sock', step: res.task_id, round: 0, spawnN: 1, kind: 'task' });
  a = await rawExchange(server.socket, 'POST', '/task/analysis-write', JSON.stringify({ content: '### 1. 改动范围\n\n- over the socket\n' }), secret);
  assert.equal(a.status, 200, a.body);
  assert.equal(a.body, '{"state":"written"}\n');
  assert.ok(w.hub.content('wi_sock').includes('- over the socket'));
  const before = w.hub.content('wi_sock');
  const step = tokens.mint({ cell: DEFAULT_PROFILE, wi: 'wi_sock', step: 'build', round: 1, spawnN: 1, kind: 'step' });
  a = await rawExchange(server.socket, 'POST', '/task/analysis-write', JSON.stringify({ content: '### 1. step\n' }), step);
  assert.equal(a.status, 403, a.body);
  assert.match(a.body, /belongs to the step process tree of work item wi_sock/);
  a = await rawExchange(server.socket, 'POST', '/analysis/enqueue', JSON.stringify({ work_item_id: 'wi_sock', project: 'proj' }), secret);
  assert.equal(a.status, 403, a.body);
  assert.match(a.body, new RegExp(`belongs to the task process tree of ${res.task_id}`));
  // the dispatch ended: its token reaches nothing
  tokens.revokeDispatch('wi_sock', res.task_id, 1);
  a = await rawExchange(server.socket, 'POST', '/task/analysis-write', JSON.stringify({ content: '### 1. late\n' }), secret);
  assert.equal(a.status, 403, a.body);
  assert.match(a.body, /names no live dispatch/);
  assert.equal(w.hub.content('wi_sock'), before);
});
