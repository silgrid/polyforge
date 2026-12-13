// The rehearsal contract: the loader's verdicts (each RHS-* code with its path), the schema pinned to the key sets,
// the repository's own declaration, and the trigger's rule as a table.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  decideRehearsal, loadRehearsal, rehearsalSchema, RehearsalRel, RehearsalSchemaFile, releasePathHit, type Rehearsal,
  type RehearsalTriggerInput,
} from '../src/workflow/rehearsal.ts';

const repo = resolve(import.meta.dirname, '..', '..', '..');

const good = {
  contract: 1,
  run: { command: ['sh', 'rehearse.sh'], timeout_minutes: 120 },
  rerun: { command: ['sh', 'rehearse.sh', '--rerun'] },
  release_paths: ['tools/release/**', 'Makefile'],
  requires: ['release-env'],
  environment: { probe: ['sh', 'probe.sh'] },
  daily_after: '18:00',
};

test('a good declaration loads with every key read', { timeout: 10_000 }, () => {
  const { rehearsal, errors } = loadRehearsal(JSON.stringify(good));
  assert.deepEqual(errors, []);
  assert.deepEqual(rehearsal, {
    run: ['sh', 'rehearse.sh'], timeoutMinutes: 120, rerun: ['sh', 'rehearse.sh', '--rerun'],
    releasePaths: ['tools/release/**', 'Makefile'], requires: ['release-env'], probe: ['sh', 'probe.sh'], dailyAfter: '18:00',
  });
  const min = loadRehearsal(JSON.stringify({ contract: 1, run: { command: ['x'] }, rerun: { command: ['x'] } })).rehearsal!;
  assert.equal(min.timeoutMinutes, 170, 'the default fits a step tool window');
  assert.equal(min.dailyAfter, '00:00');
});

test('every defect is reported at once with its code and path', { timeout: 10_000 }, () => {
  const codes = (doc: unknown): string[] => loadRehearsal(typeof doc === 'string' ? doc : JSON.stringify(doc)).errors.map((e) => `${e.code} ${e.path}`);
  assert.deepEqual(codes('{'), ['RHS-110 ']);
  assert.deepEqual(codes([]), ['RHS-110 ']);
  assert.deepEqual(codes({ run: { command: ['x'] }, rerun: { command: ['x'] } }), ['RHS-100 contract']);
  assert.deepEqual(codes({ ...good, contract: 2 }), ['RHS-101 contract']);
  assert.deepEqual(codes({ ...good, extra: 1, run: { command: [], timeout_minutes: 181 } }).sort(),
    ['RHS-111 extra', 'RHS-112 run.command', 'RHS-112 run.timeout_minutes']);
  assert.deepEqual(codes({ contract: 1 }).sort(), ['RHS-113 rerun', 'RHS-113 run']);
  assert.deepEqual(codes({ ...good, release_paths: ['/abs'], requires: ['A', 'A'], daily_after: '24:00' }).sort(),
    ['RHS-112 daily_after', 'RHS-112 release_paths', 'RHS-112 requires']);
  assert.deepEqual(codes({ ...good, environment: { probe: 'x', other: 1 } }).sort(), ['RHS-111 environment.other', 'RHS-112 environment.probe']);
});

test('rehearsalSchema is conformance/schema/rehearsal-1.schema.json byte for byte', { timeout: 10_000 }, () => {
  assert.equal(rehearsalSchema(), readFileSync(join(repo, 'conformance', 'schema', RehearsalSchemaFile), 'utf8'));
});

test('this repository\'s own declaration loads', { timeout: 10_000 }, () => {
  const { rehearsal, errors } = loadRehearsal(readFileSync(join(repo, RehearsalRel), 'utf8'));
  assert.deepEqual(errors, []);
  assert.ok(rehearsal!.releasePaths.length > 0);
});

const decl = loadRehearsal(JSON.stringify(good)).rehearsal as Rehearsal;
function input(over: Partial<RehearsalTriggerInput>): RehearsalTriggerInput {
  return {
    now: new Date('2026-12-07T19:00:00Z'), rehearsal: decl, head: 'h2', landings: [{ sha: 'h2', files: ['apps/x.ts'] }],
    last: { commit: 'h1', envFingerprint: 'e'.repeat(64), at: new Date('2026-12-06T18:05:00Z') },
    envFingerprint: 'e'.repeat(64), open: false, fixLanded: false, ...over,
  };
}

test('the trigger: its rules in precedence order', { timeout: 10_000 }, () => {
  const cases: Array<[string, Partial<RehearsalTriggerInput>, boolean, string]> = [
    ['an unfinished rehearsal waits', { open: true, envFingerprint: 'f'.repeat(64) }, false, ''],
    ['a first rehearsal on this host is forced', { last: null }, true, 'environment'],
    ['a changed environment forces one with nothing new', { head: 'h1', landings: [], envFingerprint: 'f'.repeat(64) }, true, 'environment'],
    ['nothing new, same environment: none', { head: 'h1', landings: [] }, false, ''],
    ['a release path landed: at once, before the daily slot', { now: new Date('2026-12-07T09:00:00Z'), landings: [{ sha: 'h2', files: ['tools/release/lib/x.sh'] }] }, true, 'release_paths'],
    ['a fix for a rehearsal red landed: at once', { now: new Date('2026-12-07T09:00:00Z'), fixLanded: true }, true, 'fix_landed'],
    ['new landings wait for the daily slot', { now: new Date('2026-12-07T09:00:00Z') }, false, ''],
    ['after the slot, the day\'s rehearsal fires', {}, true, 'daily'],
    ['once a day: a rehearsal filed after today\'s slot holds it', { last: { commit: 'h1', envFingerprint: 'e'.repeat(64), at: new Date('2026-12-07T18:30:00Z') } }, false, ''],
  ];
  for (const [name, over, fire, trigger] of cases) {
    const d = decideRehearsal(input(over));
    assert.equal(d.fire, fire, name);
    assert.equal(d.trigger, trigger, name);
  }
  assert.equal(decideRehearsal(input({})).key, `h2:${'e'.repeat(16)}`, 'one rehearsal per commit and environment');
});

test('this repository\'s release paths take the product surface its release smokes run', { timeout: 10_000 }, () => {
  const own = loadRehearsal(readFileSync(join(repo, RehearsalRel), 'utf8')).rehearsal!;
  for (const f of [
    'packages/workitem/src/work-items.ts', 'packages/session/src/adapters/x.ts', 'apps/hostop/main.ts',
    'apps/station/bundle/package.mjs', 'packages/host/src/host-health.ts', 'packages/host/test/github.test.ts',
    'apps/android/app/build.gradle',
    'apps/desktop/src/launcher/bridge.ts', 'apps/desktop/src/shared/local-workstation-bridge.ts',
    'apps/desktop/src/renderer/browser-transport.ts', 'apps/desktop/src/renderer/local-update-status.ts',
  ]) {
    assert.equal(releasePathHit([{ sha: 'a', files: [f] }], own.releasePaths), f, f);
    const d = decideRehearsal(input({ now: new Date('2026-12-07T09:00:00Z'), rehearsal: own, landings: [{ sha: 'h2', files: ['docs/x.md', f] }] }));
    assert.deepEqual([d.fire, d.trigger], [true, 'release_paths'], f);
  }
  for (const f of ['apps/desktop/src/renderer/App.tsx', 'docs/concepts.md', 'packages/pf-core/src/x.ts']) {
    assert.equal(releasePathHit([{ sha: 'a', files: [f] }], own.releasePaths), '', f);
  }
});

test('releasePathHit names the first file a release glob covers', { timeout: 10_000 }, () => {
  assert.equal(releasePathHit([{ sha: 'a', files: ['docs/x.md', 'Makefile'] }], ['tools/**', 'Makefile']), 'Makefile');
  assert.equal(releasePathHit([{ sha: 'a', files: ['tools-other/x'] }], ['tools/**']), '');
});
