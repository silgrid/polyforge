// The StepSpawnAdapter (polyforge#286 dev.29 D2b): ports of internal/polyforge/driver/spawn_test.go — prompt
// assembly, the spawn.Params mapping (resume session from the spawn journal, identity journal), the run's hand-off
// collection (the call ledger, teardown, exit without a hand-off) and the re-dispatch fast path. All 22 Go tests,
// by name; the one that reads the harness translator waits for HX1's implementation (skipped with its reason).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import * as capsule from '../../../execution/src/capsule/index.ts';
import * as harness from '../../../session/src/harness/index.ts';
import { newPi } from '../../../session/src/parse/index.ts';
import {
  ExitedError,
  assembleStepPrompt,
  capsuleReclaimed,
  materializeMarkerRel,
  newStepSpawnAdapter,
  type PromptParts,
} from '../../src/driver/prompt/index.ts';
import { treeHashSeams } from '../../src/driver/state/index.ts';
import type { driver } from '../../src/seams/index.ts';
import { GranularityToken, Link } from '../../../session/src/supervise/index.ts';
import * as stepcall from '../../src/stepcall/index.ts';
import {
  CaptureSpawner,
  appendLedgerHandoff,
  laneWorkflow,
  probeHandoffBody,
  probeStepHeader,
  sleep,
  spawnEnv,
  tempDir,
  writeCapsuleFile,
  writeExtLane,
  type Cleanup,
  type SpawnEnv,
} from './helpers.ts';

const bg = (): AbortSignal => new AbortController().signal;
const journalRel = capsule.DirRuntimeState + '/' + capsule.SpawnJournalFile;
const nowStamp = (): string => new Date().toISOString();

/** Whether HX1's translators are implemented on this branch (they are frozen stubs until HX1 lands). */
const hx1Ready = (() => {
  try {
    newPi(new Link('probe').tracker(1));
    return true;
  } catch (e) {
    return !(e instanceof Error && e.message.startsWith('unimplemented: '));
  }
})();

/** Go: grillDone — the post-grill capsule: the artifacts the next step reads by path convention. */
async function grillDone(capDir: string): Promise<void> {
  await writeCapsuleFile(capDir, 'artifacts/fix-memo.md', 'the micro-spec body');
  await writeCapsuleFile(capDir, 'artifacts/grill-qa.md', 'the q/a log');
  await writeCapsuleFile(capDir, 'artifacts/handoff-grill.md', 'handoff from grill: the micro-spec is at artifacts/fix-memo.md');
  await writeCapsuleFile(capDir, 'artifacts/steps/grill/s1/result.json', '{"wi_id":"wi_sp","step_id":"grill","spawn_n":1,"outcome":"completed","output":{}}');
}

async function lastJournal(capDir: string): Promise<capsule.SpawnJournalEntry> {
  const entries = await capsule.readSpawnJournal(capDir);
  assert.ok(entries.length > 0, 'the spawn journal has no line');
  return entries[entries.length - 1]!;
}

// ---------------------------------------------------------------------------
// Prompt assembly.

test('TestSpawnStepFreshPromptOmitsHandoff', { timeout: 20_000 }, async (t) => {
  const { ad, sp, capDir } = await spawnEnv(t);
  await grillDone(capDir);
  await writeCapsuleFile(capDir, 'artifacts/fix-summary.md', 'the fix summary');
  await ad.spawnStep(bg(), { stepID: 'verification', spawnN: 3 });
  const prompt = sp.last()[0].initialPrompt ?? '';
  assert.ok(prompt.includes('verification: build, lint, test'), 'the step definition (frontmatter stripped)');
  assert.ok(!prompt.includes('description: probe step'), 'the definition frontmatter is stripped');
  assert.ok(!prompt.includes('the fix summary'), 'a fresh prompt injects no artifact content');
  assert.ok(!prompt.includes('the micro-spec body') && !prompt.includes('Handoff from step'), 'a fresh prompt carries no hand-off');
  assert.ok(prompt.includes(probeStepHeader) && prompt.includes(probeHandoffBody), 'the step header and the hand-off body template');
});

test('TestLatestJournalTranscriptFiltersByStep', { timeout: 20_000 }, async (t) => {
  const { ad, capDir } = await spawnEnv(t);
  await writeCapsuleFile(
    capDir,
    journalRel,
    '{"spawn_n":1,"step_id":"review","transcript":"/t/review1.jsonl"}\n' +
      '{"spawn_n":2,"step_id":"code","transcript":"/t/code2.jsonl"}\n' +
      '{"spawn_n":3,"step_id":"verification","transcript":"/t/ver3.jsonl"}\n' +
      '{"spawn_n":4,"transcript":"/t/untagged4.jsonl"}\n' +
      '{"spawn_n":5,"step_id":"review","transcript":""}\n',
  );
  for (const [step, want] of [['review', '/t/review1.jsonl'], ['code', '/t/code2.jsonl'], ['verification', '/t/ver3.jsonl']] as const) {
    assert.equal((await ad.latestJournalEntry(step)).transcript, want, step);
  }
  assert.equal((await ad.latestJournalEntry('polish')).transcript ?? '', '', 'a step with no journal line answers no transcript');
});

test('TestSpawnStepResumeUsesJournal', { timeout: 20_000 }, async (t) => {
  const { ad, sp, capDir } = await spawnEnv(t);
  await writeCapsuleFile(capDir, 'artifacts/fix-summary.md', 'the fix summary');
  const liveT3 = join(capDir, 'session', 'live-t3.jsonl');
  await writeCapsuleFile(capDir, 'session/live-t3.jsonl', '{"t":"turn"}\n');
  await writeCapsuleFile(
    capDir,
    journalRel,
    '{"spawn_n":1,"step_id":"verification","transcript":"/old/t1.jsonl","work_item":"wi_sp"}\n' +
      `{"spawn_n":3,"step_id":"verification","transcript":"${liveT3}","work_item":"wi_sp"}\n`,
  );
  await ad.spawnStep(bg(), { stepID: 'verification', spawnN: 4, resume: true });
  const [p] = sp.last();
  assert.equal(p.resume, true);
  assert.equal(p.transcriptPath, liveT3);
  // a fresh derivation declares its own capsule-side session copy
  await ad.spawnStep(bg(), { stepID: 'verification', spawnN: 5 });
  const [p2] = sp.last();
  assert.equal(p2.resume, false, 'a fresh dispatch must not resume');
  assert.equal(p2.transcriptPath, join(capDir, capsule.DirSession, 'session-ab12cd34#4.jsonl'));
});

test('TestSpawnStepJournalCallback', { timeout: 20_000 }, async (t) => {
  const { ad, sp, capDir } = await spawnEnv(t);
  await writeCapsuleFile(capDir, 'artifacts/fix-summary.md', 's');
  await ad.spawnStep(bg(), { stepID: 'verification', spawnN: 7 });
  const [p] = sp.last();
  assert.ok(p.journal, 'spawn.Params must carry the journal callback');
  await p.journal(99, '2026-10-06T01:02:03Z');
  const raw = await readFile(join(capDir, capsule.DirRuntimeState, capsule.SpawnJournalFile), 'utf8');
  const line = JSON.parse(raw.trim()) as Record<string, unknown>;
  for (const [key, want] of Object.entries({
    work_item: 'wi_sp',
    pid: 99,
    spawn_n: 7,
    resume: false,
    transcript: p.transcriptPath,
    session_handle: 'ab12cd34',
  })) {
    assert.equal(line[key], want, key);
  }
  assert.equal(line['spawn_token'], 'ab12cd34#6');
  // the bytes are B3's SpawnJournalEntry (Go's json.Marshal of the struct): its field order, omitempty, one line
  assert.deepEqual(Object.keys(line), [
    'at', 'work_item', 'step_id', 'spawn_token', 'pid', 'started_at', 'session_handle', 'spawn_n', 'resume', 'transcript', 'harness', 'language',
  ]);
  assert.equal(line['harness'], 'pi');
  assert.equal(line['language'], 'en');
  assert.match(raw, /^\{"at":"[^"]+","work_item":"wi_sp","step_id":"verification","spawn_token":"ab12cd34#6","pid":99,"started_at":"2026-10-06T01:02:03Z",/);
  assert.ok(raw.endsWith('}\n') && raw.split('\n').length === 2);
});

test('TestSpawnStepInputFormErrors', { timeout: 20_000 }, async (t) => {
  const { ad, capDir } = await spawnEnv(t);
  await grillDone(capDir);
  await assert.rejects(ad.spawnStep(bg(), { stepID: 'nope', spawnN: 1 }), /step "nope" is not in the workflow bundle/);
  // a retired declared-input file's absence is no error: the step reads by path convention (polyforge#147)
  await rm(join(capDir, 'artifacts', 'grill-qa.md'));
  await ad.spawnStep(bg(), { stepID: 'fix', spawnN: 2 });
  // a missing step definition
  await rm(join(capDir, 'workflows', 'autopilot-x', 'steps', 'fix.md'));
  await assert.rejects(
    ad.spawnStep(bg(), { stepID: 'fix', spawnN: 2 }),
    (e: Error) =>
      e.message.startsWith(
        'driver: step definition for "fix" unreadable (expected steps/fix.md under the bundle, or ../_shared/steps/fix.md beside it): open ',
      ) && e.message.endsWith('fix.md: no such file or directory'),
  );
});

// ---------------------------------------------------------------------------
// The run: hand-off collection (workflow contract 4: the call ledger).

test('TestStepRunWaitCollectsTheLedgersHandoff', { timeout: 20_000 }, async (t) => {
  const { ad, sp, capDir } = await spawnEnv(t);
  const run = await ad.spawnStep(bg(), { stepID: 'verification', spawnN: 5 });
  await appendLedgerHandoff(capDir, 'verification', 5, stepcall.StatusFail);
  const res = await run.wait(bg());
  assert.equal((res.handoff as stepcall.Handoff | null)?.status, stepcall.StatusFail);
  assert.deepEqual([res.stepID, res.spawnN, res.wiID, res.handoffCall], ['verification', 5, 'wi_sp', 1]);
  assert.ok(res.submittedAt instanceof Date, "the ledger line's stamp");
  assert.ok(sp.last()[1].terminated(), 'the process is torn down once its hand-off is collected');
  await assert.rejects(readFile(join(capDir, 'artifacts', 'steps')), /ENOENT/, 'nothing is archived');
});

test('TestStepRunWaitIgnoresAnotherDispatchsHandoff', { timeout: 20_000 }, async (t) => {
  const { ad, sp, capDir } = await spawnEnv(t);
  const run = await ad.spawnStep(bg(), { stepID: 'verification', spawnN: 7 });
  await appendLedgerHandoff(capDir, 'verification', 4, stepcall.StatusDone);
  await appendLedgerHandoff(capDir, 'fix', 7, stepcall.StatusDone);
  sp.last()[1].setDone();
  await assert.rejects(run.wait(bg()), (e: unknown) => e instanceof ExitedError && e.spawnN === 7);
});

test('TestStepRunWaitHandoffLandingWhileWaiting', { timeout: 20_000 }, async (t) => {
  const { ad, capDir } = await spawnEnv(t);
  const run = await ad.spawnStep(bg(), { stepID: 'verification', spawnN: 8 });
  const late = (async () => {
    await sleep(8);
    await appendLedgerHandoff(capDir, 'verification', 8, stepcall.StatusDone);
  })();
  const res = await run.wait(bg());
  await late;
  assert.equal((res.handoff as stepcall.Handoff | null)?.status, stepcall.StatusDone);
});

test('TestStepRunWaitExitWithoutEnvelope', { timeout: 20_000 }, async (t) => {
  const { ad, sp, capDir } = await spawnEnv(t);
  await writeCapsuleFile(capDir, 'artifacts/fix-summary.md', 's');
  const run = await ad.spawnStep(bg(), { stepID: 'verification', spawnN: 6 });
  sp.last()[1].setDone(); // the process died before delivering anything
  await assert.rejects(run.wait(bg()), (e: unknown) => {
    assert.ok(e instanceof ExitedError);
    assert.deepEqual([e.step, e.spawnN, e.exitCode], ['verification', 6, -1]);
    assert.equal(e.message, 'driver: step verification spawn 6 exited without a result (code -1)');
    return true;
  });
});

test('TestStepRunWaitContextCancel', { timeout: 20_000 }, async (t) => {
  const { ad, sp, capDir } = await spawnEnv(t);
  await writeCapsuleFile(capDir, 'artifacts/fix-summary.md', 's');
  const run = await ad.spawnStep(bg(), { stepID: 'verification', spawnN: 9 });
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 6);
  await assert.rejects(run.wait(ac.signal), (e: unknown) => e === ac.signal.reason, 'a cancelled wait rejects with the reason');
  assert.ok(!sp.last()[1].terminated(), "a cancelled wait does not tear the handle down (the loop's error path owns that)");
});

test('TestSpawnAdapterConfigValidation', { timeout: 20_000 }, async (t) => {
  const capDir = await tempDir(t);
  await assert.rejects(newStepSpawnAdapter({}), /driver: spawn adapter without a work item id/);
  await assert.rejects(newStepSpawnAdapter({ wi: { id: 'w' } }), /driver: spawn adapter without a capsule dir/);
  await assert.rejects(newStepSpawnAdapter({ wi: { id: 'w', capsuleDir: capDir } }), /driver: spawn adapter without a runtime spawner/);
  await assert.rejects(
    newStepSpawnAdapter({ wi: { id: 'w', capsuleDir: capDir }, spawner: new CaptureSpawner() }),
    /driver: spawn adapter without a bundle name or dir/,
  );
  // the defaults: the bundle dir under the capsule, the envelope poll
  const ad = await newStepSpawnAdapter({
    wi: { id: 'w', capsuleDir: capDir, bundleName: 'b' },
    spawner: new CaptureSpawner(),
    workflow: await laneWorkflowOfProbe(t),
  });
  assert.equal(ad.bundleDir, join(capDir, 'workflows', 'b'));
  assert.equal(ad.pollIntervalMs, 200);
});

async function laneWorkflowOfProbe(t: Cleanup) {
  const d = await tempDir(t);
  await writeExtLane(d, {});
  return laneWorkflow(join(d, 'workflows', 'autopilot-x'));
}

// ---------------------------------------------------------------------------
// Journal torn-tail repair (astra r2 #2).

test('TestAppendSpawnJournalRepairsTornTail', { timeout: 20_000 }, async (t) => {
  const { ad, capDir } = await spawnEnv(t);
  const jpath = join(capDir, capsule.DirRuntimeState, capsule.SpawnJournalFile);
  await writeCapsuleFile(capDir, journalRel, '{"spawn_n":7}\n{"spawn_n":8, "trans'); // torn: no trailing newline
  await ad.appendSpawnJournal({ workItemID: 'wi_sp', spawnN: 9, transcriptPath: 't' }, 'code', 's9', '', 4242, nowStamp());
  const lines = (await readFile(jpath, 'utf8')).replace(/\n+$/, '').split('\n');
  assert.equal(lines.length, 3, 'torn tail + repair + record');
  assert.equal(lines[0], '{"spawn_n":7}', 'the first record survives the repair verbatim');
  assert.equal((JSON.parse(lines[2]!) as { spawn_n: number }).spawn_n, 9, 'the appended record is its own parsable line');
  assert.equal(await capsule.spawnJournalMaxN(capDir), 9, 'after repair the ledger seeds 9');
});

// ---------------------------------------------------------------------------
// Resume, retry and reference.

test('TestSpawnStepFreshRetryCarriesPreviousTranscriptAsReference', { timeout: 20_000 }, async (t) => {
  const { ad, sp, capDir } = await spawnEnv(t);
  await writeCapsuleFile(capDir, 'artifacts/fix-summary.md', 'the fix summary');
  const prev = join(capDir, 'session', 'prev.jsonl');
  await writeCapsuleFile(capDir, 'session/prev.jsonl', '{"t":"turn"}\n');
  await writeCapsuleFile(capDir, journalRel, `{"spawn_n":3,"step_id":"verification","transcript":"${prev}","work_item":"wi_sp"}\n`);
  await ad.spawnStep(bg(), { stepID: 'verification', spawnN: 4, fresh: true });
  const [p] = sp.last();
  assert.equal(p.resume, false, 'a fresh retry must not resume the old conversation');
  assert.notEqual(p.transcriptPath, prev, 'a fresh retry declares its own new transcript');
  assert.ok(p.initialPrompt!.includes('Previous attempt (read-only reference)') && p.initialPrompt!.includes(prev));
  // an unreadable previous transcript is omitted, never an error
  await rm(prev);
  await ad.spawnStep(bg(), { stepID: 'verification', spawnN: 5, fresh: true });
  assert.ok(!sp.last()[0].initialPrompt!.includes('read-only reference'));
});

test('TestSpawnStepNeverResumesOrReferencesAnotherStepsTranscript', { timeout: 20_000 }, async (t) => {
  const { ad, sp, capDir } = await spawnEnv(t);
  await writeCapsuleFile(capDir, 'artifacts/fix-summary.md', 'the fix summary');
  const own = join(capDir, 'session', 'own.jsonl');
  const foreign = join(capDir, 'session', 'foreign.jsonl');
  await writeCapsuleFile(capDir, 'session/own.jsonl', '{"t":"turn"}\n');
  await writeCapsuleFile(capDir, 'session/foreign.jsonl', '{"t":"turn"}\n');
  await writeCapsuleFile(
    capDir,
    journalRel,
    `{"spawn_n":1,"step_id":"verification","transcript":"${own}"}\n{"spawn_n":2,"step_id":"other","transcript":"${foreign}"}\n`,
  );
  await ad.spawnStep(bg(), { stepID: 'verification', spawnN: 3, resume: true });
  let [p] = sp.last();
  assert.equal(p.resume, true);
  assert.equal(p.transcriptPath, own);
  await ad.spawnStep(bg(), { stepID: 'verification', spawnN: 4, fresh: true });
  [p] = sp.last();
  assert.ok(!p.resume && p.transcriptPath !== foreign && !p.initialPrompt!.includes(foreign) && p.initialPrompt!.includes(own));
});

test('TestSpawnStepResumeWithoutReadableTranscriptDegradesToFresh', { timeout: 20_000 }, async (t) => {
  const { ad, sp, capDir } = await spawnEnv(t);
  await writeCapsuleFile(capDir, 'artifacts/fix-summary.md', 's');
  await writeCapsuleFile(capDir, journalRel, '{"spawn_n":3,"step_id":"verification","transcript":"/does/not/exist.jsonl","work_item":"wi_sp"}\n');
  await ad.spawnStep(bg(), { stepID: 'verification', spawnN: 4, resume: true });
  assert.equal(sp.last()[0].resume, false, 'an unreadable transcript cannot be resumed');
});

test('TestSpawnStepResumeWithoutJournalLineDegradesToFresh', { timeout: 20_000 }, async (t) => {
  for (const [name, journal] of [
    ['other-step-only', '{"spawn_n":3,"step_id":"other","transcript":"/t/o.jsonl"}\n{"spawn_n":4,"transcript":"/t/untagged.jsonl"}\n'],
    ['no-journal', ''],
  ] as const) {
    await t.test(name, async (t) => {
      const { ad, sp, capDir } = await spawnEnv(t);
      await writeCapsuleFile(capDir, 'artifacts/fix-summary.md', 's');
      if (journal !== '') await writeCapsuleFile(capDir, journalRel, journal);
      await ad.spawnStep(bg(), { stepID: 'verification', spawnN: 4, resume: true });
      const [p] = sp.last();
      assert.ok(!p.resume && !p.transcriptPath!.includes('/t/'), 'a fresh dispatch');
    });
  }
});

/** Go: rewindStepSpawn — the rewind re-entry shape the driver hands the adapter. */
const rewindStepSpawn = (h: string): driver.StepSpawn => ({ stepID: 'verification', spawnN: 3, resume: true, harness: h });

test('TestSpawnStepRewindReentryResumesAndDegrades', { timeout: 30_000 }, async (t) => {
  const id = '01234567-89ab-cdef-0123-456789abcdef';
  const claudeEnv = async (env: SpawnEnv): Promise<void> => {
    env.ad.claudeConfigDir = join(env.capDir, 'claude-config');
  };
  await t.test('pi transcript continues', async (t) => {
    const { ad, sp, capDir } = await spawnEnv(t);
    const prev = join(capDir, 'session', 'prev-light.jsonl');
    await writeCapsuleFile(capDir, 'session/prev-light.jsonl', '{"t":"turn"}\n');
    await writeCapsuleFile(capDir, journalRel, `{"spawn_n":2,"step_id":"verification","transcript":"${prev}","harness":"pi","work_item":"wi_sp"}\n`);
    await ad.spawnStep(bg(), rewindStepSpawn(''));
    const [p] = sp.last();
    assert.ok(p.resume && p.transcriptPath === prev, 'the rewind re-entry resumes the previous pi transcript');
    assert.ok(!p.initialPrompt!.includes('# Rewind input') && !p.initialPrompt!.includes('the verdict in full'));
    await p.journal!(99, nowStamp());
    const e = await lastJournal(capDir);
    assert.ok(e.resume && e.transcript === prev, 'the journal records the resume');
  });
  await t.test('claude native session continues', async (t) => {
    const env = await spawnEnv(t);
    const { ad, sp, capDir } = env;
    await claudeEnv(env);
    await writeCapsuleFile(capDir, `claude-config/projects/${harness.claudeProjectDirName(capDir)}/${id}.jsonl`, '{"t":"turn"}\n');
    await writeCapsuleFile(
      capDir,
      journalRel,
      `{"spawn_n":2,"step_id":"verification","transcript":"${join(capDir, 'session', 'prev-claude.jsonl')}","harness":"claude","harness_session":"${id}","work_item":"wi_sp"}\n`,
    );
    await ad.spawnStep(bg(), rewindStepSpawn('claude'));
    const [p] = sp.last();
    assert.ok(p.resume && p.harnessSession === id, 'the rewind re-entry resumes the previous claude session');
    await p.journal!(99, nowStamp());
    const e = await lastJournal(capDir);
    assert.ok(e.resume && e.harness_session === id, 'the journal records the resumed native session');
  });
  await t.test('other harness degrades fresh with reference', async (t) => {
    const env = await spawnEnv(t);
    const { ad, sp, capDir } = env;
    await claudeEnv(env);
    await writeCapsuleFile(capDir, `claude-config/projects/${harness.claudeProjectDirName(capDir)}/${id}.jsonl`, '{"t":"turn"}\n');
    const prev = join(capDir, 'session', 'prev-claude.jsonl');
    await writeCapsuleFile(capDir, journalRel, `{"spawn_n":2,"step_id":"verification","transcript":"${prev}","harness":"claude","harness_session":"${id}","work_item":"wi_sp"}\n`);
    // the re-entry runs on pi: a claude session cannot be resumed there
    await ad.spawnStep(bg(), rewindStepSpawn(''));
    const [p] = sp.last();
    assert.equal(p.resume, false);
    // the reference is the capsule copy the adapter made from the native session first
    assert.ok(p.initialPrompt!.includes('Previous attempt (read-only reference)') && p.initialPrompt!.includes(prev));
    assert.equal(await readFile(prev, 'utf8'), '{"t":"turn"}\n');
    await p.journal!(99, nowStamp());
    assert.equal((await lastJournal(capDir)).resume, false, 'the fallback is recorded fresh');
  });
  await t.test('claude session gone degrades fresh with reference', async (t) => {
    const env = await spawnEnv(t);
    const { ad, sp, capDir } = env;
    await claudeEnv(env);
    const prev = join(capDir, 'session', 'prev-claude.jsonl');
    await writeCapsuleFile(capDir, 'session/prev-claude.jsonl', '{"t":"turn"}\n');
    await writeCapsuleFile(capDir, journalRel, `{"spawn_n":2,"step_id":"verification","transcript":"${prev}","harness":"claude","harness_session":"${id}","work_item":"wi_sp"}\n`);
    await ad.spawnStep(bg(), rewindStepSpawn('claude'));
    const [p] = sp.last();
    assert.ok(!p.resume && p.harnessSession !== id, 'a gone native session cannot be resumed');
    assert.ok(p.initialPrompt!.includes('Previous attempt (read-only reference)') && p.initialPrompt!.includes(prev));
    await p.journal!(99, nowStamp());
    assert.equal((await lastJournal(capDir)).resume, false);
  });
  await t.test('pi transcript gone degrades fresh', async (t) => {
    const { ad, sp, capDir } = await spawnEnv(t);
    await writeCapsuleFile(capDir, journalRel, '{"spawn_n":2,"step_id":"fix","transcript":"/does/not/exist.jsonl","harness":"pi","work_item":"wi_sp"}\n');
    await ad.spawnStep(bg(), rewindStepSpawn(''));
    const [p] = sp.last();
    assert.ok(!p.resume && !p.transcriptPath!.includes('/does/not/'));
    assert.ok(!p.initialPrompt!.includes('read-only reference'));
    await p.journal!(99, nowStamp());
    assert.equal((await lastJournal(capDir)).resume, false);
  });
});

test('TestSpawnStepWiresHarnessTranslatorOntoTheLink', { timeout: 20_000, skip: hx1Ready ? false : 'HX1 translators (newPi/newClaude) not implemented on this branch yet' }, async (t) => {
  const capDir = await tempDir(t);
  await writeExtLane(capDir, {});
  const sp = new CaptureSpawner();
  const link = new Link('wi_sp');
  const ad = await newStepSpawnAdapter({
    wi: { id: 'wi_sp', capsuleDir: capDir, bundleName: 'autopilot-x', sessionHandle: 'ab12cd34' },
    workflow: await laneWorkflow(join(capDir, 'workflows', 'autopilot-x')),
    spawner: sp,
    link,
    pollIntervalMs: 2,
  });
  const run = await ad.spawnStep(bg(), { stepID: 'grill', spawnN: 1 });
  const [p, h] = sp.last();
  assert.ok(p.onRecord && p.onExit, 'the dispatch hands the spawner its record tap and exit callback');
  const meta = run.meta();
  assert.deepEqual([meta.harness, meta.granularity, meta.pid], ['pi', GranularityToken, 4242]);
  const tr = link.tracker(1);
  p.onRecord('{"type":"extension_ui_request"}');
  let s = tr.snapshot(new Date());
  assert.deepEqual([s.workSignals, s.noiseCount], [0, 1], 'UI noise does not count as work');
  p.onRecord('{"type":"turn_start"}');
  p.onRecord('{"type":"agent_end","messages":[{"role":"assistant","stopReason":"error","errorMessage":"401 unauthorized"}]}');
  p.onExit({ code: 1, signal: '', stderrTail: 'fatal: auth failed', stderrIncomplete: false, stdoutIncomplete: false });
  s = tr.snapshot(new Date());
  assert.ok(s.turnError && s.exit !== null && s.exit.code === 1, 'the tracker holds the error turn and the exit');
  h.setDone();
  await assert.rejects(run.wait(bg()), (e: unknown) => e instanceof ExitedError && e.turnError && e.lastError.includes('401'));
  // (Go also checks classifyWaitFailureWith → FailExitModel: the classification is D2c's)
});

test('TestPromptBindsCapsuleRelativePathsToAbsoluteRoot', { timeout: 5_000 }, () => {
  const root = '/ws/capsules/demo-1';
  const prompt = assembleStepPrompt({ wiID: 'wi_x', stepID: 'root-cause', spawnN: 1, capsuleRoot: root, definition: 'Write `artifacts/root-cause.md`.' });
  for (const want of [
    'Capsule root: `' + root + '`',
    'resolves against this root, NEVER against your current working directory',
    '`artifacts/<name>` means `' + root + '/artifacts/<name>`',
  ]) {
    assert.ok(prompt.includes(want), want);
  }
  assert.ok(prompt.indexOf('Capsule root:') < prompt.indexOf('# Step definition'), 'the anchor precedes the step definition');
});

// ---------------------------------------------------------------------------
// The re-dispatch fast path.

function stubTreeHash(t: Cleanup, fn: (root: string) => Promise<string>): void {
  const old = treeHashSeams.fn;
  treeHashSeams.fn = fn;
  t.after(() => {
    treeHashSeams.fn = old;
  });
}

async function fastPathEnv(t: Cleanup): Promise<SpawnEnv & { prev: string }> {
  const env = await spawnEnv(t);
  await writeCapsuleFile(env.capDir, 'artifacts/fix-summary.md', 's');
  const prev = join(env.capDir, 'session', 'prev.jsonl');
  await writeCapsuleFile(env.capDir, 'session/prev.jsonl', '{"t":"turn"}\n');
  await writeCapsuleFile(env.capDir, journalRel, `{"spawn_n":3,"step_id":"verification","transcript":"${prev}","harness":"pi","work_item":"wi_sp"}\n`);
  return { ...env, prev };
}

function assertContinueInPlace(prompt: string, ref: string): void {
  for (const want of ['Previous attempt (read-only reference)', 'byte-identical', 'continue the previous attempt', 'transcript tail', 'environment setup', ref]) {
    assert.ok(prompt.includes(want), `the fast-path prompt misses ${want}`);
  }
  assert.ok(!prompt.includes("start this attempt's work from scratch"), 'the fast-path prompt still carries the start-from-scratch wording');
}

function assertColdStartReference(prompt: string, ref: string): void {
  assert.ok(prompt.includes(ref) && prompt.includes("start this attempt's work from scratch"), "today's from-scratch reference");
}

test('TestAssembleStepPromptContinueInPlace', { timeout: 5_000 }, () => {
  const base: PromptParts = { wiID: 'wi_x', stepID: 'fix', spawnN: 2, capsuleRoot: '/c', definition: 'do it', reference: '/c/session/prev.jsonl' };
  assertContinueInPlace(assembleStepPrompt({ ...base, continueInPlace: true }), '/c/session/prev.jsonl');
  assertColdStartReference(assembleStepPrompt(base), '/c/session/prev.jsonl');
});

test('TestSpawnStepFastPathDecision', { timeout: 30_000 }, async (t) => {
  const h1 = async () => 'h1';
  const cases: { name: string; hash: (root: string) => Promise<string>; marker?: string; sp: driver.StepSpawn; fast: boolean; resume?: boolean }[] = [
    { name: 'fresh retry with matching hash continues in place', hash: h1, sp: { fresh: true, recordedTreeHash: 'h1', retryTriggered: true }, fast: true },
    {
      name: "the same claim's marker before the attempt continues in place",
      hash: h1,
      marker: '2026-01-01T00:00:00Z',
      sp: { fresh: true, recordedTreeHash: 'h1', retryTriggered: true, recordedAttemptAt: '2026-01-02T00:00:00Z' },
      fast: true,
    },
    {
      name: "a re-claimed capsule keeps today's wording",
      hash: h1,
      marker: '2026-01-03T00:00:00Z',
      sp: { fresh: true, recordedTreeHash: 'h1', retryTriggered: true, recordedAttemptAt: '2026-01-02T00:00:00Z' },
      fast: false,
    },
    {
      name: 'degraded resume with matching hash continues in place',
      hash: h1,
      sp: { resume: true, harness: harness.Claude, recordedTreeHash: 'h1', retryTriggered: true },
      fast: true,
      resume: false,
    },
    { name: "hash mismatch keeps today's wording", hash: async () => 'h2', sp: { fresh: true, recordedTreeHash: 'h1', retryTriggered: true }, fast: false },
    { name: "missing recorded hash keeps today's wording", hash: h1, sp: { fresh: true, retryTriggered: true }, fast: false },
    { name: "an answer continuation keeps today's wording", hash: h1, sp: { fresh: true, recordedTreeHash: 'h1', retryTriggered: false }, fast: false },
    {
      name: "a hash error keeps today's wording",
      hash: async () => {
        throw new Error('boom');
      },
      sp: { fresh: true, recordedTreeHash: 'h1', retryTriggered: true },
      fast: false,
    },
  ];
  for (const c of cases) {
    await t.test(c.name, async (t) => {
      const { ad, sp, capDir, prev } = await fastPathEnv(t);
      if (c.marker) await writeCapsuleFile(capDir, materializeMarkerRel, `{"bundle_name":"b","targets":["x"],"completed_at":"${c.marker}"}`);
      stubTreeHash(t, c.hash);
      await ad.spawnStep(bg(), { stepID: 'verification', spawnN: 4, ...c.sp });
      const [p] = sp.last();
      assert.equal(p.resume, false, 'a new conversation');
      if (c.fast) assertContinueInPlace(p.initialPrompt!, prev);
      else assertColdStartReference(p.initialPrompt!, prev);
    });
  }
});

test('TestCapsuleReclaimed', { timeout: 20_000 }, async (t) => {
  const cases: [string, string, string, boolean][] = [
    ['no recorded stamp is not a re-claim', '', '2026-01-01T00:00:00Z', false],
    ['marker before the attempt is the same claim', '2026-01-02T00:00:00Z', '2026-01-01T00:00:00Z', false],
    ['marker after the attempt is a re-claim', '2026-01-02T00:00:00Z', '2026-01-03T00:00:00Z', true],
    ['missing marker fails closed', '2026-01-02T00:00:00Z', '', true],
    ['unparsable marker fails closed', '2026-01-02T00:00:00Z', 'not-a-stamp', true],
  ];
  for (const [name, recordedAt, marker, want] of cases) {
    await t.test(name, async (t) => {
      const root = await tempDir(t);
      await mkdir(root, { recursive: true });
      if (marker !== '') await writeCapsuleFile(root, materializeMarkerRel, `{"bundle_name":"b","targets":["x"],"completed_at":"${marker}"}`);
      assert.equal(await capsuleReclaimed(root, recordedAt), want);
    });
  }
});
