// The schedule contract: the loader's verdicts (every SCH-* code a defect earns, file:line and path), the cron and
// interval grammars, the placeholder render, and the schema file pinned to the key sets.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  loadSchedule, scheduleDirs, scheduleSchema, ScheduleSchemaFile, isScheduleDir,
} from '../src/workflow/schedule.ts';
import { cronMatches, nextCron, parseCron, parseDuration } from '../src/workflow/schedule-cron.ts';
import { placeholders, render } from '../src/workflow/schedule-template.ts';

const repo = resolve(import.meta.dirname, '..', '..', '..');

function dirWith(name: string, yaml: string): string {
  const root = mkdtempSync(join(tmpdir(), 'pf-sched-'));
  const d = join(root, name);
  mkdirSync(d);
  writeFileSync(join(d, 'schedule.yaml'), yaml);
  return d;
}

const good = `contract: 1
name: sweep
description: files a sweep when the check finds enough
trigger:
  every: 10m
lock: true
check:
  run: scripts/check.py
  timeout: 30s
action:
  - file:
      goal: "sweep {{check.count}} items"
      bundle: develop
      ready: true
      priority: high
      labels: [sweep]
      relations:
        - kind: follows_up
          from: "{{check.origin}}"
  - comment:
      wi: "{{filed}}"
      body: "filed by {{schedule}} at {{fire}} for {{project}} ({{params.group}})"
limits:
  per_run: 2
  open: 0
idempotency_key: "sweep-{{check.batch}}"
params:
  group: tail
`;

test('a well-formed schedule loads with every field', { timeout: 10_000 }, () => {
  const r = loadSchedule(dirWith('sweep', good));
  assert.deepEqual(r.errors, []);
  const s = r.schedule!;
  assert.equal(s.everyMs, 600_000);
  assert.equal(s.lock, true);
  assert.equal(s.checkRun, 'scripts/check.py');
  assert.equal(s.checkTimeoutMs, 30_000);
  assert.equal(s.actions.length, 2);
  assert.deepEqual(s.actions[0], {
    verb: 'file', goal: 'sweep {{check.count}} items', content: '', bundle: 'develop', ready: true, priority: 'high',
    labels: ['sweep'], relations: [{ kind: 'follows_up', from: '{{check.origin}}' }],
  });
  assert.equal(s.perRun, 2);
  assert.equal(s.perDay, 24);
  assert.equal(s.open, 0);
  assert.equal(s.scope, 'project');
});

function codes(yaml: string, name = 'sweep', builtin = false): string[] {
  return loadSchedule(dirWith(name, yaml), { builtin }).errors.map((e) => `${e.code} ${e.path}`);
}

test('each defect earns its code and path', { timeout: 10_000 }, () => {
  assert.deepEqual(codes(good.replace('contract: 1\n', '')), ['SCH-100 contract']);
  assert.deepEqual(codes(good.replace('contract: 1', 'contract: 2')), ['SCH-101 contract']);
  assert.deepEqual(codes(good, 'other'), ['SCH-120 name']);
  assert.deepEqual(codes(good.replace('lock: true', 'lock: true\nowner: me')), ['SCH-111 owner']);
  assert.deepEqual(codes(good.replace('every: 10m', 'every: 10s')), ['SCH-130 trigger.every']);
  assert.deepEqual(codes(good.replace('every: 10m', 'every: 10m\n  cron: "0 3 * * *"')), ['SCH-130 trigger']);
  assert.deepEqual(codes(good.replace('every: 10m', 'cron: "61 * * * *"')), ['SCH-130 trigger.cron']);
  assert.deepEqual(codes(good.replace('  - comment:', '  - shell:')), ['SCH-150 action[1]']);
  assert.deepEqual(codes(good.replace('idempotency_key: "sweep-{{check.batch}}"\n', '')), ['SCH-150 idempotency_key']);
  assert.deepEqual(codes(good.replace('      bundle: develop\n', '')), ['SCH-150 action[0].file.ready']);
  assert.deepEqual(codes(good.replace('{{params.group}}', '{{params.nope}}')), ['SCH-160 action[1].comment.body']);
  assert.deepEqual(codes(good.replace('{{schedule}}', '{{env.HOME}}')), ['SCH-160 action[1].comment.body']);
  assert.deepEqual(codes(good.replace('per_run: 2', 'per_run: 99')), ['SCH-112 limits.per_run']);
  assert.deepEqual(codes(good.replace('lock: true', 'scope: global')), ['SCH-112 scope']);
});

test('the first action cannot name {{filed}}', { timeout: 10_000 }, () => {
  const y = good.replace('goal: "sweep {{check.count}} items"', 'goal: "after {{filed}}"');
  assert.deepEqual(codes(y), ['SCH-160 action[0].file.goal']);
});

test('run belongs to the built-in schedules only, and replaces check and action', { timeout: 10_000 }, () => {
  const b = 'contract: 1\nname: pull\ndescription: d\nscope: global\ntrigger:\n  every: 5s\nrun:\n  builtin: pull-ready\n';
  assert.deepEqual(codes(b, 'pull', true), []);
  const loaded = loadSchedule(dirWith('pull', b), { builtin: true }).schedule!;
  assert.equal(loaded.builtin, 'pull-ready');
  assert.equal(loaded.everyMs, 5_000);
  assert.deepEqual(codes(b, 'pull', false), ['SCH-112 scope', 'SCH-130 trigger.every', 'SCH-140 run']);
  assert.deepEqual(codes(b + 'check:\n  run: x\n', 'pull', true), ['SCH-140 check']);
  assert.deepEqual(codes('contract: 1\nname: x\ndescription: d\ntrigger:\n  every: 1m\n', 'x'), ['SCH-140 check']);
});

test('cron fields, steps, both day fields and the next fire, in UTC', { timeout: 10_000 }, () => {
  const c = parseCron('*/15 3 * * 1-5');
  assert.equal(cronMatches(c, new Date('2026-12-07T03:30:00Z')), true); // a Monday
  assert.equal(cronMatches(c, new Date('2026-12-06T03:30:00Z')), false); // a Sunday
  assert.equal(cronMatches(c, new Date('2026-12-07T03:31:00Z')), false);
  assert.deepEqual(nextCron(c, new Date('2026-12-07T03:30:00Z')), new Date('2026-12-07T03:45:00Z'));
  assert.deepEqual(nextCron(parseCron('0 0 1 1 *'), new Date('2026-12-07T00:00:00Z')), new Date('2027-01-01T00:00:00Z'));
  const either = parseCron('0 0 13 * 5');
  assert.equal(cronMatches(either, new Date('2026-12-04T00:00:00Z')), true); // a Friday, not the 13th
  assert.equal(cronMatches(parseCron('0 0 * * 7'), new Date('2026-12-06T00:00:00Z')), true);
  assert.throws(() => parseCron('* * * *'), /5 fields/);
  assert.throws(() => parseCron('0 24 * * *'), /hour/);
  assert.equal(parseDuration('90s'), 90_000);
  assert.equal(parseDuration('2h'), 7_200_000);
  assert.equal(parseDuration('0s'), null);
  assert.equal(parseDuration('1d'), null);
});

test('render resolves scalars and refuses what does not resolve to one', { timeout: 10_000 }, () => {
  const ctx = { check: { n: 3, list: ['a', 'b'], ok: true, obj: {} }, project: 'p' };
  assert.equal(render('{{ check.n }}/{{check.list.1}}/{{check.ok}}/{{project}}', ctx), '3/b/true/p');
  assert.throws(() => render('{{check.missing}}', ctx), /resolves to nothing/);
  assert.throws(() => render('{{check.obj}}', ctx), /not a string/);
  assert.deepEqual(placeholders('a {{x}} b {{ y.z }}'), ['x', 'y.z']);
});

test('scheduleDirs lists only directories holding a schedule.yaml', { timeout: 10_000 }, () => {
  const d = dirWith('one', good);
  const root = resolve(d, '..');
  mkdirSync(join(root, 'empty'));
  assert.deepEqual(scheduleDirs(root), [d]);
  assert.equal(isScheduleDir(d), true);
  assert.deepEqual(scheduleDirs(join(root, 'missing')), []);
});

test('scheduleSchema is workflows/_schema/schedule-1.schema.json byte for byte', { timeout: 10_000 }, () => {
  assert.equal(scheduleSchema(), readFileSync(join(repo, 'workflows', '_schema', ScheduleSchemaFile), 'utf8'));
});

test('every built-in schedule of the Bundle loads', { timeout: 10_000 }, () => {
  const dirs = scheduleDirs(join(repo, 'workflows', '_schedules'));
  assert.ok(dirs.length > 0);
  for (const d of dirs) assert.deepEqual(loadSchedule(d, { builtin: true }).errors, [], d);
});
