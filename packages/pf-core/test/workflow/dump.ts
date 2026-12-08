// dump.ts — the TS twin of conformance/go/lanedump (polyforge#286 dev.29
// B1): the same reads of a lane directory, encoded through Go type
// descriptors, so a test compares the TS lane loader's answer with the Go
// one byte for byte. Field names and order are the Go dump's.

import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { marshal } from '../../src/contract/gojson.ts';
import { go, type GoType } from '../../src/contract/gotype.ts';
import { asLoadError, ContractErrorType, type ContractError } from '../../src/workflow/contract.ts';
import { bytesOf, type GoStr } from '../../src/workflow/gofs.ts';
import { base, dir as goDir } from '../../src/gostd/filepath.ts';
import { compareGo, sortedGo } from '../../src/gostd/text.ts';
import { contentHash } from '../../src/workflow/snapshot.ts';
import { LaneSet } from '../../src/workflow/laneset.ts';
import {
  load, loadUser, readDefinition, renderDefinition, requiresAcceptance, resourcesHolds,
  type Lane, type Step, type StepAccess,
} from '../../src/workflow/load.ts';
import { laneKeys, LockMerge, stepKeys } from '../../src/workflow/registry.ts';
import { readSkill, skillPathIn, type Skill } from '../../src/workflow/skill.ts';
import { lanePresent, siblingShared, stepDefinitionPath } from '../../src/workflow/workflow.ts';

// --- workflow.Lane as encoding/json writes the Go struct -----------------

const S = go.string;
const strs = go.slice(go.string);

const UncountedT = go.struct('workflow.UncountedRewinds', () => [go.field('ReasonContains', S), go.field('Max', go.int)]);
const LeaseT = go.struct('workflow.LeaseInterval', () => [go.field('Enter', S), go.field('Exit', S)]);
const AccessT = go.struct('workflow.StepAccess', () => [
  go.field('Files', S, 'omitempty'), go.field('Network', S, 'omitempty'), go.field('Deny', strs, 'omitempty'),
]);
const DefaultsT = go.struct('workflow.Defaults', () => [
  go.field('ModelCandidates', strs), go.field('TiersDeclared', go.bool), go.field('Access', go.ptr(AccessT), 'omitempty'),
]);
const ResourcesT = go.struct('workflow.Resources', () => [go.field('Admission', S), go.field('Locks', strs)]);
const ProofT = go.struct('workflow.FastCheckProof', () => [go.field('Result', S), go.field('Command', S)]);
const StepT = go.struct('workflow.Step', () => [
  go.field('ID', S), go.field('Gate', go.bool), go.field('OnFailTarget', S), go.field('WallMinutes', go.int),
  go.field('ModelCandidates', strs), go.field('Vars', go.map(S)), go.field('Waivable', go.bool), go.field('Skippable', go.bool),
  go.field('RewindOnly', go.bool), go.field('FixupOnly', go.bool), go.field('HumanMergeable', go.bool), go.field('Wrap', go.bool),
  go.field('ToolMinutes', go.int), go.field('ModelTierDeclared', go.bool), go.field('Skill', S), go.field('Resources', go.ptr(ResourcesT)),
  go.field('Hub', strs), go.field('HubAttrs', strs), go.field('WrapAttrs', strs), go.field('FastCheckProof', go.ptr(ProofT)),
  go.field('FactsProof', go.ptr(ProofT)), go.field('RecordProof', go.ptr(ProofT)), go.field('Params', go.map(S)), go.field('Access', go.ptr(AccessT), 'omitempty'),
]);
const AdaptedT = go.struct('workflow.Adapted', () => [go.field('From', go.int), go.field('Notes', strs)]);
const FitsT = go.struct('workflow.LaneFits', () => [go.field('ConfPaths', S), go.field('Paths', strs), go.field('MaxFiles', go.int)]);
export const LaneT = go.struct('workflow.Lane', () => [
  go.field('Dir', S), go.field('Shared', S), go.field('Contract', go.int), go.field('Adapted', go.ptr(AdaptedT), 'omitempty'), go.field('Name', S), go.field('Description', S),
  go.field('MaxRewinds', go.int), go.field('UncountedRewinds', go.ptr(UncountedT)), go.field('Exclusive', go.bool),
  go.field('Acceptance', S), go.field('ChildrenBranch', S), go.field('Epic', go.bool), go.field('ResumeReset', S),
  go.field('Fits', go.ptr(FitsT)), go.field('LeaseInterval', go.ptr(LeaseT)), go.field('Defaults', go.ptr(DefaultsT)), go.field('Steps', go.slice(StepT)),
]);

function goStep(s: Step): unknown {
  return {
    ID: s.id, Gate: s.gate, OnFailTarget: s.onFailTarget, WallMinutes: s.wallMinutes, ModelCandidates: s.modelCandidates,
    Vars: s.vars, Waivable: s.waivable, Skippable: s.skippable, RewindOnly: s.rewindOnly, FixupOnly: s.fixupOnly, HumanMergeable: s.humanMergeable,
    Wrap: s.wrap, ToolMinutes: s.toolMinutes, ModelTierDeclared: s.modelTierDeclared, Skill: s.skill,
    Resources: s.resources && { Admission: s.resources.admission, Locks: s.resources.locks },
    Hub: s.hub, HubAttrs: s.hubAttrs, WrapAttrs: s.wrapAttrs,
    FastCheckProof: s.fastCheckProof && { Result: s.fastCheckProof.result, Command: s.fastCheckProof.command },
    FactsProof: s.factsProof && { Result: s.factsProof.result, Command: s.factsProof.command },
    RecordProof: s.recordProof && { Result: s.recordProof.result, Command: s.recordProof.command },
    Params: s.params, Access: goAccess(s.access),
  };
}

function goAccess(a: StepAccess | undefined): unknown {
  return a === undefined ? null : { Files: a.files ?? '', Network: a.network ?? '', Deny: a.deny ?? null };
}

export function goLane(l: Lane | null): unknown {
  if (l === null) return null;
  return {
    Dir: l.dir, Shared: l.shared, Contract: l.contract, Adapted: l.adapted && { From: l.adapted.from, Notes: l.adapted.notes }, Name: l.name, Description: l.description, MaxRewinds: l.maxRewinds,
    UncountedRewinds: l.uncountedRewinds && { ReasonContains: l.uncountedRewinds.reasonContains, Max: l.uncountedRewinds.max },
    Exclusive: l.exclusive, Acceptance: l.acceptance, ChildrenBranch: l.childrenBranch, Epic: l.epic, ResumeReset: l.resumeReset,
    Fits: l.fits && { ConfPaths: l.fits.confPaths, Paths: l.fits.paths, MaxFiles: l.fits.maxFiles },
    LeaseInterval: l.leaseInterval && { Enter: l.leaseInterval.enter, Exit: l.leaseInterval.exit },
    Defaults: l.defaults && { ModelCandidates: l.defaults.modelCandidates, TiersDeclared: l.defaults.tiersDeclared, Access: goAccess(l.defaults.access) },
    Steps: l.steps.length === 0 ? null : l.steps.map(goStep),
  };
}

// --- the dump documents ----------------------------------------------------

const OpT = go.struct('lanedump.op', () => [
  go.field('kind', S), go.field('dir', S, 'omitempty'), go.field('shared', S, 'omitempty'),
  go.field('builtin', S, 'omitempty'), go.field('user', S, 'omitempty'),
]);
const TextReadT = go.struct('lanedump.textRead', () => [
  go.field('path', S, 'omitempty'), go.field('len', go.int), go.field('sha256', S), go.field('error', S),
]);
const SkillReadT = go.struct('lanedump.skillRead', () => [
  go.field('path', S), go.field('name', S), go.field('description', S), go.field('commands', strs),
  go.field('body_len', go.int), go.field('body_sha256', S), go.field('error', S),
]);
const StepDumpT = go.struct('lanedump.stepDump', () => [
  go.field('id', S), go.field('yaml_path', S), go.field('key_lines', go.map(go.int)), go.field('hub_allowed', strs),
  go.field('heavy', go.bool), go.field('holds_merge', go.bool),
  go.field('definition_file', S), go.field('definition_from', S), go.field('step_definition_path', S),
  go.field('read_definition', TextReadT), go.field('render_definition', TextReadT),
  go.field('skill_file', S), go.field('skill_from', S), go.field('skill_path', S),
  go.field('skill', go.ptr(SkillReadT)), go.field('read_skill', go.ptr(SkillReadT)),
]);
export const LaneDumpT = go.struct('lanedump.laneDump', () => [
  go.field('op', OpT), go.field('errors', go.slice(ContractErrorType)), go.field('load_error', S),
  go.field('lane_present', go.bool), go.field('content_hash', S), go.field('lane', go.ptr(LaneT)), go.field('requires_acceptance', go.bool),
  go.field('retired_keys', strs),
  go.field('key_lines', go.map(go.int)), go.field('steps', go.slice(StepDumpT)),
]);
const SetLaneT = go.struct('lanedump.setLane', () => [
  go.field('name', S), go.field('dir', S), go.field('source', S), go.field('shadowed', go.bool), go.field('dump', LaneDumpT),
]);
const ResolvedT = go.struct('lanedump.resolved', () => [go.field('dir', S), go.field('source', S), go.field('ok', go.bool)]);
const SetLoadT = go.struct('lanedump.setLoad', () => [go.field('lane', S), go.field('source', S), go.field('error', S)]);
export const SetDumpT = go.struct('lanedump.setDump', () => [
  go.field('op', OpT), go.field('lanes', go.slice(SetLaneT)), go.field('lanes_error', S),
  go.field('step_ids', strs), go.field('step_ids_error', S), go.field('skippable', strs), go.field('human_mergeable', strs),
  go.field('declared_params', go.map(strs)), go.field('declared_params_error', S),
  go.field('resolve', go.map(ResolvedT)), go.field('load', go.map(SetLoadT)),
]);

export interface Op {
  kind: string;
  dir?: string;
  shared?: string;
  builtin?: string;
  user?: string;
}

function hashOf(b: GoStr): [number, string] {
  const raw = bytesOf(b);
  return [raw.length, createHash('sha256').update(raw).digest('hex')];
}

function errText(e: unknown): string {
  return e === null || e === undefined ? '' : (e as Error).message;
}

function skillOf(read: () => Skill): unknown {
  try {
    const sk = read();
    const [n, h] = hashOf(sk.body);
    return { path: sk.path, name: sk.name, description: sk.description, commands: sk.commands, body_len: n, body_sha256: h, error: '' };
  } catch (e) {
    return { path: '', name: '', description: '', commands: null, body_len: 0, body_sha256: '', error: errText(e) };
  }
}

function dumpLaneValue(o: Op, dir: string, lane: Lane | null, errs: ContractError[]): unknown {
  const keyLines = new Map<string, number>();
  for (const k of sortedGo(laneKeys.keys())) {
    const n = lane?.keyLine(k) ?? 0;
    if (n > 0) keyLines.set(k, n);
  }
  const steps: unknown[] = [];
  if (lane !== null) {
    for (const s of lane.steps) {
      const kl = new Map<string, number>();
      for (const k of sortedGo(stepKeys.keys())) {
        const n = s.keyLine(k);
        if (n > 0) kl.set(k, n);
      }
      const def = lane.definitionFile(s.id);
      const sd: Record<string, unknown> = {
        id: s.id, yaml_path: s.yamlPath(), key_lines: kl, hub_allowed: s.hubAllowed(),
        heavy: s.resources !== null && s.resources.heavy(), holds_merge: resourcesHolds(s.resources, LockMerge),
        definition_file: def.path, definition_from: def.from, step_definition_path: stepDefinitionPath(lane.dir, s.id),
        skill_file: '', skill_from: '', skill_path: '', skill: null, read_skill: null,
      };
      try {
        const d = readDefinition(lane.dir, s.id, s.vars, s.params);
        const [n, h] = hashOf(d.body);
        sd['read_definition'] = { path: d.path, len: n, sha256: h, error: '' };
      } catch (e) {
        sd['read_definition'] = { path: '', len: 0, sha256: '', error: errText(e) };
      }
      try {
        const [n, h] = hashOf(renderDefinition(lane.dir, s.id, s.vars, s.params));
        sd['render_definition'] = { len: n, sha256: h, error: '' };
      } catch (e) {
        sd['render_definition'] = { len: 0, sha256: '', error: errText(e) };
      }
      if (s.skill !== '') {
        const sf = lane.skillFile(s.skill);
        sd['skill_file'] = sf.path;
        sd['skill_from'] = sf.from;
        sd['skill_path'] = skillPathIn(lane.dir, siblingShared(lane.dir), s.skill);
        sd['skill'] = skillOf(() => lane.skill(s.skill));
        sd['read_skill'] = skillOf(() => readSkill(lane.dir, s.skill));
      }
      steps.push(sd);
    }
  }
  return {
    op: o, errors: errs.length === 0 ? null : errs, load_error: errText(asLoadError(dir, errs)), lane_present: lanePresent(goDir(dir), base(dir)),
    content_hash: contentHashOf(dir),
    lane: goLane(lane), requires_acceptance: requiresAcceptance(lane), retired_keys: (lane?.retiredKeys() ?? []).length > 0 ? lane!.retiredKeys() : null, key_lines: keyLines, steps,
  };
}

/** lanedump's contentHashOf: ContentHash over the regular files under dir ("" on a failure). */
function contentHashOf(dir: string): string {
  const rels: string[] = [];
  const walk = (d: string, rel: string): void => {
    for (const e of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => compareGo(a.name, b.name))) {
      const r = rel === '' ? e.name : rel + '/' + e.name;
      if (e.isDirectory()) walk(path.join(d, e.name), r);
      else if (e.isFile()) rels.push(r);
    }
  };
  try {
    const st = fs.lstatSync(dir);
    if (st.isFile()) rels.push('.');
    else if (st.isDirectory()) walk(dir, '');
    return contentHash(dir, rels);
  } catch {
    return '';
  }
}

function dumpSetValue(o: Op): unknown {
  const set = new LaneSet(o.builtin ?? '', o.user ?? '');
  const names = new Set(['nope', '_shared', '', 'a/b']);
  const lanesOut: unknown[] = [];
  let lanesError = '';
  try {
    for (const sl of set.lanes()) {
      lanesOut.push({ name: sl.name, dir: sl.dir, source: sl.source, shadowed: sl.shadowed,
        dump: dumpLaneValue({ kind: 'set-lane', dir: sl.dir }, sl.dir, sl.lane, sl.errors) });
      names.add(sl.name);
    }
  } catch (e) {
    lanesError = errText(e);
  }
  const ids = set.stepIDs();
  const sk = set.skippableSteps();
  const hm = set.humanMergeableSteps();
  const dp = set.declaredParams();
  const declared = new Map<string, string[]>();
  for (const [step, ps] of dp.params ?? new Map<string, Set<string>>()) declared.set(step, sortedGo(ps));
  const resolve = new Map<string, unknown>();
  const loads = new Map<string, unknown>();
  for (const name of names) {
    const r = set.resolve(name);
    resolve.set(name, { dir: r.dir, source: r.source, ok: r.ok });
    const l = set.load(name);
    loads.set(name, { lane: l.lane?.name ?? '', source: l.source, error: errText(l.error) });
  }
  return {
    op: o, lanes: lanesOut, lanes_error: lanesError,
    step_ids: sortedGo(ids.ids ?? []), step_ids_error: errText(ids.error),
    skippable: sortedGo(sk.ids ?? []), human_mergeable: sortedGo(hm.ids ?? []),
    declared_params: declared, declared_params_error: errText(dp.error), resolve, load: loads,
  };
}

/** One read's dump, as the Go dump's json.Marshal writes it. */
export function runOp(o: Op): string {
  switch (o.kind) {
    case 'load': {
      const r = load(o.dir!);
      return marshal(LaneDumpT as GoType<unknown>, dumpLaneValue(o, o.dir!, r.lane, r.errors));
    }
    case 'user': {
      const r = loadUser(o.dir!, o.shared!);
      return marshal(LaneDumpT as GoType<unknown>, dumpLaneValue(o, o.dir!, r.lane, r.errors));
    }
    case 'set':
      return marshal(SetDumpT as GoType<unknown>, dumpSetValue(o));
  }
  throw new Error(`unknown op kind ${o.kind}`);
}

// --- synthetic cases -------------------------------------------------------

export interface FileSpec {
  text?: string;
  b64?: string;
  symlink?: string;
  dir?: boolean;
  delete?: boolean;
}

export interface SynthCase {
  name: string;
  /** a repository directory copied in first (regular files; scripts/ and README.md left out) */
  base?: string;
  files: Record<string, FileSpec>;
  ops: Op[];
}

/** copyTree: lanedump's copyTree — the regular files under src, without scripts/ and README.md. */
export function copyTree(src: string, dst: string): void {
  fs.mkdirSync(dst, { recursive: true });
  for (const e of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, e.name);
    const d = path.join(dst, e.name);
    if (e.isDirectory()) {
      if (e.name !== 'scripts') copyTree(s, d);
    } else if (e.isFile() && e.name !== 'README.md') {
      fs.writeFileSync(d, fs.readFileSync(s));
    }
  }
}

const repoRoot = path.resolve(import.meta.dirname, '..', '..', '..', '..');

/** materialize lays a case's files out under dir, in path order (lanedump's materialize). */
export function materialize(dir: string, files: Record<string, FileSpec>): void {
  for (const p of sortedGo(Object.keys(files))) {
    const f = files[p]!;
    const full = path.join(dir, p);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    if (f.delete) fs.rmSync(full, { recursive: true, force: true });
    else if (f.dir) fs.mkdirSync(full, { recursive: true });
    else if (f.symlink) fs.symlinkSync(f.symlink, full);
    else if (f.text !== undefined) fs.writeFileSync(full, f.text);
    else fs.writeFileSync(full, Buffer.from(f.b64 ?? '', 'base64'));
  }
}

/** The rows `<name>#<i>\t<json>` of synthetic cases, each run in a fresh root under tmp. */
export function synthRows(cases: SynthCase[], tmp: string): [string, string][] {
  const out: [string, string][] = [];
  const back = process.cwd();
  cases.forEach((c, ci) => {
    const root = path.join(tmp, String(ci), 'root');
    if (c.base) copyTree(path.join(repoRoot, c.base), root);
    materialize(root, c.files);
    process.chdir(root);
    try {
      c.ops.forEach((o, i) => out.push([`${c.name}#${i}`, runOp(o)]));
    } finally {
      process.chdir(back);
    }
  });
  return out;
}
