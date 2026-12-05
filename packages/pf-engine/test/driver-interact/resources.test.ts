// resources.go's tests (polyforge#286 dev.29 D2d; Go: internal/polyforge/driver/resources_test.go): the admission
// is taken before the merge locks, the locks in key order and once each, all or nothing, released in reverse order
// and idempotently; a cancelled wait leaves the queue; the merge-lock key is the origin normalized. The driver ports
// (K0 driver.VerifyAdmission, driver.Forge) are fakes here; E4 implements them. TestToolMinutesIsTheStepToolWindow,
// TestRoundAdvancesOnRewindReentry and TestRoundKeptAcrossResume live in resources_test.go but test the loop's
// thresholds and rounds (D2c, D2a).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { workflow } from '@polyforge/pf-core';
import type { driver } from '../../src/seams/index.ts';
import { Workflow } from '../../src/driver/state/index.ts';
import {
  EvVerifyAdmitted,
  EvVerifyQueued,
  acquireResources,
  acquireStepResources,
  blockOnResources,
  mergeLockKey,
  mergeLockKeys,
  originKey,
  stepDeclaresResources,
} from '../../src/driver/interact/index.ts';
import { needs, readExec, spec, tempDir, testEnv, mustInit, mustStart } from './helpers.ts';

const run = promisify(execFile);

class FakeTicket implements driver.AdmissionTicket {
  released = false;
  readonly #ready = Promise.withResolvers<void>();
  constructor(open: boolean) {
    if (open) this.#ready.resolve();
  }
  ready(): Promise<void> {
    return this.#ready.promise;
  }
  state(): [number, string] {
    return [2, 'heavy-run slots full (2/2)'];
  }
  release(): void {
    this.released = true;
  }
  grant(): void {
    this.#ready.resolve();
  }
}

class FakeAdmission implements driver.VerifyAdmission {
  readonly asks: driver.AdmissionRequest[] = [];
  readonly tickets: FakeTicket[] = [];
  readonly open: boolean;
  constructor(open: boolean) {
    this.open = open;
  }
  enter(req: driver.AdmissionRequest): driver.AdmissionTicket {
    this.asks.push(req);
    const t = new FakeTicket(this.open);
    this.tickets.push(t);
    return t;
  }
}

class OrderForge implements driver.Forge {
  readonly events: string[] = [];
  readonly adm: FakeAdmission;
  readonly refuse: Error | null;
  constructor(adm: FakeAdmission, refuse: Error | null = null) {
    this.adm = adm;
    this.refuse = refuse;
  }
  commandEnv(): string[] {
    return [];
  }
  async lockRepo(_signal: AbortSignal, repo: string): Promise<() => void> {
    const asks = this.adm.asks.length;
    if (this.refuse) {
      this.events.push(`refuse ${repo} (asks=${asks})`);
      throw this.refuse;
    }
    this.events.push(`lock ${repo} (asks=${asks})`);
    return () => void this.events.push('unlock ' + repo);
  }
}

const never = new AbortController().signal;

test('TestAcquireResourcesOrderAndRelease', { timeout: 10_000 }, async (t) => {
  const { d } = await testEnv(t, [spec('a')]);
  const adm = new FakeAdmission(true);
  const forge = new OrderForge(adm);
  d.cfg.admission = adm;
  d.cfg.forge = forge;
  const release = await acquireResources(d, never, 'a', { admission: true, mergeKeys: ['o/b', 'o/a', 'o/b'] });
  assert.equal(adm.asks.length, 1);
  assert.equal(adm.asks[0]!.step, 'a', 'one admission ask for the step');
  assert.deepEqual(forge.events, ['lock o/a (asks=1)', 'lock o/b (asks=1)'], 'the merge locks after the admission, in key order, once each');
  assert.equal(adm.tickets[0]!.released, false, 'the slot is held while the locks are');
  release();
  release(); // idempotent
  assert.deepEqual(forge.events, ['lock o/a (asks=1)', 'lock o/b (asks=1)', 'unlock o/b', 'unlock o/a'], 'released in reverse order, once');
  assert.equal(adm.tickets[0]!.released, true, 'the release gives the admission slot back');
});

test('TestAcquireResourcesLockFailureReleasesAdmission', { timeout: 10_000 }, async (t) => {
  const { d } = await testEnv(t, [spec('a')]);
  const adm = new FakeAdmission(true);
  d.cfg.admission = adm;
  d.cfg.forge = new OrderForge(adm, new Error('forge down'));
  await assert.rejects(acquireResources(d, never, 'a', { admission: true, mergeKeys: ['o/a'] }), {
    message: 'taking the merge lock of o/a: forge down',
  });
  assert.equal(adm.tickets.length, 1);
  assert.equal(adm.tickets[0]!.released, true, 'the admission held before the refused lock is given back');
});

test('TestAcquireResourcesBindings', { timeout: 10_000 }, async (t) => {
  const { d } = await testEnv(t, [spec('a')]);
  const adm = new FakeAdmission(true);
  d.cfg.admission = adm;
  await assert.rejects(acquireResources(d, never, 'a', { mergeKeys: ['o/a'] }), {
    message: 'this daemon has no forge binding: the per-repo merge lock cannot be taken',
  });
  assert.equal(adm.asks.length, 0, 'a request without admission asks the queue nothing');
  (await acquireResources(d, never, 'a', {}))();
  d.cfg.admission = null;
  (await acquireResources(d, never, 'a', { admission: true }))(); // no queue bound: admitted at once
});

test('TestAcquireResourcesLeavesQueueOnCancel', { timeout: 10_000, skip: needs('D2c') }, async (t) => {
  const { d, log } = await testEnv(t, [spec('a')]);
  const adm = new FakeAdmission(false); // never grants
  d.cfg.admission = adm;
  const ac = new AbortController();
  const done = acquireResources(d, ac.signal, 'a', { admission: true });
  while (log.count(EvVerifyQueued) === 0) await new Promise((r) => setTimeout(r, 2));
  assert.equal(adm.asks.length, 1);
  const reason = new Error('context canceled');
  ac.abort(reason);
  await assert.rejects(done, (e: Error) => e.cause === reason && e.message === 'driver: step a left the verification queue: context canceled');
  assert.equal(adm.tickets[0]!.released, true, 'a cancelled wait leaves the queue');
});

test('a queued admission announces its wait and its grant', { timeout: 10_000, skip: needs('D2c') }, async (t) => {
  const { d, log } = await testEnv(t, [spec('a')]);
  const adm = new FakeAdmission(false);
  d.cfg.admission = adm;
  const done = acquireResources(d, never, 'a', { admission: true });
  while (log.count(EvVerifyQueued) === 0) await new Promise((r) => setTimeout(r, 2));
  const q = log.of(EvVerifyQueued)[0]!.body;
  assert.deepEqual([q.step, q.reason, q.position], ['a', 'heavy-run slots full (2/2)', 2]);
  assert.equal(typeof q.since, 'string');
  adm.tickets[0]!.grant();
  (await done)();
  assert.equal(log.of(EvVerifyAdmitted).length, 1);
  assert.equal(adm.tickets[0]!.released, true);
});

test('a step declaring nothing holds nothing; heavy asks the queue; merge without a forge refuses; inside the landing interval no merge lock', { timeout: 10_000 }, async (t) => {
  const heavy = new workflow.Resources('heavy');
  const merge = new workflow.Resources('');
  merge.locks = ['merge'];
  const wf = new Workflow({
    name: 'test',
    steps: [{ id: 'plain' }, { id: 'verify', resources: heavy }, { id: 'land', resources: merge }, { id: 'after' }],
    lockInterval: { enter: 'land', exit: 'after' },
  });
  const { d } = await testEnv(t, [], {}, { workflow: wf });
  assert.equal(stepDeclaresResources(d, 'plain'), false);
  assert.equal(stepDeclaresResources(d, 'verify'), true);
  assert.equal(stepDeclaresResources(d, 'land'), true);
  assert.equal(stepDeclaresResources(d, 'nope'), false);
  (await acquireStepResources(d, never, 'plain'))();
  const adm = new FakeAdmission(true);
  d.cfg.admission = adm;
  (await acquireStepResources(d, never, 'verify'))();
  assert.equal(adm.asks.length, 1);
  // land is inside the lane's landing interval: the interval's lease already covers the merge
  (await acquireStepResources(d, never, 'land'))();
  d.workflow.lockInterval = null;
  await assert.rejects(acquireStepResources(d, never, 'land'), { message: 'the step declares the merge lock and this daemon has no forge binding' });
});

test('blockOnResources parks the workflow naming the cause; the park is no stop', { timeout: 10_000, skip: needs('D2c') }, async (t) => {
  const { d, log, execPath } = await testEnv(t, [spec('a'), spec('b')]);
  await mustInit(d);
  await mustStart(d, 'a', 1);
  d.spawnN = 1;
  assert.equal(await blockOnResources(d, 'a', new Error('origin unreadable')), false);
  const ex = await readExec(execPath);
  assert.equal(ex.workflow_status, 'blocked');
  assert.equal(ex.blocked_reason, 'step a declares resources the daemon could not take: origin unreadable; fix the cause, then resume the work item (`pf resume <wi>`)');
  assert.deepEqual(log.of('blocked').slice(-1)[0]!.body, { step: 'a', reason: ex.blocked_reason, report: false });
});

test('TestMergeLockKeyNormalizesTheOrigin', { timeout: 30_000 }, async (t) => {
  for (const u of [
    'https://github.com/Owner/Repo.git',
    'https://github.com/owner/repo',
    'https://github.com/owner/repo/',
    'https://user@github.com:443/owner/repo.git',
    'git@github.com:owner/repo.git',
    'git@github.com:owner/repo',
    'ssh://git@github.com/owner/repo.git',
    'ssh://git@github.com:22/owner/repo',
    'git@github.com:/owner/repo.git',
  ]) {
    assert.equal(originKey(u), 'github.com/owner/repo', u);
  }
  for (const u of ['https://github.com/owner/other.git', 'git@github.com:other/repo.git', 'https://example.com/owner/repo']) {
    assert.notEqual(originKey(u), 'github.com/owner/repo', `${u} names another repository`);
  }
  const a = originKey('/srv/origins/app.git');
  assert.equal(a, '/srv/origins/app');
  assert.equal(originKey('file:///srv/origins/app/'), a, 'a local origin keys by its path');
  assert.equal(originKey('  '), '', 'a blank origin keys nothing');
  // two clones of one repository over https and ssh take one lock; a clone with no origin is an error
  const clone = async (origin: string): Promise<string> => {
    const dir = await tempDir(t);
    await run('git', ['init', '-q'], { cwd: dir });
    if (origin) await run('git', ['remote', 'add', 'origin', origin], { cwd: dir });
    return dir;
  };
  const ca = await clone('https://github.com/Owner/App.git');
  const cb = await clone('git@github.com:owner/app');
  const signal = AbortSignal.timeout(20_000);
  const ka = await mergeLockKey(signal, null, ca);
  const kb = await mergeLockKey(signal, null, cb);
  assert.equal(ka, 'github.com/owner/app');
  assert.equal(kb, ka, 'one repository, one lock');
  assert.deepEqual(await mergeLockKeys(signal, null, [ca, cb]), [ka, kb]);
  await assert.rejects(mergeLockKey(signal, null, await clone('')), /git remote get-url origin/);
});

test('originKey follows net/url: unescaped path, Hostname without port, an unparsable URL keyed as a path', { timeout: 10_000 }, () => {
  assert.equal(originKey('https://GitHub.com/Owner/Re%70o.git'), 'github.com/owner/repo', 'the path is unescaped');
  assert.equal(originKey('https://[::1]:8443/o/r.git'), '::1/o/r', 'an IPv6 literal loses its brackets and port');
  assert.equal(originKey('http://host:bad/o/r'), 'http:/host:bad/o/r', 'Go: invalid port → no URL; the cleaned string');
  assert.equal(originKey('file://relative/x.git'), 'relative/x', 'Go: file://relative names host relative');
  assert.equal(originKey('./a/../b.git'), 'b');
  assert.equal(originKey('https://h/%zz'), 'https:/h/%zz', 'a bad escape: no URL');
  assert.equal(originKey('FILE://x y/%zz'), 'x y/%zz', 'an unparsable file URL keys by what follows the scheme');
  // the expectations above are Go's own answers (GOWORK=off go run of resources.go's originKey, 2026-12-04)
});
