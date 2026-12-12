// gate G6 over the station's real socket (polyforge#286 dev.29 E2): E0's listenStation with the job rows
// registered — a step token's POST /jobs/{wi}/answer is refused with #122's wording, a step token's wrap with the
// step wording, a revoked token is DAEMON-403 (never the user face), and the same answer without a token is the
// owner's and reaches the driver. Raw HTTP/1.1 over node:net, as the CLI's carrier (C0 F6) speaks it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { connect } from 'node:net';
import { join } from 'node:path';
import type { protocol } from '../../../contract/index.ts';
import { listenStation } from '../../../../apps/station/src/server/index.ts';
import { T, bench, benchCell, jobInfo, tempDir } from './fakes.ts';

/** One request over the socket; the answer's status and body (the station closes the connection). */
function exchange(sock: string, method: string, path: string, body: string, headers: Record<string, string> = {}): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const c = connect(sock);
    const chunks: Buffer[] = [];
    c.on('data', (d) => chunks.push(d));
    c.on('error', reject);
    c.on('close', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const at = raw.indexOf('\r\n\r\n');
      resolve({ status: Number(raw.slice(0, at).split(' ')[1]), body: raw.slice(at + 4) });
    });
    c.on('connect', () => {
      const head = [`${method} ${path} HTTP/1.1`, 'Host: pf', 'Connection: close', `Content-Length: ${Buffer.byteLength(body)}`, 'Content-Type: application/json'];
      for (const [k, v] of Object.entries(headers)) head.push(`${k}: ${v}`);
      c.write(head.join('\r\n') + '\r\n\r\n' + body);
    });
  });
}

test('G6 on the socket: a step token\'s answer gets #122\'s refusal; without a token the owner\'s answer is relayed', T, async (t) => {
  const dir = await tempDir(t);
  const cell = benchCell();
  const heard: string[] = [];
  cell.rt.jobs.set('wi_122', jobInfo({ workItem: 'wi_122' }));
  cell.rt.answerHandles.set('wi_122', {
    async ownerMessage(_s: AbortSignal, text: string): Promise<protocol.OwnerMessageAck> {
      heard.push(text);
      return { status: 'accepted', at: '2026-12-04T00:00:00Z', kind: 'message', step: 'fix', spawn_n: 1, delivered: true };
    },
  });
  const b = bench(cell);
  const server = await listenStation({ socket: join(dir, 'station.sock'), router: b.router, tokens: b.tokens });
  t.after(() => server.close());
  const token = b.mint({ kind: 'step', wi: 'wi_122', step: 'fix', spawnN: 2 });
  const body = JSON.stringify({ answer_text: 'self-answer', answered_by: 'agent' });

  const refused = await exchange(server.socket, 'POST', '/jobs/wi_122/answer', body, { Authorization: `Bearer ${token}` });
  assert.equal(refused.status, 403);
  assert.deepEqual(JSON.parse(refused.body), {
    code: 'DAEMON-403',
    detail:
      'answer refused: the caller (step fix, spawn 2) belongs to the step process tree of work item wi_122 — a step agent must never answer a question; only a human session may (polyforge#122)',
  });
  const wrap = await exchange(server.socket, 'POST', '/jobs/wi_122/wrap', '{}', { Authorization: `Bearer ${token}` });
  assert.equal(wrap.status, 403);
  assert.match(JSON.parse(wrap.body).detail, /^POST \/jobs\/wi_122\/wrap refused: the caller \(step fix, spawn 2\) .* a step agent must never drive the daemon; only a human session may$/);
  b.tokens.revokeDispatch('wi_122', 'fix', 2);
  const revoked = await exchange(server.socket, 'POST', '/jobs/wi_122/answer', body, { Authorization: `Bearer ${token}` });
  assert.equal(revoked.status, 403);
  assert.match(JSON.parse(revoked.body).detail, /names no live dispatch/);
  assert.deepEqual(heard, [], 'no step-token request reached the driver');
  assert.equal(cell.rt.called('stop').length, 0);

  const owner = await exchange(server.socket, 'POST', '/jobs/wi_122/answer', JSON.stringify({ answer_text: 'go on', answered_by: 'u_1' }), { 'X-PF-Profile': 'default' });
  assert.equal(owner.status, 200);
  assert.equal(JSON.parse(owner.body).status, 'accepted');
  assert.deepEqual(heard, ['go on']);
});
