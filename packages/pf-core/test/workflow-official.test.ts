// The official lane set a Bundle carries: each entry's hash is the hash a market version of that lane carries and
// keeps through a copy under its own name; history carries earlier releases forward; a set that cannot be read
// trusts nothing.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkWorkflowFiles, decodeWorkflowArchive, encodeWorkflowArchive, workflowArchiveHash, type WorkflowArchiveFile } from '../src/aihub/index.ts';
import {
  buildOfficialSet, ContractVersion, laneDirHash, officialHere, officialLaneOf, officialOf, OfficialFile, parseOfficialSet, readOfficialSet, ScheduleContract,
} from '../src/workflow/index.ts';

const repoWorkflows = fileURLToPath(new URL('../../../workflows', import.meta.url));

function filesOf(dir: string): WorkflowArchiveFile[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile())
    .map((e) => { const p = join(e.parentPath, e.name); return { path: p.slice(dir.length + 1), bytes: readFileSync(p) }; });
}

function scratch(t: { after(fn: () => void): void }): string {
  const d = mkdtempSync(join(tmpdir(), 'pf-official-'));
  t.after(() => rmSync(d, { recursive: true, force: true }));
  return d;
}

function write(root: string, rel: string, text: string): void {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), text);
}

test('every shipped lane is a publishable version whose archive hash is its official hash, kept by a copy under its own name', { timeout: 30_000 }, () => {
  const set = buildOfficialSet(repoWorkflows, '0.3.0-test');
  const lanes = set.lanes.filter((l) => l.kind === 'lane');
  assert.ok(lanes.length >= 5, 'the shipped lanes are listed');
  for (const l of lanes) {
    const dir = join(repoWorkflows, l.name);
    const files = filesOf(dir);
    assert.equal(checkWorkflowFiles(files), null, `${l.name} keeps the authoring layout`);
    const archive = encodeWorkflowArchive(files);
    assert.equal(workflowArchiveHash(archive), l.hash, `${l.name}: the market archive hashes to the official hash`);
    assert.equal(laneDirHash(dir), l.hash, `${l.name}: the directory's content hash is the official hash`);
    // a copy writes the decoded files under the same name: same bytes, same hash
    assert.equal(workflowArchiveHash(encodeWorkflowArchive(decodeWorkflowArchive(archive))), l.hash);
    assert.equal(l.contract, ContractVersion);
  }
  const schedules = set.lanes.filter((l) => l.kind === 'schedule');
  assert.ok(schedules.some((s) => s.name === 'integrate-trigger'));
  for (const s of schedules) {
    assert.equal(s.contract, ScheduleContract);
    assert.equal(checkWorkflowFiles(filesOf(join(repoWorkflows, '_schedules', s.name)), 'schedule'), null, `${s.name} keeps the schedule layout`);
  }
  assert.deepEqual(parseOfficialSet(JSON.stringify(set)), set);
});

test('history carries every earlier official hash with the release that first shipped it', { timeout: 10_000 }, (t) => {
  const root = scratch(t);
  write(root, 'tidy/workflow.yaml', 'name: tidy\ncontract: 2\n');
  write(root, '_schedules/nightly/schedule.yaml', 'contract: 1 # c\n');
  write(root, '_shared/x.md', 'x\n');
  const v1 = buildOfficialSet(root, 'v1');
  assert.deepEqual(v1.lanes.map((l) => [l.kind, l.name, l.contract]), [['lane', 'tidy', 2], ['schedule', 'nightly', 1]]);
  const tidy1 = officialLaneOf(v1, 'tidy')!.hash;
  write(root, 'tidy/steps/a.md', 'a\n');
  const v2 = buildOfficialSet(root, 'v2', v1);
  const tidy2 = officialLaneOf(v2, 'tidy')!.hash;
  assert.notEqual(tidy1, tidy2);
  assert.deepEqual(officialOf(v2, tidy2), { name: 'tidy', release: 'v2' });
  assert.deepEqual(officialOf(v2, tidy1), { name: 'tidy', release: 'v1' });
  assert.equal(v2.history.filter((h) => h.name === 'nightly').length, 1, 'an unchanged hash keeps its first release');
  assert.equal(v2.history.find((h) => h.name === 'nightly')!.release, 'v1');
  assert.equal(officialOf(v2, 'sha256:' + '0'.repeat(64)), null);
  assert.equal(officialOf(v2, ''), null);
});

test('no set is an empty one; a set that cannot be read trusts nothing', { timeout: 10_000 }, (t) => {
  const root = scratch(t);
  assert.deepEqual(readOfficialSet(root).lanes, []);
  assert.deepEqual(readOfficialSet('').lanes, []);
  write(root, 'tidy/workflow.yaml', 'name: tidy\ncontract: 2\n');
  const set = buildOfficialSet(root, 'v1');
  const hash = set.lanes[0]!.hash;
  writeFileSync(join(root, OfficialFile), JSON.stringify(set));
  assert.deepEqual(officialHere(root, hash), { name: 'tidy', release: 'v1' });
  for (const bad of ['{', '{"version":2,"release":"","lanes":[],"history":[]}', JSON.stringify({ ...set, lanes: [{ name: 'tidy', kind: 'lane', hash: 'md5:x', contract: 2 }] })]) {
    writeFileSync(join(root, OfficialFile), bad);
    assert.throws(() => readOfficialSet(root));
    const heard: unknown[] = [];
    assert.equal(officialHere(root, hash, (e) => heard.push(e)), null);
    assert.equal(heard.length, 1);
  }
});
