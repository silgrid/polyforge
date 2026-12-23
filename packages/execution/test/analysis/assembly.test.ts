// assembly.test.ts — the analysis face over E8's task manager as the station assembles it (newTaskManager: the
// face's hooks, the Host Slots, the real task-reports Store).

import assert from 'node:assert/strict';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { StuckError } from '@polyforge/session/service';
import { T, World, waitFor } from './fixtures.ts';

test('each task inherits its supervision windows and reports a stuck attempt', T, async () => {
  const w = await new World({ manager: 'production', limits: { silenceMs: 7 * 60_000, toolMs: 11 * 60_000 } }).start();
  try {
    const candidates = ['pi:w72/first', 'pi:w72/second'];
    w.candidates = candidates;
    let proceed!: () => void;
    const gate = new Promise<void>((r) => (proceed = r));
    w.runner.custom = async (signal, _spec, n) => {
      if (n > 1) return { result: { report: 'continued draft', tokens: 1, tokenCapped: false }, err: null };
      await Promise.race([gate, new Promise((r) => signal.addEventListener('abort', r, { once: true }))]);
      return { result: { report: '', tokens: 1, tokenCapped: false }, err: new StuckError('model_hung', 'no model output for 7m0s') };
    };
    const res = await w.tasks.spawn({ project: 'proj', prompt: 'look around' });
    await waitFor('the first candidate', () => w.runner.specs.length > 0);
    assert.deepEqual((await w.tasks.show(res.id)).spec.candidates, candidates);
    proceed();
    await waitFor('completed on the second candidate', async () => (await w.tasks.show(res.id)).state === 'completed');
    for (const s of w.runner.specs) {
      assert.equal(s.limits.silenceMs, 7 * 60_000);
      assert.equal(s.limits.toolMs, 11 * 60_000);
    }
    const shown = await w.req('GET', '/task/show/' + res.id);
    assert.equal(shown.code, 200, shown.body);
    assert.deepEqual(shown.json.attempts, [{ candidate: 'pi:w72/first', cause: 'model_hung', evidence: 'no model output for 7m0s' }]);
  } finally {
    await w.dispose();
  }
});

test('TaskListShowContextLifecycle: both read faces carry a running task\'s context, neither once it ended', T, async () => {
  const w = await new World({ manager: 'production' }).start();
  try {
    w.runner.custom = async (signal, spec) => {
      spec.onContext?.({ tokens: 4300, model: 'openai/m1', as_of: '2026-11-22T10:00:00Z' });
      await new Promise((r) => signal.addEventListener('abort', r, { once: true }));
      return { result: { report: 'partial', tokens: 1, tokenCapped: false }, err: null };
    };
    const tk = await w.tasks.spawn({ project: 'proj', prompt: 'look around' });
    let ctx: Record<string, unknown> | undefined;
    await waitFor('the list row carries context', async () => {
      const row = ((await w.req('GET', '/task/list')).json.tasks as Array<Record<string, unknown>>).find((r) => r.id === tk.id);
      ctx = row?.context as Record<string, unknown> | undefined;
      return ctx !== undefined;
    });
    assert.deepEqual(ctx, { tokens: 4300, model: 'openai/m1', as_of: '2026-11-22T10:00:00Z' });
    assert.deepEqual((await w.req('GET', '/task/show/' + tk.id)).json.context, ctx);
    assert.equal((await w.req('POST', '/task/cancel/' + tk.id)).code, 200);
    await waitFor('ended', async () => (await w.tasks.show(tk.id)).state !== 'running');
    const row = ((await w.req('GET', '/task/list')).json.tasks as Array<Record<string, unknown>>).find((r) => r.id === tk.id)!;
    assert.equal('context' in row, false);
    assert.equal('context' in (await w.req('GET', '/task/show/' + tk.id)).json, false);
  } finally {
    await w.dispose();
  }
});

test('startup removes the files nothing reads any more; a stopping station admits no task', T, async () => {
  const w = new World({ manager: 'production' });
  try {
    const retired = ['analysis-queue.json', 'analysis-leases.json'].map(name => join(w.dataDir, name));
    for (const file of retired) writeFileSync(file, '{}');
    await w.start();
    assert.deepEqual(retired.map(file => existsSync(file)), [false, false]);
    w.shuttingDown = true;
    await assert.rejects(w.tasks.spawn({ project: 'proj', prompt: 'too late' }), /DAEMON-410/);
  } finally {
    await w.dispose();
  }
});
