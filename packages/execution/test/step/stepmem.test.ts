// stepmem (polyforge#286 dev.29 E1; Go: internal/polyforge/daemon/stepmem_test.go, memface_test.go): the step's
// memory face — recall scoped to its job's project with nothing browse-shaped forwarded, memory show of its own
// project only, remember stored with the station-stamped step writer (the calling dispatch's model from the
// execution record, never the request's), idempotent by its key and refusing a second summary; and the claim-time
// recall snapshot scoped to the work item's project. Every call's identity is its step token's claims.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { unlinkSync } from 'node:fs';
import { join } from 'node:path';
import * as capsule from '../../src/capsule/index.ts';
import { DEFAULT_PROFILE } from '@polyforge/contract/host';
import { Router } from '@polyforge/identity';
import { recallSnapshot, registerStep } from '../../src/step/index.ts';
import { FakeHub, Fixture, T, answerOf, type HubCall } from './fixtures.ts';

/** Go w119WriteExecution: step "fix" with the status, dispatch ordinal and candidate. */
function writeFix(f: Fixture, status: string, dispatch: number, candidate: string): void {
  f.writeExec({ fix: { status, dispatch, candidate } }, { current_step: 'fix', updated_at: new Date().toISOString(), version: 1 });
}

/** Go stepDaemon: a live work item whose calls are dispatch 2 of step "fix", its record trusted (candidate pi:glm-5.3). */
function stepFixture(wi: string): Fixture {
  const f = new Fixture(wi, { bare: true });
  f.claims = { cell: DEFAULT_PROFILE, wi, step: 'fix', round: 1, spawnN: 2, kind: 'step' };
  writeFix(f, capsule.StepInProgress, 2, 'pi:glm-5.3');
  return f;
}

/** Go memHub: the memory write's AIHub — idempotent by key, or failing while fail is set. */
class MemHub {
  fail = false;
  posts: Record<string, unknown>[] = [];
  byKey = new Map<string, string>();
  body = new Map<string, string>();
  handler = (c: HubCall): string | { status: number; body: string } => {
    const m = /^\/api\/v1\/memories\/([^/?]+)\?format=content$/.exec(c.path);
    if (c.method === 'GET' && m) {
      const b = this.body.get(m[1]!);
      return b === undefined ? { status: 404, body: '{"code":"MEM-404"}' } : { status: 200, body: b };
    }
    if (c.method !== 'POST' || c.path !== '/api/v1/memories') throw new Error(`unexpected ${c.method} ${c.path}`);
    if (this.fail) throw new Error('dial tcp: connection refused');
    const b = JSON.parse(c.body) as Record<string, unknown>;
    this.posts.push(b);
    const key = String(b.idempotency_key);
    let id = this.byKey.get(key);
    if (id === undefined) {
      id = `mem_${this.byKey.size + 1}`;
      this.byKey.set(key, id);
      this.body.set(id, String(b.content));
    }
    return `{"id":"${id}","type":"${b.type}","visibility":"project"}`;
  };
}

const wrapBody = (extra: Record<string, unknown> = {}) => ({ type: 'experience.wrap', title: 'proj#1: did it', tags: ['policy-proposal'], content: '做了什么\n建议新增条目：x\n', ...extra });

test("TestStepMemorySearchScopedToTheJobsProject: recall searches the job's project; a named project or no query refused", T, async (t) => {
  const f = stepFixture('wi_sm1');
  t.after(() => f.cleanup());
  f.hub.handler = () => '{"items":[{"id":"mem_1","type":"experience.debug","title":"t"}]}';
  const a = await f.call('recall', { q: 'sqlite busy', match: 'any', type: 'experience.*', limit: 5 });
  assert.equal(a.code, 200, a.body);
  assert.match(a.body, /"mem_1"/);
  const u = new URL('http://h' + f.hub.calls.at(-1)!.path);
  assert.equal(u.pathname, '/api/v1/memories/search');
  for (const [k, v] of [['project', 'proj'], ['q', 'sqlite busy'], ['match', 'any'], ['type', 'experience.*'], ['limit', '5']]) assert.equal(u.searchParams.get(k!), v);
  const n = f.hub.calls.length;
  const named = await f.call('recall', { q: 'x', project: 'other' });
  assert.equal(named.code, 400, named.body);
  assert.match(named.body, /DAEMON-400/);
  assert.equal((await f.call('recall', {})).code, 400);
  assert.equal(f.hub.calls.length, n, 'refused searches were forwarded');
});

test("TestStepMemoryShowOwnProjectOnly: memory show answers its own project's memory, MEM-404 for another's", T, async (t) => {
  const f = stepFixture('wi_sm2');
  t.after(() => f.cleanup());
  f.hub.handler = (c) => {
    switch (c.path) {
      case '/api/v1/projects/proj':
        return '{"id":"prj_own","name":"proj"}';
      case '/api/v1/memories/mem_own':
        return '{"id":"mem_own","project_id":"prj_own","type":"experience.env","title":"ok"}';
      case '/api/v1/memories/mem_other':
        return '{"id":"mem_other","project_id":"prj_other","type":"experience.env"}';
      case '/api/v1/memories/mem_own?format=content':
        return { status: 200, body: 'body of mem_own' };
    }
    throw new Error(`unexpected ${c.method} ${c.path}`);
  };
  let a = await f.call('memory.show', { id: 'mem_own' });
  assert.equal(a.code, 200, a.body);
  const doc = JSON.parse(a.body);
  assert.equal(doc.meta.id, 'mem_own');
  assert.equal(doc.content, 'body of mem_own');
  a = await f.call('memory.show', { id: 'mem_other' });
  assert.equal(a.code, 404, a.body);
  assert.match(a.body, /MEM-404/);
});

test('TestStepRememberStoresAttributedAndIdempotent: stored attributed, a retry answers the same memory, a second summary 409', T, async (t) => {
  const f = stepFixture('wi_sr1');
  t.after(() => f.cleanup());
  const mh = new MemHub();
  f.hub.handler = mh.handler;
  let a = await f.call('remember', wrapBody({ project: 'proj', work_item: 'wi_sr1' }));
  assert.equal(a.code, 200, a.body);
  assert.match(a.body, /"id":"mem_1"/);
  const p = mh.posts[0]!;
  assert.deepEqual(
    [p.project, p.work_item_id, p.type, p.visibility, p.idempotency_key, p.title],
    ['proj', 'wi_sr1', 'experience.wrap', 'project', 'pf-step-memory:wi_sr1:fix:0', 'proj#1: did it'],
  );
  a = await f.call('remember', wrapBody());
  assert.equal(a.code, 200, a.body);
  assert.match(a.body, /"id":"mem_1"/);
  assert.equal(mh.byKey.size, 1);
  a = await f.call('remember', { type: 'experience.wrap', title: 'proj#1: another', content: 'something else' });
  assert.equal(a.code, 409, a.body);
  assert.match(a.body, /fix step already stored its summary mem_1/);
});

test('TestStepRememberRefusalsAndOutage: shape, credential and scope refusals forward nothing; an outage is 503; no token 403', T, async (t) => {
  const f = stepFixture('wi_sr2');
  t.after(() => f.cleanup());
  const mh = new MemHub();
  f.hub.handler = mh.handler;
  const cases: Array<[unknown, string]> = [
    [{ type: 'experience.debug', title: 't', content: 'b' }, 'writes only its experience.wrap summary'],
    [{ type: 'experience.wrap', title: '', content: 'b' }, 'a title is required'],
    [{ type: 'experience.wrap', title: 't', content: 'x'.repeat(2049) }, 'at most 2048'],
    [{ type: 'experience.wrap', title: 't', content: 'token ghp_abcdefghijklmnopqrstuvwxyz0123' }, 'credential value'],
    [wrapBody({ project: 'other' }), 'writes to project'],
    [wrapBody({ work_item: 'wi_other' }), 'attributed to its own work item wi_sr2'],
  ];
  for (const [body, want] of cases) {
    const a = await f.call('remember', body);
    assert.ok(a.code >= 400 && a.code < 500 && a.body.includes(want), `${JSON.stringify(body).slice(0, 80)}: ${a.code} ${a.body}`);
  }
  assert.equal(mh.posts.length, 0);
  let a = await f.call('remember', { type: 'experience.wrap', title: 't', content: 'the key lives in ~/.config/polyforge/cli.toml (api_key=${PF_API_KEY})' });
  assert.equal(a.code, 200, a.body);
  mh.fail = true;
  a = await f.call('remember', wrapBody());
  assert.equal(a.code, 503, a.body);
  assert.match(a.body, /aihub unreachable, the memory was not stored/);
  a = await f.call('remember', wrapBody(), null);
  assert.equal(a.code, 403, a.body);
  assert.match(a.body, /serves step agents only/);
});

test('TestStepRememberRefusesTheCellsKey: a memory carrying the Cell\'s AIHub key is refused before anything is forwarded', T, async (t) => {
  // stepmem.go: the credential check against d.cfg.APIKey (no Go test names it; the TS Cell hands the key in)
  const f = stepFixture('wi_sr3');
  t.after(() => f.cleanup());
  const mh = new MemHub();
  f.hub.handler = mh.handler;
  f.apiKey = 'cell-secret-value';
  const a = await f.call('remember', wrapBody({ content: 'see cell-secret-value' }));
  assert.equal(a.code, 400, a.body);
  assert.match(a.body, /"code":"MEM-400".*the memory carries the daemon's credential value/);
  assert.equal(mh.posts.length, 0);
});

test('TestStepMemorySearchForwardsNoBrowseParameters: a browse-shaped or empty-q recall is refused, nothing forwarded', T, async (t) => {
  const f = stepFixture('wi_sm3');
  t.after(() => f.cleanup());
  f.hub.handler = () => '{"items":[{"id":"mem_1","type":"experience.debug","title":"t"}]}';
  for (const browse of [{ q: 'needle', after: 'not-a-cursor' }, { q: 'needle', sort: 'created' }]) {
    const a = await f.call('recall', browse);
    assert.equal(a.code, 400, a.body);
  }
  assert.equal(f.hub.calls.length, 0);
  const a = await f.call('recall', { q: 'needle', limit: 5 });
  assert.equal(a.code, 200, a.body);
  const got = f.hub.calls.at(-1)!.path;
  assert.ok(!got.includes('after=') && !got.includes('sort='), got);
  const u = new URL('http://h' + got);
  assert.equal(u.pathname, '/api/v1/memories/search');
  assert.equal(u.searchParams.get('q'), 'needle');
  assert.equal(u.searchParams.get('limit'), '5');
  const n = f.hub.calls.length;
  assert.equal((await f.call('recall', { q: '' })).code, 400);
  assert.equal(f.hub.calls.length, n);
});

test('TestDaemonRouteSetHasNoWebRoute: a step token reaches no web face through the station (its own 404)', T, async (t) => {
  const f = stepFixture('wi_sm4');
  t.after(() => f.cleanup());
  const router = new Router({ hubs: { resolve: (profile: string) => ({ profile }) } });
  registerStep(router, f.deps);
  for (const path of ['/view/', '/view/proj', '/view/proj/mem_1', '/web/', '/web/api/context', '/web/proj/work-items', '/web/machines']) {
    const a = answerOf(await router.dispatch({ method: 'GET', path }, { kind: 'step', claims: f.claims! }));
    assert.equal(a.code, 404, `GET ${path}: ${a.body}`);
    assert.equal(a.body, '404 page not found\n');
  }
});

test("TestW107StepWriterStamp: remember carries the calling dispatch's writer; a record that cannot prove it is refused", T, async (t) => {
  const f = stepFixture('wi_ws1');
  t.after(() => f.cleanup());
  const mh = new MemHub();
  f.hub.handler = mh.handler;
  let a = await f.call('remember', wrapBody());
  assert.equal(a.code, 200, a.body);
  assert.match(a.body, /"id":"mem_1"/);
  const p = mh.posts[0]!;
  assert.equal(p.writer_kind, 'step');
  assert.deepEqual(p.writer_details, { attempt: 2, model: 'pi:glm-5.3', step: 'fix', work_item: 'wi_ws1' });
  assert.equal(p.idempotency_key, 'pf-step-memory:wi_ws1:fix:0');
  const bad: Array<[string, () => void]> = [
    ['no execution record', () => unlinkSync(join(f.capDir, capsule.ExecutionJSON))],
    ['no step in the record', () => f.writeExec({})],
    ['settled dispatch', () => f.writeExec({ fix: { status: capsule.StepDone, candidate: 'pi:glm-5.3' } })],
    ['dispatch mismatch', () => f.writeExec({ fix: { status: capsule.StepInProgress, dispatch: 1, candidate: 'pi:glm-4.7' } })],
  ];
  for (const [name, setup] of bad) {
    setup();
    const before = mh.posts.length;
    a = await f.call('remember', wrapBody());
    assert.equal(a.code, 400, `${name}: ${a.body}`);
    assert.match(a.body, /does not name the calling dispatch/);
    assert.equal(mh.posts.length, before, `${name}: forwarded`);
  }
  // a trusted dispatch whose candidate is empty stores a null model
  const f2 = stepFixture('wi_ws2');
  t.after(() => f2.cleanup());
  writeFix(f2, capsule.StepInProgress, 2, '');
  const mh2 = new MemHub();
  f2.hub.handler = mh2.handler;
  a = await f2.call('remember', wrapBody());
  assert.equal(a.code, 200, a.body);
  assert.equal((mh2.posts[0]!.writer_details as Record<string, unknown>).model, null);
  // the search face takes no writer filter: refused at the strict decode
  const before = f.hub.calls.length;
  a = await f.call('recall', { q: 'x', writer_kind: 'step' });
  assert.equal(a.code, 400, a.body);
  assert.match(a.body, /writer_kind/);
  assert.equal(f.hub.calls.length, before);
});

test('TestRecallSnapshotScopesSearchToProject: the claim-time recall searches the work item\'s project, any-term', T, async () => {
  for (const [project, want] of [['prj_alpha', 'prj_alpha'], ['', null]] as const) {
    const hub = new FakeHub();
    hub.handler = () => '{"items":[{"id":"m1","type":"fact.x","title":null,"content_excerpt":"e"}]}';
    const got = await recallSnapshot(hub.client)('goal text', project, 5);
    assert.deepEqual(got, [{ id: 'm1', type: 'fact.x', title: '', excerpt: 'e' }]);
    const path = hub.calls[0]!.path;
    assert.ok(path.startsWith('/api/v1/memories/search?'), path);
    const q = new URLSearchParams(path.slice('/api/v1/memories/search?'.length));
    assert.equal(q.get('match'), 'any');
    assert.equal(q.get('project'), want);
    assert.equal(q.get('limit'), '5');
    assert.equal(q.get('excerpt'), '1200');
  }
});
