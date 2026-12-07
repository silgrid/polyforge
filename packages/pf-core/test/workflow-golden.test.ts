// The TS lane loader on the recorded CLI goldens (polyforge#286 dev.29 B1,
// plan-test §3 G2): conformance/golden/workflows/validate/*.json (the 29
// WFC fixtures through `pf --json workflows validate <dir>`) and
// show/*.json (the five built-in lanes through `pf --json workflows show
// <dir>`). The documents are rebuilt from the TS loader with the CLI's
// field layout (verbs_workflow.go laneReport/validateReport,
// verbs_workflow_show.go showDoc) and must equal the recorded stdout byte
// for byte. One field is not the loader's and is copied from the golden:
// show's steps[].host_effective (the host default chain, [step_tiers]
// default — lanes B2/C, polyforge#316).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { decode, encodeLine } from '../src/contract/gojson.ts';
import { go, type GoType } from '../src/contract/gotype.ts';
import { ContractErrorType, ContractVersion, type ContractError } from '../src/workflow/contract.ts';
import { base, clean, dir as goDir } from '../src/gostd/filepath.ts';
import { compareGo } from '../src/gostd/text.ts';
import { load, requiresAcceptance, type Lane } from '../src/workflow/load.ts';
import { AcceptanceNone, AcceptanceRequired } from '../src/workflow/registry.ts';

const repo = resolve(import.meta.dirname, '..', '..', '..');
const golden = join(repo, 'conformance', 'golden', 'workflows');

type Rec = Record<string, any>;
const S = go.string;
const strs = go.slice(S);

const LaneReportT = go.struct('cli.laneReport', () => [
  go.field('name', S), go.field('dir', S), go.field('source', S, 'omitempty'), go.field('ok', go.bool),
  go.field('errors', go.slice(ContractErrorType)),
]);
const ValidateT = go.struct('cli.validateReport', () => [
  go.field('ok', go.bool), go.field('contract', go.int), go.field('workspace', S, 'omitempty'),
  go.field('lane_set', S, 'omitempty'), go.field('user_lanes', S, 'omitempty'), go.field('cells', strs, 'omitempty'),
  go.field('lanes', go.slice(LaneReportT)),
]);

const ChainT = go.struct('cli.effectiveChain', () => [go.field('models', strs), go.field('from', S)]);
const ParamT = go.struct('cli.stepParam', () => [go.field('value', S), go.field('from', S)]);
const AccessT = go.struct('cli.showAccess', () => [go.field('files', S, 'omitempty'), go.field('network', S, 'omitempty'), go.field('deny', strs, 'omitempty')]);
const ShowStepT = go.struct('cli.showStep', () => [
  go.field('id', S), go.field('index', go.int), go.field('gate', go.bool), go.field('on_fail', S), go.field('waivable', go.bool),
  go.field('skippable', go.bool), go.field('rewind_only', go.bool), go.field('fixup_only', go.bool, 'omitempty'), go.field('protected_stop', go.bool), go.field('human_mergeable', go.bool),
  go.field('model_candidates', strs),
  go.field('budget', go.struct('cli.showBudget', () => [go.field('wall_minutes', go.int), go.field('tool_minutes', go.int)])),
  go.field('resources', go.struct('cli.showResources', () => [go.field('admission', S), go.field('locks', strs)])),
  go.field('hub', go.struct('cli.showHub', () => [go.field('verbs', strs), go.field('attrs', strs), go.field('allowed', strs)])),
  go.field('wrap_attrs', strs),
  go.field('fast_check_proof', go.ptr(go.struct('cli.showProof', () => [go.field('result', S), go.field('command', S)]))),
  go.field('facts_proof', go.ptr(go.struct('cli.showProof', () => [go.field('result', S), go.field('command', S)]))),
  go.field('record_proof', go.ptr(go.struct('cli.showProof', () => [go.field('result', S), go.field('command', S)])), 'omitempty'),
  go.field('params', go.map(S)), go.field('vars', go.map(S)),
  go.field('definition', go.struct('cli.showResolved', () => [go.field('file', S), go.field('from', S)])),
  go.field('skill', go.ptr(go.struct('cli.showSkill', () => [
    go.field('name', S), go.field('file', S), go.field('from', S), go.field('description', S), go.field('commands', strs)]))),
  go.field('host_effective', ChainT), go.field('effective', go.map(ChainT)), go.field('skip', go.map(go.bool)),
  go.field('by', go.map(S)), go.field('param_values', go.map(go.map(ParamT))), go.field('access', go.ptr(AccessT), 'omitempty'),
]);
const ShowT = go.struct('cli.showDoc', () => [
  go.field('contract', go.int), go.field('workflows_dir', S), go.field('workspace', go.ptr(S)), go.field('projects', strs),
  go.field('reason', S), go.field('name', S), go.field('dir', S), go.field('source', S), go.field('shared', S), go.field('ok', go.bool),
  go.field('errors', go.slice(ContractErrorType)), go.field('description', S), go.field('acceptance', S), go.field('exclusive', go.bool),
  go.field('max_rewinds', go.int),
  go.field('uncounted_rewinds', go.ptr(go.struct('cli.showUncounted', () => [go.field('reason_contains', S), go.field('max', go.int)]))),
  go.field('landing_lock', go.ptr(go.struct('cli.showInterval', () => [go.field('enter', S), go.field('exit', S)]))),
  go.field('epic', go.bool), go.field('children_branch', S), go.field('resume_reset', S), go.field('retired_keys', strs, 'omitempty'),
  go.field('defaults', go.struct('cli.showDefaults', () => [
    go.field('model_candidates', strs), go.field('effective', go.map(ChainT)), go.field('access', go.ptr(AccessT), 'omitempty'),
  ])),
  go.field('steps', go.slice(ShowStepT)),
  go.field('files', go.slice(go.struct('cli.showFile', () => [
    go.field('path', S), go.field('kind', S), go.field('size', go.int), go.field('sha256', S), go.field('symlink', go.bool)]))),
]);

function goldens(sub: string): [string, Rec][] {
  const d = join(golden, sub);
  return readdirSync(d).filter((f) => f.endsWith('.json')).sort()
    .map((f) => [f, JSON.parse(readFileSync(join(d, f), 'utf8')) as Rec]);
}

const nn = <T>(x: T[] | null): T[] => x ?? [];
const nm = <T>(x: Map<string, T> | null): Map<string, T> => x ?? new Map();

/** laneFileKind (verbs_workflow_show.go). */
function laneFileKind(rel: string): string {
  const oneLevel = (d: string) => rel.startsWith(d + '/') && rel.length > d.length + 1 && !rel.slice(d.length + 1).includes('/');
  if (rel === 'workflow.yaml') return 'workflow';
  if (rel === 'README.md') return 'readme';
  if (oneLevel('steps')) return 'step';
  if (oneLevel('skills')) return 'skill';
  if (oneLevel('fragments')) return 'fragment';
  if (oneLevel('tests')) return 'test';
  if (rel.startsWith('scripts/')) return 'script';
  return 'other';
}

/** laneFiles (verbs_workflow_show.go): every file and symlink under dir, by path. */
function laneFiles(dir: string): Rec[] {
  const out: Rec[] = [];
  const walk = (d: string, rel: string) => {
    for (const name of readdirSync(d).sort(compareGo)) {
      const p = join(d, name);
      const r = rel === '' ? name : rel + '/' + name;
      const st = lstatSync(p);
      if (st.isDirectory()) walk(p, r);
      else if (st.isSymbolicLink()) out.push({ path: r, kind: laneFileKind(r), size: 0, sha256: '', symlink: true });
      else if (st.isFile()) {
        const raw = readFileSync(p);
        out.push({ path: r, kind: laneFileKind(r), size: raw.length, sha256: createHash('sha256').update(raw).digest('hex'), symlink: false });
      }
    }
  };
  walk(dir, '');
  return out.sort((a, b) => compareGo(a['path'], b['path']));
}

function showDoc(abs: string, lane: Lane, errors: ContractError[], hostEffective: Rec[]): Rec {
  return {
    contract: ContractVersion, workflows_dir: goDir(lane.shared), workspace: null, projects: [], reason: '',
    name: base(clean(abs)), dir: abs, source: '', shared: lane.shared, ok: errors.length === 0, errors,
    description: lane.description, acceptance: requiresAcceptance(lane) ? AcceptanceRequired : AcceptanceNone,
    exclusive: lane.exclusive, max_rewinds: lane.maxRewinds,
    uncounted_rewinds: lane.uncountedRewinds && { reason_contains: lane.uncountedRewinds.reasonContains, max: lane.uncountedRewinds.max },
    landing_lock: lane.leaseInterval && { enter: lane.leaseInterval.enter, exit: lane.leaseInterval.exit },
    epic: lane.epic, children_branch: lane.childrenBranch, resume_reset: lane.resumeReset,
    retired_keys: lane.retiredKeys().length > 0 ? lane.retiredKeys() : null,
    defaults: { model_candidates: nn(lane.defaults?.modelCandidates ?? null), effective: new Map(), access: lane.defaults?.access },
    steps: lane.steps.map((s, i) => {
      let skill: Rec | null = null;
      if (s.skill !== '') {
        const sf = lane.skillFile(s.skill);
        skill = { name: s.skill, file: sf.path, from: sf.from, description: '', commands: [] };
        try {
          const parsed = lane.skill(s.skill);
          skill['description'] = parsed.description;
          skill['commands'] = nn(parsed.commands);
        } catch {
          // a skill that does not parse shows without its description
        }
      }
      const def = lane.definitionFile(s.id);
      return {
        id: s.id, index: i, gate: s.gate, on_fail: s.onFailTarget, waivable: s.waivable, skippable: s.skippable,
        rewind_only: s.rewindOnly, protected_stop: s.protectedStop, human_mergeable: s.humanMergeable,
        model_candidates: nn(s.modelCandidates),
        budget: { wall_minutes: s.wallMinutes, tool_minutes: s.toolMinutes },
        resources: s.resources ? { admission: s.resources.admission, locks: nn(s.resources.locks) } : { admission: '', locks: [] },
        hub: { verbs: nn(s.hub), attrs: nn(s.hubAttrs), allowed: nn(s.hubAllowed()) }, wrap_attrs: nn(s.wrapAttrs),
        fast_check_proof: s.fastCheckProof && { result: s.fastCheckProof.result, command: s.fastCheckProof.command },
        facts_proof: s.factsProof && { result: s.factsProof.result, command: s.factsProof.command },
        fixup_only: s.fixupOnly, record_proof: s.recordProof && { result: s.recordProof.result, command: s.recordProof.command },
        params: nm(s.params), vars: nm(s.vars), definition: { file: def.path, from: def.from }, skill,
        host_effective: hostEffective[i], effective: new Map(), skip: new Map(), by: new Map(), param_values: new Map(), access: s.access,
      };
    }),
    files: laneFiles(abs),
  };
}

test('validate goldens: the 29 WFC fixtures rebuild byte for byte', () => {
  const back = process.cwd();
  process.chdir(repo);
  try {
    const cases = goldens('validate');
    assert.equal(cases.length, 29);
    for (const [file, g] of cases) {
      const d = g['argv'][3] as string;
      const { errors } = load(d);
      const rep = { ok: errors.length === 0, contract: ContractVersion,
        lanes: [{ name: base(clean(d)), dir: d, ok: errors.length === 0, errors }] };
      assert.equal(encodeLine(ValidateT as GoType<Rec>, rep, { indent: '  ' }), g['stdout'], file);
      assert.equal(g['exit'], errors.length === 0 ? 0 : 1, file);
    }
  } finally {
    process.chdir(back);
  }
});

test('show goldens: the five built-in lanes rebuild byte for byte (host_effective from the golden)', () => {
  const cases = goldens('show');
  assert.equal(cases.length, 5);
  for (const [file, g] of cases) {
    const abs = join(repo, g['argv'][3] as string);
    const want = g['stdout'] as string;
    const recorded = decode(ShowT as GoType<Rec>, want.replaceAll('<repo>', repo));
    const { lane, errors } = load(abs);
    assert.ok(lane, file);
    const doc = showDoc(abs, lane, errors, (recorded['steps'] as Rec[]).map((s) => s['host_effective']));
    const got = encodeLine(ShowT as GoType<Rec>, doc, { indent: '  ' }).replaceAll(repo, '<repo>');
    assert.equal(got, want, file);
  }
});
