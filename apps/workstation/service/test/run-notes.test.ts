// carries: apps/workstation/service/run-notes.ts apps/workstation/service/data-scope.ts apps/workstation/service/test/station-fake.ts
// The 「待确认」 routes: the unresolved notes the owner may conclude, of every Cell in the scope, kept to the scope's
// projects; one Cell failing leaves the others listed; a conclusion goes to the note's Cell as pf file note resolve,
// its fields checked before any pf call; a deferral needs exactly one target, a disagreement a reason.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { createRunNotesRoute } from '../run-notes.ts';
import { serveRoute, stubScope } from './data-routes.ts';
import { fakeStation, ok, refuse } from './station-fake.ts';
import type { FakeReply, FakeRequest } from './station-fake.ts';

const note = (id: string, wi: string, slug: string, extra: Record<string, unknown> = {}) => ({
  id, work_item_id: wi, slug, kind: 'decision', title: 'title ' + id, body: 'why', evidence: 'npm test → 0', step: 'build', round: 2,
  spawn: 1, machine_id: 'm', noted_at: '2026-12-07T09:00:00Z', created_at: '2026-12-07T09:00:01Z', state: 'pending', ...extra,
});
const ticket = (id: string, slug: string) => ({ id, slug, goal: 'goal ' + slug, status: 'wrapped', reporter: 'u' });

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'pf-run-notes-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const a = join(root, 'ws-a');
  const b = join(root, 'ws-b');
  await mkdir(a);
  await mkdir(b);
  const station = fakeStation({ root, cells: { default: {}, 'fixture-cell': { workspaces: { [a]: ['polyforge'] } },
    'second-cell': { workspaces: { [b]: ['docs'] } } } });
  const seen: string[] = [];
  let lists: Record<string, FakeReply> = {};
  let resolveReply: (req: FakeRequest) => FakeReply = req => ok(note(req.path.split('/')[4]!, 'wi_1', 'polyforge#1', { state: 'agreed', resolved_basis: 'maintainer' }));
  station.hub('GET', '/api/v1/notes', req => {
    seen.push(`${req.profile} GET ${req.path}?${req.rawQuery}`);
    return lists[req.profile] ?? ok({ notes: [], tickets: [] });
  });
  station.hub('POST', '/api/v1/notes/{nid}/resolve', req => {
    seen.push(`${req.profile} POST ${req.path} ${req.body}`);
    return resolveReply(req);
  });
  station.hub('GET', '/api/v1/notes/{nid}', req => {
    seen.push(`${req.profile} GET ${req.path}`);
    return ok(note(req.path.split('/')[4]!, 'wi_1', 'polyforge#1', disagreed ? { state: 'disagreed', followup_wi: 'wi_f', resolved_basis: 'admin' } : {}));
  });
  station.hub('POST', '/api/v1/work-items', req => {
    seen.push(`${req.profile} POST ${req.path} ${req.body}`);
    disagreed = true;
    return ok({ id: 'wi_f', slug: 'polyforge#2' }, 201);
  });
  let disagreed = false;
  const { scope } = stubScope([
    { workspace: a, profile: 'fixture-cell', project: 'polyforge' },
    { workspace: b, profile: 'second-cell', project: 'docs' },
  ], [a, b]);
  const served = await serveRoute(t, createRunNotesRoute(station.pf, scope));
  return {
    ...served, seen,
    setLists(v: Record<string, FakeReply>) { lists = v; },
    setResolve(f: (req: FakeRequest) => FakeReply) { resolveReply = f; },
  };
}

test('the list: every Cell asked for its related unresolved notes, kept to the scope projects; one failing Cell named', { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  f.setLists({
    'fixture-cell': ok({ notes: [note('win_1', 'wi_1', 'polyforge#1'), note('win_2', 'wi_9', 'other#9')], tickets: [ticket('wi_1', 'polyforge#1'), ticket('wi_9', 'other#9')] }),
    'second-cell': refuse('CORE-503', 'upstream down'),
  });
  const r = await f.raw('/api/polyforge/notes');
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body.notes, [{
    profile: 'fixture-cell', id: 'win_1', wi: 'wi_1', slug: 'polyforge#1', goal: 'goal polyforge#1', ticketStatus: 'wrapped', kind: 'decision',
    title: 'title win_1', body: 'why', evidence: 'npm test → 0', step: 'build', round: 2, notedAt: '2026-12-07T09:00:00Z', state: 'pending',
  }]);
  assert.match(r.body.reason, /second-cell/);
  assert.equal(r.body.error, undefined, 'one Cell answered');
  assert.deepEqual(f.seen.sort(), ['fixture-cell GET /api/v1/notes?related=1&state=unresolved', 'second-cell GET /api/v1/notes?related=1&state=unresolved']);
  assert.equal((await f.raw('/api/polyforge/notes?project=x')).status, 400);
});

test('resolve: agree and defer go to the note Cell; bad fields, two targets or none, and an out-of-scope Cell never reach pf', { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  const post = (body: unknown) => f.raw('/api/polyforge/notes/resolve', { method: 'POST', body });
  let r = await post({ profile: 'fixture-cell', note: 'win_1', decision: 'agree', reason: 'fine' });
  assert.deepEqual(r, { status: 200, body: { ok: true, note: { id: 'win_1', state: 'agreed', resolvedBasis: 'maintainer' } } });
  r = await post({ profile: 'fixture-cell', note: 'win_1', decision: 'defer', deferMilestone: 'rc.3' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(f.seen, [
    'fixture-cell POST /api/v1/notes/win_1/resolve {"decision":"agree","reason":"fine"}',
    'fixture-cell POST /api/v1/notes/win_1/resolve {"decision":"defer","defer_milestone":"rc.3"}',
  ]);
  for (const [body, status] of [
    [{ profile: 'fixture-cell', note: 'win_1', decision: 'defer' }, 400],
    [{ profile: 'fixture-cell', note: 'win_1', decision: 'defer', deferMilestone: 'm', deferWi: 'polyforge#2' }, 400],
    [{ profile: 'fixture-cell', note: 'win_1', decision: 'disagree' }, 400],
    [{ profile: 'fixture-cell', note: 'x', decision: 'agree' }, 400],
    [{ profile: 'fixture-cell', note: 'win_1', decision: 'agree', extra: 1 }, 400],
    [{ profile: 'nobody', note: 'win_1', decision: 'agree' }, 403],
  ] as const) {
    assert.equal((await post(body)).status, status, JSON.stringify(body));
  }
  assert.equal(f.seen.length, 2);
  f.setResolve(() => refuse('CORE-409', 'run note win_1 is already agreed', { reason: 'NOTE_RESOLVED' }));
  r = await post({ profile: 'fixture-cell', note: 'win_1', decision: 'agree' });
  assert.equal(r.status, 409);
  assert.equal(r.body.outcome, 'refused');
  assert.match(r.body.error, /already agreed/);
});

test('resolve: a disagreement files the follow-up on the note Cell in one create and answers it', { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  const r = await f.raw('/api/polyforge/notes/resolve', { method: 'POST', body: { profile: 'fixture-cell', note: 'win_1', decision: 'disagree', reason: 'B is right' } });
  assert.deepEqual(r, { status: 200, body: { ok: true, note: { id: 'win_1', state: 'disagreed', resolvedBasis: 'admin', followupWi: 'wi_f' } } });
  const create = f.seen.find(line => line.startsWith('fixture-cell POST /api/v1/work-items '))!;
  const body = JSON.parse(create.slice('fixture-cell POST /api/v1/work-items '.length));
  assert.deepEqual([body.project, body.relations, body.resolves_note], ['polyforge', [{ kind: 'follows_up', from: 'wi_1' }], { id: 'win_1', reason: 'B is right' }]);
});
