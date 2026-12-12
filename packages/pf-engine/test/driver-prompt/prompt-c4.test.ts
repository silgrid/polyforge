// Workflow contract 4's prompt (polyforge#286 dev.29 D2b, gate G1 / R11): ports of prompt_c4_test.go. The two
// snapshot tests assemble the prompt from the Go side's language-neutral inputs (dev.28's driver testdata, kept as
// conformance/corpus/dev28/go-testdata/driver/testdata/prompt_c4{,_zh-CN}.input.json: the capsule tree before the
// dispatch, the work item, the live language, the StepSpawn and the verified capability) and compare it byte for byte
// with the Go snapshot (.golden, the capsule root normalized to <capsule>).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import * as capsule from '../../../execution/src/capsule/index.ts';
import type { driver } from '../../src/seams/index.ts';
import {
  continuationHeading,
  definitionHeading,
  dispatchHeading,
  languageInstructionEN,
  languageInstructionZhCN,
  newStepSpawnAdapter,
  piNoSubagents,
  skillHeading,
} from '../../src/driver/prompt/index.ts';
import {
  CaptureSpawner,
  extDef,
  goDriverTestdata,
  laneWorkflow,
  reloadWorkflow,
  spawnEnv,
  tempDir,
  writeCapsuleFile,
  type Cleanup,
} from './helpers.ts';

/** Go: topHeadings — the prompt's level-1 headings in order (fenced blocks skipped). */
export function topHeadings(prompt: string): string[] {
  const out: string[] = [];
  let fenced = false;
  for (const line of prompt.split('\n')) {
    if (line.startsWith('```') || line.startsWith('~~~')) {
      fenced = !fenced;
      continue;
    }
    if (!fenced && line.startsWith('# ')) out.push(line);
  }
  return out;
}

/** One R11 input document (prompt_c4_inputs_test.go promptInputs). */
interface PromptInputs {
  golden: string;
  normalize: Record<string, string>;
  work_item: { id: string; bundle_name: string; session_handle: string };
  language: string;
  spawn: Record<string, unknown>;
  capability: { pi_subagents: boolean };
  capsule: Record<string, string>;
}

/** The Go StepSpawn JSON (field names as in Go) as the TS StepSpawn. */
function stepSpawnOf(j: Record<string, unknown>): driver.StepSpawn {
  const order = j['StepOrder'] as Record<string, unknown>[] | null;
  const params = j['Params'] as Record<string, string> | null;
  return {
    stepID: j['StepID'] as string,
    wiID: j['WIID'] as string,
    stepOrder: order === null ? null : order.map((l) => ({
      id: l['ID'] as string,
      gate: l['Gate'] as boolean,
      onFail: l['OnFail'] as string,
      waivable: l['Waivable'] as boolean,
      skipped: l['Skipped'] as boolean,
      last: l['Last'] as boolean,
    })),
    spawnN: j['SpawnN'] as number,
    model: j['Model'] as string,
    effort: j['Effort'] as string,
    candidate: j['Candidate'] as string,
    harness: j['Harness'] as string,
    round: j['Round'] as number,
    toolWindowMs: (j['ToolWindow'] as number) / 1e6,
    resume: j['Resume'] as boolean,
    rewindResume: j['RewindResume'] as boolean,
    fresh: j['Fresh'] as boolean,
    priorEndedWithoutResult: j['PriorEndedWithoutResult'] as boolean,
    recordedTreeHash: j['RecordedTreeHash'] as string,
    retryTriggered: j['RetryTriggered'] as boolean,
    recordedAttemptAt: j['RecordedAttemptAt'] as string,
    ownerMessages: j['OwnerMessages'] as capsule.AskLine[] | null,
    messageResume: j['MessageResume'] as boolean,
    params: params === null ? null : new Map(Object.entries(params)),
  };
}

/**
 * Replays one R11 input: the capsule tree materialized (with <capsule> the real root), the adapter over a capturing
 * spawner that hands the recorded capability to the prompt callback, one SpawnStep. Answers the prompt the
 * dispatch reached the runtime with, the capsule root, and the parsed input.
 */
async function replayC4(t: Cleanup, name: string): Promise<{ prompt: string; capDir: string; inp: PromptInputs }> {
  const inp = JSON.parse(await readFile(join(goDriverTestdata, name + '.input.json'), 'utf8')) as PromptInputs;
  assert.equal(inp.golden, name + '.golden');
  const capDir = await tempDir(t);
  for (const [rel, content] of Object.entries(inp.capsule)) {
    await writeCapsuleFile(capDir, rel, content.replaceAll('<capsule>', capDir));
  }
  const sp = new CaptureSpawner();
  sp.capability = { piSubagents: inp.capability.pi_subagents };
  const bundleDir = join(capDir, 'workflows', inp.work_item.bundle_name);
  const ad = await newStepSpawnAdapter({
    wi: { id: inp.work_item.id, capsuleDir: capDir, bundleName: inp.work_item.bundle_name, sessionHandle: inp.work_item.session_handle },
    workflow: await laneWorkflow(bundleDir),
    spawner: sp,
    pollIntervalMs: 2,
    language: inp.language === '' ? null : () => inp.language,
  });
  await ad.spawnStep(new AbortController().signal, stepSpawnOf(inp.spawn));
  const [p] = sp.last();
  return { prompt: p.initialPrompt ?? '', capDir, inp };
}

/** Go: assertPromptSnapshot — the whole prompt, the capsule root normalized, equals testdata/<name> byte for byte. */
async function assertPromptSnapshot(prompt: string, capDir: string, name: string): Promise<void> {
  const got = Buffer.from(prompt.replaceAll(capDir, '<capsule>'), 'utf8');
  const want = await readFile(join(goDriverTestdata, name));
  if (!got.equals(want)) {
    assert.equal(got.toString('utf8'), want.toString('utf8'), `the prompt differs from the Go snapshot ${name}`);
    assert.fail(`the prompt's bytes differ from the Go snapshot ${name}`);
  }
}

/** Go: assertLanguageSentence — part 1 carries want, the prompt carries no other language's. */
function assertLanguageSentence(prompt: string, want: string, other: string): void {
  const cut = prompt.indexOf('# Prohibited actions');
  assert.ok(cut >= 0, 'the prompt has no prohibited actions part');
  assert.ok(prompt.slice(0, cut).includes(want), 'part 1 lacks the language instruction');
  assert.ok(!prompt.includes(other), "the prompt carries the other language's instruction");
}

test('TestPromptIsTheSixFixedParts', { timeout: 20_000 }, async (t) => {
  const { prompt, capDir } = await replayC4(t, 'prompt_c4');
  await assertPromptSnapshot(prompt, capDir, 'prompt_c4.golden');
  const want = [dispatchHeading, '# Prohibited actions', '# How a step runs (probe)', '# The hand-off body (probe)', definitionHeading, skillHeading, continuationHeading];
  assert.deepEqual(topHeadings(prompt), want);
  const part1 = prompt.slice(0, prompt.indexOf('# Prohibited actions'));
  for (const fact of [
    'You are step `fix` of polyforge work item `wi_sp`: round 2, dispatch 4',
    'Capsule root: `' + capDir + '`',
    'Raw downloads (CI artifacts, traces, screenshots and video bundles) go under `' + capsule.DirDownloads + '/`',
    piNoSubagents,
  ]) {
    assert.ok(part1.includes(fact), `part 1 lacks the dispatch fact ${fact}`);
  }
  const part6 = prompt.slice(prompt.indexOf(continuationHeading));
  for (const w of ['## Owner messages', 'keep the tests', '## Your previous turn ended without `pf step handoff`']) {
    assert.ok(part6.includes(w), `part 6 lacks ${w}`);
  }
  for (const gone of ['a recalled memory', '# Inputs', '# Verify first', '# Output schema', '# Result delivery', 'pf result submit', 'envelope', 'Context policy', '# Project memory']) {
    assert.ok(!prompt.includes(gone), `the prompt carries ${gone}, which contract 4 removed`);
  }
  assertLanguageSentence(prompt, languageInstructionEN, languageInstructionZhCN);
});

test('TestPromptLanguageInstructionZhCN', { timeout: 20_000 }, async (t) => {
  const { prompt, capDir, inp } = await replayC4(t, 'prompt_c4_zh-CN');
  assert.equal(inp.language, 'zh-CN');
  assertLanguageSentence(prompt, languageInstructionZhCN, languageInstructionEN);
  await assertPromptSnapshot(prompt, capDir, 'prompt_c4_zh-CN.golden');
});

/** Go: c4PromptEnv — the probe lane with a skill on fix and fix's definition including the sub-agent rules. */
async function c4PromptEnv(t: Cleanup) {
  const env = await spawnEnv(t);
  const { capDir } = env;
  await writeCapsuleFile(capDir, 'workflows/_shared/build_subagents.md', 'Dispatch sub-agents for independent units.');
  await writeCapsuleFile(capDir, 'workflows/autopilot-x/steps/fix.md', extDef('fix', 'fix: implement the micro-spec\n{{build_subagents}}'));
  await writeCapsuleFile(
    capDir,
    'workflows/_shared/skills/tidy.md',
    '---\nname: tidy\ndescription: tidy\ncommands: [pf-run]\n---\n\n1. Run `pf-run --json --out artifacts/run/result.json` as written.\n',
  );
  const lane = join(capDir, 'workflows', 'autopilot-x', 'workflow.yaml');
  const raw = await readFile(lane, 'utf8');
  await writeCapsuleFile(capDir, 'workflows/autopilot-x/workflow.yaml', raw.replace('  - id: fix\n', '  - id: fix\n    skill: tidy\n'));
  await reloadWorkflow(env);
  return env;
}

test('TestPromptPartsOfAFirstDispatch', { timeout: 20_000 }, async (t) => {
  const { ad, sp } = await c4PromptEnv(t);
  await ad.spawnStep(new AbortController().signal, { stepID: 'grill', spawnN: 1, round: 1, harness: 'claude' });
  const [p] = sp.last();
  assert.deepEqual(topHeadings(p.initialPrompt ?? ''), [dispatchHeading, '# Prohibited actions', '# How a step runs (probe)', '# The hand-off body (probe)', definitionHeading]);
  assert.ok(!(p.initialPrompt ?? '').includes(piNoSubagents), 'a claude dispatch of a step without the sub-agent rules carries no pi fact');
});

test('TestPromptStepHeaderMissingFailsTheDispatch', { timeout: 20_000 }, async (t) => {
  const { ad, capDir } = await c4PromptEnv(t);
  await rm(join(capDir, 'workflows', '_shared', 'handoff.md'));
  await assert.rejects(ad.spawnStep(new AbortController().signal, { stepID: 'grill', spawnN: 1 }), /step header _shared\/handoff\.md/);
});
