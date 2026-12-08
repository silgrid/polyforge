// Go internal/polyforge/workspace loader tests replayed on the TS port of
// `.polyforge.yaml` (workspace_test.go, w36_by_key_test.go,
// w433_lane_set_test.go, w479_integrate_removed_test.go). The cases of the
// retired root `summarize:` / `memory_policy:` sections follow dev.29's cut
// (cut-list D6: `pf config migrate` is deleted, so Go's LegacyReason refusal
// keeps each section's key and line but loses the migrate pointer; allowed
// difference C8-3).

import { tempDir } from './config-helpers.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { repoRoot } from '../scripts/gen-contract.ts';
import {
  AttrsRemovedHint, DefaultKey, FileName, IntegrateRemovedHint, TaskKey, WorkspaceError, loadWorkspaceYAML, projectKeys, staleKeys,
  type WorkspaceConfig,
} from '../src/config/wsyaml.ts';
import { LaneSet, UserLanesError, WorkflowFile, userLanesRoot } from '../src/workflow/index.ts';

function stepsDir(): string {
  const dir = tempDir();
  mkdirSync(join(dir, 'b'));
  writeFileSync(join(dir, 'b', WorkflowFile), 'steps:\n  - { id: code }\n  - { id: fix }\n  - { id: review }\n  - { id: spec }\n');
  return dir;
}

function writeYaml(content: string): string {
  const ws = tempDir();
  writeFileSync(join(ws, FileName), content, { mode: 0o600 });
  return ws;
}

function load(content: string): WorkspaceConfig | null {
  return loadWorkspaceYAML(writeYaml(content));
}

function refusal(content: string): WorkspaceError {
  const ws = writeYaml(content);
  try {
    loadWorkspaceYAML(ws);
  } catch (err) {
    assert.ok(err instanceof WorkspaceError, `not a WorkspaceError: ${err}`);
    assert.equal(err.path, join(ws, FileName));
    return err;
  }
  throw new Error(`accepted: ${JSON.stringify(content)}`);
}

test('TestLoadAbsentAndEmptyAreNil', () => {
  assert.equal(loadWorkspaceYAML(tempDir()), null);
  for (const content of ['', '\n\n   \n', '# a comment\n# another comment\n', '---\n', 'steps:\n']) assert.equal(load(content), null, JSON.stringify(content));
});

test('TestLoadValidGrammars', () => {
  const cfg = load('steps:\n  e2e:\n    default: { models: [pi:a, pi:b] }\n    code: { models: [pi:c] }\n    review: { models: [] }\n  other:\n    spec: { models: [pi:d] }\n')!;
  const e2e = cfg.models!.get('e2e')!;
  assert.deepEqual(e2e.get('default'), ['pi:a', 'pi:b']);
  assert.deepEqual(e2e.get('code'), ['pi:c']);
  assert.deepEqual(e2e.get('review'), []);
  assert.deepEqual(cfg.models!.get('other')!.get('spec'), ['pi:d']);
});

test('TestLoadRefusals', () => {
  const cases: [string, string, string[]][] = [
    ['torn yaml', 'steps:\n  e2e:\n    code: [\n', []],
    ['old shape: projects section', 'projects:\n  e2e:\n    repos: []\n', ['projects']],
    ['old shape: workflow_defaults', 'workflow_defaults:\n  model_candidates: [a]\n', ['workflow_defaults']],
    ['old shape: step_kinds', 'workflow_defaults:\n  step_kinds:\n    code: [a]\n', ['workflow_defaults']],
    ['retired release section', 'release:\n  cadence: weekly\n', ['release']],
    ['unknown top-level key beside steps', 'steps:\n  e2e:\n    code: { models: [pi:a] }\nmodel: x\n', ['model']],
    // dev.29 cut D6: the retired root sections are named by key and line, without the deleted migrate pointer
    ['retired summarize section', 'summarize: { models: [pi:a] }\n', ['line 1: `summarize:` moved to cli.toml and is no longer read from the workspace yaml']],
    ['retired memory_policy section', 'steps:\n  e2e:\n    fix: { models: [pi:a] }\nmemory_policy:\n  default: { record: [a] }\n', ['line 4: `memory_policy:` moved to cli.toml']],
    ['both retired sections', 'summarize: { models: [pi:a] }\nmemory_policy:\n  e2e: { record: [a] }\n', ['line 1: `summarize:`, line 2: `memory_policy:` moved to cli.toml']],
    ['retired section even malformed', 'summarize: [\n', []],
    ['retired section null', 'memory_policy:\n', ['line 1: `memory_policy:` moved to cli.toml']],
    ['empty model id in default', 'steps:\n  e2e:\n    default: { models: [""] }\n', ['e2e', 'default']],
    ['blank model id in step list', 'steps:\n  e2e:\n    code: { models: [pi:a, "  "] }\n', ['e2e', 'code']],
    ['null project entry', 'steps:\n  e2e:\n', ['e2e']],
    ['null list', 'steps:\n  e2e:\n    code:\n', ['e2e', 'code']],
    ['steps not a map', 'steps: 42\n', ['steps: must be a mapping of project → step entries']],
    ['steps a list', 'steps: [a]\n', ['steps: must be a mapping']],
    ['project not a map', 'steps:\n  e2e: [a]\n', ['steps.e2e: must be a mapping of step entries']],
    ['entry a scalar', 'steps:\n  e2e:\n    code: a\n', ['steps.e2e.code: must be `{ models: [...] }`']],
    ['list of non-strings', 'steps:\n  e2e:\n    code: { models: [[pi:a]] }\n', ['steps.e2e.code.models[0]: must be a plain `<harness>:<model>` string']],
    ['null model item', 'steps:\n  e2e:\n    code: { models: [pi:a, ~] }\n', ['steps.e2e.code.models[1]']],
    ['numeric model item', 'steps:\n  e2e:\n    code: { models: [pi:a, 42] }\n', ['steps.e2e.code.models[1]: must be a plain `<harness>:<model>` string']],
    ['duplicate model id after trim', 'steps:\n  e2e:\n    code: { models: [pi:a, " pi:a "] }\n', ['steps.e2e.code.models[1]: repeats "pi:a"']],
    ['models a scalar', 'steps:\n  e2e:\n    code: { models: a }\n', ['steps.e2e.code.models: must be a list of `<harness>:<model>` candidates']],
    ['duplicate project key', 'steps:\n  e2e:\n    code: { models: [pi:a] }\n  e2e:\n    code: { models: [pi:b] }\n', ['e2e']],
    ['duplicate step key', 'steps:\n  e2e:\n    code: { models: [pi:a] }\n    code: { models: [pi:b] }\n', ['code']],
    ['duplicate steps key', 'steps:\n  e2e:\n    code: { models: [pi:a] }\nsteps:\n  x:\n    code: { models: [pi:b] }\n', ['steps']],
    ['legacy top-level models', 'models:\n  e2e:\n    default: [a]\n', ['unknown top-level key "models" (only `steps`, `schedules` and `tiers`)']],
    ['legacy models beside steps', 'steps:\n  e2e:\n    default: { models: [pi:a] }\nmodels:\n  e2e:\n    code: [b]\n', ['unknown top-level key "models"']],
    ['unknown sub-key', 'steps:\n  e2e:\n    fix: { models: [pi:a], modles: [b] }\n', ['steps.e2e.fix.modles', "a step entry's keys are `models`"]],
    ['retired harness key', 'steps:\n  e2e:\n    fix: { models: [claude:claude-opus-5-5], harness: claude }\n', ["steps.e2e.fix.harness: the `harness` key was removed — move it into each model candidate's prefix"]],
    ['retired harness key alone', 'steps:\n  e2e:\n    fix: { harness: pi }\n', ['steps.e2e.fix.harness: the `harness` key was removed']],
    ['unprefixed candidate', 'steps:\n  polyforge:\n    code: { models: [pi:a, example-gateway/model-a] }\n', ['steps.polyforge.code.models[1]: "example-gateway/model-a" needs a harness prefix (pi:… or claude:…)']],
    ['bare claude id', 'steps:\n  e2e:\n    review: { models: [claude-opus-5-5] }\n', ['steps.e2e.review.models[0]: "claude-opus-5-5" needs a harness prefix']],
    ['unknown prefix', 'steps:\n  e2e:\n    fix: { models: [codex:gpt-6] }\n', ['steps.e2e.fix.models[0]: "codex:gpt-6" has an unknown harness prefix "codex"']],
    ['provider as prefix', 'steps:\n  e2e:\n    fix: { models: ["ollama/llama3:8b"] }\n', ['steps.e2e.fix.models[0]: "ollama/llama3:8b" has an unknown harness prefix']],
    ['empty model after prefix', 'steps:\n  e2e:\n    fix: { models: ["claude:"] }\n', ['steps.e2e.fix.models[0]: "claude:" names no model']],
    ['entry without models', 'steps:\n  e2e:\n    fix: {}\n', ['steps.e2e.fix: entry is empty']],
    ['merge key at top level', 'base: &b {}\n<<: *b\nsteps:\n  e2e:\n    fix: { models: [pi:a] }\n', ['top level: YAML merge keys (`<<`) are not supported', '{ models: *x }']],
    ['merge key at project level', 'steps:\n  base: &p\n    fix: { models: [pi:a] }\n  e2e:\n    <<: *p\n', ['steps.e2e: YAML merge keys (`<<`) are not supported']],
    ['merge key at entry level', 'steps:\n  e2e:\n    fix: &f { models: [pi:a] }\n    <<: { code: *f }\n', ['steps.e2e: YAML merge keys']],
    ['merge key inside an entry', 'steps:\n  e2e:\n    fix: { <<: { models: [pi:a] } }\n', ['steps.e2e.fix: YAML merge keys']],
    ['merge key list form', 'steps:\n  base: &p\n    fix: { models: [pi:a] }\n  other: &q\n    code: { models: [pi:b] }\n  e2e:\n    <<: [*p, *q]\n', ['steps.e2e: YAML merge keys (`<<`) are not supported']],
    ['second yaml document', 'steps:\n  e2e:\n    fix: { models: [pi:a] }\n---\nsteps: {}\n', ['exactly one YAML document']],
    ['null project key', 'steps:\n  ~:\n    fix: { models: [pi:a] }\n', ['steps: a null key']],
    ['null step key', 'steps:\n  e2e:\n    null: { models: [pi:a] }\n', ['steps.e2e: a null key']],
    ['alias item in a list', 'steps:\n  e2e:\n    fix: { models: [&m pi:a, *m] }\n', ['steps.e2e.fix.models[1]: must be a plain `<harness>:<model>` string']],
    ['tagged item in a list', 'steps:\n  e2e:\n    fix: { models: [!!binary aGk=] }\n', ['steps.e2e.fix.models[0]']],
    ['bare list instead of entry', 'steps:\n  e2e:\n    fix: [a]\n', ['steps.e2e.fix: must be `{ models: [...] }`']],
  ];
  for (const [name, yaml, needles] of cases) {
    const err = refusal(yaml);
    for (const n of [FileName, ...needles]) assert.ok(err.message.includes(n), `${name}: ${err.message} does not name ${n}`);
  }
  // npm yaml's text since dev.30 COMPAT (Go: "yaml: line 3: did not find expected node content")
  assert.equal(refusal('steps:\n  e2e:\n    code: [\n').reason, 'yaml: line 4: Flow sequence in block collection must be sufficiently indented and end with a ]');
});

test('a retired root section is refused by key and line, Go\'s LegacyReason without the deleted `pf config migrate` pointer (C8-3)', () => {
  assert.equal(
    refusal('# notes\nsummarize:\n  models: [pi:a]\n\nsteps:\n  e2e:\n    fix: { models: [pi:a] }\nmemory_policy:\n  e2e: { record: [a] }\n').reason,
    'line 2: `summarize:`, line 8: `memory_policy:` moved to cli.toml and is no longer read from the workspace yaml',
  );
});

test('TestParseTrailingContentReason (memorypolicy_test.go)', () => {
  for (const raw of ['{steps: {}}\nfoo:\n  default:\n    skip: [a]\n', 'steps:\n...\nfoo: {}\n']) {
    const r = refusal(raw).reason;
    assert.ok(r.includes('content after the top-level document does not parse') && !r.includes('second `---`'), r);
  }
  assert.ok(refusal('a: 1\n---\nb: 2\n').reason.includes('found a second `---` document'));
});

test('TestUnreadableYamlIsTyped', () => {
  const ws = tempDir();
  mkdirSync(join(ws, FileName));
  assert.throws(() => loadWorkspaceYAML(ws), { message: `${join(ws, FileName)}: unreadable: read ${join(ws, FileName)}: is a directory` });
});

test('TestLoadStepKeysNeedTheInstalledSet', () => {
  const cfg = load('steps:\n  e2e:\n    code: { models: &c [pi:a, pi:b] }\n    fix: { models: *c }\n    bogus: { models: *c }\n')!;
  assert.equal(cfg.models!.get('e2e')!.get('fix')!.length, 2);
  assert.deepEqual(staleKeys(cfg, new LaneSet(stepsDir(), '')), ['steps.e2e.bogus']);
  assert.throws(() => staleKeys(cfg, new LaneSet(join(tempDir(), 'missing'), '')));
});

test('TestStaleKeysOverAnEmptyWorkflowsDir', () => {
  const cfg = load('steps:\n  e2e:\n    default: { models: [pi:a] }\n    task: { models: [pi:a] }\n    fix: { models: [pi:a] }\n    code: { models: [pi:b] }\n')!;
  assert.deepEqual(staleKeys(cfg, new LaneSet(tempDir(), '')), ['steps.e2e.code', 'steps.e2e.fix']);
});

test('TestLoadDoesNotJudgeProjectKeys', () => {
  const cfg = load('steps:\n  e2e:\n    fix: { models: [" pi:a "] }\n  ghost:\n    default: { models: [pi:b] }\ntiers:\n  elsewhere:\n    cheap: { models: [pi:c] }\n')!;
  assert.equal(cfg.models!.get('e2e')!.get('fix')![0], 'pi:a');
  assert.equal(cfg.models!.get('ghost')!.get('default')![0], 'pi:b');
  assert.deepEqual(projectKeys(cfg), ['e2e', 'elsewhere', 'ghost']);
  assert.equal(projectKeys(null), null);
});

test('TestLoadRefusesFirstDefectInFileOrder', () => {
  for (let i = 0; i < 3; i++) {
    assert.ok(refusal('steps:\n  a:\n    fix: { models: [pi:x] }\n  b:\n    fix: [x]\n  c:\n    fix: { bogus: [x] }\n  d:\n    fix: { models: [~] }\n').message.includes('steps.b.fix: must be `{ models: [...] }`'));
  }
  assert.ok(refusal('steps:\n  e2e:\n    zz: { models: [pi:x] }\n    fix: { models: [~] }\n    aa: { models: [pi:y, pi:y] }\n').message.includes('steps.e2e.fix.models[0]'));
});

test('TestLoadMixedHarnessChain', () => {
  const cfg = load('steps:\n  e2e:\n    review: { models: [claude:claude-opus-5-5, " pi : example-gateway/model-a", "pi:ollama/llama3:8b"] }\n')!;
  assert.deepEqual(cfg.models!.get('e2e')!.get('review'), ['claude:claude-opus-5-5', 'pi:example-gateway/model-a', 'pi:ollama/llama3:8b']);
});

test('TestLoadStepIDsOfARefusedBundleStillCount', () => {
  const dir = stepsDir();
  mkdirSync(join(dir, 'smoke'));
  writeFileSync(join(dir, 'smoke', WorkflowFile), 'steps:\n  - { id: smoke, harness: claude, model_candidates: [claude-opus-5-5] }\n');
  const cfg = load('steps:\n  e2e:\n    smoke: { models: [claude:claude-opus-5-5] }\n')!;
  assert.deepEqual(staleKeys(cfg, new LaneSet(dir, '')), []);
});

test('TestWorkspaceLoadRefusesStepAttrs', () => {
  for (const [name, yaml] of [
    ['beside models', 'steps:\n  e2e:\n    fix: { models: [pi:a], attrs: { question_batch_size: 1 } }\n'],
    ['alone', 'steps:\n  e2e:\n    fix:\n      attrs: { question_batch_size: 1 }\n'],
    ['empty', 'steps:\n  e2e:\n    fix:\n      attrs: {}\n'],
    ['under default', 'steps:\n  e2e:\n    default:\n      models: [pi:a]\n      attrs: { question_batch_size: 1 }\n'],
    ['under task', 'steps:\n  e2e:\n    task:\n      attrs: { x: y }\n'],
  ] as const) {
    const key = name === 'under default' ? DefaultKey : name === 'under task' ? TaskKey : 'fix';
    assert.ok(refusal(yaml).message.includes(`steps.e2e.${key}.attrs: ${AttrsRemovedHint}`), name);
  }
});

test('TestW36StepByHumanKey', () => {
  for (const [name, body] of [
    ['alone', 'steps:\n  p:\n    merge: { by: human }\n'],
    ['beside models', 'steps:\n  p:\n    merge: { models: [pi:m], by: human }\n'],
    ['another step', 'steps:\n  p:\n    fix: { by: human }\n'],
    ['beside a skip', 'steps:\n  p:\n    merge: { by: human }\n    fix: { skip: true }\n'],
    ['flow-style with', 'steps:\n  p: { merge: { by: human } }\n'],
  ] as const) {
    const cfg = load(body)!;
    if (name === 'another step') {
      assert.equal(cfg.by!.get('p')!.get('fix'), 'human');
      assert.equal(cfg.by!.get('p')!.get('merge'), undefined);
    } else {
      assert.equal(cfg.by!.get('p')!.get('merge'), 'human', name);
    }
    if (name !== 'beside a skip') assert.equal(cfg.skip, null, name);
  }
  const both = refusal('steps:\n  p:\n    merge: { skip: true, by: human }\n').message;
  assert.ok(both.includes('steps.p.merge') && both.includes('both skip and by'));
  for (const body of ['steps:\n  p:\n    merge: { by: lane }\n', 'steps:\n  p:\n    merge: { by: true }\n', 'steps:\n  p:\n    merge: { by: "" }\n']) {
    const m = refusal(body).message;
    assert.ok(m.includes('steps.p.merge.by') && m.includes('takes `human`'), m);
  }
  for (const key of [DefaultKey, TaskKey]) {
    const m = refusal(`steps:\n  p:\n    ${key}: { by: human }\n`).message;
    assert.ok(m.includes(`steps.p.${key}.by`) && m.includes('is no step'), m);
  }
  const cfg = load('steps:\n  p:\n    merge: { by: human }\n    fix: { models: [pi:f] }\n')!;
  assert.deepEqual(staleKeys(cfg, LaneSet.forWorkspace(stepsDir(), writeYaml(''))), ['steps.p.merge']);
});

test('TestW433UnreadableUserLaneRootKeepsTheBuiltinLanes', () => {
  const builtin = stepsDir();
  const ws = writeYaml('steps:\n  p:\n    fix: { models: [pi:f] }\n    draft: { models: [pi:d] }\n');
  const root = userLanesRoot(ws);
  mkdirSync(join(root, 'notes'), { recursive: true });
  writeFileSync(join(root, 'notes', WorkflowFile), 'contract: 2\nname: notes\ndescription: a user lane\nsteps:\n  - id: draft\n');
  rmSync(root, { recursive: true });
  writeFileSync(root, 'not a directory\n');
  const cfg = loadWorkspaceYAML(ws);
  let err: unknown;
  let stale: string[] | null = null;
  try {
    stale = staleKeys(cfg, LaneSet.forWorkspace(builtin, ws));
  } catch (e) {
    err = e;
  }
  assert.ok(err instanceof UserLanesError && err.root === root, `${err}`);
  assert.equal(stale, null);
});

test('TestW479IntegrateSectionRefused', () => {
  const steps = 'steps:\n  p:\n    default: { models: ["pi:m"] }\n';
  for (const body of [
    'integrate:\n  p:\n    auto: false\n', 'integrate:\n  p:\n    auto: true\n', 'integrate:\n  p:\n    quiet: 30m\n',
    'integrate:\n  p:\n    auto: false\n    quiet: 1h\n  q:\n    auto: false\n', steps + 'integrate:\n  p:\n    auto: false\n',
    'integrate:\n  p:\n    auto: false\n' + steps, 'tiers:\n  p:\n    cheap: { models: ["pi:c"] }\nintegrate:\n  q:\n    quiet: 0s\n',
    'integrate:\n', 'integrate:\n  zz:\n    auto: false\n', 'integrate:\n  p:\n    colour: red\n', 'integrate: [p]\n',
  ]) {
    const m = refusal(body).message;
    assert.ok(m.includes(FileName) && m.includes('`integrate:` ' + IntegrateRemovedHint), m);
  }
  for (const want of ['pf file create --bundle integrate', 'pf submit', 'delete the whole `integrate:` section']) assert.ok(IntegrateRemovedHint.includes(want));
  const doc = readFileSync(join(repoRoot, 'docs', 'reference', 'config.md'), 'utf8');
  assert.ok(doc.split(/\s+/).join(' ').includes(IntegrateRemovedHint), 'docs/reference/config.md quotes the hint');
  assert.equal(load(steps)!.models!.get('p')!.get('default')!.length, 1);
  assert.ok(refusal('workflow_defaults: {}\n').message.includes('only `steps`, `schedules` and `tiers`'));
});

test('schedules: a project\'s values for the declared params of a schedule, read beside steps', { timeout: 30_000 }, () => {
  const cfg = load('schedules:\n  p:\n    pull-ready: { params: { reporter_grace_minutes: "2" } }\n    stall-local:\n      params:\n        backoff: 1m,2m\n        stuck_floor: "45m"\n  q:\n    stall-watch: { params: { offline_after: 20m } }\n')!;
  assert.equal(cfg.models, null);
  assert.deepEqual([...cfg.schedules!.get('p')!.get('stall-local')!], [['backoff', '1m,2m'], ['stuck_floor', '45m']]);
  assert.equal(cfg.schedules!.get('p')!.get('pull-ready')!.get('reporter_grace_minutes'), '2');
  assert.equal(cfg.schedules!.get('q')!.get('stall-watch')!.get('offline_after'), '20m');
  assert.deepEqual(projectKeys(cfg), ['p', 'q']);
  const both = load('steps:\n  p:\n    default: { models: [pi:a] }\nschedules:\n  r:\n    any-name: { params: { x: "1" } }\n')!;
  assert.deepEqual(both.models!.get('p')!.get('default'), ['pi:a']);
  assert.deepEqual(projectKeys(both), ['p', 'r']);
  assert.equal(load('schedules:\n'), null);
  assert.equal(load('steps:\n  p:\n    default: { models: [pi:a] }\n')!.schedules, null);
});

test('schedules: every shape outside the grammar is a refusal naming its yaml path', { timeout: 30_000 }, () => {
  const cases: [string, string, string][] = [
    ['not a map', 'schedules: [p]\n', 'schedules: must be a mapping of project → schedule entries'],
    ['empty project', 'schedules:\n  p:\n', 'schedules.p: entry is empty'],
    ['project a list', 'schedules:\n  p: [a]\n', 'schedules.p: must be a mapping of schedule name → `{ params: {...} }`'],
    ['entry a scalar', 'schedules:\n  p:\n    pull-ready: 5\n', 'schedules.p.pull-ready: must be `{ params: { <name>: <value> } }`'],
    ['empty entry', 'schedules:\n  p:\n    pull-ready: {}\n', 'schedules.p.pull-ready: entry is empty'],
    ['unknown key', 'schedules:\n  p:\n    pull-ready: { every: 5s }\n', "schedules.p.pull-ready.every: not allowed (a schedule entry's one key is `params`)"],
    ['empty params', 'schedules:\n  p:\n    pull-ready: { params: {} }\n', 'schedules.p.pull-ready.params: is empty'],
    ['bad param name', 'schedules:\n  p:\n    pull-ready: { params: { Grace: "1" } }\n', 'schedules.p.pull-ready.params.Grace: "Grace" is not a param name'],
    ['number value', 'schedules:\n  p:\n    pull-ready: { params: { reporter_grace_minutes: 5 } }\n', 'schedules.p.pull-ready.params.reporter_grace_minutes: must be a string (quote it)'],
    ['duplicate name', 'schedules:\n  p:\n    a: { params: { x: "1" } }\n    a: { params: { x: "2" } }\n', 'schedules.p.a: duplicate key'],
    ['duplicate param', 'schedules:\n  p:\n    a: { params: { x: "1", x: "2" } }\n', 'schedules.p.a.params.x: duplicate key'],
    ['duplicate section', 'schedules:\n  p:\n    a: { params: { x: "1" } }\nschedules:\n  q:\n    a: { params: { x: "1" } }\n', 'schedules: duplicate key'],
  ];
  for (const [name, yaml, needle] of cases) {
    const err = refusal(yaml);
    assert.ok(err.message.includes(needle), `${name}: ${err.message} does not name ${needle}`);
  }
});
