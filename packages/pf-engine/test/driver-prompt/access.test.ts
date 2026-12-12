// A step's access at its dispatch (polyforge#286 dev.31 AUTH-STEP-RUN; auth-model §2.3, §4.2; workflow-design §7.5):
// the adapter hands the step's layered access to the runtime spawner (Params.access), states it in part 1 of the
// prompt with what this harness cannot enforce (OD-WD10: degraded and recorded, never refused), records the access in
// effect and its degradations on the dispatch's spawn-journal line (beside `language`), and — when a resumed
// conversation's access differs from the one its earlier dispatch was told — restates it in every resume shape, the
// way the pi capability is restated. An undeclared step's prompt and journal line stay byte for byte. Until
// AUTH-STEP-KEY's loader carries the lane key, the cases set the loaded step's access directly.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { actionGlobs, type StepAccess } from '../../../session/src/access/index.ts';
import { readSpawnJournal, type AskLine } from '../../../execution/src/capsule/index.ts';
import * as harness from '../../../session/src/harness/index.ts';
import * as workflow from '@polyforge/pf-core/workflow';
import { accessFact, accessRestatement, assembleStepPrompt, newStepSpawnAdapter, stepAccessRecord } from '../../src/driver/prompt/index.ts';
import { loadWorkflow } from '../../src/driver/state/index.ts';
import { ClaudeSpawner, PiSpawner } from '../../../session/src/runtime/spawn/index.ts';
import type { driver } from '../../src/seams/index.ts';
import { claudeHome, tokenOpts } from '../../../session/test/runtime-spawn/helpers.ts';
import { CaptureSpawner, extDef, spawnEnv, tempDir, writeAt, writeCapsuleFile, writeStepHeader, type Cleanup } from './helpers.ts';

const T = { timeout: 30_000 };
const bg = (): AbortSignal => new AbortController().signal;
const factHead = 'Access for this step';
const restateHead = "This dispatch's access differs from the one stated earlier in this conversation";

async function env(t: Cleanup, access: StepAccess | undefined) {
  const e = await spawnEnv(t);
  e.ad.workflow.step('grill')!.access = access;
  const dispatch = async (d: driver.StepSpawn) => {
    await e.ad.spawnStep(bg(), { stepID: 'grill', wiID: 'wi_sp', ...d });
    const [p] = e.sp.last();
    await writeAt(p.transcriptPath!, '{"type":"user"}\n');
    await p.journal!(4242, '2026-12-05T00:00:00Z');
    return p;
  };
  return { ...e, dispatch };
}

test('a declared access reaches the spawner, part 1 of the prompt and the spawn-journal line', T, async (t) => {
  const access: StepAccess = { files: 'read-only', network: 'open', deny: ['cmd:docker push *', 'push'] };
  for (const h of [harness.Pi, harness.Claude]) {
    await t.test(h, async (t) => {
      const e = await env(t, access);
      const p = await e.dispatch({ spawnN: 1, harness: h });
      assert.deepEqual(p.access, access, 'the spawner compiles the step\'s own access');
      const prompt = p.initialPrompt!;
      const part1 = prompt.slice(0, prompt.indexOf('\n# ', 1));
      assert.ok(part1.includes(factHead), 'the access line is a fact of this dispatch (part 1)');
      assert.ok(part1.includes('files `read-only`') && part1.includes('`artifacts/` stays writable'), part1);
      assert.ok(part1.includes('`push` (`git push`, `git push *`'), 'a denied class is spelled out with its commands');
      assert.ok(part1.includes('`cmd:docker push *` (`docker push *`)'), part1);
      assert.ok(part1.includes('do not retry it or work around it'), part1);
      const [line] = await readSpawnJournal(e.capDir);
      const degraded = h === harness.Pi ? { degraded: [{ key: 'network', value: 'open', reason: 'step-pi-network-open' }] } : {};
      assert.deepEqual(line!.access, { files: 'read-only', network: 'open', deny: ['push', 'cmd:docker push *'], ...degraded },
        'the journal records the access in effect (canonical deny order) and what this harness cannot enforce');
      if (h === harness.Pi) {
        assert.ok(part1.includes('Not enforced on this harness: `network: open`'), part1);
        assert.ok(part1.includes('step access: blocked'), 'pi names the guard\'s refusal prefix');
      } else {
        assert.ok(part1.includes('network `open` (WebFetch and WebSearch are available)'), part1);
        assert.ok(!part1.includes('Not enforced on this harness'), part1);
      }
    });
  }
});

test('an undeclared step: no Params.access, no access line, a journal line without the key (dev.30 bytes)', T, async (t) => {
  const e = await env(t, undefined);
  const p = await e.dispatch({ spawnN: 1, harness: harness.Pi });
  assert.equal(p.access, undefined);
  assert.ok(!p.initialPrompt!.includes(factHead));
  const raw = await readFile(join(e.capDir, 'runtime-state', 'spawn-journal.jsonl'), 'utf8');
  assert.ok(!raw.includes('"access"'), raw);
  // an all-default declaration is still a declaration: stated, nothing degraded
  const d = await env(t, { network: 'off' });
  const q = await d.dispatch({ spawnN: 1, harness: harness.Pi });
  assert.ok(q.initialPrompt!.includes(factHead));
  assert.deepEqual((await readSpawnJournal(d.capDir))[0]!.access, { files: 'any', network: 'off' });
});

test('a resumed conversation restates a changed access in every resume shape, and only when it changed', T, async (t) => {
  const msgs: AskLine[] = [{ at: '2026-12-05T00:00:01Z', step: 'grill', spawn: 1, kind: 'message', text: 'go on' }];
  const shapes: [string, driver.StepSpawn][] = [
    ['full resume', { resume: true }],
    ['owner-message resume', { resume: true, messageResume: true, ownerMessages: msgs }],
    ['ended-without-hand-off reminder', { resume: true, priorEndedWithoutResult: true, retryTriggered: true }],
  ];
  const before: StepAccess = { deny: ['push'] };
  for (const [name, shape] of shapes) {
    for (const [what, next, want] of [
      ['changed', { files: 'read-only', deny: ['push'] }, true],
      ['dropped', undefined, true],
      ['same', { deny: ['push'] }, false],
    ] as [string, StepAccess | undefined, boolean][]) {
      await t.test(`${name}, ${what}`, async (t) => {
        const e = await env(t, before);
        await e.dispatch({ spawnN: 1, harness: harness.Pi });
        e.ad.workflow.step('grill')!.access = next;
        const p = await e.dispatch({ ...shape, spawnN: 2, harness: harness.Pi });
        assert.equal(p.resume, true, 'precondition: the same conversation resumes');
        const prompt = p.initialPrompt!;
        assert.equal(prompt.includes(restateHead), want, prompt.slice(-600));
        if (want && next === undefined) assert.ok(prompt.includes('the built-in default: files `any`, network `off`, no denied command'));
        if (want && next !== undefined) assert.ok(prompt.slice(prompt.indexOf(restateHead)).includes('files `read-only`'));
      });
    }
  }
  // a conversation begun before access existed (a journal line without the key) and an undeclared step: nothing
  await t.test('dev.30 line, undeclared step', async (t) => {
    const e = await env(t, undefined);
    await e.dispatch({ spawnN: 1, harness: harness.Pi });
    assert.ok(!(await e.dispatch({ resume: true, spawnN: 2, harness: harness.Pi })).initialPrompt!.includes('access'));
  });
});

test('the leaves: the record, the fact and the restatement; assembleStepPrompt places them', T, () => {
  assert.equal(stepAccessRecord(undefined, harness.Claude, '/c'), null);
  assert.deepEqual(stepAccessRecord({ files: 'workspace', deny: ['install', 'push'] }, harness.Claude, '/c'),
    { files: 'workspace', network: 'off', deny: ['push', 'install'], degraded: null });
  assert.equal(accessFact(null), '');
  const fact = accessFact(stepAccessRecord({ files: 'workspace' }, harness.Claude, '/c'));
  assert.ok(fact.startsWith(factHead) && fact.includes('files `workspace` (the file tools write only inside the capsule)'), fact);
  assert.ok(accessRestatement(null).includes('the built-in default'));
  // part 1 carries the fact after the facts it joins; a resume appends the restatement last, like the pi capability
  const parts = { wiID: 'w', stepID: 'grill', spawnN: 2, access: stepAccessRecord({ deny: ['push'] }, harness.Pi, '/c') };
  const full = assembleStepPrompt(parts);
  assert.ok(full.indexOf(factHead) > full.indexOf('Raw downloads') && full.indexOf(factHead) < full.indexOf('\n# ', 10), full);
  assert.ok(!full.includes(restateHead));
  for (const shape of [{}, { shortEwrResume: true }, { shortMessageResume: true, ownerMessages: [] as AskLine[] }]) {
    const resumed = assembleStepPrompt({ ...parts, ...shape, accessChanged: true });
    assert.ok(resumed.trimEnd().endsWith(accessRestatement(parts.access).trim()), JSON.stringify(shape));
  }
});

test('end to end: a lane yaml\'s access (defaults layered in) reaches the dispatch and the harness argv / environment', T, async (t) => {
  const capDir = await tempDir(t);
  await writeCapsuleFile(capDir, 'workflows/acc/workflow.yaml', `contract: ${workflow.ContractVersion}
name: acc
description: probe lane of the access dispatch tests
defaults:
  access: { network: open, deny: [push] }
steps:
  - id: review
    access: { files: read-only }
  - id: build
`);
  await writeStepHeader(join(capDir, 'workflows'));
  for (const id of ['review', 'build']) await writeCapsuleFile(capDir, `workflows/acc/steps/${id}.md`, extDef(id, `${id}: probe`));
  const sp = new CaptureSpawner();
  const ad = await newStepSpawnAdapter({
    wi: { id: 'wi_acc', capsuleDir: capDir, bundleName: 'acc', sessionHandle: 'ab12cd34' },
    workflow: await loadWorkflow(join(capDir, 'workflows', 'acc')),
    spawner: sp,
  });
  await claudeHome(t);
  const claude = new ClaudeSpawner({ claudeBin: '/opt/claude' }, tokenOpts());
  const pi = new PiSpawner({ piBin: '/nonexistent-pi' }, tokenOpts());
  // review: files from its own map, network and deny from defaults.access
  await ad.spawnStep(bg(), { stepID: 'review', wiID: 'wi_acc', spawnN: 1, harness: harness.Claude });
  let [p] = sp.last();
  assert.deepEqual(p.access, { files: 'read-only', network: 'open', deny: ['push'] });
  const argv = (await claude.buildCmd(p, 'pfst_x')).args;
  const settings = JSON.parse(argv[argv.indexOf('--settings') + 1]!) as { permissions: { deny: string[] } };
  assert.deepEqual(settings.permissions.deny, [`Edit(/${capDir}/repos/**)`, ...actionGlobs.push.map((g) => `Bash(${g})`)]);
  assert.equal(argv[argv.indexOf('--tools') + 1], 'Bash,Read,Edit,Write,Glob,Grep,TodoWrite,Agent,WebFetch,WebSearch');
  // build: the defaults alone; on pi network open is degraded, the deny reaches the guard's PF_STEP_ACCESS
  await ad.spawnStep(bg(), { stepID: 'build', wiID: 'wi_acc', spawnN: 1, harness: harness.Pi });
  [p] = sp.last();
  assert.deepEqual(p.access, { network: 'open', deny: ['push'] });
  assert.ok(p.initialPrompt!.includes('Not enforced on this harness: `network: open`'));
  const env = (await pi.buildCmd(p, 'pfst_x')).env;
  assert.deepEqual(JSON.parse(env.PF_STEP_ACCESS!).deny, [{ action: 'push', globs: actionGlobs.push }]);
});
