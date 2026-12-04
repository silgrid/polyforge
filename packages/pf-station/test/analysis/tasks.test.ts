// tasks.test.ts — the task routes (polyforge#286 dev.29 E7; Go: internal/polyforge/daemon/tasks_test.go): list / show
// / cancel, the bounded list rows, the task token's read face (memories scoped to its project) and its refusals. POST
// /task/spawn is cut (D10): tasks are spawned on the manager directly.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PfError } from '@polyforge/pf-core/errors';
import { ReporterMachine, type Task } from '@polyforge/pf-engine/task';
import { T, World, waitFor } from './fixtures.ts';

test('TaskSpawnListShowCancel: the list row carries the bounded summary only; cancel ends it interrupted; unknown is 404', T, async () => {
  const w = await new World().start();
  try {
    const tk = await w.tasks.spawn({ project: 'proj', prompt: 'look around' });
    const list = await w.req('GET', '/task/list');
    assert.equal(list.code, 200, list.body);
    assert.ok(list.body.includes(tk.id) && list.body.includes('"prompt_summary":"look around"'), list.body);
    assert.ok(!list.body.includes('"prompt":') && !list.body.includes('"report":'), list.body);
    assert.match(list.body, /^\{"now":"[^"]+","tasks":\[/, 'Go map keys, sorted');
    const show = await w.req('GET', '/task/show/' + tk.id);
    assert.equal(show.code, 200, show.body);
    assert.equal(show.json.id, tk.id);
    const cancel = await w.req('POST', '/task/cancel/' + tk.id);
    assert.equal(cancel.code, 200, cancel.body);
    assert.equal(cancel.body, `{"cancelling":true,"id":"${tk.id}"}\n`);
    await waitFor('interrupted', async () => (await w.req('GET', '/task/show/' + tk.id)).body.includes('"interrupted"'));
    const unknown = await w.req('GET', '/task/show/task_ffffffffffffffff');
    assert.equal(unknown.code, 404, unknown.body);
    assert.ok(unknown.body.includes('DAEMON-404'), unknown.body);
    const again = await w.req('POST', '/task/cancel/' + tk.id);
    assert.equal(again.code, 409, again.body);
  } finally {
    await w.dispose();
  }
});

test('TaskListRowCarriesReporterAndReportTail: stored reporter (machine when empty), the last report line of a finished task', T, async () => {
  const w = await new World().start();
  try {
    const long = 'a'.repeat(150) + '字'.repeat(100);
    const cps = [...long];
    const now = '2026-11-20T00:00:00Z';
    const seed = (id: string, state: Task['state'], report: string, error: string, reporter: string): Task => ({
      id,
      state,
      created_at: now,
      report,
      error,
      wall_consumed_ns: 0,
      tokens_consumed: 0,
      spec: { project: 'proj', prompt: 'label ' + id + '\nsecret prompt body', max_duration_ns: 60e9, max_tokens: 5, reporter, caller_id: reporter === '' ? '' : 'usr_x' },
    });
    for (const t of [
      seed('task_00000000000000b1', 'completed', 'first secret line\n  short last  \n\n', '', ''),
      seed('task_00000000000000b2', 'running', 'running body', '', 'Dana'),
      seed('task_00000000000000b3', 'failed', '', 'boom', ''),
      seed('task_00000000000000b4', 'capped', 'head\n' + long, '', ''),
      seed('task_00000000000000b5', 'completed', 'intro\n```json\n', '', ''),
    ]) {
      await w.tasks.seed(t);
    }
    const r = await w.req('GET', '/task/list');
    assert.equal(r.code, 200, r.body);
    const rows = new Map<string, Record<string, unknown>>((r.json.tasks as Array<Record<string, unknown>>).map((row) => [row.id as string, row]));
    for (const [id, reporter, tail] of [
      ['task_00000000000000b1', ReporterMachine, 'short last'],
      ['task_00000000000000b2', 'Dana', ''],
      ['task_00000000000000b3', ReporterMachine, ''],
      ['task_00000000000000b4', ReporterMachine, '…' + cps.slice(cps.length - 199).join('')],
      ['task_00000000000000b5', ReporterMachine, '```json'],
    ] as const) {
      const row = rows.get(id);
      assert.ok(row, id);
      assert.equal(row.reporter, reporter, id);
      assert.equal(row.report_tail, tail, id);
      assert.equal(row.prompt_summary, 'label ' + id, id);
    }
    for (const leak of ['first secret line', 'running body', 'secret prompt body', '"report":', '"prompt":', 'caller_id', 'usr_x']) {
      assert.ok(!r.body.includes(leak), leak);
    }
    const show = await w.req('GET', '/task/show/task_00000000000000b2');
    assert.ok(!show.body.includes('caller_id') && !show.body.includes('"reporter"'), show.body);
  } finally {
    await w.dispose();
  }
});

test('TaskPeerIsRefusedEverythingButItsReadFace: a task token reads; every write but analysis-write is refused', T, async () => {
  const w = await new World().start();
  try {
    const tk = await w.tasks.spawn({ project: 'proj', prompt: 'peer' });
    const as = w.taskIdentity(tk.id);
    for (const [method, path] of [
      ['POST', '/task/cancel/task_0123456789abcdef'],
      ['POST', '/analysis/enqueue'],
      ['POST', '/analysis/redo'],
      ['POST', '/step/call'],
      ['POST', '/task/spawn'],
    ] as const) {
      const r = await w.req(method, path, '{}', as);
      assert.equal(r.code, 403, `${method} ${path}: ${r.body}`);
      assert.ok(r.body.includes(`belongs to the task process tree of ${tk.id}`), r.body);
    }
    for (const path of ['/task/list', '/task/show/' + tk.id]) {
      const r = await w.req('GET', path, '', as);
      assert.equal(r.code, 200, `${path}: ${r.body}`);
    }
    // a step token reads the list too (Go: any local UDS peer), and is refused the write
    assert.equal((await w.req('GET', '/task/list', '', w.stepIdentity('wi_x'))).code, 200);
    assert.equal((await w.req('POST', '/task/cancel/' + tk.id, '', w.stepIdentity('wi_x'))).code, 403);
  } finally {
    await w.dispose();
  }
});

test('the task memory face: a running task reads its own project only; the user face and a step token are refused', T, async () => {
  const w = await new World().start();
  try {
    const tk = await w.tasks.spawn({ project: 'proj', prompt: 'mem' });
    const as = w.taskIdentity(tk.id);
    const search = await w.req('GET', '/task/memories/search?q=needle&limit=5', '', as);
    assert.equal(search.code, 200, search.body);
    const fwd = w.hub.calls.filter((c) => c.path.startsWith('/api/v1/memories/search')).at(-1)!;
    assert.ok(fwd.path.includes('project=proj') && fwd.path.includes('q=needle'), fwd.path);
    const foreign = await w.req('GET', '/task/memories/search?q=x&project=other', '', as);
    assert.equal(foreign.code, 403, foreign.body);
    assert.ok(foreign.body.includes('a task of proj reads project \\"proj\\" only'), foreign.body);
    const mine = await w.req('GET', '/task/memories/mem_1', '', as);
    assert.equal(mine.code, 200, mine.body);
    assert.equal(mine.json.content, 'content of mem_1');
    const other = await w.req('GET', '/task/memories/mem_other1', '', as);
    assert.equal(other.code, 404, other.body);
    assert.ok(other.body.includes('MEM-404'), other.body);
    const user = await w.req('GET', '/task/memories/search?q=x');
    assert.equal(user.code, 403, user.body);
    assert.ok(user.body.includes('/task/memories/search: serves task agents only (the caller is no task process of this daemon)'), user.body);
    const step = await w.req('GET', '/task/memories/mem_1', '', w.stepIdentity('wi_x'));
    assert.equal(step.code, 403, step.body);
    await w.req('POST', '/task/cancel/' + tk.id);
    await waitFor('ended', async () => (await w.tasks.show(tk.id)).state !== 'running');
    const ended = await w.req('GET', '/task/memories/search?q=x', '', as);
    assert.equal(ended.code, 404, ended.body);
    assert.ok(ended.body.includes(`task ${tk.id} of the caller is not running on this daemon`), ended.body);
  } finally {
    await w.dispose();
  }
});

test('W103TaskSearchForwardsNoBrowseParameters: a browse-shaped search forwards no cursor and no sort', T, async () => {
  const w = await new World().start();
  try {
    const tk = await w.tasks.spawn({ project: 'proj', prompt: 'browse shape' });
    w.hub.memAnswer = '{"items":[{"id":"mem_1","type":"experience.debug","title":"t"}]}';
    const r = await w.req('GET', '/task/memories/search?q=needle&after=not-a-cursor&sort=created&limit=5', '', w.taskIdentity(tk.id));
    assert.equal(r.code, 200, r.body);
    const got = w.hub.calls.filter((c) => c.path.startsWith('/api/v1/memories/search')).at(-1)!.path;
    assert.ok(!got.includes('after=') && !got.includes('sort='), got);
    assert.ok(got.includes('q=needle'), got);
  } finally {
    await w.dispose();
  }
});

const drainText =
  'this Cell is draining for a pending connection rotation (server → key): new submits, automatic claims and task spawns are refused and nothing is queued — retry once the Cell switched; queries, answers, resume and cancel of existing work go on';

test('W350PendingRotationRefusesTaskSpawn (adapted: /task/spawn is cut — the manager admission and the enqueue route)', T, async () => {
  const w = await new World().start();
  try {
    w.drain = new PfError('DAEMON-409', drainText);
    await assert.rejects(w.tasks.spawn({ project: 'proj', prompt: 'x' }), (e: Error) => e.message.includes('pending connection rotation') && e.message.includes('nothing is queued'));
    assert.equal((await w.tasks.list()).length, 0);
    assert.equal(w.face.tasksHeld(), 0, 'a refused admission holds nothing');
    // the analysis request is the one the station retries on its own: queued, not refused
    w.hub.ticket('wi_w350', '## 背景\n\nx\n');
    assert.equal((await w.enqueue('wi_w350')).state, 'queued');
    w.drain = null;
    await waitFor('dispatched once the Cell switched', async () => {
      await w.face.dispatch();
      return (await w.tasksOf('wi_w350')).length === 1;
    });
  } finally {
    await w.dispose();
  }
});

test('W350RunningTaskBlocksTheSwitch (adapted: the held count the drain switch reads; the switch is E5\'s)', T, async () => {
  const w = await new World().start();
  try {
    const tk = await w.tasks.spawn({ project: 'proj', prompt: 'x' });
    assert.equal(w.face.tasksHeld(), 1, 'a running one-off task keeps the Cell from safe-idle');
    await w.req('POST', '/task/cancel/' + tk.id);
    await waitFor('the held count returns', () => w.face.tasksHeld() === 0);
  } finally {
    await w.dispose();
  }
});
