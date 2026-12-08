// The contract block (polyforge#286 dev.29 D2b): the parts of internal/polyforge/driver/contractblock_test.go
// (TestContractMismatchBlocksTheStart) that are this lane's — the mismatch reason and the one execution.json write
// — driven directly; the start/resume path around them (driver.Start, the owner message reaching no driver) is D2c's.
// The write uses D2a's capsuleIDFor and marshalExecution: it runs once D2a's implementation is on this branch.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import * as workflow from '@polyforge/pf-core/workflow';
import {
  BlockerKindContract,
  ContractRequiredAction,
  blockOnContract,
  contractBlocked,
  contractReasonPrefix,
  snapshotContractMismatch,
} from '../../src/driver/prompt/index.ts';
import { capsuleIDFor } from '../../src/driver/state/index.ts';
import { capsuleWithShippedBundle, tempDir, writeCapsuleFile, type Cleanup } from './helpers.ts';

const d2aReady = (() => {
  try {
    capsuleIDFor('x');
    return true;
  } catch (e) {
    return !(e instanceof Error && e.message.startsWith('unimplemented: '));
  }
})();

/** The stale contract a drain can leave in flight: contract 4, whose lane file is a workflow.md. */
const internalBuildContract = 4;

/** Go: oldSnapshotCapsule — a micro snapshot of contract v (a workflow.md declaring it when v is not ours). */
async function oldSnapshotCapsule(t: Cleanup, v: number): Promise<string> {
  const capDir = await capsuleWithShippedBundle(t, 'micro');
  if (v !== workflow.ContractVersion) {
    const p = join(capDir, 'workflows', 'micro', workflow.WorkflowFile);
    const raw = await readFile(p, 'utf8');
    const front = raw.replace(`contract: ${workflow.ContractVersion}\n`, `contract: ${v}\n`);
    await rm(p);
    await writeCapsuleFile(capDir, 'workflows/micro/' + workflow.Contract4File, '---\n' + front + '---\n\n# micro\n');
  }
  return capDir;
}

test('TestContractMismatchBlocksTheStart', { timeout: 20_000 }, async (t) => {
  assert.notEqual(internalBuildContract, workflow.ContractVersion);
  const capDir = await oldSnapshotCapsule(t, internalBuildContract);
  const reason = await snapshotContractMismatch(join(capDir, 'workflows', 'micro'));
  assert.ok(contractBlocked(reason), reason);
  for (const want of [
    `targets workflow contract ${internalBuildContract}`,
    `implements contract ${workflow.ContractVersion}`,
    workflow.CodeContractVersion,
    'docs/upgrade.md',
    workflow.UpgradeSection,
  ]) {
    assert.ok(reason.includes(want), `the reason names ${want}: ${reason}`);
  }
  // the current version does not block
  assert.equal(await snapshotContractMismatch(join(await oldSnapshotCapsule(t, workflow.ContractVersion), 'workflows', 'micro')), '');
  // a snapshot with no contract at all (pre-contract) blocks naming contract 0 and WFC-100
  const pre = await capsuleWithShippedBundle(t, 'micro');
  const p = join(pre, 'workflows', 'micro', workflow.WorkflowFile);
  await writeFile(p, (await readFile(p, 'utf8')).replace(`contract: ${workflow.ContractVersion}\n`, ''));
  const r = await snapshotContractMismatch(join(pre, 'workflows', 'micro'));
  assert.ok(r.includes('targets workflow contract 0') && r.includes(workflow.CodeContractMissing), r);
});

/** A micro snapshot whose workflow.yaml went through edit (a newer pf's lane, or one with another defect too). */
async function editedSnapshotCapsule(t: Cleanup, edit: (yaml: string) => string): Promise<string> {
  const capDir = await capsuleWithShippedBundle(t, 'micro');
  const p = join(capDir, 'workflows', 'micro', workflow.WorkflowFile);
  const raw = await readFile(p, 'utf8');
  const edited = edit(raw);
  assert.notEqual(edited, raw, 'the edit applies');
  await writeFile(p, edited);
  return join(capDir, 'workflows', 'micro');
}

/** Two keys a newer pf may define: one on a step, one on the lane. */
const newerKeys = (yaml: string): string => yaml.replace('  - id: fix\n', '  - id: fix\n    newer_key: x\n').replace('max_rewinds:', 'policy: strict\nmax_rewinds:');

// polyforge#286 dev.30 PARKKEY: a snapshot a newer pf wrote (keys this pf does not know, nothing else wrong) parks
// like one of another contract version, instead of failing the start on the strict load.
test('a snapshot whose only defects are unknown keys parks kind contract', { timeout: 20_000 }, async (t) => {
  const reason = await snapshotContractMismatch(await editedSnapshotCapsule(t, newerKeys));
  assert.ok(contractBlocked(reason), reason);
  for (const want of ['steps[0](fix).newer_key', 'policy', workflow.CodeUnknownKey, `workflow contract ${workflow.ContractVersion}`, 'upgrade pf', 'cancel the work item']) {
    assert.ok(reason.includes(want), `the reason names ${want}: ${reason}`);
  }
  // an unknown key beside another defect is not a newer pf's lane: no park, the start fails on the load as before
  const broken = await editedSnapshotCapsule(t, (y) => newerKeys(y).replace(/max_rewinds: \d+/, 'max_rewinds: -1'));
  assert.equal(await snapshotContractMismatch(broken), '');
  const { errors } = workflow.load(broken);
  assert.deepEqual([...new Set(errors.map((e) => e.code))].sort(), [workflow.CodeUnknownKey, workflow.CodeInvalidValue].sort());
});

// A work item the previous release claimed keeps its lane snapshot of the previous contract, with the keys that
// contract still had: the adapter reads it, so the start runs it instead of parking it.
test('a snapshot of the previous contract runs through its adapter', { timeout: 20_000 }, async (t) => {
  const prev = workflow.ContractVersion - 1;
  assert.equal(prev, workflow.MinContractVersion);
  const dir = await editedSnapshotCapsule(t, (y) => y
    .replace(`contract: ${workflow.ContractVersion}\n`, `contract: ${prev}\nowner_asks: true\n`)
    .replace(/^( {2}- id: [a-z-]+\n)/gm, '$1    protected_stop: true\n'));
  assert.equal(await snapshotContractMismatch(dir), '');
  const { lane, errors } = workflow.load(dir);
  assert.deepEqual(errors, []);
  assert.equal(lane!.adapted?.from, prev);
});

// The park says which way the snapshot is foreign: an earlier pf's asks to re-file and names the upgrade section, a
// newer pf's asks to upgrade pf.
test('a contract park tells an earlier pf\'s snapshot from a newer pf\'s', { timeout: 20_000 }, async (t) => {
  const earlier = (r: string) => contractBlocked(r) && r.includes('an earlier pf claimed the work item') && r.includes('file it again') && !r.includes('upgrade pf') && r.includes(workflow.UpgradeSection);
  const newer = (r: string) => contractBlocked(r) && r.includes('a newer pf claimed the work item') && r.includes('upgrade pf');
  const at = (v: number, extra = '') => editedSnapshotCapsule(t, (y) => y.replace(`contract: ${workflow.ContractVersion}\n`, `contract: ${v}\n`).replace(/^( {2}- id: fix\n)/m, `$1${extra}`));
  const retired = await snapshotContractMismatch(await at(workflow.MinContractVersion - 1));
  assert.ok(earlier(retired) && retired.includes(workflow.CodeContractRetired) && retired.includes(`targets workflow contract ${workflow.MinContractVersion - 1}`), retired);
  const ahead = await snapshotContractMismatch(await at(workflow.ContractVersion + 1));
  assert.ok(newer(ahead) && ahead.includes(workflow.CodeContractVersion), ahead);
  // keys the adapter does not drop in a previous-contract snapshot: an earlier pf wrote them
  const oldKey = await snapshotContractMismatch(await at(workflow.MinContractVersion, '    g4_unknown_key: true\n'));
  assert.ok(earlier(oldKey) && oldKey.includes('steps[0](fix).g4_unknown_key') && oldKey.includes(workflow.CodeUnknownKey), oldKey);
  const newKey = await snapshotContractMismatch(await at(workflow.ContractVersion, '    g4_unknown_key: true\n'));
  assert.ok(newer(newKey) && newKey.includes('steps[0](fix).g4_unknown_key'), newKey);
});

test('contract block texts are Go\'s', { timeout: 5_000 }, () => {
  assert.equal(BlockerKindContract, 'contract');
  assert.equal(contractReasonPrefix, 'contract: ');
  assert.equal(
    ContractRequiredAction,
    'cancel the work item (`pf cancel <wi>`) and file it again on an installed lane: its lane snapshot cannot run on this daemon, and resuming parks it again',
  );
  assert.ok(contractBlocked('contract: x') && !contractBlocked('contracts') && !contractBlocked(''));
});

test('blockOnContract parks the record blocked in one write', { timeout: 20_000, skip: d2aReady ? false : "D2a's capsuleIDFor/marshalExecution not implemented on this branch yet" }, async (t) => {
  const dir = await tempDir(t);
  const execPath = join(dir, 'execution.json');
  // a running record: its fields kept, the block written over them, the version bumped
  await writeFile(
    execPath,
    JSON.stringify({ capsule_id: 'cap_wi_old', work_item_id: 'wi_old', current_step: 'fix', workflow_status: 'running', version: 3, steps: { fix: { status: 'in_progress' } } }),
  );
  for (const round of [1, 2]) {
    await blockOnContract(execPath, 'wi_old', 'contract: x', () => new Date('2026-12-04T00:00:00Z'));
    const ex = JSON.parse(await readFile(execPath, 'utf8')) as Record<string, unknown>;
    assert.deepEqual(
      [ex['workflow_status'], ex['blocked_reason'], ex['version'], ex['current_step'], ex['updated_at']],
      ['blocked', 'contract: x', 3 + round, 'fix', '2026-12-04T00:00:00Z'],
    );
  }
  // a capsule without a record gets one holding only the block
  const fresh = join(dir, 'none.json');
  await blockOnContract(fresh, 'wi_new', 'contract: y');
  const ex = JSON.parse(await readFile(fresh, 'utf8')) as Record<string, unknown>;
  assert.deepEqual([ex['capsule_id'], ex['work_item_id'], ex['workflow_status'], ex['version']], ['cap_wi_new', 'wi_new', 'blocked', 1]);
  // an unparsable record is refused, untouched
  await writeFile(execPath, '{');
  await assert.rejects(blockOnContract(execPath, 'wi_old', 'contract: z'), /^WrappedError: driver: execution.json unparsable: /);
  assert.equal(await readFile(execPath, 'utf8'), '{');
});
