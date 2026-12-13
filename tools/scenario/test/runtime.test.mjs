import assert from 'node:assert/strict';
import { stationRuntime } from '../lib/runtime.mjs';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { runScenarios } from '../run.mjs';
import { pendingwrites } from '@polyforge/hub';

test('the runner supplies fresh hub and station resources and preserves failures across rounds', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'isolated-rounds-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const homes = new Set();
  const stopped = [];
  const runtime = stationRuntime(async ({ hub, root, lane, tickets, repo, env, path, fakepi, client }) => {
    assert.equal(new URL(hub.url).hostname, '127.0.0.1');
    assert.ok(existsSync(repo));
    assert.ok(existsSync(root) && existsSync(fakepi));
    assert.equal(lane, 't-linear');
    assert.equal(tickets.W1.dir, join(root, 'W1'));
    const wi = 'W1';
    assert.ok(tickets[wi].id);
    const comment = { wi, step: 'a', round: 1, ledgerSeq: 3, decision: { action: 'done', why: 'probe' } };
    for (let i = 0; i < 2; i++) await pendingwrites.decisionWrites(root, client).enqueue(comment);
    const item = JSON.parse(await client.getWorkItemRaw(wi));
    assert.equal(item.comments.length, 1);
    assert.match(item.comments[0].body, /^\[ledgerSeq=3\]/);
    homes.add(env.HOME);
    return {
      async run() {
        if (homes.size === 1) throw Error(`probe ${path}`);
        return 0;
      },
      async stop() { stopped.push(env.HOME); },
    };
  });
  t.after(runtime.close);
  const exit = await runScenarios(['--scenario', 'linear', '--times', '2'], runtime, dir);
  assert.equal(exit, 1);
  assert.equal(homes.size, 2);
  assert.deepEqual(stopped, [...homes]);
  for (const home of homes) assert.equal(existsSync(home), false);
  for (const attempt of [1, 2]) {
    const path = join(dir, `linear-${attempt}`);
    const result = JSON.parse(readFileSync(join(path, 'result.json'), 'utf8'));
    assert.ok(result.error.includes(attempt === 1 ? `probe ${path}` : 'No butler response'));
    assert.equal(result.exit, 1);
  }
});
