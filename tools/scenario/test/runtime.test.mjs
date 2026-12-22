import assert from 'node:assert/strict';
import { stationRuntime } from '../lib/runtime.mjs';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { runScenarios } from '../run.mjs';
import { pendingwrites } from '@polyforge/hub';
import { Guard, runTools } from '@polyforge/execution';
import { createBus } from '@polyforge/events';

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
    if (path.endsWith('linear-1')) {
      const guard = new Guard({ root, hub: 'local', bus: createBus() });
      await guard.open(wi, { project: 'scenario', header: { lane, steps: [] } }, {});
      const artifacts = join(tickets[wi].dir, 'artifacts');
      mkdirSync(artifacts, { recursive: true });
      writeFileSync(join(artifacts, 'wrap.md'), 'Verified landing\n');
      const tools = runTools({ root, guard, hub: 'local', attrs: client.attrs });
      const report = await tools.call({ kind: 'butler' }, '/run/wrap', { wi });
      assert.deepEqual(report, { summary: 'Verified landing', followups: [], encode_checks: [], conclusion: 'Verified landing' });
      assert.deepEqual(JSON.parse(await client.getWorkItemRaw(wi)).attrs.wrap_report, report);
    }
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
