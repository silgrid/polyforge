// The adapter across harnesses (polyforge#286 dev.29 D2b): ports of internal/polyforge/driver/harness_test.go. The
// three adapter tests are ported whole; the four that drive the Driver's dispatch preparation and failure decision
// (prepareDispatch, decideFailureLocked, the composition's candidate check) are D2c's and stay with that lane — each
// keeps a skipped placeholder under its Go name so the reproduction count stays honest.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { readSpawnJournal } from '@polyforge/pf-core/capsule';
import * as harness from '@polyforge/pf-core/harness';
import type { driver } from '../../src/seams/index.ts';
import { spawnEnv, tempDir, writeAt, writeCapsuleFile } from './helpers.ts';

const bg = (): AbortSignal => new AbortController().signal;
const d2c = 'drives the Driver (prepareDispatch / decideFailureLocked / the composition check): lane D2c';

test('TestCandidatePrefixPicksHarness', { skip: d2c }, () => {});
test('TestCandidateEffortReachesDispatch', { skip: d2c }, () => {});
test('TestSwitchCrossesHarnesses', { skip: d2c }, () => {});
test('TestComposeRefusesUnprefixedCandidates', { skip: d2c }, () => {});

test('TestAdapterClaudeSessionAndResume', { timeout: 20_000 }, async (t) => {
  const cfgDir = await tempDir(t);
  const { ad, sp, capDir } = await spawnEnv(t);
  ad.claudeConfigDir = cfgDir;
  const run = await ad.spawnStep(bg(), { stepID: 'grill', wiID: 'wi_sp', spawnN: 1, harness: 'claude', model: 'claude-opus-5-5' });
  let [p] = sp.last();
  assert.equal(p.harness, 'claude');
  assert.ok(harness.validSessionID(p.harnessSession ?? ''), 'a minted canonical uuid');
  assert.equal(p.resume, false);
  const first = p.harnessSession!;
  const m = run.meta();
  assert.deepEqual([m.harness, m.harnessSession], ['claude', first]);
  assert.equal((await readSpawnJournal(capDir)).length, 0, 'the capture spawner never calls the journal');
  await ad.appendSpawnJournal(p, 'grill', 'ab12cd34', '', 1, '2026-10-15T00:00:00Z');
  const firstTranscript = p.transcriptPath!;

  // resume without the native file: fresh, a NEW session, the previous capsule transcript as reference
  await writeAt(firstTranscript, '{"type":"user"}\n');
  await ad.spawnStep(bg(), { stepID: 'grill', wiID: 'wi_sp', spawnN: 2, harness: 'claude', resume: true });
  const [p2] = sp.last();
  assert.ok(!p2.resume && p2.harnessSession !== first, 'a resume without a native session starts fresh');
  assert.ok(p2.initialPrompt!.includes('Previous attempt (read-only reference)') && p2.initialPrompt!.includes(firstTranscript));

  // the native file under another cwd's project dir is never taken
  await writeCapsuleFile(cfgDir, `projects/-elsewhere/${first}.jsonl`, '{}\n');
  await ad.spawnStep(bg(), { stepID: 'grill', wiID: 'wi_sp', spawnN: 2, harness: 'claude', resume: true });
  assert.equal(sp.last()[0].resume, false, "resumed a same-uuid session of another cwd");
  // under the capsule's project dir: the resume continues the SAME session, on a new capsule transcript
  await writeCapsuleFile(cfgDir, `projects/${harness.claudeProjectDirName(capDir)}/${first}.jsonl`, '{}\n');
  await ad.spawnStep(bg(), { stepID: 'grill', wiID: 'wi_sp', spawnN: 3, harness: 'claude', resume: true });
  [p] = sp.last();
  assert.ok(p.resume && p.harnessSession === first, `the resume continues session ${first}`);
  assert.notEqual(p.transcriptPath, (await readSpawnJournal(capDir))[0]!.transcript, 'a claude resume writes its own capsule transcript');

  // the step switched to pi: a pi resume never picks up the claude line, but gets its transcript as reference
  await ad.spawnStep(bg(), { stepID: 'grill', wiID: 'wi_sp', spawnN: 4, harness: 'pi', resume: true });
  const [p4] = sp.last();
  assert.ok(!p4.resume && p4.harnessSession === '', 'a pi dispatch after a claude one starts fresh');
  assert.ok(p4.initialPrompt!.includes('Previous attempt (read-only reference)'), 'the harness-change fallback carries a reference');
});

test('TestAdapterCrossHarnessSwitchCarriesReference', { timeout: 20_000 }, async (t) => {
  for (const [from, to] of [['claude', 'pi'], ['pi', 'claude']] as const) {
    await t.test(`${from}→${to}`, async (t) => {
      const { ad, sp } = await spawnEnv(t);
      ad.claudeConfigDir = await tempDir(t);
      await ad.spawnStep(bg(), { stepID: 'grill', wiID: 'wi_sp', spawnN: 1, harness: from, model: 'm-' + from });
      const [p] = sp.last();
      await ad.appendSpawnJournal(p, 'grill', 'ab12cd34', '', 1, '2026-10-15T00:00:00Z');
      await writeAt(p.transcriptPath!, '{"type":"user"}\n');
      await ad.spawnStep(bg(), { stepID: 'grill', wiID: 'wi_sp', spawnN: 2, harness: to, model: 'm-' + to, fresh: true });
      const [p2] = sp.last();
      assert.ok(!p2.resume && p2.harness === to && p2.model === 'm-' + to && p2.transcriptPath !== p.transcriptPath, 'the switch dispatch');
      assert.ok(p2.initialPrompt!.includes('Previous attempt (read-only reference)') && p2.initialPrompt!.includes(p.transcriptPath!));
    });
  }
});

test('TestCrossHarnessReferenceDoesNotWaitForTheCommitBoundaryCopy', { timeout: 20_000 }, async (t) => {
  const { ad, sp, capDir } = await spawnEnv(t);
  const cfgDir = await tempDir(t);
  ad.claudeConfigDir = cfgDir;
  await ad.spawnStep(bg(), { stepID: 'grill', wiID: 'wi_sp', spawnN: 1, harness: 'claude', model: 'm-claude' });
  const [p] = sp.last();
  await ad.appendSpawnJournal(p, 'grill', 'ab12cd34', '', 1, '2026-10-15T00:00:00Z');
  const conv = '{"type":"user","message":"the claude conversation"}\n';
  const nativeDir = join(cfgDir, 'projects', harness.claudeProjectDirName(capDir));
  await mkdir(nativeDir, { recursive: true });
  await writeFile(join(nativeDir, p.harnessSession + '.jsonl'), conv);
  await assert.rejects(stat(p.transcriptPath!), /ENOENT/, 'precondition: the capsule copy does not exist yet');
  const nexts: driver.StepSpawn[] = [
    { stepID: 'grill', wiID: 'wi_sp', spawnN: 2, harness: 'pi', model: 'm-pi', resume: true },
    { stepID: 'grill', wiID: 'wi_sp', spawnN: 3, harness: 'pi', model: 'm-pi', fresh: true },
  ];
  for (const next of nexts) {
    await rm(p.transcriptPath!, { force: true });
    await ad.spawnStep(bg(), next);
    const [p2] = sp.last();
    assert.ok(p2.initialPrompt!.includes('Previous attempt (read-only reference)') && p2.initialPrompt!.includes(p.transcriptPath!), `spawn ${next.spawnN}`);
    assert.equal(await readFile(p.transcriptPath!, 'utf8'), conv, 'the referenced capsule transcript is the native session');
  }
});
