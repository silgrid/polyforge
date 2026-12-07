// schedules.test.ts — `pf workflows` over a schedule directory: validate judges it with SCH-* codes, publish sends it
// as kind schedule after its review (check command, actions, scripts), clone writes a public schedule under a new
// name, install refuses without --yes and records this host's confirmation of the version's hash once confirmed, and
// an AIHub that keeps no schedules is refused. pf runs as a child process over temp directories (registry-fake.ts).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { encodeWorkflowArchive } from '@polyforge/pf-core/aihub';
import { FakeRegistry, pf, sent, startBench, writeLane, type Bench } from './registry-fake.ts';

const T = { timeout: 60_000 };

function schedFiles(name: string, extra = ''): Record<string, string> {
  return {
    'schedule.yaml': `contract: 1\nname: ${name}\ndescription: files a sweep\ntrigger:\n  every: 10m\nlock: true\ncheck:\n  run: scripts/check.sh\naction:\n  - file:\n      goal: "sweep {{check.n}}"\nidempotency_key: "sweep-{{check.batch}}"\n${extra}`,
    'scripts/check.sh': '#!/bin/sh\necho \'{"n":1,"batch":"b1"}\'\n',
  };
}

async function withBench(fn: (b: Bench) => Promise<void>, reg = new FakeRegistry()): Promise<void> {
  const b = await startBench(reg);
  try {
    await fn(b);
  } finally {
    await b.close();
  }
}

test('validate: a schedule directory is judged by the schedule loader, its defects with SCH codes', T, () => withBench(async (b) => {
  const good = writeLane(join(b.dir, 'src'), 'sweep', schedFiles('sweep'));
  const bad = writeLane(join(b.dir, 'src'), 'broken', schedFiles('broken', 'owner: me\n'));
  let r = await pf(b, ['workflows', 'validate', good]);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /^ok    sweep  .*\/sweep \(schedule\)\n$/);
  r = await pf(b, ['workflows', 'validate', good, bad]);
  assert.equal(r.code, 1);
  assert.match(r.stdout, /fail  broken  .*\(1 contract error\(s\)\)\n      SCH-111 .*schedule\.yaml:13 owner: unknown key/);
  assert.equal(r.stderr, 'pf: workflows validate: schedules with contract errors — see the report above\n');
  r = await pf(b, ['--json', 'workflows', 'validate', bad]);
  const doc = JSON.parse(r.stdout) as { ok: boolean; lanes: unknown[]; schedules: { name: string; errors: { code: string }[] }[] };
  assert.equal(doc.ok, false);
  assert.deepEqual(doc.lanes, []);
  assert.deepEqual(doc.schedules.map((s) => [s.name, s.errors.map((e) => e.code)]), [['broken', ['SCH-111']]]);
}));

test('publish: a schedule goes out as kind schedule after its review; a defect sends nothing', T, () => withBench(async (b) => {
  const bad = writeLane(join(b.dir, 'src'), 'broken', schedFiles('broken', 'owner: me\n'));
  let r = await pf(b, ['workflows', 'publish', bad, '--global']);
  assert.equal(r.code, 1);
  assert.match(r.stdout, /blocked: the schedule does not load: SCH-111/);
  assert.deepEqual(b.hub.filter((x) => x.method !== 'GET'), []);
  const dir = writeLane(join(b.dir, 'src'), 'sweep', schedFiles('sweep'));
  r = await pf(b, ['workflows', 'publish', dir, '--global']);
  assert.equal(r.code, 0, r.stderr + r.stdout);
  assert.match(r.stdout, /check \(runs on this host, 60s at most\): scripts\/check\.sh\n  action: file "sweep \{\{check\.n\}\}"\n/);
  assert.match(r.stdout, /script scripts\/check\.sh sha256 [0-9a-f]{64}\n/);
  assert.deepEqual(sent(b).slice(-1), ['POST /api/v1/workflows/sweep/versions']);
  const body = JSON.parse(b.hub[b.hub.length - 1]!.body) as { kind: string; base: number; scope: string };
  assert.deepEqual([body.kind, body.base, body.scope], ['schedule', 0, 'global']);
  assert.equal(b.reg.workflows.get('sweep')!.kind, 'schedule');
}));

test('an AIHub that keeps no schedules is refused before anything is sent', T, () => withBench(async (b) => {
  b.reg.kindAware = false;
  const dir = writeLane(join(b.dir, 'src'), 'sweep', schedFiles('sweep'));
  const r = await pf(b, ['workflows', 'publish', dir, '--global']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /this AIHub keeps no schedules/);
  assert.deepEqual(b.hub.filter((x) => x.method !== 'GET'), []);
}));

test('install: refused without --yes after the review; confirmed, installed and this host\'s confirmation recorded', T, () => withBench(async (b) => {
  const files = schedFiles('sweep');
  const archive = encodeWorkflowArchive(Object.entries(files).map(([path, text]) => ({ path, bytes: Buffer.from(text) })));
  b.reg.seed('sweep', archive, { kind: 'schedule' });
  let r = await pf(b, ['workflows', 'install', 'sweep', '--project', 'alpha']);
  assert.equal(r.code, 1);
  assert.match(r.stdout, /check \(runs on this host, 60s at most\): scripts\/check\.sh/);
  assert.match(r.stdout, /blocked: its check runs commands on the hosts that serve the project: review the commands above and confirm with --yes/);
  assert.equal(b.reg.installs.size, 0);
  r = await pf(b, ['workflows', 'install', 'sweep', '--project', 'alpha', '--yes']);
  assert.equal(r.code, 0, r.stderr + r.stdout);
  assert.match(r.stdout, /installed sweep@v1 in project alpha\nthis host runs it/);
  assert.equal(b.reg.installs.get('alpha/sweep')!.version, 1);
  const rec = JSON.parse(readFileSync(join(b.dir, 'pfdata', 'schedule-confirmations.json'), 'utf8')) as { confirmed: { name: string; hash: string; source: string }[] };
  assert.deepEqual(rec.confirmed.map((c) => [c.name, c.source, c.hash]), [['sweep', 'sweep@v1', b.reg.installs.get('alpha/sweep')!.content_hash]]);
  r = await pf(b, ['workflows', 'install', 'sweep', '--project', 'alpha', '--yes', '--no-repin']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /--no-repin is a lane's/);
}));

test('clone: a public schedule lands under its new name; the publish it prints carries the derivation', T, () => withBench(async (b) => {
  const files = schedFiles('sweep');
  b.reg.seed('sweep', encodeWorkflowArchive(Object.entries(files).map(([path, text]) => ({ path, bytes: Buffer.from(text) }))), { kind: 'schedule' });
  const r = await pf(b, ['workflows', 'clone', 'sweep', '--as', 'mysweep', '--out', join(b.dir, 'out')]);
  assert.equal(r.code, 0, r.stderr + r.stdout);
  assert.match(r.stdout, /cloned sweep@v1 as the schedule mysweep/);
  assert.match(r.stdout, /--derived-from sweep@v1/);
  assert.match(readFileSync(join(b.dir, 'out', 'mysweep', 'schedule.yaml'), 'utf8'), /^name: mysweep$/m);
}));
