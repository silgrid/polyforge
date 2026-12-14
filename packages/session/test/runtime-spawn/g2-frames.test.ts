import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ClaudeTranslator, PiTranslator } from '../../src/parse/index.ts';
import { Tracker } from '../../src/supervise/index.ts';
import { claudeHome, cleanup, fakepiWrapper, tempDir, alive, waitGone } from './helpers.ts';
import { gateCapsule, launchStep, principal } from './gates.ts';

const T = { timeout: 120_000 };

for (const h of ['pi', 'claude'] as const) {
  for (const binary of ['script', 'fakepi'] as const) test(`resident ${h} step (${binary}): spawn → frames → translator/Tracker → message → terminate → exit`, T, async (t) => {
    await claudeHome(t);
    const wi = `wi_g2_${h}_${process.pid}`;
    const c = await gateCapsule(t, wi, { actions: [{ do: 'envelope', id: 'build', end_turn: true }] });
    const executable = binary === 'fakepi' ? await fakepiWrapper(await tempDir(t), c.plans, h) : undefined;
    const data = await tempDir(t, 'D1c-g2-data-');
    const tracker = new Tracker(1);
    const translator = h === 'pi' ? new PiTranslator(tracker) : new ClaudeTranslator(tracker);
    const types: string[] = [];
    const step = await launchStep(c.dir, wi, data, 'm-g2', h, [], undefined, line => {
      types.push(JSON.parse(line).type);
      translator.feed(line);
    }, executable);
    cleanup(t, step.stop);
    const turnEnd = h === 'pi' ? 'agent_settled' : 'result';
    const settled = types.filter(type => type === turnEnd).length;
    assert.ok(settled > 0);
    const snap = tracker.snapshot(new Date());
    assert.ok(snap.workSignals > 0 || snap.turnEnded, `the translator fed the Tracker: ${JSON.stringify({ work: snap.workSignals, ended: snap.turnEnded })}`);
    const { svc, id, pid } = step;
    assert.equal(await alive(pid), true);
    await svc.turn(principal, { id, sendId: 'k1', text: 'owner says: go on' });
    assert.equal(types.filter(type => type === turnEnd).length, settled + 1);
    assert.ok(svc.history(principal, { id }).rows.some(row => row.kind === 'message' && row.message.text === 'owner says: go on'));
    step.stop();
    assert.equal(await step.exit, undefined);
    await waitGone(pid);
    assert.equal(svc.hosts.has(id), false);
    assert.equal(step.tokens.size(), 0);
    // the fake journaled its own derivation under the pid the marker scan found
    const own = (await readFile(join(c.dir, 'logs', h === 'pi' ? 'fakepi.jsonl' : 'fakeclaude.jsonl'), 'utf8')).trim().split('\n')
      .map((l) => JSON.parse(l) as { type?: string; pid?: number; event?: string });
    assert.ok(own.some((e) => e.pid === pid), `the ${h} fake recorded its pid ${pid}`);
  });
}
