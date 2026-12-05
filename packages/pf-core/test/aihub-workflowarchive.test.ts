// The workflow registry's version archive (polyforge#286 dev.31 REG-HUB):
// its hash is the lane directory's content hash (workflow/snapshot.ts), it
// decodes back to the same files, a malformed or non-canonical archive is
// refused, the layout and limits read as AIHub applies them, and an AIHub
// without the registry is told apart by its plain-text 404.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  AihubError,
  checkWorkflowFiles,
  decodeWorkflowArchive,
  encodeWorkflowArchive,
  registryAbsent,
  workflowArchiveHash,
  WORKFLOW_MAX_BYTES,
  WORKFLOW_MAX_FILE_BYTES,
  WORKFLOW_MAX_FILES,
  type WorkflowArchiveFile,
} from '../src/aihub/index.ts';
import { contentHash } from '../src/workflow/snapshot.ts';

const enc = (s: string) => Buffer.from(s, 'utf8');
const lane: WorkflowArchiveFile[] = [
  { path: 'workflow.yaml', bytes: enc('contract: 1\nsteps: []\n') },
  { path: 'steps/build.md', bytes: enc('# build\n') },
  { path: 'README.md', bytes: enc('') },
  { path: 'scripts/check.py', bytes: enc('print(1)\n') },
];

test('the archive hashes to the lane directory’s content hash and decodes back to its files', { timeout: 10_000 }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'pf-wfarchive-'));
  try {
    for (const f of lane) {
      mkdirSync(dirname(join(dir, f.path)), { recursive: true });
      writeFileSync(join(dir, f.path), f.bytes);
    }
    const archive = encodeWorkflowArchive(lane);
    assert.equal(workflowArchiveHash(archive), contentHash(dir, lane.map((f) => f.path)));
    const back = decodeWorkflowArchive(archive);
    assert.deepEqual(back.map((f) => f.path), ['README.md', 'scripts/check.py', 'steps/build.md', 'workflow.yaml']);
    for (const f of back) assert.deepEqual(Buffer.from(f.bytes), Buffer.from(lane.find((x) => x.path === f.path)!.bytes));
    assert.equal(archive.subarray(0, 12).toString('latin1'), '9:README.md\0');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a malformed or non-canonical archive is refused', { timeout: 10_000 }, () => {
  const ok = encodeWorkflowArchive([{ path: 'workflow.yaml', bytes: enc('x') }]);
  assert.equal(decodeWorkflowArchive(ok).length, 1);
  for (const bad of [
    '13:workflow.yaml\x001:xx', // trailing bytes read as a malformed length
    '13:workflow.yaml\x002:x', // bytes overrun
    '013:workflow.yaml\x001:x', // leading zero
    '13:workflow.yaml1:x', // no NUL
    '0:\x000:', // empty path
    '13:workflow.yaml\x000:9:README.md\x000:', // out of order
    '9:README.md\x000:9:README.md\x000:', // repeated
    'x', // no length
  ]) {
    assert.throws(() => decodeWorkflowArchive(Buffer.from(bad, 'latin1')), /workflow archive:/, JSON.stringify(bad));
  }
  assert.throws(() => encodeWorkflowArchive([lane[0]!, lane[0]!]), /appears twice/);
});

test('checkWorkflowFiles: the authoring layout, workflow.yaml and the limits', { timeout: 10_000 }, () => {
  assert.equal(checkWorkflowFiles(lane), null);
  assert.match(checkWorkflowFiles([...lane, { path: '_shared/x.md', bytes: enc('') }])!, /outside the authoring layout/);
  assert.match(checkWorkflowFiles([...lane, { path: 'steps/sub/x.md', bytes: enc('') }])!, /outside the authoring layout/);
  assert.match(checkWorkflowFiles([...lane, { path: 'scripts/x.sh', bytes: enc('') }])!, /outside the authoring layout/);
  assert.match(checkWorkflowFiles(lane.slice(1))!, /workflow\.yaml is missing/);
  assert.match(checkWorkflowFiles([...lane, lane[1]!])!, /appears twice/);
  assert.match(checkWorkflowFiles([...lane, { path: 'steps/big.md', bytes: new Uint8Array(WORKFLOW_MAX_FILE_BYTES + 1) }])!, /one file carries at most/);
  const many = Array.from({ length: WORKFLOW_MAX_FILES }, (_, i) => ({ path: `steps/s${i}.md`, bytes: enc('') }));
  assert.match(checkWorkflowFiles([lane[0]!, ...many])!, /at most 200/);
  const fat = Array.from({ length: 5 }, (_, i) => ({ path: `skills/k${i}.md`, bytes: new Uint8Array(WORKFLOW_MAX_FILE_BYTES) }));
  assert.ok(5 * WORKFLOW_MAX_FILE_BYTES > WORKFLOW_MAX_BYTES);
  assert.match(checkWorkflowFiles([lane[0]!, ...fat])!, /sum to/);
});

test('registryAbsent: the plain-text 404 of an AIHub without the registry, not its typed CORE-404', { timeout: 10_000 }, () => {
  assert.equal(registryAbsent(new AihubError('HTTP-404', 'HTTP 404: 404 page not found\n')), true);
  assert.equal(registryAbsent(new AihubError('CORE-404', 'workflow "x"')), false);
  assert.equal(registryAbsent(new Error('x')), false);
});
