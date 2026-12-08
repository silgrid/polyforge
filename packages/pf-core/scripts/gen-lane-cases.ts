// gen-lane-cases.ts — writes conformance/golden/workflows/load-cases.json,
// the synthetic lanes conformance/go/lanedump dumps through the Go loader
// and test/workflow-dumps.test.ts through the TS one (polyforge#286 dev.29
// B1). Each case is a tiny workflows tree (a `_shared/` and one or more
// lanes) aimed at one branch of load.go: every defect message, every
// value shape, the YAML corners (aliases, merge keys, tags, documents),
// the file corners (missing, directory, symlink, not UTF-8) and the lane
// set (user lanes, shadowing, unreadable roots).
//
//   node packages/pf-core/scripts/gen-lane-cases.ts
//   (cd packages/pf-core && PF_RECORD_GOLDEN=1 node --conditions=source --test test/workflow-dumps.test.ts)
//   GOWORK=off go test ./conformance/go/lanedump   (the Go loader against the recorded dumps)

import { writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

export interface FileSpec {
  text?: string;
  b64?: string;
  symlink?: string;
  dir?: boolean;
}
export interface Op {
  kind: string;
  dir?: string;
  shared?: string;
  builtin?: string;
  user?: string;
}
export interface SynthCase {
  name: string;
  files: Record<string, FileSpec>;
  ops: Op[];
}

const T = (text: string): FileSpec => ({ text });
const B = (bytes: number[]): FileSpec => ({ b64: Buffer.from(bytes).toString('base64') });

const def = (id: string, body = 'Do the work.\n', extra = '') => T(`---\nname: ${id}\ndescription: the ${id} step\n${extra}---\n${body}`);
const skill = (name: string, commands = '[run.py]', body = 'Run it.\n', extra = '') =>
  T(`---\nname: ${name}\ndescription: the ${name} skill\ncommands: ${commands}\n${extra}---\n${body}`);

/** The shared tree every case starts from. */
function sharedBase(): Record<string, FileSpec> {
  return {
    '_shared/steps/work.md': def('work'),
    '_shared/steps/check.md': def('check'),
    '_shared/steps/fix.md': def('fix'),
    '_shared/principles.md': T('\n  Be simple.  \n\n'),
    '_shared/skills/run.md': skill('run'),
    '_shared/frag.md': T('a shared fragment\n'),
  };
}

const HEAD = 'contract: 2\nname: lane\ndescription: a lane\n';
const STEPS = 'steps:\n  - id: work\n';

/** A case of one lane `lane` over the shared base: its workflow.yaml and extra files. */
function lane(name: string, yaml: string, extra: Record<string, FileSpec> = {}): SynthCase {
  return { name, files: { ...sharedBase(), 'lane/workflow.yaml': T(yaml), ...extra }, ops: [{ kind: 'load', dir: 'lane' }] };
}

/** A lane whose single step carries the given step-entry lines (indented under `- id: work`). */
function step(name: string, lines: string, extra: Record<string, FileSpec> = {}, head = HEAD): SynthCase {
  return lane(name, head + 'steps:\n  - id: work\n' + lines.replace(/^/gm, '    '), extra);
}

const cases: SynthCase[] = [];
const add = (...c: SynthCase[]) => cases.push(...c);

// --- the lane file -----------------------------------------------------------
add(
  lane('file/valid-minimal', HEAD + STEPS),
  lane('file/empty', ''),
  lane('file/comments-only', '# nothing here\n\n# still nothing\n'),
  lane('file/doc-marker-only', '---\n'),
  lane('file/null-doc', '~\n'),
  lane('file/two-docs', HEAD + STEPS + '---\nmore: 1\n'),
  lane('file/two-docs-second-bad', HEAD + STEPS + '---\n[unclosed\n'),
  lane('file/doc-end-then-garbage', HEAD + STEPS + '...\n'),
  lane('file/parse-error-tab', 'contract: 2\n\tname: lane\n'),
  lane('file/parse-error-mapping', 'contract: 2\nname: lane: x\n'),
  lane('file/parse-error-unclosed-quote', 'contract: 2\nname: "lane\n'),
  lane('file/sequence-root', '- contract: 2\n'),
  lane('file/scalar-root', 'just text\n'),
  lane('file/dup-top-key', HEAD + 'description: again\n' + STEPS),
  lane('file/unknown-top-key', HEAD + 'harness: pi\nfoo: 1\n' + STEPS),
  lane('file/bom-crlf', '﻿' + (HEAD + STEPS).replace(/\n/g, '\r\n')),
  lane('file/flow-style', '{contract: 2, name: lane, description: "a lane", steps: [{id: work}]}\n'),
  lane('file/anchor-alias-value', 'contract: 2\nname: &n lane\ndescription: *n\nsteps:\n  - id: work\n'),
  lane('file/unknown-alias', 'contract: 2\nname: *nope\n'),
  lane('file/merge-key-step', HEAD + 'steps:\n  - &base\n    id: work\n  - <<: *base\n    id: check\n'),
  lane('file/explicit-tags', 'contract: !!int "2"\nname: !!str lane\ndescription: !custom a lane\nsteps:\n  - id: !!str work\n'),
  lane('file/tag-int-bad', 'contract: !!int abc\n' + 'name: lane\ndescription: d\n' + STEPS),
  lane('file/not-utf8', HEAD.replace('a lane', 'a l\xffne') + STEPS),
  { name: 'file/not-utf8-bytes', files: { ...sharedBase(), 'lane/workflow.yaml': B([...Buffer.from('contract: 2\nname: lane\ndescription: a '), 0xff, 0xfe, ...Buffer.from('\nsteps:\n  - id: work\n')]) }, ops: [{ kind: 'load', dir: 'lane' }] },
  { name: 'file/missing-lane-dir', files: sharedBase(), ops: [{ kind: 'load', dir: 'lane' }, { kind: 'load', dir: 'nowhere/deeper' }] },
  { name: 'file/yaml-is-dir', files: { ...sharedBase(), 'lane/workflow.yaml': { dir: true } }, ops: [{ kind: 'load', dir: 'lane' }] },
  { name: 'file/yaml-symlink', files: { ...sharedBase(), 'real.yaml': T(HEAD + STEPS), 'lane/workflow.yaml': { symlink: '../real.yaml' } }, ops: [{ kind: 'load', dir: 'lane' }] },
  { name: 'file/yaml-dangling-symlink', files: { ...sharedBase(), 'lane/workflow.yaml': { symlink: '../nope.yaml' } }, ops: [{ kind: 'load', dir: 'lane' }] },
  { name: 'file/workflow-md-only', files: { ...sharedBase(), 'lane/workflow.md': T('---\ncontract: 3\nname: lane\n---\nbody\n') }, ops: [{ kind: 'load', dir: 'lane' }] },
  { name: 'file/workflow-md-no-front', files: { ...sharedBase(), 'lane/workflow.md': T('no frontmatter\n') }, ops: [{ kind: 'load', dir: 'lane' }] },
  { name: 'file/workflow-md-bad-front', files: { ...sharedBase(), 'lane/workflow.md': T('---\ncontract: [\n---\n') }, ops: [{ kind: 'load', dir: 'lane' }] },
  { name: 'file/workflow-md-string-contract', files: { ...sharedBase(), 'lane/workflow.md': T('---\ncontract: two\n---\n') }, ops: [{ kind: 'load', dir: 'lane' }] },
  { name: 'file/workflow-md-dup-contract', files: { ...sharedBase(), 'lane/workflow.md': T('---\ncontract: 2\ncontract: 3\n---\n') }, ops: [{ kind: 'load', dir: 'lane' }] },
  { name: 'file/workflow-md-dup-other', files: { ...sharedBase(), 'lane/workflow.md': T('---\ncontract: 2\nx: 1\nx: 2\n---\n') }, ops: [{ kind: 'load', dir: 'lane' }] },
  { name: 'file/workflow-md-scalar', files: { ...sharedBase(), 'lane/workflow.md': T('---\njust words\n---\n') }, ops: [{ kind: 'load', dir: 'lane' }] },
  { name: 'file/workflow-md-merge', files: { ...sharedBase(), 'lane/workflow.md': T('---\nbase: &b {contract: 4}\n<<: *b\n---\n') }, ops: [{ kind: 'load', dir: 'lane' }] },
  { name: 'file/workflow-md-huge', files: { ...sharedBase(), 'lane/workflow.md': T('---\ncontract: 99999999999999999999\n---\n') }, ops: [{ kind: 'load', dir: 'lane' }] },
  { name: 'file/workflow-md-dir', files: { ...sharedBase(), 'lane/workflow.md': { dir: true } }, ops: [{ kind: 'load', dir: 'lane' }] },
  { name: 'file/both-files', files: { ...sharedBase(), 'lane/workflow.yaml': T(HEAD + STEPS), 'lane/workflow.md': T('---\ncontract: 1\n---\n') }, ops: [{ kind: 'load', dir: 'lane' }] },
);

// --- lane keys ---------------------------------------------------------------
for (const [n, v] of [['missing', null], ['string', '"1"'], ['zero', '0'], ['one', '1'], ['two', '2'], ['three', '3'], ['float', '1.0'], ['huge', '99999999999999999999'],
  ['maxint', '9223372036854775807'], ['neg-zero', '-0'], ['hex', '0x1'], ['octal', '0o1'], ['old-octal', '01'], ['null', '~'],
  ['seq', '[1]'], ['map', '{a: 1}'], ['underscore', '1_0'], ['plus', '+1'], ['bool', 'true'], ['alias', '*x']] as const) {
  const line = v === null ? '' : `contract: ${v}\n`;
  add(lane(`lane/contract-${n}`, (n === 'alias' ? 'anchor: &x 1\n' : '') + line + 'name: lane\ndescription: a lane\n' + STEPS));
}
add(lane('lane/contract-one-adapted', 'contract: 1\nname: lane\ndescription: a lane\nowner_asks: true\nsteps:\n  - id: work\n    protected_stop: true\n'));
for (const [n, v] of [['missing', null], ['number', '123'], ['upper', 'Lane'], ['other', 'other'], ['empty', '""'], ['long', 'a'.repeat(41)], ['quoted-ok', '"lane"']] as const) {
  const line = v === null ? '' : `name: ${v}\n`;
  add(lane(`lane/name-${n}`, 'contract: 2\n' + line + 'description: a lane\n' + STEPS));
}
for (const [n, v] of [['missing', null], ['blank', '"  "'], ['seq', '[a]'], ['number', '7'], ['block', '|\n  multi\n  line'], ['nbsp', '" "'], ['nel', '"\u0085"'], ['bom', '"﻿"']] as const) {
  const line = v === null ? '' : `description: ${v}\n`;
  add(lane(`lane/description-${n}`, 'contract: 2\nname: lane\n' + line + STEPS));
}
add(
  lane('lane/defaults-not-map', HEAD + 'defaults: [a]\n' + STEPS),
  lane('lane/defaults-unknown', HEAD + 'defaults:\n  model: x\n' + STEPS),
  lane('lane/defaults-candidates-not-seq', HEAD + 'defaults:\n  model_candidates: pi:m\n' + STEPS),
  lane('lane/defaults-candidates-bad', HEAD + 'defaults:\n  model_candidates: [nocolon, "x:m", "pi:", "pi:m:high:low", "claude:m:off", 7, " pi : m : high ", "pi:m:hgih"]\n' + STEPS),
  lane('lane/defaults-candidates-all-bad', HEAD + 'defaults:\n  model_candidates: [nocolon]\n' + STEPS),
  lane('lane/defaults-candidates-empty', HEAD + 'defaults:\n  model_candidates: []\n' + STEPS),
  lane('lane/defaults-tiers-not-map', HEAD + 'defaults:\n  tiers: [a]\n' + STEPS),
  lane('lane/defaults-tiers', HEAD + 'defaults:\n  tiers:\n    cheap: [pi:c]\n    Bad: [pi:b]\n    cheap: [pi:d]\n    empty: []\n    none: [nocolon]\n    notseq: pi:x\n    Bad: [pi:b2]\n' + STEPS),
  lane('lane/max-rewinds-neg', HEAD + 'max_rewinds: -1\n' + STEPS),
  lane('lane/max-rewinds-string', HEAD + 'max_rewinds: x\n' + STEPS),
  lane('lane/max-rewinds-no-onfail', HEAD + 'max_rewinds: 2\n' + STEPS),
  lane('lane/onfail-no-max', HEAD + 'steps:\n  - id: work\n  - id: check\n    gate: true\n    on_fail: {target: work}\n'),
  lane('lane/uncounted-ok', HEAD + 'max_rewinds: 1\nuncounted_rewinds:\n  reason_contains: moved\n' + 'steps:\n  - id: work\n  - id: check\n    gate: true\n    on_fail: {target: work}\n'),
  lane('lane/uncounted-bad', HEAD + 'max_rewinds: 1\nuncounted_rewinds:\n  reason_contains: "  "\n  max: -1\n  extra: 1\n' + 'steps:\n  - id: work\n  - id: check\n    gate: true\n    on_fail: {target: work}\n'),
  lane('lane/uncounted-missing', HEAD + 'max_rewinds: 1\nuncounted_rewinds:\n  max: x\n' + 'steps:\n  - id: work\n  - id: check\n    gate: true\n    on_fail: {target: work}\n'),
  lane('lane/uncounted-not-map', HEAD + 'uncounted_rewinds: 3\n' + STEPS),
  lane('lane/uncounted-zero-no-onfail', HEAD + 'uncounted_rewinds: {reason_contains: x, max: 0}\n' + STEPS),
  lane('lane/exclusive-yes', HEAD + 'exclusive: yes\n' + STEPS),
  lane('lane/exclusive-true', HEAD + 'exclusive: True\n' + STEPS),
  lane('lane/acceptance-none', HEAD + 'acceptance: none\n' + STEPS),
  lane('lane/acceptance-required', HEAD + 'acceptance: required\n' + STEPS),
  lane('lane/acceptance-bad', HEAD + 'acceptance: maybe\n' + STEPS),
  lane('lane/acceptance-number', HEAD + 'acceptance: 1\n' + STEPS),
);
for (const [n, v] of [['ok', 'epic/{seq}'], ['project', '{project}/e-{seq}'], ['no-seq', 'epic'], ['bad-ph', 'epic/{nope}{seq}'], ['illegal', 'epic {seq}'],
  ['lock', 'e/{seq}.lock'], ['empty-ph', 'e{}{seq}'], ['number', '7']] as const) {
  add(lane(`lane/children-branch-${n}`, HEAD + `children_branch: ${JSON.stringify(v)}\n` + STEPS));
}
add(
  lane('lane/epic-ok', HEAD + 'epic: true\nchildren_branch: "epic/{seq}"\nresume_reset: work\n' + STEPS),
  lane('lane/epic-bare', HEAD + 'epic: true\n' + STEPS),
  lane('lane/epic-string', HEAD + 'epic: "true"\nresume_reset: work\n' + STEPS),
  lane('lane/resume-no-epic', HEAD + 'resume_reset: work\n' + STEPS),
  lane('lane/resume-unknown', HEAD + 'epic: true\nchildren_branch: "e/{seq}"\nresume_reset: nope\n' + STEPS),
  lane('lane/resume-number', HEAD + 'resume_reset: 3\n' + STEPS),
  lane('lane/landing-ok', HEAD + 'landing_lock: {enter: work, exit: check}\nsteps:\n  - id: work\n  - id: check\n'),
  lane('lane/landing-order', HEAD + 'landing_lock: {enter: check, exit: work}\nsteps:\n  - id: work\n  - id: check\n'),
  lane('lane/landing-unknown-steps', HEAD + 'landing_lock: {enter: a, exit: b, extra: c}\n' + STEPS),
  lane('lane/landing-missing', HEAD + 'landing_lock: {}\n' + STEPS),
  lane('lane/landing-types', HEAD + 'landing_lock: {enter: 1, exit: [x]}\n' + STEPS),
  lane('lane/landing-not-map', HEAD + 'landing_lock: work\n' + STEPS),
);

// --- steps ---------------------------------------------------------------------
add(
  lane('steps/missing', HEAD),
  lane('steps/not-seq', HEAD + 'steps: work\n'),
  lane('steps/empty', HEAD + 'steps: []\n'),
  lane('steps/null', HEAD + 'steps:\n'),
  lane('steps/scalar-entry', HEAD + 'steps:\n  - work\n'),
  lane('steps/seq-entry', HEAD + 'steps:\n  - [id, work]\n'),
  lane('steps/id-missing', HEAD + 'steps:\n  - gate: true\n'),
  lane('steps/id-bad', HEAD + 'steps:\n  - id: Work\n  - id: 7\n  - id: ""\n  - id: [x]\n'),
  lane('steps/id-dup', HEAD + 'steps:\n  - id: work\n  - id: work\n'),
  lane('steps/empty-id-target', HEAD + 'max_rewinds: 1\nsteps:\n  - id: ""\n  - gate: true\n  - id: check\n    gate: true\n    on_fail: {target: ""}\n'),
  lane('steps/removed-keys', HEAD + 'steps:\n  - id: work\n    inputs: []\n    handoff: x\n    attrs: {}\n    effects: []\n    verdicts: []\n    outputs: []\n    verifies: []\n'),
  lane('steps/unknown-key', HEAD + 'steps:\n  - id: work\n    harness: pi\n    <<: {gate: true}\n'),
  lane('steps/dup-key', HEAD + 'steps:\n  - id: work\n    gate: true\n    gate: false\n'),
  lane('steps/gate-bad', HEAD + 'steps:\n  - id: work\n    gate: "x"\n'),
  lane('steps/onfail-cases', HEAD + 'max_rewinds: 2\nsteps:\n  - id: work\n    on_fail: {target: work}\n  - id: check\n    gate: true\n    on_fail: {target: later}\n  - id: fix\n    gate: true\n    on_fail: {target: fix}\n  - id: later\n    gate: true\n    on_fail: {}\n  - id: more\n    gate: true\n    on_fail: {target: 7, charge: x}\n  - id: last\n    gate: true\n    on_fail: work\n'),
  lane('steps/rewind-only', HEAD + 'max_rewinds: 1\nsteps:\n  - id: work\n  - id: fix\n    rewind_only: true\n  - id: check\n    gate: true\n    on_fail: {target: work}\n  - id: after\n    rewind_only: true\n  - id: bad\n    rewind_only: "yes"\n'),
);
add(
  step('step/budget-ok', 'budget: {wall_minutes: 30, tool_minutes: 20}\n'),
  step('step/budget-bad', 'budget: {wall_minutes: 0, tool_minutes: 181, extra: 1}\n'),
  step('step/budget-tool-over-wall', 'budget: {wall_minutes: 10, tool_minutes: 20}\n'),
  step('step/budget-neg', 'budget: {wall_minutes: -5, tool_minutes: -1}\n'),
  step('step/budget-types', 'budget: {wall_minutes: x, tool_minutes: 1.5}\n'),
  step('step/budget-not-map', 'budget: 30\n'),
  step('step/budget-huge', 'budget: {wall_minutes: 9223372036854775807, tool_minutes: 9223372036854775806}\n'),
  step('step/waivable-no-gate', 'waivable: true\n'),
  step('step/waivable-gate', 'gate: true\nwaivable: true\n'),
  step('step/waivable-false', 'waivable: false\n'),
  step('step/flags-bad', 'waivable: 1\nskippable: x\nhuman_mergeable: []\n'),
  step('step/flags-ok', 'skippable: true\nhuman_mergeable: true\n'),
  step('step/candidates-and-tier', 'model_candidates: [pi:m]\nmodel_tier: cheap\n', {}, HEAD + 'defaults:\n  tiers: {cheap: [pi:c]}\n'),
  step('step/tier-ok', 'model_tier: cheap\n', {}, HEAD + 'defaults:\n  tiers: {cheap: [pi:c], mid: [pi:m]}\n'),
  step('step/tier-unknown', 'model_tier: big\n', {}, HEAD + 'defaults:\n  tiers: {cheap: [pi:c], mid: [pi:m]}\n'),
  step('step/tier-no-tiers', 'model_tier: big\n', {}, HEAD + 'defaults: {model_candidates: [pi:x]}\n'),
  step('step/tier-no-defaults', 'model_tier: big\n'),
  step('step/tier-empty', 'model_tier: " "\n'),
  step('step/tier-number', 'model_tier: 3\n'),
  step('step/candidates-bad', 'model_candidates: [claude:m:minimal, pi:m:minimal, "pi::"]\n'),
  step('step/skill-bad-name', 'skill: Bad\n'),
  step('step/skill-number', 'skill: 7\n'),
  step('step/skill-missing', 'skill: nope\n'),
  step('step/skill-shared', 'skill: run\n'),
  step('step/skill-own', 'skill: run\n', { 'lane/skills/run.md': skill('run', '[own.py]') }),
  step('step/skill-dir-is-file', 'skill: run\n', { 'lane/skills': T('not a dir\n') }),
  step('step/skill-variants', 'skill: s1\n', {
    'lane/skills/s1.md': T('no front matter\n'),
  }),
);
// the step key access (polyforge#286 dev.31): its own key set, the session-only keys, the composition with defaults.access
add(
  step('step/access-ok', 'access: {files: read-only, network: open, deny: [push, "cmd:  docker \\t push   *  ", destructive]}\n'),
  step('step/access-empty', 'access: {}\n', {}, HEAD + 'defaults:\n  access: {}\n'),
  step('step/access-session-keys', 'access: {autonomy: ask, confirm: [push], enforce: hard, files: workspace}\n', {}, HEAD + 'defaults:\n  access: {enforce: soft}\n'),
  step('step/access-unknown-dup', 'access:\n  paths: [repos]\n  files: any\n  files: workspace\n'),
  step('step/access-bad-values', 'access: {files: everywhere, network: true, deny: [rm, "cmd:", "cmd:  ", "cmd:a\\u0001b", push, push, "cmd:git push", "cmd:git  push", 7]}\n'),
  step('step/access-not-map', 'access: [files]\n', {}, HEAD + 'defaults:\n  access: off\n'),
  step('step/access-deny-not-list', 'access: {deny: push, network: closed}\n'),
  lane('step/access-compose', HEAD + 'defaults:\n  access: {network: open, deny: [install]}\nsteps:\n' +
    '  - id: work\n  - id: check\n    access: {deny: ["cmd:docker push *"]}\n' +
    '  - id: fix\n    access: {deny: [], network: off, files: workspace}\n'),
);
const skillVariants: [string, FileSpec][] = [
  ['bad-yaml', T('---\nname: [\n---\nbody\n')],
  ['not-map', T('---\n- a\n---\nbody\n')],
  ['empty-front', T('---\n---\nbody\n')],
  ['dup-unknown', T('---\nname: s\nname: s\nextra: 1\ndescription: d\ncommands: []\n---\nbody\n')],
  ['name-mismatch', T('---\nname: other\ndescription: d\ncommands: []\n---\nbody\n')],
  ['name-number', T('---\nname: 5\ndescription: d\ncommands: []\n---\nbody\n')],
  ['name-missing', T('---\ndescription: d\ncommands: []\n---\nbody\n')],
  ['desc-blank', T('---\nname: s\ndescription: "  "\ncommands: []\n---\nbody\n')],
  ['desc-seq', T('---\nname: s\ndescription: [d]\ncommands: []\n---\nbody\n')],
  ['desc-number', T('---\nname: s\ndescription: 12\ncommands: []\n---\nbody\n')],
  ['cmds-missing', T('---\nname: s\ndescription: d\n---\nbody\n')],
  ['cmds-not-seq', T('---\nname: s\ndescription: d\ncommands: run.py\n---\nbody\n')],
  ['cmds-bad', T('---\nname: s\ndescription: d\ncommands: [ok.py, "a b", x/y, "a\\\\b", "", 7, [n], " "]\n---\nbody\n')],
  ['body-empty', T('---\nname: s\ndescription: d\ncommands: []\n---\n  \n\t\n')],
  ['body-none', T('---\nname: s\ndescription: d\ncommands: []\n---')],
  ['crlf', T('---\r\nname: s\r\ndescription: d\r\ncommands: []\r\n---\r\nbody\r\n')],
  ['not-utf8', B([...Buffer.from('---\nname: s\ndescription: d\xff\ncommands: []\n---\nbody\n', 'latin1')])],
  ['body-not-utf8', B([...Buffer.from('---\nname: s\ndescription: d\ncommands: []\n---\nbo', 'latin1'), 0xff, 0x0a])],
];
for (const [n, f] of skillVariants) add(step(`skill/${n}`, 'skill: s\n', { 'lane/skills/s.md': f }));
add(
  step('step/resources-ok', 'resources: {admission: heavy, locks: [merge]}\n'),
  step('step/resources-bad', 'resources: {admission: light, locks: [bar, merge, merge, other, 7], extra: 1}\n'),
  step('step/resources-locks-not-seq', 'resources: {admission: none, locks: merge}\n'),
  step('step/resources-not-map', 'resources: heavy\n'),
  step('step/resources-empty', 'resources: {}\n'),
  step('step/hub-ok', 'hub: {verbs: [get, list], attrs: [spec]}\nwrap_attrs: [integration]\n'),
  step('step/hub-wrap-only', 'wrap_attrs: [integration]\nhub: {verbs: [wrap-attrs]}\n'),
  step('step/hub-bad', 'hub: {verbs: [get, get, attrs, 7], attrs: [Bad, ok, ok], other: 1}\nwrap_attrs: [x, x, Bad]\n'),
  step('step/hub-not-seq', 'hub: {verbs: get, attrs: spec}\nwrap_attrs: x\n'),
  step('step/hub-empty', 'hub: {verbs: [], attrs: []}\nwrap_attrs: []\n'),
  step('step/hub-not-map', 'hub: [get]\n'),
  step('step/proof-ok', 'fast_check_proof: {result: "artifacts/{repo}.json", command: "run {repo}"}\nfacts_proof: {result: "f/{repo}", command: "facts {repo}"}\n'),
  step('step/proof-missing', 'fast_check_proof: {}\nfacts_proof: {extra: 1}\n'),
  step('step/proof-bad', 'fast_check_proof: {result: "/abs/{repo}", command: "a\\nb {repo}"}\nfacts_proof: {result: "a/../{repo}", command: "  "}\n'),
  step('step/proof-norepo', 'fast_check_proof: {result: "x.json", command: "run"}\nfacts_proof: {result: " ", command: 3}\n'),
  step('step/proof-not-map', 'fast_check_proof: x\n'),
  step('step/vars-ok', 'vars: {who: "the owner\\n\\n"}\n', { '_shared/steps/work.md': def('work', 'Ask {{who}}. {{principles}} {{frag}}\n') }),
  step('step/vars-bad', 'vars: {a: 1, a: x, b: [y]}\n', { '_shared/steps/work.md': def('work', 'Use {{a}} and {{b}}.\n') }),
  step('step/vars-not-map', 'vars: [a]\n'),
  step('step/vars-seq-pairs', 'vars: [a, b]\n'),
  step('step/vars-unused-missing', 'vars: {unused: x}\n', { '_shared/steps/work.md': def('work', 'Use {{missing}} and {{missing}} and {{other}}.\n') }),
  step('step/vars-shadow', 'vars: {frag: x, principles: y}\n', { '_shared/steps/work.md': def('work', '{{frag}} {{principles}}\n') }),
  step('step/vars-files-ok', 'vars_files: {long: fragments/long.md}\n', {
    'lane/fragments/long.md': T('long text\nsecond line\n\n'), '_shared/steps/work.md': def('work', 'Read: {{long}}\n') }),
  step('step/vars-files-bad', 'vars_files: {a: "", b: /abs, c: "a\\\\b", d: ".", e: "..", f: "../x", g: "x/../../y", h: missing.md, i: fragments, j: link.md, k: via/x.md, l: 7, a: dup}\n', {
    'lane/fragments/x.md': T('x\n'), 'lane/link.md': { symlink: 'fragments/x.md' }, 'lane/via': { symlink: 'fragments' },
    '_shared/steps/work.md': def('work', '{{a}}{{b}}\n') }),
  step('step/vars-files-both', 'vars: {a: x}\nvars_files: {a: fragments/a.md}\n', { 'lane/fragments/a.md': T('a\n'), '_shared/steps/work.md': def('work', '{{a}}\n') }),
  step('step/vars-files-not-utf8', 'vars_files: {raw: fragments/raw.md}\n', {
    'lane/fragments/raw.md': B([0x61, 0xff, 0xfe, 0x0a, 0x0a]), '_shared/steps/work.md': def('work', 'Raw: {{raw}}\n') }),
  step('step/vars-files-in-front', 'vars_files: {raw: fragments/raw.md}\n', {
    'lane/fragments/raw.md': B([0x61, 0xff]), '_shared/steps/work.md': T('---\nname: work\ndescription: "{{raw}}"\n---\nbody\n') }),
  step('step/vars-files-not-map', 'vars_files: x\n'),
  step('step/vars-files-clean', 'vars_files: {a: ./fragments//a.md}\n', { 'lane/fragments/a.md': T('a\n'), '_shared/steps/work.md': def('work', '{{a}}\n') }),
  step('step/params-ok', 'params: {mode: fast, unused: "x y"}\n', { '_shared/steps/work.md': def('work', 'Mode {{mode}}.\n') }),
  step('step/params-bad', `params: {Bad: x, a: [1], b: "x\\ny", c: "${'x'.repeat(257)}", d: 7, a: dup}\n`),
  step('step/params-collide', 'vars: {v: x}\nvars_files: {f: fragments/f.md}\nparams: {v: a, f: b, frag: c, principles: d}\n', {
    'lane/fragments/f.md': T('f\n'), '_shared/steps/work.md': def('work', '{{v}} {{f}}\n') }),
  step('step/params-not-map', 'params: [a]\n'),
  step('step/params-256', `params: {p: "${'é'.repeat(128)}", q: "${'é'.repeat(129)}"}\n`),
);

// --- definitions ------------------------------------------------------------------
const defVariants: [string, FileSpec][] = [
  ['no-front', T('just a body\n')],
  ['bad-yaml', T('---\nname: "work\n---\nbody\n')],
  ['not-map', T('---\n[a, b]\n---\nbody\n')],
  ['null-front', T('---\n~\n---\nbody\n')],
  ['dup-removed-unknown', T('---\nname: work\nname: work\noutput: {}\nextra: 1\ndescription: d\n---\nbody\n')],
  ['name-missing', T('---\ndescription: d\n---\nbody\n')],
  ['name-mismatch', T('---\nname: other\ndescription: d\n---\nbody\n')],
  ['name-seq', T('---\nname: [work]\ndescription: d\n---\nbody\n')],
  ['desc-missing', T('---\nname: work\n---\nbody\n')],
  ['desc-blank', T('---\nname: work\ndescription: ""\n---\nbody\n')],
  ['desc-map', T('---\nname: work\ndescription: {a: 1}\n---\nbody\n')],
  ['desc-int', T('---\nname: work\ndescription: 42\n---\nbody\n')],
  ['body-empty', T('---\nname: work\ndescription: d\n---\n\n   \n')],
  ['dashes-in-body', T('---\nname: work\ndescription: d\n---\nbody\n----\nmore\n---\nend\n')],
  ['unclosed', T('---\nname: work\ndescription: d\nbody\n')],
  ['fence-trailing', T('---  \nname: work\ndescription: d\n--- \t\nbody\n')],
  ['fence-junk', T('---\nname: work\ndescription: d\n--- x\nbody\n')],
  ['placeholders', T('---\nname: work\ndescription: d {{frag}}\n---\n{{nope}} {{principles}} {{Upper}} {{a-b}} {{ frag }} {{frag}}{{{frag}}}\nline {{nope}}\n')],
  ['not-utf8-body', B([...Buffer.from('---\nname: work\ndescription: d\n---\nbody '), 0xc3, 0x28, 0x0a])],
  ['not-utf8-front', B([...Buffer.from('---\nname: work\ndescription: '), 0xe2, 0x82, 0x0a, ...Buffer.from('---\nbody\n')])],
  ['utf16', B([0xff, 0xfe, ...Buffer.from('-\0-\0-\0\n\0', 'latin1')])],
  ['tabs-front', T('---\nname: work\n\tdescription: d\n---\nbody\n')],
  ['alias-front', T('---\nname: &n work\ndescription: *n\n---\nbody\n')],
  ['two-docs-front', T('---\nname: work\ndescription: d\n...\n---\nbody\n')],
];
for (const [n, f] of defVariants) add(lane(`def/${n}`, HEAD + STEPS, { 'lane/steps/work.md': f }));
add(
  lane('def/missing', HEAD + 'steps:\n  - id: nodef\n'),
  lane('def/own-wins', HEAD + STEPS, { 'lane/steps/work.md': def('work', 'own\n') }),
  lane('def/steps-is-file', HEAD + STEPS, { 'lane/steps': T('x\n') }),
  lane('def/own-is-dir', HEAD + STEPS, { 'lane/steps/work.md': { dir: true } }),
  lane('def/own-symlink', HEAD + STEPS, { 'lane/steps/work.md': { symlink: '../../_shared/steps/check.md' } }),
  lane('def/dangling-symlink', HEAD + STEPS, { 'lane/steps/work.md': { symlink: 'nowhere.md' } }),
  lane('def/fragment-is-dir', HEAD + STEPS, { '_shared/steps/work.md': def('work', '{{fdir}}\n'), '_shared/fdir.md': { dir: true } }),
  lane('def/fragment-not-utf8', HEAD + STEPS, { '_shared/steps/work.md': def('work', '[{{fbad}}]\n'), '_shared/fbad.md': B([0x20, 0xe3, 0x80, 0x80, 0x61, 0xff, 0xe3, 0x80, 0x80, 0x0a]) }),
  lane('def/fragment-spaces', HEAD + STEPS, { '_shared/steps/work.md': def('work', '[{{fsp}}]\n'), '_shared/fsp.md': T('　\u0085 x  ﻿\n') }),
);

// --- user lanes and lane sets ---------------------------------------------------------
const userFiles = (): Record<string, FileSpec> => ({
  'builtin/_shared/steps/work.md': def('work'),
  'builtin/_shared/frag.md': T('f\n'),
  'builtin/_shared/skills/run.md': skill('run'),
  'builtin/lane/workflow.yaml': T(HEAD + STEPS),
  'builtin/other/workflow.md': T('---\ncontract: 1\n---\n'),
  'builtin/_hidden/workflow.yaml': T(HEAD + STEPS),
  'builtin/afile': T('x\n'),
  'ws/.polyforge/workflows/lane/workflow.yaml': T('contract: 2\nname: lane\n\nname: again\ndescription: d\n' + STEPS),
  'ws/.polyforge/workflows/mine/workflow.yaml': T(HEAD.replace('name: lane', 'name: mine') + 'steps:\n  - id: work\n    skill: run\n  - id: nodef\n    skill: noskill\n'),
  'ws/.polyforge/workflows/other/workflow.yaml': T(HEAD.replace('name: lane', 'name: other') + STEPS),
  'ws/.polyforge/workflows/_x/workflow.yaml': T(HEAD + STEPS),
  'ws/.polyforge/workflows/empty': { dir: true },
  'ws/.polyforge/workflows/link': { symlink: 'mine' },
});
add(
  { name: 'set/user', files: userFiles(), ops: [
    { kind: 'set', builtin: 'builtin', user: 'ws/.polyforge/workflows' },
    { kind: 'user', dir: 'ws/.polyforge/workflows/mine', shared: 'builtin/_shared' },
    { kind: 'user', dir: 'ws/.polyforge/workflows/mine', shared: 'nowhere/_shared' },
    { kind: 'user', dir: 'ws/.polyforge/workflows/missing', shared: 'builtin/_shared' },
    { kind: 'set', builtin: '', user: 'ws/.polyforge/workflows' },
    { kind: 'set', builtin: 'nowhere', user: 'ws/.polyforge/workflows' },
    { kind: 'set', builtin: 'builtin', user: 'ws/nowhere' },
    { kind: 'set', builtin: 'builtin', user: 'builtin/afile' },
    { kind: 'set', builtin: 'builtin/afile', user: '' },
    { kind: 'set', builtin: 'builtin', user: '' },
  ] },
);

const out = { comment: 'synthetic lanes for conformance/go/lanedump and packages/pf-core/test/workflow-dumps.test.ts (polyforge#286 dev.29 B1); written by node packages/pf-core/scripts/gen-lane-cases.ts', cases };
const repo = resolve(import.meta.dirname, '..', '..', '..');
const names = new Set<string>();
for (const c of cases) {
  if (names.has(c.name)) throw new Error(`duplicate case ${c.name}`);
  names.add(c.name);
}
writeFileSync(join(repo, 'conformance', 'golden', 'workflows', 'load-cases.json'), JSON.stringify(out, null, 1) + '\n');
console.log(`wrote ${cases.length} cases`);
