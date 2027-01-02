import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AihubError, AihubTransportError } from '@polyforge/hub';
import { sessionLane } from '@polyforge/contract';
import { GoRawJSON } from '@polyforge/kernel';
import {
  ClaimClaiming, ClaimHeld, ClaimPaused, ClaimWrapping, SessionClaims, SessionClaimsFile, type SessionHub,
} from '../../src/jobs/sessionclaim.ts';

const T = { timeout: 10_000 };

interface Call {
  op: string;
  arg: any;
}

class FakeHub {
  calls: Call[] = [];
  status = 'ready';
  content = '';
  bundle: string | null = 'develop';
  updatedAt = '2026-12-07T09:00:00Z';
  dead: string[] = [];
  deps: { blocking: string; blocked: string; kind: string }[] = [];
  held = '';
  cleanPause = false;
  notes: { id: string; kind: string; state: string }[] = [];
  fail = new Map<string, Error>();

  #maybeFail(op: string): void {
    const e = this.fail.get(op);
    if (e !== undefined) {
      this.fail.delete(op);
      throw e;
    }
  }

  async getWorkItem(id: string): Promise<any> {
    this.calls.push({ op: 'get', arg: id });
    return { id: 'wi_1', slug: 'alpha#1', project: 'alpha', status: this.status, bundle_name: this.bundle, content: this.content, updated_at: this.updatedAt };
  }
  async transitionWorkItem(id: string, req: any): Promise<Buffer | null> {
    this.calls.push({ op: 'transition', arg: { id, ...req } });
    this.#maybeFail('transition');
    if (this.status !== req.from) throw new AihubError('CORE-409', `is ${this.status}`, new GoRawJSON('{"reason":"STATUS_CHANGED"}'));
    this.status = req.to;
    return null;
  }
  async patchWorkItem(id: string, body: any): Promise<Buffer | null> {
    this.calls.push({ op: 'patch', arg: { id, ...body } });
    if (typeof body.content === 'string') this.content = body.content;
    if (typeof body.clean_pause === 'boolean') this.cleanPause = body.clean_pause;
    if (body.bundle_name !== undefined) {
      this.bundle = body.bundle_name;
      this.updatedAt = '2026-12-07T09:00:01Z';
    }
    if (body.transition) this.status = body.transition.to === 'ready' && this.dead.length > 0 ? 'needs_owner' : body.transition.to;
    return null;
  }
  async dependenciesRaw(): Promise<Buffer> {
    return Buffer.from(JSON.stringify({ blocking: [], blocked_by: this.dead.map((slug) => ({ slug, status: 'canceled', kind: 'blocks' })) }));
  }
  async addDependency(blocking: string, blocked: string, kind: string): Promise<any> {
    this.calls.push({ op: 'dependency', arg: { blocking, blocked, kind } });
    this.deps.push({ blocking, blocked, kind });
    return { dependencies: [] };
  }
  async sessionClaim(req: any): Promise<any> {
    this.calls.push({ op: 'claim', arg: req });
    this.#maybeFail('claim-before');
    if (this.status !== 'ready') throw new AihubError('CORE-409', `not claimable (${this.status})`);
    this.status = 'running';
    this.held = req.session_id;
    this.cleanPause = false;
    this.#maybeFail('claim');
    return { claim: {}, work_item: {} };
  }
  async sessionVerify(_wi: string, sid: string): Promise<any> {
    this.calls.push({ op: 'verify', arg: sid });
    this.#maybeFail('verify');
    return { matches: this.held !== '' && this.held === sid, status: this.status, clean_pause: this.cleanPause };
  }
  async sessionEnd(wi: string, req: any): Promise<void> {
    this.calls.push({ op: 'end:' + req.status, arg: { wi, ...req } });
    if (this.held === '' || req.session_id !== this.held) {
      throw new AihubError('CORE-403', 'session does not match the current holder', new GoRawJSON('{"reason":"STALE_SESSION"}'));
    }
    this.#maybeFail('end:' + req.status);
    this.status = req.status;
    if (req.status === 'paused') {
      this.cleanPause = req.clean_pause === true;
    } else if (req.status !== 'wrapping') {
      this.cleanPause = false;
      this.held = '';
    }
  }
  async sessionAttach(wi: string, req: any): Promise<any> {
    this.calls.push({ op: 'attach', arg: { wi, ...req } });
    if (this.held === '' || req.session_id !== this.held) {
      throw new AihubError('CORE-403', 'session does not match the current holder', new GoRawJSON('{"reason":"STALE_SESSION"}'));
    }
    if (this.status !== 'paused' || this.cleanPause) {
      throw new AihubError('CORE-409', 'attach requires a paused, non-clean-paused work item', new GoRawJSON('{"reason":"NOT_ATTACHABLE"}'));
    }
    this.status = 'running';
    return { claim: {}, work_item: {} };
  }
  async writeAttrs(id: string, req: any): Promise<any> {
    this.calls.push({ op: 'attrs', arg: { id, key: req.key, value: req.value } });
    return {};
  }
  async addNote(id: string, req: any): Promise<any> {
    this.calls.push({ op: 'note', arg: { id, ...req } });
    const n = { id: 'win_' + (this.notes.length + 1), kind: req.kind, state: 'open' };
    this.notes.push(n);
    return n;
  }
  async workItemNotes(_id: string): Promise<any> {
    return { notes: this.notes };
  }
  async markNote(_id: string, nid: string, req: any): Promise<any> {
    this.calls.push({ op: 'mark', arg: { nid, ...req } });
    const n = this.notes.find((x) => x.id === nid)!;
    n.state = req.state;
    return n;
  }
  ops(): string[] {
    return this.calls.map((c) => c.op);
  }
}

async function setup(t: any): Promise<{ dir: string; hub: FakeHub; make: () => SessionClaims; logs: string[] }> {
  const dir = await mkdtemp(join(tmpdir(), 'pf-sessionclaim-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const hub = new FakeHub();
  const logs: string[] = [];
  const make = (): SessionClaims =>
    new SessionClaims({ dataDir: dir, hub: hub as unknown as SessionHub, machineID: () => 'mach_a', log: (l) => logs.push(l), now: () => new Date('2026-12-07T10:00:00Z') });
  return { dir, hub, make, logs };
}

async function onDisk(dir: string): Promise<any[]> {
  return JSON.parse(await readFile(join(dir, SessionClaimsFile), 'utf8')).claims;
}

const settle = () => new Promise((r) => setImmediate(r));

for (const paused of [false, true]) {
  test(`a missing ${paused ? 'paused' : 'held'} session claim is recorded before it is forgotten`, T, async t => {
    const { dir, hub, make } = await setup(t);
    const s = make();
    await s.claim('alpha#1');
    if (paused) await s.pause('wi_1');
    const seen: string[] = [];
    const gone = (wi: string) => { seen.push(`${wi}:${s.holds(wi)}`); };
    const missing = new AihubError('CORE-404', 'work item wi_1');
    for (const failure of [new AihubTransportError('connection reset'), new AihubError('AUTH-401', 'unregistered'),
      new AihubError('CORE-503', 'unavailable')]) {
      hub.fail.set('verify', failure);
      await s.reconcile(gone);
      assert.equal(s.holds('wi_1'), true);
    }
    assert.deepEqual(seen, []);
    hub.fail.set('verify', missing);
    await s.reconcile(() => { throw new Error('watch write failed'); });
    assert.equal((await onDisk(dir)).length, 1);
    assert.equal(s.holds('wi_1'), true);
    hub.calls = [];
    hub.fail.set('verify', missing);
    await s.reconcile(gone);
    assert.deepEqual(seen, ['wi_1:true']);
    assert.deepEqual(hub.ops(), ['verify']);
    assert.equal(s.holds('wi_1'), false);
    const restarted = make();
    await restarted.load();
    assert.deepEqual(restarted.list(), []);
  });
}

test('a ready work item is claimed for the session: held here, the secret on disk 0600, the current step marked "session"', T, async (t) => {
  const { dir, hub, make } = await setup(t);
  const s = make();
  const c = await s.claim('alpha#1');
  await settle();
  assert.equal(c.state, ClaimHeld);
  assert.equal(hub.status, 'running');
  assert.ok(!hub.ops().includes('transition'), 'a ready work item needs no move');
  const claim = hub.calls.find((x) => x.op === 'claim')!.arg;
  assert.deepEqual([claim.work_item_id, claim.machine_id], ['wi_1', 'mach_a']);
  assert.equal(claim.session_id.length, 64);
  assert.equal((await stat(join(dir, SessionClaimsFile))).mode & 0o777, 0o600);
  assert.deepEqual((await onDisk(dir)).map((x) => [x.work_item_id, x.state, x.session_id === claim.session_id]), [['wi_1', ClaimHeld, true]]);
  const mark = hub.calls.find((x) => x.op === 'attrs')!.arg;
  assert.deepEqual([mark.key, mark.value.step, mark.value.machine], ['current_step', sessionLane, 'mach_a']);
  assert.ok(s.taking('wi_1') && s.holds('wi_1'));
  assert.equal((await s.claim('wi_1')).session_id, c.session_id, 'claiming a held one again answers the same claim');
});

test('a draft or waiting ticket moves to ready first, its edges before, an approval on the same move', T, async (t) => {
  const { hub, make } = await setup(t);
  hub.status = 'draft';
  hub.content = '## 分析\n\n### 4. 与其他未完成票的依赖或冲突\n\n依赖：after #7\n';
  await make().claim('alpha#1');
  const move = { id: 'wi_1', expected_updated_at: hub.updatedAt, transition: { from: 'draft', to: 'ready', note: 'pf submit --session' } };
  assert.deepEqual(hub.calls.filter((c) => ['dependency', 'patch', 'claim'].includes(c.op)).map((c) => c.op), ['dependency', 'patch', 'claim']);
  assert.deepEqual(hub.deps, [{ blocking: 'alpha#7', blocked: 'wi_1', kind: 'blocks' }]);
  assert.deepEqual(hub.calls.find((x) => x.op === 'patch')!.arg, move);
  const h2 = await setup(t);
  h2.hub.status = 'needs_owner';
  await h2.make().claim('alpha#1', true);
  assert.deepEqual(h2.hub.calls.find((x) => x.op === 'patch')!.arg.transition, { from: 'needs_owner', to: 'ready', note: 'pf submit --session', approve: true });
});

const blocked = () => new AihubError('CORE-409', 'unfinished blocker', new GoRawJSON('{"reason":"DEPENDENCY_BLOCKED"}'));
const heldBack = () => new AihubError('CORE-409', 'component alpha:core is taken by alpha#3 (running)', new GoRawJSON('{"reason":"CLAIM_HELD"}'));

test("a ticket with no workflow is claimed as the main session's", T, async (t) => {
  for (const status of ['draft', 'needs_owner', 'ready']) {
    const { hub, make } = await setup(t);
    Object.assign(hub, { status, bundle: null });
    const s = make();
    assert.equal((await s.claim('alpha#1')).state, ClaimHeld);
    assert.deepEqual([hub.status, hub.bundle], ['running', sessionLane]);
    const named = { id: 'wi_1', expected_updated_at: '2026-12-07T09:00:00Z', bundle_name: sessionLane };
    const moved = { id: 'wi_1', expected_updated_at: '2026-12-07T09:00:01Z', transition: { from: status, to: 'ready', note: 'pf submit --session' } };
    assert.deepEqual(hub.calls.filter((c) => c.op === 'patch').map((c) => c.arg), status === 'ready' ? [named] : [named, moved]);
  }
});

test('a ticket with a workflow keeps its name when a session claims it', T, async (t) => {
  const { hub, make } = await setup(t);
  hub.status = 'draft';
  await make().claim('alpha#1');
  assert.deepEqual([hub.status, hub.bundle], ['running', 'develop']);
});

test("a refused claim leaves the ticket the main session's, and the same command goes on", T, async (t) => {
  const { hub, make } = await setup(t);
  Object.assign(hub, { status: 'draft', bundle: null });
  hub.fail.set('claim-before', heldBack());
  const s = make();
  await assert.rejects(s.claim('alpha#1'), (e: any) => e.detail === heldBack().detail);
  assert.deepEqual([hub.status, hub.bundle], ['draft', sessionLane]);
  await s.claim('alpha#1');
  assert.equal(hub.status, 'running');
  assert.equal(hub.calls.filter((c) => c.op === 'patch' && c.arg.bundle_name !== undefined).length, 1);
});

test('a refused claim puts the ticket back where it was and keeps no session; one that was ready stays', T, async (t) => {
  for (const [status, refusal] of [['draft', blocked()], ['needs_owner', blocked()], ['ready', blocked()], ['ready', heldBack()]] as const) {
    const { dir, hub, make } = await setup(t);
    hub.status = status;
    hub.fail.set('claim-before', refusal);
    const s = make();
    await assert.rejects(s.claim('alpha#1'), (e: any) => e.code === 'CORE-409' && e.detail === refusal.detail && e.extra.text === refusal.extra!.text);
    assert.equal(hub.status, status);
    assert.equal(hub.ops().includes('transition'), status !== 'ready');
    assert.equal(s.holds('wi_1'), false);
    assert.deepEqual(await onDisk(dir), []);
  }
});

test('a dead predecessor refuses the claim before the ticket moves: an unreviewed draft stays a draft', T, async (t) => {
  const { hub, make } = await setup(t);
  hub.status = 'draft';
  hub.dead = ['alpha#7'];
  const s = make();
  await assert.rejects(s.claim('alpha#1'), /waits on alpha#7 \(canceled\)/);
  assert.equal(hub.status, 'draft');
  assert.deepEqual(new Set(hub.ops()), new Set(['get']));
  assert.equal(s.holds('wi_1') || s.taking('wi_1'), false);
});

test('a ticket someone moved meanwhile keeps their status', T, async (t) => {
  const { hub, make } = await setup(t);
  hub.status = 'needs_owner';
  hub.sessionClaim = async () => { hub.status = 'canceled'; throw blocked(); };
  await assert.rejects(make().claim('alpha#1'), (e: any) => e.detail === 'unfinished blocker');
  assert.equal(hub.status, 'canceled');
});

test('a connection lost on the way back is said, and the ticket stays ready', T, async (t) => {
  const { hub, make } = await setup(t);
  hub.status = 'draft';
  hub.fail.set('claim-before', blocked());
  hub.fail.set('transition', new AihubTransportError('connection reset'));
  await assert.rejects(make().claim('alpha#1'), /unfinished blocker — and moving alpha#1 back to draft failed, so it may still be ready: connection reset/);
  assert.equal(hub.status, 'ready');
});

test('a claim refused on a ticket already running moves nothing', T, async (t) => {
  const { dir, hub, make } = await setup(t);
  hub.status = 'running';
  const s = make();
  await assert.rejects(s.claim('alpha#1'), /CORE-409/);
  assert.equal(hub.ops().includes('transition'), false);
  assert.equal(s.holds('wi_1'), false);
  assert.deepEqual(await onDisk(dir), []);
});

test('a claim whose answer was lost is kept as claiming and the next start confirms it — or drops it when the hub never took it', T, async (t) => {
  const { dir, hub, make } = await setup(t);
  hub.fail.set('claim', new AihubTransportError('connection reset'));
  await assert.rejects(make().claim('alpha#1'), /DAEMON-503.*answer was lost/);
  assert.deepEqual((await onDisk(dir)).map((x) => x.state), [ClaimClaiming]);
  const restarted = make();
  await restarted.load();
  await restarted.reconcile();
  assert.deepEqual((await onDisk(dir)).map((x) => x.state), [ClaimHeld]);

  const h2 = await setup(t);
  h2.hub.fail.set('claim-before', new AihubTransportError('connection reset'));
  await assert.rejects(h2.make().claim('alpha#1'), /answer was lost/);
  const r2 = h2.make();
  await r2.load();
  await r2.reconcile();
  assert.deepEqual(await onDisk(h2.dir), []);
  assert.match(h2.logs.join('\n'), /no longer holds it/);
});

async function lostClaim(t: any, status: string) {
  const w = await setup(t);
  w.hub.status = status;
  w.hub.fail.set('claim-before', new AihubTransportError('connection reset'));
  await assert.rejects(w.make().claim('alpha#1'), /answer was lost/);
  assert.equal(w.hub.status, 'ready');
  const restarted = w.make();
  await restarted.load();
  return { ...w, restarted };
}

test('a claim AIHub never took puts the ticket back where it was before the record goes; one that was ready stays', T, async (t) => {
  for (const status of ['draft', 'needs_owner', 'ready']) {
    const { dir, hub, restarted } = await lostClaim(t, status);
    await restarted.reconcile();
    assert.equal(hub.status, status);
    assert.equal(hub.ops().includes('transition'), status !== 'ready');
    assert.deepEqual(await onDisk(dir), []);
  }
});

test('a way back cut off by the connection keeps the record and is made by the next check', T, async (t) => {
  const { dir, hub, restarted } = await lostClaim(t, 'draft');
  hub.fail.set('transition', new AihubTransportError('connection reset'));
  await restarted.reconcile();
  assert.deepEqual([hub.status, (await onDisk(dir)).map((x) => x.state)], ['ready', [ClaimClaiming]]);
  await restarted.reconcile();
  assert.deepEqual([hub.status, await onDisk(dir)], ['draft', []]);
});

test('a way back AIHub refuses, or a ticket someone moved meanwhile, ends the record', T, async (t) => {
  const { dir, hub, restarted, logs } = await lostClaim(t, 'draft');
  hub.fail.set('transition', new AihubError('AUTH-403', 'not yours'));
  await restarted.reconcile();
  assert.deepEqual([hub.status, await onDisk(dir)], ['ready', []]);
  assert.match(logs.join('\n'), /moving alpha#1 back to draft failed, so it may still be ready: AUTH-403: not yours/);
  const moved = await lostClaim(t, 'draft');
  moved.hub.status = 'running';
  await moved.restarted.reconcile();
  assert.deepEqual([moved.hub.status, await onDisk(moved.dir)], ['running', []]);
});

test('a repeated claim still knows where the ticket was: refused, or lost again, it goes back there', T, async (t) => {
  const refused = await lostClaim(t, 'needs_owner');
  refused.hub.fail.set('claim-before', blocked());
  await assert.rejects(refused.restarted.claim('alpha#1'), (e: any) => e.detail === 'unfinished blocker');
  assert.deepEqual([refused.hub.status, await onDisk(refused.dir)], ['needs_owner', []]);
  const lost = await lostClaim(t, 'draft');
  lost.hub.fail.set('claim-before', new AihubTransportError('connection reset'));
  await assert.rejects(lost.restarted.claim('alpha#1'), /answer was lost/);
  await lost.restarted.reconcile();
  assert.deepEqual([lost.hub.status, await onDisk(lost.dir)], ['draft', []]);
});

test('repeating a manual claim after losing the response keeps the original session', T, async t => {
  const { hub, make } = await setup(t);
  const service = make();
  hub.fail.set('claim', new AihubTransportError('connection reset'));
  await assert.rejects(service.claim('alpha#1'), /answer was lost/);
  const retry = await service.claim('alpha#1');
  assert.equal(retry.state, ClaimHeld);
  assert.equal(retry.session_id, hub.held);
  assert.equal(hub.calls.filter(c => c.op === 'claim').length, 1);
});

test('wrap: wrapping, the open notes marked, done — and the claim is gone', T, async (t) => {
  const { dir, hub, make } = await setup(t);
  const s = make();
  await s.claim('alpha#1');
  await s.note('wi_1', { kind: '待确认', title: 'kept the old flag', body: 'why', evidence: 'go test → 0' });
  const note = hub.calls.find((x) => x.op === 'note')!.arg;
  assert.deepEqual([note.kind, note.step, note.round, note.noted_at], ['question', sessionLane, 0, '2026-12-07T10:00:00Z']);
  await s.wrap('wi_1');
  const ends = hub.ops().filter((o) => o.startsWith('end:') || o === 'mark');
  assert.deepEqual(ends, ['end:wrapping', 'mark', 'end:done']);
  assert.equal(hub.status, 'done');
  assert.equal(s.holds('wi_1'), false);
  assert.deepEqual(await onDisk(dir), []);
});

test('a crash between wrapping and done is finished by the next start', T, async (t) => {
  const { dir, hub, make } = await setup(t);
  const s = make();
  await s.claim('alpha#1');
  hub.fail.set('end:done', new AihubTransportError('connection reset'));
  await assert.rejects(s.wrap('wi_1'), /connection reset/);
  assert.equal(hub.status, 'wrapping');
  assert.deepEqual((await onDisk(dir)).map((x) => x.state), [ClaimWrapping]);
  const restarted = make();
  await restarted.load();
  await restarted.reconcile();
  assert.equal(hub.status, 'done');
  assert.deepEqual(await onDisk(dir), []);
});

test('pause keeps the session (clean_pause); a paused claim does not wrap; resume clears clean_pause, attaches and wraps', T, async (t) => {
  const { dir, hub, make } = await setup(t);
  const s = make();
  await s.claim('alpha#1');
  const p = await s.pause('wi_1');
  assert.equal(p.state, ClaimPaused);
  assert.equal(hub.cleanPause, true);
  assert.equal(hub.calls.find((x) => x.op === 'end:paused')!.arg.clean_pause, true);
  await assert.rejects(
    hub.sessionAttach('wi_1', { work_item_id: 'wi_1', session_id: 'wrong', machine_id: 'mach_a' }),
    (e: any) => e.code === 'CORE-403' && JSON.parse(e.extra.text).reason === 'STALE_SESSION',
  );
  await assert.rejects(
    hub.sessionAttach('wi_1', { work_item_id: 'wi_1', session_id: p.session_id, machine_id: 'mach_a' }),
    (e: any) => e.code === 'CORE-409' && JSON.parse(e.extra.text).reason === 'NOT_ATTACHABLE',
  );
  await assert.rejects(s.wrap('wi_1'), /DAEMON-409.*resume it first/);
  assert.equal((await s.pause('wi_1')).state, ClaimPaused, 'a second pause is the same answer');
  hub.calls = [];
  assert.equal((await s.resume('wi_1')).state, ClaimHeld);
  assert.equal(hub.status, 'running');
  assert.equal(hub.cleanPause, false);
  assert.deepEqual(hub.ops().slice(0, 3), ['verify', 'patch', 'attach']);
  assert.deepEqual(hub.calls[1]!.arg, { id: 'wi_1', clean_pause: false });
  await s.wrap('wi_1');
  assert.equal(hub.status, 'done');
  assert.equal(s.holds('wi_1'), false);
  assert.deepEqual(await onDisk(dir), []);
});

test('resuming a paused claim taken over by another holder drops the stale claim without clearing clean_pause', T, async (t) => {
  const { dir, hub, make } = await setup(t);
  const s = make();
  await s.claim('alpha#1');
  await s.pause('wi_1');
  hub.held = 'other';
  hub.status = 'paused';
  hub.cleanPause = true;
  hub.calls = [];
  await assert.rejects(s.resume('wi_1'), /DAEMON-409.*no longer holds this session claim/);
  assert.equal(s.holds('wi_1'), false);
  assert.deepEqual(await onDisk(dir), []);
  assert.equal(hub.cleanPause, true);
  assert.deepEqual(hub.ops(), ['verify']);
});

test('resuming a paused claim drops it on missing ticket and keeps it on transient verify failure', T, async (t) => {
  const { dir, hub, make } = await setup(t);
  const s = make();
  await s.claim('alpha#1');
  await s.pause('wi_1');
  hub.calls = [];
  hub.fail.set('verify', new AihubTransportError('connection reset'));
  await assert.rejects(s.resume('wi_1'), /connection reset/);
  assert.equal(s.holds('wi_1'), true);
  assert.equal(hub.cleanPause, true);
  assert.deepEqual(hub.ops(), ['verify']);
  hub.calls = [];
  hub.fail.set('verify', new AihubError('CORE-404', 'work item wi_1'));
  await assert.rejects(s.resume('wi_1'), /DAEMON-409.*no longer holds this session claim/);
  assert.equal(s.holds('wi_1'), false);
  assert.deepEqual(await onDisk(dir), []);
  assert.equal(hub.cleanPause, true);
  assert.deepEqual(hub.ops(), ['verify']);
});

test('a claim the hub no longer holds (force-ended) is dropped and said so on the next move', T, async (t) => {
  const { dir, hub, make } = await setup(t);
  const s = make();
  await s.claim('alpha#1');
  hub.held = '';
  hub.status = 'ready';
  await assert.rejects(s.wrap('wi_1'), /DAEMON-409.*no longer holds this session claim/);
  assert.equal(s.holds('wi_1'), false);
  assert.deepEqual(await onDisk(dir), []);
});

test('a note needs a session claim of this host, a known kind and a one-line title', T, async (t) => {
  const { make } = await setup(t);
  const s = make();
  await assert.rejects(s.note('wi_1', { kind: 'decision', title: 't', body: '', evidence: '' }), /DAEMON-404.*no session claim/);
  await s.claim('alpha#1');
  await assert.rejects(s.note('wi_1', { kind: 'guess', title: 't', body: '', evidence: '' }), /DAEMON-400.*--kind/);
  await assert.rejects(s.note('wi_1', { kind: 'risk', title: 'two\nlines', body: '', evidence: '' }), /one non-empty line/);
});
