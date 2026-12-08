// The Cell's schedules over a fake AIHub: a run's outcomes (fire with its idempotency key and placeholders, skip,
// check error, the check killed past its timeout, the limits, the lock held elsewhere, the lock released after the
// run), and the catalog's states (a built-in schedule runs, a workspace's runs only at the content this host
// confirmed, a changed file waits for a new confirmation, a built-in one switched off), and the clock (an interval
// fires and a run still going skips its next fire).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PfError } from '@polyforge/pf-core/errors';
import { GoRawJSON } from '@polyforge/pf-core/contract';
import { confirmSchedule, disableSchedule, loadSchedule } from '@polyforge/pf-core/workflow';
import { HostCapabilities, runOnce, Scheduler, StateActive, StateDisabled, StateUnconfirmed, type RunHub, type RunInput } from '../../src/schedules/index.ts';

const T = { timeout: 30_000 };

function tmp(): string {
  return mkdtempSync(join(tmpdir(), 'pf-sched-st-'));
}

function writeSchedule(root: string, name: string, yaml: string, script = ''): string {
  const d = join(root, name);
  mkdirSync(join(d, 'scripts'), { recursive: true });
  writeFileSync(join(d, 'schedule.yaml'), yaml);
  if (script !== '') writeFileSync(join(d, 'scripts', 'check.sh'), script, { mode: 0o755 });
  return d;
}

const yaml = (name: string, extra = '', lock = false) =>
  `contract: 1\nname: ${name}\ndescription: d\ntrigger:\n  every: 30s\nlock: ${lock}\ncheck:\n  run: scripts/check.sh\n  timeout: 2s\naction:\n  - file:\n      goal: "sweep {{check.n}} for {{project}}"\n  - comment:\n      wi: "{{filed}}"\n      body: "by {{schedule}}"\nidempotency_key: "b-{{check.batch}}"\n${extra}`;

/** A fake AIHub: the creates (one work item per key), the comments, and a lock that can be held by another machine. */
class FakeHub implements RunHub {
  creates: { key: string; goal: string }[] = [];
  byKey = new Map<string, string>();
  comments: { wi: string; body: string }[] = [];
  leases: string[] = [];
  heldBy = '';
  async acquireLease(_kind: string, req: { key?: string; project?: string; request_id: string }) {
    if (this.heldBy !== '') {
      throw new PfError('CORE-409', 'held', new GoRawJSON(JSON.stringify({ reason: 'LEASE_HELD', machine_id: this.heldBy, expires_at: 'soon' })));
    }
    this.leases.push(`acquire ${req.project}/${req.key}`);
    return { kind: 'schedule', key: `${req.project}/${req.key}`, request_id: req.request_id, status: 'granted', token: 'tok' };
  }
  async renewLease() {
    return { kind: 'schedule', key: '', request_id: '', status: 'granted' };
  }
  async releaseLease(_kind: string, req: { key: string; project?: string }) {
    this.leases.push(`release ${req.project}/${req.key}`);
    return { kind: 'schedule', key: '', request_id: '', status: 'released' };
  }
  /** open: the open work items the AIHub counts for the bound (none finish in these tests) */
  open = 0;
  async createWorkItemIdempotent(req: { idempotency_key?: string; goal?: string; open_max?: number }) {
    const key = req.idempotency_key!;
    this.creates.push({ key, goal: req.goal ?? '' });
    const had = this.byKey.get(key);
    if (had !== undefined) return { workItem: { id: had, slug: had } as never, created: false };
    if (req.open_max !== undefined && this.open >= req.open_max) {
      throw new PfError('CORE-409', 'open', new GoRawJSON(JSON.stringify({ reason: 'OPEN_LIMIT', open: String(this.open), max: String(req.open_max) })));
    }
    const id = `p#${this.byKey.size + 1}`;
    this.byKey.set(key, id);
    this.open++;
    return { workItem: { id, slug: id } as never, created: true };
  }
  async addComment(wi: string, req: { body: string }) {
    this.comments.push({ wi, body: req.body });
    return null;
  }
  async sendMessage() {
    return null;
  }
  async listWorkItemsFilteredRaw() {
    return Buffer.from('{"items":[]}');
  }
}

function input(dir: string, hub: FakeHub, over: Partial<RunInput> = {}): RunInput {
  const { schedule } = loadSchedule(dir);
  assert.ok(schedule, JSON.stringify(loadSchedule(dir).errors));
  return {
    schedule, source: 'workspace', project: 'p', cwd: dir, fire: new Date('2026-12-07T12:00:00Z'), firedToday: 0,
    env: { PATH: process.env.PATH }, hub, submit: async () => {}, log: () => {}, now: () => Date.now(), ...over,
  };
}

test('a fire files once per key, fills every placeholder, and a replay files nothing new', T, async () => {
  const root = tmp();
  try {
    const dir = writeSchedule(root, 'sweep', yaml('sweep'), '#!/bin/sh\necho "{\\"n\\":3,\\"batch\\":\\"b7\\"}"\n');
    const hub = new FakeHub();
    let r = await runOnce(input(dir, hub));
    assert.equal(r.result, 'fired', r.detail);
    assert.equal(r.key, 'schedule:sweep:b-b7');
    assert.deepEqual(r.filed, ['p#1']);
    assert.deepEqual(hub.creates, [{ key: 'schedule:sweep:b-b7', goal: 'sweep 3 for p' }]);
    assert.deepEqual(hub.comments, [{ wi: 'p#1', body: 'by sweep' }]);
    r = await runOnce(input(dir, hub));
    assert.equal(r.result, 'fired');
    assert.deepEqual([r.filed, r.replayed], [[], ['p#1']]);
    assert.equal(hub.byKey.size, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a check that skips, fails, lies or hangs files nothing', T, async () => {
  const root = tmp();
  try {
    const cases: [string, string, RegExp][] = [
      ['#!/bin/sh\nexit 1\n', 'skipped', /nothing to do/],
      ['#!/bin/sh\necho boom >&2\nexit 3\n', 'check_error', /exited 3: boom/],
      ['#!/bin/sh\necho not-json\n', 'check_error', /without one JSON object/],
      ['#!/bin/sh\necho "{\\"n\\":1}"\n', 'check_error', /does not fill the actions.*check\.batch/],
      ['#!/bin/sh\nsleep 30 &\nsleep 30\n', 'check_error', /past its 2s and was killed/],
    ];
    for (const [i, [script, result, detail]] of cases.entries()) {
      const dir = writeSchedule(root, `s${i}`, yaml(`s${i}`), script);
      const hub = new FakeHub();
      const t0 = Date.now();
      const r = await runOnce(input(dir, hub));
      assert.equal(r.result, result, `${script}: ${r.detail}`);
      assert.match(r.detail, detail);
      assert.equal(hub.creates.length, 0);
      assert.ok(Date.now() - t0 < 10_000, 'the hung check and its child were killed at the timeout');
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('the limits and the lock: per_day, per_run, a lock held elsewhere, the lock released after the run', T, async () => {
  const root = tmp();
  try {
    const script = '#!/bin/sh\necho "{\\"n\\":1,\\"batch\\":\\"x\\"}"\n';
    const dir = writeSchedule(root, 'lk', yaml('lk', 'limits:\n  per_day: 2\n', true), script);
    const hub = new FakeHub();
    assert.equal((await runOnce(input(dir, hub, { firedToday: 2 }))).result, 'limit_reached');
    hub.heldBy = 'm-other';
    let r = await runOnce(input(dir, hub));
    assert.equal(r.result, 'lock_busy');
    assert.match(r.detail, /held by machine m-other/);
    assert.equal(hub.creates.length, 0, 'a run that lost the lock runs no check and files nothing');
    hub.heldBy = '';
    r = await runOnce(input(dir, hub));
    assert.equal(r.result, 'fired', r.detail);
    assert.deepEqual(hub.leases, ['acquire p/lk', 'release p/lk']);
    const two = writeSchedule(root, 'two', yaml('two', '').replace('action:\n', 'action:\n  - file:\n      goal: "a"\n'), script);
    assert.equal((await runOnce(input(two, new FakeHub()))).result, 'limit_reached', 'two files with per_run 1');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('the catalog: built-in runs, a workspace schedule runs at the confirmed content only, a built-in one switched off', T, async () => {
  const root = tmp();
  try {
    const data = join(root, 'data');
    const wf = join(root, 'workflows');
    const ws = join(root, 'ws');
    writeSchedule(join(wf, '_schedules'), 'pull', 'contract: 1\nname: pull\ndescription: d\nscope: global\ntrigger:\n  every: 1s\nrun:\n  builtin: pull\n');
    const dir = writeSchedule(join(ws, '.polyforge', 'schedules'), 'sweep', yaml('sweep'), '#!/bin/sh\nexit 1\n');
    let pulls = 0;
    const now = Date.parse('2026-12-07T12:00:00Z');
    const sch = new Scheduler({
      dataDir: data, workflowsDir: wf, projects: () => ['p'], workspaceFor: () => ws, workspaces: () => [ws],
      hub: Object.assign(new FakeHub(), { projectSchedules: async () => ({ kind: 'schedule', installs: [] }), workflowArchive: async () => Buffer.alloc(0) }),
      builtins: { pull: async () => void pulls++ }, submit: async () => {}, env: { PATH: process.env.PATH }, log: () => {}, now: () => now, admit: () => true,
    });
    await sch.refresh();
    const state = () => Object.fromEntries(sch.entries().map((e) => [`${e.name}@${e.project || '*'}`, e.state]));
    assert.deepEqual(state(), { 'pull@*': StateActive, 'sweep@p': StateUnconfirmed });
    const e = sch.entries().find((x) => x.name === 'sweep')!;
    await confirmSchedule(data, { hash: e.hash, name: 'sweep', source: 'workspace:' + dir });
    await sch.refresh();
    assert.equal(state()['sweep@p'], StateActive);
    writeFileSync(join(dir, 'scripts', 'check.sh'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    await sch.refresh();
    assert.equal(state()['sweep@p'], StateUnconfirmed, 'a changed check waits for a new confirmation');
    await disableSchedule(data, 'pull', true);
    await sch.refresh();
    assert.equal(state()['pull@*'], StateDisabled);
    assert.deepEqual(JSON.parse(readFileSync(join(data, 'schedule-confirmations.json'), 'utf8')).disabled, ['pull']);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('the clock: an interval fires after its period; a run still going skips its next fire', T, async () => {
  const root = tmp();
  try {
    const wf = join(root, 'workflows');
    writeSchedule(join(wf, '_schedules'), 'slow', 'contract: 1\nname: slow\ndescription: d\nscope: global\ntrigger:\n  every: 1s\nrun:\n  builtin: slow\n');
    let now = 1_000_000;
    let started = 0;
    let release: () => void = () => {};
    const sch = new Scheduler({
      dataDir: join(root, 'data'), workflowsDir: wf, projects: () => [], workspaceFor: () => '', workspaces: () => [],
      hub: Object.assign(new FakeHub(), { projectSchedules: async () => ({ kind: 'schedule', installs: [] }), workflowArchive: async () => Buffer.alloc(0) }),
      builtins: { slow: () => { started++; return new Promise<void>((r) => (release = r)); } },
      submit: async () => {}, env: {}, log: () => {}, now: () => now, admit: () => true,
    });
    await sch.refresh();
    sch.tick();
    assert.equal(started, 0, 'not before its first period');
    now += 1_000;
    sch.tick();
    assert.equal(started, 1);
    now += 5_000;
    sch.tick();
    assert.equal(started, 1, 'the run still going skips the next fire');
    release();
    await new Promise((r) => setImmediate(r));
    now += 1_000;
    sch.tick();
    assert.equal(started, 2);
    release();
    await sch.stop();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('the open bound: a rerun with the same key replays past it; a new key at the bound files nothing', T, async () => {
  const root = tmp();
  try {
    const one = '#!/bin/sh\necho "{\\"n\\":1,\\"batch\\":\\"b1\\"}"\n';
    const dir = writeSchedule(root, 'bound', yaml('bound', 'limits:\n  open: 1\n'), one);
    const hub = new FakeHub();
    let r = await runOnce(input(dir, hub));
    assert.equal(r.result, 'fired', r.detail);
    assert.deepEqual(r.filed, ['p#1']);
    r = await runOnce(input(dir, hub));
    assert.equal(r.result, 'fired', `the rerun must replay its work item, not stop at open=1: ${r.detail}`);
    assert.deepEqual(r.replayed, ['p#1']);
    const two = writeSchedule(root, 'bound2', yaml('bound2', 'limits:\n  open: 1\n'), one.replace('b1', 'b2'));
    r = await runOnce(input(two, hub));
    assert.equal(r.result, 'limit_reached', r.detail);
    assert.match(r.detail, /1 work item\(s\) it filed are still open: open is 1/);
    assert.equal(hub.byKey.size, 1, 'nothing filed past the bound');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('the open bound is judged at each create: a later file at the bound keeps the earlier one filed', T, async () => {
  const root = tmp();
  try {
    const script = '#!/bin/sh\necho "{\\"n\\":1,\\"batch\\":\\"c1\\"}"\n';
    const two = yaml('pair', 'limits:\n  per_run: 2\n  open: 1\n').replace('action:\n', 'action:\n  - file:\n      goal: "first {{check.batch}}"\n');
    const dir = writeSchedule(root, 'pair', two, script);
    const hub = new FakeHub();
    const r = await runOnce(input(dir, hub));
    assert.equal(r.result, 'limit_reached', r.detail);
    assert.deepEqual(r.filed, ['p#1'], 'the first file stays filed');
    assert.equal(hub.byKey.size, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a built-in schedule with a lock runs its handler only while it holds the lease', T, async () => {
  const root = tmp();
  try {
    const wf = join(root, 'workflows');
    writeSchedule(join(wf, '_schedules'), 'watch', 'contract: 1\nname: watch\ndescription: d\nlock: true\ntrigger:\n  every: 60s\nrun:\n  builtin: watch\n');
    const hub = Object.assign(new FakeHub(), { projectSchedules: async () => ({ kind: 'schedule', installs: [] }), workflowArchive: async () => Buffer.alloc(0) });
    const runs: string[] = [];
    const lines: string[] = [];
    const sch = new Scheduler({
      dataDir: join(root, 'data'), workflowsDir: wf, projects: () => ['p'], workspaceFor: () => root, workspaces: () => [],
      hub, builtins: { watch: async (run) => void runs.push(`${run.project}:${hub.leases.length}`) },
      submit: async () => {}, env: {}, log: (l) => lines.push(l), now: () => Date.now(), admit: () => true,
    });
    await sch.refresh();
    const e = sch.entries().find((x) => x.name === 'watch')!;
    hub.heldBy = 'm-other';
    await sch.fire(e, new Date());
    assert.deepEqual(runs, [], 'a lock held by another host skips the handler');
    hub.heldBy = '';
    await sch.fire(e, new Date());
    assert.deepEqual(runs, ['p:1'], 'the handler runs once the lease is taken');
    assert.deepEqual(hub.leases, ['acquire p/watch', 'release p/watch']);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a project\'s workspace yaml overrides the declared params of a schedule; absent, the declared ones run', T, async () => {
  const root = tmp();
  try {
    const wf = join(root, 'workflows');
    writeSchedule(join(wf, '_schedules'), 'watch', 'contract: 1\nname: watch\ndescription: d\ntrigger:\n  every: 60s\nparams:\n  after: 10m\n  keep: "1"\nrun:\n  builtin: watch\n');
    writeSchedule(join(wf, '_schedules'), 'glob', 'contract: 1\nname: glob\ndescription: d\nscope: global\ntrigger:\n  every: 60s\nparams:\n  wait: "10"\nrun:\n  builtin: glob\n');
    const hub = Object.assign(new FakeHub(), { projectSchedules: async () => ({ kind: 'schedule', installs: [] }), workflowArchive: async () => Buffer.alloc(0) });
    const runs: string[] = [];
    const yamls: Record<string, string> = {
      p: 'schedules:\n  p:\n    watch: { params: { after: 3m, undeclared: "x" } }\n    glob: { params: { wait: "2" } }\n',
      q: '',
    };
    let reads = 0;
    const { loadWorkspaceYAMLBytes } = await import('@polyforge/pf-core/config');
    const sch = new Scheduler({
      dataDir: join(root, 'data'), workflowsDir: wf, projects: () => ['p', 'q', 'r'], workspaceFor: () => root, workspaces: () => [],
      hub,
      builtins: {
        watch: async (run) => void runs.push(`${run.project}:${JSON.stringify(run.params)}`),
        glob: async (run) => {
          for (const p of ['p', 'q', 'r']) runs.push(`glob ${p}:${(await run.paramsFor!(p))['wait']}`);
          runs.push(`glob own:${run.params['wait']}`);
        },
      },
      submit: async () => {}, env: {}, log: () => {}, now: () => Date.now(), admit: () => true,
      workspaceConfig: async (project) => {
        reads++;
        if (project === 'r') throw new Error('refused');
        return loadWorkspaceYAMLBytes(yamls[project] ?? '', '/w/.polyforge.yaml');
      },
    });
    await sch.refresh();
    for (const e of sch.entries()) await sch.fire(e, new Date());
    assert.deepEqual(runs.sort(), [
      'glob own:10', 'glob p:2', 'glob q:10', 'glob r:10',
      'p:{"after":"3m","keep":"1"}', 'q:{"after":"10m","keep":"1"}', 'r:{"after":"10m","keep":"1"}',
    ]);
    assert.equal(await sch.builtinParamFor('glob', 'wait', 'p'), '2');
    assert.equal(await sch.builtinParamFor('glob', 'wait', 'q'), '10');
    yamls['p'] = '';
    assert.equal(await sch.builtinParamFor('glob', 'wait', 'p'), '10', 'the yaml is read at every run');
    assert.ok(reads > 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('host capabilities: a repository\'s declaration, each check run in its clone, a refused file said once', T, async () => {
  const root = tmp();
  try {
    const ws = join(root, 'ws');
    for (const [repo, body] of [
      ['app', '{"format":"pf-capabilities/1","capabilities":[{"id":"gui","label":"a display","check":"true"},{"id":"gpu","label":"a GPU","check":"exit 1"}]}'],
      ['lib', '{"format":"pf-capabilities/9","capabilities":[]}'],
    ] as const) {
      mkdirSync(join(ws, '.repo', repo, '.polyforge'), { recursive: true });
      writeFileSync(join(ws, '.repo', repo, '.polyforge', 'capabilities.json'), body);
    }
    const lines: string[] = [];
    const caps = new HostCapabilities({ PATH: process.env.PATH }, (l) => lines.push(l), () => Date.now());
    assert.equal(caps.facts(ws).have, null, 'nothing is known before the first round');
    await caps.refresh(ws);
    const f = caps.facts(ws);
    assert.deepEqual([...f.declared].sort(), ['gpu', 'gui']);
    assert.deepEqual([...(f.have ?? [])], ['gui']);
    assert.deepEqual(caps.all(), ['gui']);
    assert.equal(lines.filter((l) => l.includes('lib/.polyforge/capabilities.json is refused')).length, 1);
    await caps.refresh(ws);
    assert.equal(lines.length, 1, 'a refused declaration is said once');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
