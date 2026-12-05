// The prompt's other shapes (polyforge#286 dev.29 D2b): the c4 snapshots pin one full first-dispatch-with-continuation
// prompt; these pin the rest of assembleStepPrompt and the leaves the adapter shares with the relay — ports of the
// adapter- and leaf-level Go tests in w47_step_order_prompt_test.go (TestW47DispatchHeaderRestatesStepOrder),
// w78_params_test.go (TestW78SpawnParamsPrompt, TestW78ResumeParamsChanged, TestW78ResumePiSubagentsCapability),
// toggle_contract_test.go, w82_ewr_toolnames_test.go and relay_test.go (TestOwnerMessageTextGuardsSlashAndCarriesTheMarker,
// TestDeliveryWatchProofs, TestOwnerMessagesPromptForms). Their Driver-driven siblings are D2c's / D2d's.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { readSpawnJournal, type AskLine } from '@polyforge/pf-core/capsule';
import * as harness from '@polyforge/pf-core/harness';
import * as workflow from '@polyforge/pf-core/workflow';
import {
  assembleStepPrompt,
  confirmedLifecycle,
  confirmedUser,
  dispatchHeading,
  markerKeys,
  newDeliveryWatch,
  newStepSpawnAdapter,
  ownerMessageText,
  piCapabilityFact,
  renderOwnerMessages,
  type PromptParts,
} from '../../src/driver/prompt/index.ts';
import type { driver } from '../../src/seams/index.ts';
import { messageMarker, messageText } from '../../src/spawn/index.ts';
import {
  CaptureSpawner,
  capsuleWithShippedBundle,
  extDef,
  laneWorkflow,
  shippedWorkflowsDir,
  spawnEnv,
  tempDir,
  writeAt,
  writeCapsuleFile,
  writeStepHeader,
  type Cleanup,
} from './helpers.ts';

const bg = (): AbortSignal => new AbortController().signal;

// ---------------------------------------------------------------------------
// The step order (polyforge#47 AC1).

const w47Order: driver.StepOrderLine[] = [
  { id: 'build', gate: false, onFail: '', waivable: false, skipped: false, last: false },
  { id: 'review', gate: true, onFail: 'build', waivable: true, skipped: false, last: false },
  { id: 'publish', gate: false, onFail: '', waivable: false, skipped: false, last: true },
  { id: 'merge', gate: false, onFail: '', waivable: false, skipped: true, last: false },
];

test('TestW47DispatchHeaderRestatesStepOrder', { timeout: 5_000 }, () => {
  for (const tc of [
    { lang: '', want: ['1. `build`\n', '2. `review` (gate, fail rewinds to `build`, waivable)\n', '3. `publish` (last step)\n', '4. `merge` (skipped)\n'] },
    { lang: 'zh-CN', want: ['1. `build`\n', '2. `review`（gate，fail 回退到 `build`，可放行）\n', '3. `publish`（最后一步）\n', '4. `merge`（已跳过）\n'] },
  ]) {
    const base: PromptParts = { wiID: 'wi_x', stepID: 'publish', spawnN: 1, round: 1, capsuleRoot: '/ws/capsules/demo-47', language: tc.lang, definition: 'Do the step.' };
    const prompt = assembleStepPrompt({ ...base, stepHeader: 'How a step runs.', stepOrder: w47Order });
    const flat = prompt.split(/\s+/).join(' ');
    for (const want of tc.want) assert.ok(prompt.includes(want), `lang ${tc.lang}: ${want}`);
    assert.ok(flat.includes('as it stands for this dispatch') && flat.includes('artifacts/handoff.md'));
    const idx = prompt.indexOf('4. `merge`');
    assert.ok(idx >= 0 && idx < prompt.indexOf('# Step definition'), 'the order rides the dispatch part');
    const bare = assembleStepPrompt(base);
    assert.ok(!bare.includes('step order') && !bare.includes('步骤顺序'), 'no StepOrder, no order section');
  }
});

// ---------------------------------------------------------------------------
// The pi capability fact (owner ruling Q3) and the EWR reminder (polyforge#82).

test('TestPiCapabilityFactOnlyTargetsPi', { timeout: 5_000 }, () => {
  const on = piCapabilityFact({ piSubagents: true });
  for (const want of ['agent: "worker"', 'one task at a time', 'replaces the one stated in any earlier dispatch', 'the capability the runtime verified']) {
    assert.ok(on.includes(want), want);
  }
  const off = piCapabilityFact({ piSubagents: false });
  for (const want of ['`implemented_by: main`', 'do not dispatch a worker', 'replaces the one stated in any earlier dispatch', 'the capability the runtime verified']) {
    assert.ok(off.includes(want), want);
  }
  assert.ok(!off.includes('agent: "worker"'));
});

/** Go: w82ToolNamesSection — the shipped step header's `## Tool names` section body. */
async function toolNamesSection(): Promise<string | null> {
  const raw = await readFile(join(shippedWorkflowsDir, '_shared', 'step-header.md'), 'utf8');
  const body: string[] = [];
  let inside = false;
  for (const ln of raw.split('\n')) {
    if (ln.startsWith('## ')) {
      if (inside) break;
      inside = ln.trim() === '## Tool names';
      continue;
    }
    if (inside) body.push(ln);
  }
  return inside || body.length > 0 ? body.join('\n').trim() : null;
}

test('TestW82EwrReminderCarriesToolNameCorrection', { timeout: 20_000 }, async (t) => {
  const { ad, sp } = await spawnEnv(t);
  await ad.spawnStep(bg(), { stepID: 'grill', wiID: 'wi_sp', spawnN: 1, harness: harness.Pi });
  const [p1] = sp.last();
  await writeAt(p1.transcriptPath!, '{"type":"user"}\n');
  await ad.appendSpawnJournal(p1, 'grill', 'tok1', '', 1, '2026-10-25T00:00:00Z');
  await ad.spawnStep(bg(), { stepID: 'grill', wiID: 'wi_sp', spawnN: 2, harness: harness.Pi, resume: true, priorEndedWithoutResult: true, retryTriggered: true });
  const [p2] = sp.last();
  assert.equal(p2.resume, true, 'the EWR retry resumes the same session');
  const prompt = p2.initialPrompt!;
  assert.ok(!prompt.includes(dispatchHeading), 'the short reminder, never the full prompt');
  const section = await toolNamesSection();
  assert.ok(section !== null && section !== '', 'the shipped step header carries a ## Tool names section');
  const fold = (s: string) => s.split(/\s+/).filter(Boolean).join(' ');
  assert.ok(fold(prompt).includes(fold(section!)), 'the EWR reminder carries the tool-names correction sentence');
  assert.equal(
    prompt.split('\n')[0],
    'You are resuming step `grill` of polyforge work item `wi_sp` (round 0, dispatch 2).',
    "the reminder's opening",
  );
});

// ---------------------------------------------------------------------------
// Step params (polyforge#78).

const w78Lane = '\nname: w78\ndescription: probe lane of the param dispatch tests\nsteps:\n  - id: probe\n    params: { image: lane-img, flag: "" }\n';
const w78Body = 'Run the probe against {{image}} (flag `{{flag}}`).';

async function w78SpawnEnv(t: Cleanup) {
  const capDir = await tempDir(t);
  await writeCapsuleFile(capDir, 'workflows/w78/workflow.yaml', `contract: ${workflow.ContractVersion}` + w78Lane);
  await writeStepHeader(join(capDir, 'workflows'));
  await writeCapsuleFile(capDir, 'workflows/w78/steps/probe.md', extDef('probe', w78Body));
  // the claim wrote the rendered definition with the lane defaults, read-only
  await writeCapsuleFile(capDir, 'workflows/_rendered/probe.md', extDef('probe', 'Run the probe against lane-img (flag ``).'));
  const { chmod } = await import('node:fs/promises');
  await chmod(join(capDir, 'workflows', '_rendered', 'probe.md'), 0o444);
  const sp = new CaptureSpawner();
  const ad = await newStepSpawnAdapter({
    wi: { id: 'wi_w78', capsuleDir: capDir, bundleName: 'w78', sessionHandle: 'ab12cd34' },
    workflow: await laneWorkflow(join(capDir, 'workflows', 'w78')),
    spawner: sp,
  });
  return { ad, sp, capDir };
}

test('TestW78SpawnParamsPrompt', { timeout: 20_000 }, async (t) => {
  const { ad, sp, capDir } = await w78SpawnEnv(t);
  const rendered = join(capDir, 'workflows', '_rendered', 'probe.md');
  const cases = [
    { params: { image: 'reg/img:2', flag: 'on' }, line: 'Run the probe against reg/img:2 (flag `on`).' },
    { params: { image: 'reg/img:3', flag: '' }, line: 'Run the probe against reg/img:3 (flag ``).' },
  ];
  for (const [i, tc] of cases.entries()) {
    const n = i + 1;
    await ad.spawnStep(bg(), { stepID: 'probe', wiID: 'wi_w78', spawnN: n, harness: harness.Pi, params: new Map(Object.entries(tc.params)) });
    const [p] = sp.last();
    assert.ok(p.initialPrompt!.includes(tc.line), `dispatch ${n}: the definition rendered with the final values`);
    assert.ok(!p.initialPrompt!.includes('{{image}}') && !p.initialPrompt!.includes('lane-img'));
    assert.deepEqual(Object.fromEntries(p.params ?? []), tc.params);
    assert.equal((await readFile(rendered, 'utf8')).trim(), extDef('probe', tc.line).trim());
    assert.equal((await stat(rendered)).mode & 0o777, 0o444, 'the rendered definition stays read-only');
    await p.journal!(4242, '2026-11-16T00:00:00Z');
    const entries = await readSpawnJournal(capDir);
    assert.equal(entries.length, n);
    assert.deepEqual(entries[i]!.params, tc.params, 'the journal line records the params');
  }
});

test('TestW78ResumeParamsChanged', { timeout: 30_000 }, async (t) => {
  const heading = '## Step params changed';
  const first = { image: 'reg/img:2', flag: 'on' };
  const changed = { image: 'reg/img:3', flag: 'on' };
  const msgs: AskLine[] = [{ at: '2026-11-16T00:00:01Z', step: 'probe', spawn: 1, kind: 'message', text: 'use the new image' }];
  for (const tc of [
    { name: 'full prompt', sp: { resume: true }, params: changed, want: true },
    { name: 'owner-message resume', sp: { resume: true, messageResume: true, ownerMessages: msgs }, params: changed, want: true },
    { name: 'ended-without-hand-off reminder', sp: { resume: true, priorEndedWithoutResult: true, retryTriggered: true }, params: changed, want: true },
    { name: 'unchanged params', sp: { resume: true }, params: first, want: false },
    { name: 'unchanged params, owner-message resume', sp: { resume: true, messageResume: true, ownerMessages: msgs }, params: first, want: false },
  ] as { name: string; sp: driver.StepSpawn; params: Record<string, string>; want: boolean }[]) {
    await t.test(tc.name, async (t) => {
      const { ad, sp } = await w78SpawnEnv(t);
      await ad.spawnStep(bg(), { stepID: 'probe', wiID: 'wi_w78', spawnN: 1, harness: harness.Pi, params: new Map(Object.entries(first)) });
      const [p1] = sp.last();
      await writeAt(p1.transcriptPath!, '{"type":"user"}\n');
      await p1.journal!(4242, '2026-11-16T00:00:00Z');
      await ad.spawnStep(bg(), { ...tc.sp, stepID: 'probe', wiID: 'wi_w78', spawnN: 2, harness: harness.Pi, params: new Map(Object.entries(tc.params)) });
      const [p2] = sp.last();
      assert.equal(p2.resume, true, 'precondition: the dispatch resumes the same conversation');
      assert.equal(p2.initialPrompt!.includes(heading), tc.want);
      if (!tc.want) return;
      const section = p2.initialPrompt!.slice(p2.initialPrompt!.indexOf(heading));
      assert.ok(section.includes('- `image`: `reg/img:3`') && !section.includes('- `flag`'), section);
    });
  }
});

const w228Enabled = 'Pi subagents are enabled for this dispatch';
const w228Disabled = 'Pi subagents are disabled for this dispatch';
const w228Replaces = 'replaces the one stated in any earlier dispatch';
const w228Changed = '## Step params changed';

test('TestW78ResumePiSubagentsCapability', { timeout: 60_000 }, async (t) => {
  const msgs: AskLine[] = [{ at: '2026-11-22T00:00:01Z', step: 'build', spawn: 1, kind: 'message', text: 'continue with the plan' }];
  // the direct assemble matrix: every shape, both values
  for (const [name, parts] of [
    ['full resume', {}],
    ['ShortEwr', { shortEwrResume: true }],
    ['ShortMessage', { shortMessageResume: true, ownerMessages: msgs }],
  ] as [string, PromptParts][]) {
    for (const on of [true, false]) {
      const prompt = assembleStepPrompt({ ...parts, wiID: 'wi_w228', stepID: 'build', spawnN: 2, piCapability: piCapabilityFact({ piSubagents: on }) });
      const [want, unwanted] = on ? [w228Enabled, w228Disabled] : [w228Disabled, w228Enabled];
      assert.ok(prompt.includes(want) && !prompt.includes(unwanted) && prompt.includes(w228Replaces), `${name} on=${on}`);
    }
  }
  for (const parts of [
    { wiID: 'wi_w228', stepID: 'build', spawnN: 2 },
    { wiID: 'wi_w228', stepID: 'build', spawnN: 2, shortEwrResume: true },
    { wiID: 'wi_w228', stepID: 'build', spawnN: 2, shortMessageResume: true, ownerMessages: msgs },
  ] as PromptParts[]) {
    assert.ok(!assembleStepPrompt(parts).includes('Pi subagents are'), 'no pi capability rewrite without the fact');
  }

  // the dispatch path over the shipped develop bundle: the journal's previous params give the transition, the
  // verified capability (not the parameter) builds the sentence
  const env = async (t: Cleanup) => {
    const capDir = await capsuleWithShippedBundle(t, 'develop');
    const sp = new CaptureSpawner();
    const ad = await newStepSpawnAdapter({
      wi: { id: 'wi_w228', capsuleDir: capDir, bundleName: 'develop', sessionHandle: 'ab12cd34' },
      workflow: await laneWorkflow(join(capDir, 'workflows', 'develop')),
      spawner: sp,
      pollIntervalMs: 2,
    });
    const dispatch = async (d: driver.StepSpawn): Promise<string> => {
      await ad.spawnStep(bg(), { ...d, stepID: 'build', wiID: 'wi_w228' });
      const [p] = sp.last();
      await writeAt(p.transcriptPath!, '{"type":"user"}\n');
      await p.journal?.(4242, '2026-11-22T00:00:00Z');
      return p.initialPrompt ?? '';
    };
    return { sp, dispatch };
  };
  const pm = (v: string) => new Map([['pi_subagents', v]]);
  for (const tc of [
    { name: 'on→off full resume', old: 'on', next: 'off', shape: { resume: true }, want: w228Disabled, change: true },
    { name: 'off→on full resume', old: 'off', next: 'on', shape: { resume: true }, want: w228Enabled, change: true },
    { name: 'same-value on→on full resume', old: 'on', next: 'on', shape: { resume: true }, want: w228Enabled, change: false },
    { name: 'same-value off→off full resume', old: 'off', next: 'off', shape: { resume: true }, want: w228Disabled, change: false },
    { name: 'on→off owner-message resume', old: 'on', next: 'off', shape: { resume: true, messageResume: true, ownerMessages: msgs }, want: w228Disabled, change: true },
    { name: 'same-value owner-message resume', old: 'on', next: 'on', shape: { resume: true, messageResume: true, ownerMessages: msgs }, want: w228Enabled, change: false },
    { name: 'same-value ShortEwr', old: 'on', next: 'on', shape: { resume: true, priorEndedWithoutResult: true, retryTriggered: true }, want: w228Enabled, change: false },
    { name: 'verified capability wins over the parameter', old: 'off', next: 'off', shape: { resume: true }, extra: true, want: w228Enabled, change: false },
  ] as { name: string; old: string; next: string; shape: driver.StepSpawn; extra?: boolean; want: string; change: boolean }[]) {
    await t.test(tc.name, async (t) => {
      const { sp, dispatch } = await env(t);
      if (tc.extra) sp.capability = { piSubagents: true };
      await dispatch({ spawnN: 1, harness: harness.Pi, params: pm(tc.old) });
      const prompt = await dispatch({ ...tc.shape, spawnN: 2, harness: harness.Pi, params: pm(tc.next) });
      assert.ok(prompt.includes(tc.want), `restates the current capability ${tc.want}`);
      assert.ok(prompt.includes(w228Replaces));
      assert.equal(prompt.includes(w228Changed), tc.change, 'the changed-params section');
      if (tc.shape.messageResume) assert.ok(prompt.includes('continue with the plan') && !prompt.includes('# This dispatch'));
      if (tc.shape.priorEndedWithoutResult && tc.shape.retryTriggered) {
        assert.ok(prompt.includes('ended without `pf step handoff`') && !prompt.includes('# This dispatch'));
      }
      if (tc.change) assert.ok(prompt.includes('- `pi_subagents`: `' + tc.next + '`'));
    });
  }
  await t.test('claude keeps its native capabilities', async (t) => {
    const { dispatch } = await env(t);
    await dispatch({ spawnN: 1, harness: harness.Claude, params: pm('off') });
    assert.ok(!(await dispatch({ spawnN: 2, harness: harness.Claude, params: pm('on') })).includes('Pi subagents are'));
  });
});

// ---------------------------------------------------------------------------
// The owner-message leaves (relay.go, taken by this lane).

test('TestOwnerMessageTextGuardsSlashAndCarriesTheMarker', { timeout: 5_000 }, () => {
  const reply: AskLine = { at: '2026-11-10T21:00:00.000000001Z', step: 'fix', spawn: 1, kind: 'reply', ask_at: '2026-11-10T20:59:00Z', text: '/lean\nand keep the tests', by: 'usr_root' };
  const m = ownerMessageText(reply);
  assert.equal(m.key, reply.at);
  const text = messageText(m);
  assert.ok(!text.startsWith('/') && !text.trim().startsWith('/'), 'the delivered text never starts with a slash');
  assert.ok(text.includes('\n/lean\nand keep the tests'), "the owner's words verbatim");
  assert.ok(text.includes('(ask ' + reply.ask_at + ')') && text.includes('from usr_root'));
  const lines = text.replace(/\n+$/, '').split('\n');
  assert.equal(lines[lines.length - 1], messageMarker(reply.at!), 'the marker is the last line');
  const msg: AskLine = { at: '2026-11-10T21:01:00Z', step: 'fix', spawn: 1, kind: 'message', text: 'also run the e2e' };
  const got = messageText(ownerMessageText(msg));
  assert.ok(got.startsWith('Owner message:\nalso run the e2e') && !got.includes('(ask '));
});

test('TestDeliveryWatchProofs', { timeout: 5_000 }, async () => {
  const key = '2026-11-10T21:00:00.000000001Z';
  const marker = messageMarker(key);
  const cl = newDeliveryWatch(harness.Claude);
  cl.feed('{"type":"command_lifecycle","command_uuid":"pf-msg-1-1","state":"queued"}');
  assert.equal(cl.confirmed(key, 'pf-msg-1-1'), null, 'queued is not delivery');
  cl.feed('{"type":"command_lifecycle","command_uuid":"pf-msg-1-1","state":"started"}');
  assert.equal(cl.confirmed(key, 'pf-msg-1-1'), confirmedLifecycle);
  assert.equal(cl.confirmed(key, 'pf-msg-1-2'), null, "another uuid's lifecycle");
  assert.equal(cl.turnStarted(), false);
  cl.feed('{"type":"system","subtype":"init","session_id":"x"}');
  assert.equal(cl.turnStarted(), true, "system/init is claude's turn start");
  assert.equal(await cl.notify.wait(AbortSignal.timeout(1_000)), true, 'a change wakes the watch');
  const pi = newDeliveryWatch(harness.Pi);
  pi.feed(`{"type":"queue_update","steering":[${JSON.stringify('Owner message:\nhi\n\n' + marker)}],"followUp":[]}`);
  pi.feed(`{"type":"message_start","message":{"role":"assistant","content":[{"type":"text","text":${JSON.stringify(marker)}}]}}`);
  assert.equal(pi.confirmed(key, 'pf-msg-1-1'), null, 'a queued echo or an assistant message is not delivery');
  pi.feed('{"type":"command_lifecycle","command_uuid":"pf-msg-1-1","state":"started"}');
  assert.equal(pi.confirmed(key, 'pf-msg-1-1'), null, 'a claude lifecycle record never confirms a pi dispatch');
  pi.feed(`{"type":"message_start","message":{"role":"user","content":[{"type":"text","text":${JSON.stringify('Owner message:\nhi\n\n' + marker)}}]}}`);
  assert.equal(pi.confirmed(key, ''), confirmedUser);
  assert.equal(pi.turnStarted(), false);
  pi.feed('{"type":"agent_start"}');
  assert.equal(pi.turnStarted(), true, "agent_start is pi's turn start");
  assert.deepEqual(markerKeys('a [pf-msg:k1] b [pf-msg:k2] [pf-msg:] [pf-msg:unterminated'), ['k1', 'k2']);
  // a record Go's decoder refuses (a field of the wrong type) proves nothing
  pi.feed('{"type":"message_start","message":{"role":7,"content":"[pf-msg:k3]"}}');
  assert.equal(pi.confirmed('k3', ''), null);
});

test('TestOwnerMessagesPromptForms', { timeout: 5_000 }, () => {
  const msgs: AskLine[] = [
    { at: '2026-11-10T21:00:00.000000001Z', step: 'fix', spawn: 1, kind: 'reply', ask_at: '2026-11-10T20:59:00Z', text: 'lean', by: 'usr_root' },
    { at: '2026-11-10T21:00:05Z', step: 'fix', spawn: 1, kind: 'message', text: 'and keep the tests' },
  ];
  const short = assembleStepPrompt({ wiID: 'wi', stepID: 'fix', spawnN: 2, capsuleRoot: '/c', definition: 'do', ownerMessages: msgs, shortMessageResume: true });
  assert.equal(short, messageText(ownerMessageText(msgs[0]!)) + '\n\n' + messageText(ownerMessageText(msgs[1]!)));
  assert.equal(short, renderOwnerMessages(msgs));
  const full = assembleStepPrompt({ wiID: 'wi', stepID: 'fix', spawnN: 2, capsuleRoot: '/c', definition: 'do', ownerMessages: msgs });
  assert.ok(full.includes('## Owner messages') && full.includes(messageMarker(msgs[0]!.at!)) && full.includes(messageMarker(msgs[1]!.at!)) && full.includes('# Step definition'));
  const none = assembleStepPrompt({ wiID: 'wi', stepID: 'fix', spawnN: 1, capsuleRoot: '/c', definition: 'do' });
  assert.ok(!none.includes('Owner messages') && !none.includes('[pf-msg:'));
});

// G9FIX (polyforge#286 dev.30): the fresh dispatch after a transient switch names it — the model it left, the one it
// runs and why — before the previous attempt's reference; every other dispatch carries no such section.
test('a dispatch after a transient switch names the model switch', { timeout: 5_000 }, () => {
  const base = { wiID: 'wi', stepID: 'build', spawnN: 5, capsuleRoot: '/c', definition: 'do', reference: 'session/session-4.jsonl' };
  const switched = assembleStepPrompt({ ...base, transientSwitch: { from: 'pi:p/glm', to: 'pi:p/gpt' } });
  assert.ok(switched.includes('## Model switched'), switched);
  assert.ok(
    switched.includes('This step switched from model `pi:p/glm` to `pi:p/gpt` after `pi:p/glm` failed with a temporary upstream error 3 times in a row'),
    switched,
  );
  assert.ok(switched.indexOf('## Model switched') < switched.indexOf('## Previous attempt (read-only reference)'));
  const plain = assembleStepPrompt(base);
  assert.ok(!plain.includes('Model switched') && !plain.includes('temporary upstream error'), plain);
});
