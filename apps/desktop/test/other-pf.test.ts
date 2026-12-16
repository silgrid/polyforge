import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { detectOtherPf, otherPfProbe, otherPfRunning, otherPfSocket } from '../src/main/other-pf.ts';

type Home = { dir: string; socket: string };

/** A home with the account pf's socket path in place (no daemon unless `live` makes one). */
function home(t: import('node:test').TestContext): Home {
  const dir = mkdtempSync(join(tmpdir(), 'other-pf-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const socket = otherPfSocket(dir);
  mkdirSync(join(socket, '..'), { recursive: true });
  return { dir, socket };
}

/** A daemon bound to `socket`; closing it leaves the socket file behind, refused by the kernel. */
function listening(socket: string): Promise<Server> {
  return new Promise((resolve, reject) => {
    const server = createServer(() => {});
    server.once('error', reject);
    server.listen(socket, () => resolve(server));
  });
}

/** A dead daemon's leftover: the socket file exists, no one listens on it. */
async function stale(t: import('node:test').TestContext): Promise<Home> {
  const left = home(t);
  (await listening(left.socket)).close();
  return left;
}

test('a home without the account pf socket, or with only a dead daemon\'s leftover, is not another pf running', async t => {
  const bare = home(t);
  assert.equal(await detectOtherPf(bare.dir), false);
  assert.equal(otherPfRunning(0), false);
  assert.equal(await detectOtherPf((await stale(t)).dir), false);
});

test('a pf daemon answering on the account socket is another pf running, remotely as locally', async t => {
  const live = home(t);
  const server = await listening(live.socket);
  try {
    assert.equal(await detectOtherPf(live.dir), true);
    assert.equal(otherPfRunning(1), true);
    // The same judgment over the remote shell probe: the live socket answers, the leftover only refuses.
    const run = (dir: string) => spawnSync('/bin/sh', ['-c', otherPfProbe], { encoding: 'utf8', env: { ...process.env, HOME: dir } });
    assert.equal(run(live.dir).status, 1);
    assert.equal(run((await stale(t)).dir).status, 0);
  } finally {
    server.close();
  }
});
