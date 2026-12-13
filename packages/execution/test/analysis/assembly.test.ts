// assembly.test.ts — the analysis face over E8's task manager as the station assembles it (newTaskManager: the
// face's hooks, the Host Slots, the real task-reports Store; polyforge#286 dev.29 E7). Go:
// internal/polyforge/daemon/w72_task_supervision_wiring_test.go (TestW72TaskSupervisionLimitsAndShowAttempts),
// tasks_test.go (TestTaskListShowContextLifecycle), and the lane's red-green slice: one enqueue spawns exactly one
// analysis task, whose finished record lands in task-reports.

import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { configFile } from '@polyforge/settings';
import { workspaces } from '@polyforge/workspace';
import { ReportsDirName, StuckError } from '@polyforge/session/service';
import { T, World, waitFor } from './fixtures.ts';

test('red-green: one enqueue spawns exactly one analysis task, and its completion lands in task-reports', T, async () => {
  const w = await new World({ manager: 'production' }).start();
  try {
    w.hub.ticket('wi_rg', '## 背景\n\nthe ticket body\n\n## Acceptance\n\n- AC1 x — carried by build\n');
    const res = await w.enqueue('wi_rg');
    assert.equal(res.state, 'scheduled');
    await waitFor('the runner saw it', () => w.runner.calls.length > 0);
    w.runner.release();
    await waitFor('completed', async () => (await w.tasks.show(res.task_id!)).state === 'completed');
    const all = await w.tasks.list();
    assert.equal(all.length, 1, 'one enqueue, one task');
    assert.equal(w.runner.calls.length, 1, 'one runner call');
    const dir = join(w.dataDir, ReportsDirName);
    assert.deepEqual(readdirSync(dir).filter((n) => n.endsWith('.json')), [res.task_id + '.json']);
    const rec = JSON.parse(readFileSync(join(dir, res.task_id + '.json'), 'utf8')) as { id: string; state: string; spec: { analysis_of: string; project: string }; report: string };
    assert.equal(rec.id, res.task_id);
    assert.equal(rec.state, 'completed');
    assert.equal(rec.spec.analysis_of, 'wi_rg');
    assert.equal(rec.spec.project, 'proj');
    assert.equal(rec.report, 'draft of ' + res.task_id);
    assert.deepEqual(w.queueIDs(), []);
    assert.equal(w.face.tasksHeld(), 0, 'the admission returned');
  } finally {
    await w.dispose();
  }
});

test('each task inherits its supervision windows and reports a stuck attempt', T, async () => {
  const w = await new World({ manager: 'production', limits: { silenceMs: 7 * 60_000, toolMs: 11 * 60_000 } }).start();
  try {
    const file = configFile(join(w.root, 'config.toml'));
    const section = { workspace: w.ws };
    const candidates = ['pi:w72/first', 'pi:w72/second'];
    await file.update({ hub: 'local' }, { server: 'https://fixture.invalid' }, file.read({ hub: 'local' }));
    await file.update(section, { name: 'fixture', project: {
      proj: { hub: 'local', models: ['claude:project'], task: { models: candidates } },
      other: { hub: 'local', task: { models: ['claude:unrelated'] } },
    } }, file.read(section));
    w.candidates = workspaces(file).taskModels(w.ws, 'proj')!;
    let proceed!: () => void;
    const gate = new Promise<void>((r) => (proceed = r));
    w.runner.custom = async (signal, _spec, n) => {
      if (n > 1) return { result: { report: 'continued draft', tokens: 1, tokenCapped: false }, err: null };
      await Promise.race([gate, new Promise((r) => signal.addEventListener('abort', r, { once: true }))]);
      return { result: { report: '', tokens: 1, tokenCapped: false }, err: new StuckError('model_hung', 'no model output for 7m0s') };
    };
    w.hub.ticket('wi_w72_limits', '## 背景\n\nthe idea\n\n## Acceptance\n\n- AC1 x — carried by build\n');
    const res = await w.enqueue('wi_w72_limits');
    assert.equal(res.state, 'scheduled');
    await waitFor('the first candidate', () => w.runner.specs.length > 0);
    assert.deepEqual((await w.tasks.show(res.task_id!)).spec.candidates, candidates);
    proceed();
    await waitFor('completed on the second candidate', async () => (await w.tasks.show(res.task_id!)).state === 'completed');
    for (const s of w.runner.specs) {
      assert.equal(s.limits.silenceMs, 7 * 60_000);
      assert.equal(s.limits.toolMs, 11 * 60_000);
    }
    const shown = await w.req('GET', '/task/show/' + res.task_id);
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
