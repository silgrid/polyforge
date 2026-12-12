// load.ts — the one lane loader (port of internal/common/workflow/load.go,
// polyforge#286 dev.29 B1; docs/reference/workflow-contract.md). Every
// reader of a lane definition calls load and nothing else. It decodes
// strictly (every unknown key at every level and every duplicate key is a
// defect) over yaml.v3's node trees (../yaml), judges the lane against the
// registry (registry.ts), resolves and parses every step's definition file
// and skill and renders every definition with its vars and fragments. It
// collects every defect before it answers; the defects, their order and
// their text are the Go loader's byte for byte (a YAML syntax error's text
// is npm yaml's since dev.30 COMPAT).
//
// Go shapes kept: a nil slice or map is null (a non-nil empty one []/an
// empty Map), a nil pointer null; Go maps are Maps; a Go int is a GoInt
// (a number, or a bigint beyond 2^53).

import { goQuote, trimSpace, sortedGo } from '../gostd/text.ts';
import {
  Decoder, MappingNode, ScalarNode, SequenceNode, decodeBool, decodeInt, unmarshal, unmarshalNode, y, YAMLError, type Node,
} from '@polyforge/kernel';
import { normalizeCandidate, CandidateError } from '../../../workitem/src/workflow/candidate.ts';
import {
  CodeContractMissing, CodeContractRetired, CodeContractVersion, CodeDefinitionFront, CodeDefinitionMissing, CodeDescription,
  CodeInvalidValue, CodeLaneFile, CodeMissingKey, CodeModelCandidate, CodeName, CodeOnFail, CodePlaceholder,
  CodeSkill, CodeStepID, CodeUnknownKey, ContractVersion, MinContractVersion, SessionStepID, UpgradeSection, asLoadError, sortErrors, type ContractError,
} from './contract.ts';
import {
  bytesOf, goStr, lstat, trimRightBytes, trimSpaceBytes, type GoStr,
} from './gofs.ts';
import { base, clean, isAbs, join } from '../gostd/filepath.ts';
import { GoOSError } from '../gostd/oserr.ts';
import { readFile } from '../gostd/fs.ts';
import {
  AcceptanceNone, AcceptanceRequired, AccessActionClasses, AccessCmdPrefix, AccessFilesScopes, AccessNetworkValues,
  AccessSessionOnlyHints, AdmissionHeavy, AdmissionNone, DefaultUncountedRewinds, HubVerbs, LockBar,
  LockBarRemovedHint, LockMerge, MaxToolMinutes, ParamName, ParamNameSrc, SkillsDir, accessKeys, budgetKeys, defKeys,
  defaultsKeys, fastCheckProofKeys, fitsKeys, hubKeys, recordProofKeys, idPattern, landingLockKeys, laneKeys, onFailKeys, removedKeys,
  resourcesKeys, stepKeys, uncountedRewindsKeys, wrapAttrName, wrapAttrNameSrc, type KeySpec,
} from './registry.ts';
import { childrenBranchDefect } from './childrenbranch.ts';
import { adaptLane, declaredContract, type Adapted } from './contract-adapt.ts';
import { parseSkill, readSkillIn, skillPathIn, type Skill } from './skill.ts';
import {
  Contract4File, SharedDir, WorkflowFile, replacePlaceholders, sharedFragmentIn, siblingShared,
  splitFrontmatter, statFails, stepDefinitionPathIn,
} from './workflow.ts';

/** A Go int: a number, or a bigint outside the safe range. */
export type GoInt = number | bigint;

/** goInt: b as a number when it is safe. */
export function goInt(b: bigint): GoInt {
  return b >= -9007199254740991n && b <= 9007199254740991n ? Number(b) : b;
}

/** Contract4Hint: the rewrite of a lane that carries a workflow.md. */
export const Contract4Hint = 'workflow contract 1 reads workflow.yaml: move workflow.md\'s frontmatter (the YAML between its --- fences) into workflow.yaml with `contract: 2`, its Markdown body into README.md, and delete workflow.md';

/** MaxParamValueBytes bounds one parameter's value. */
export const MaxParamValueBytes = 256;

const utf8 = new TextEncoder();

/**
 * ParamValueProblem: why value is not a legal parameter value ("" when it
 * is): one line, at most MaxParamValueBytes bytes.
 */
export function paramValueProblem(value: string): string {
  if (value.includes('\n') || value.includes('\r')) return 'a param value is one line (no newline)';
  if (utf8.encode(value).length > MaxParamValueBytes) return `a param value is at most ${MaxParamValueBytes} bytes`;
  return '';
}

/** LeaseInterval: the lane's declared landing-lock interval `landing_lock: {enter, exit}`. */
export interface LeaseInterval {
  enter: string;
  exit: string;
}

/** UncountedRewinds: the lane's declared uncounted rewind class. */
export interface UncountedRewinds {
  reasonContains: string;
  max: GoInt;
}

/** Defaults: the workflow-level fallback candidates and the access layer under every step's own. */
export interface Defaults {
  modelCandidates: string[] | null;
  /**
   * whether the lane declares the retired `defaults.tiers` (accepted and never read; RetiredKeyNote). Transitional:
   * the key goes to removedKeys at the next workflow contract bump, and this field with it.
   */
  tiersDeclared: boolean;
  /** `defaults.access` as declared (undefined: none) */
  access?: StepAccess;
}

/** A files scope of `access.files` (AccessFilesScopes). */
export type AccessFiles = 'any' | 'workspace' | 'read-only';
/** A network value of `access.network` (AccessNetworkValues). */
export type AccessNetwork = 'open' | 'off';
/** An action of `access.deny`: a built-in class (AccessActionClasses) or `cmd:<glob>`. */
export type AccessAction = 'push' | 'destructive' | 'install' | `cmd:${string}`;

/**
 * StepAccess: an `access` map (a step's, `defaults.access`; auth-model §4.1) — the keys it declares, an undeclared key
 * absent. deny holds the actions in declaration order, a cmd: glob trimmed with its blank runs folded to one space.
 * packages/session/src/access's StepAccess is the same type (its loader test holds the two assignable both ways); its
 * step compiler gives an undeclared key the built-in default. Go's twin: workflow.StepAccess.
 */
export interface StepAccess {
  readonly files?: AccessFiles;
  readonly network?: AccessNetwork;
  readonly deny?: readonly AccessAction[];
}

/** FastCheckProof: a step's `fast_check_proof` (and `facts_proof`) templates. */
export interface FastCheckProof {
  result: string;
  command: string;
}

/** Resources: a step's declared resources. */
export class Resources {
  admission: string;
  locks: string[] | null = null;
  constructor(admission: string) {
    this.admission = admission;
  }
  /** Holds: whether the resources declare lock. */
  holds(lock: string): boolean {
    return (this.locks ?? []).includes(lock);
  }
  /** Heavy: whether the resources ask the heavy-run admission. */
  heavy(): boolean {
    return this.admission === AdmissionHeavy;
  }
}

/** (*Resources).Holds on a possibly nil receiver. */
export function resourcesHolds(r: Resources | null, lock: string): boolean {
  return r !== null && r.holds(lock);
}

/** Step: one loaded step entry. */
export class Step {
  id = '';
  gate = false;
  /** the gate's on_fail target ("" = none) */
  onFailTarget = '';
  wallMinutes: GoInt = 0;
  modelCandidates: string[] | null = null;
  vars: Map<string, GoStr> | null = null;
  waivable = false;
  skippable = false;
  rewindOnly = false;
  /** `fixup_only`: runs only when the gate right before it hands off fixup */
  fixupOnly = false;
  humanMergeable = false;
  /** `wrap`: the lane's wrap step, run while the work item wraps up */
  wrap = false;
  /** budget.tool_minutes (0 = none declared) */
  toolMinutes: GoInt = 0;
  /** whether the step declares the retired `model_tier` (accepted and never read; Defaults.tiersDeclared) */
  modelTierDeclared = false;
  skill = '';
  resources: Resources | null = null;
  hub: string[] | null = null;
  hubAttrs: string[] | null = null;
  wrapAttrs: string[] | null = null;
  fastCheckProof: FastCheckProof | null = null;
  factsProof: FastCheckProof | null = null;
  /** `record_proof`: the step's own record check (one result, no {repo}) */
  recordProof: FastCheckProof | null = null;
  params: Map<string, string> | null = null;
  /**
   * the composed `access` (undefined: no layer declares a key) — each key from the step's own map, else
   * defaults.access; deny one layer's list, never merged
   */
  access?: StepAccess;

  /** the workflow.yaml lines of the vars' keys (a vars_files var's: its vars_files key) */
  varLines: Map<string, number> | null = null;
  /** the vars read through vars_files */
  fileVars: Set<string> | null = null;
  readonly #path: string;
  readonly #nodes: Map<string, Node>;

  constructor(path: string, nodes: Map<string, Node>) {
    this.#path = path;
    this.#nodes = nodes;
  }

  /** KeyLine: the workflow.yaml line of the step key's value (0 when undeclared). */
  keyLine(key: string): number {
    return nodeLine(this.#nodes.get(key));
  }

  /** the value node of a declared key */
  node(key: string): Node | undefined {
    return this.#nodes.get(key);
  }

  /** YAMLPath: the step's YAML path in its workflow.yaml (e.g. `steps[1](check)`). */
  yamlPath(): string {
    return this.#path;
  }

  /**
   * HubAllowed: the `pf step hub` verbs the step may call (its hub.verbs,
   * wrap-attrs when it declares wrap_attrs, attrs when hub.attrs names a
   * key); null when none.
   */
  hubAllowed(): string[] | null {
    const out = [...(this.hub ?? [])];
    if ((this.wrapAttrs?.length ?? 0) > 0 && !out.includes('wrap-attrs')) out.push('wrap-attrs');
    if ((this.hubAttrs?.length ?? 0) > 0) out.push('attrs');
    return out.length === 0 ? null : out;
  }
}

/** Where a lane file resolved: "lane", "shared" or "missing". */
export interface Resolved {
  path: string;
  from: string;
}

/** LaneFits: a lane's `fits` (its absent keys are zero: no conf key, no globs, no file bound). */
export interface LaneFits {
  confPaths: string;
  paths: string[] | null;
  maxFiles: GoInt;
}

/** A verify-scope conf key. */
const confKeyPattern = /^[a-z][a-z0-9_]{0,63}$/;

/** Lane: one loaded lane. */
export class Lane {
  dir: string;
  shared: string;
  contract: GoInt = 0;
  /** how a lane of an earlier contract was rewritten into the current one (null for a current lane) */
  adapted: Adapted | null = null;
  name = '';
  description = '';
  maxRewinds: GoInt = 0;
  uncountedRewinds: UncountedRewinds | null = null;
  exclusive = false;
  /** AcceptanceRequired or AcceptanceNone; "" when undeclared (required) */
  acceptance = '';
  childrenBranch = '';
  epic = false;
  resumeReset = '';
  /** `fits`: the machine-checkable part of what the lane fits (null when undeclared) */
  fits: LaneFits | null = null;
  leaseInterval: LeaseInterval | null = null;
  defaults: Defaults | null = null;
  /** the steps (empty when the lane declares none: Go's nil) */
  steps: Step[] = [];
  #nodes: Map<string, Node> = new Map();

  constructor(dir: string, shared: string) {
    this.dir = dir;
    this.shared = shared;
  }

  /** set the lane's known keys' value nodes (the loader's) */
  setNodes(nodes: Map<string, Node>): void {
    this.#nodes = nodes;
  }

  /** KeyLine: the workflow.yaml line of the lane key's value (0 when undeclared). */
  keyLine(key: string): number {
    return nodeLine(this.#nodes.get(key));
  }

  /** DefinitionFile: the definition file step id resolves to and where it came from. */
  definitionFile(id: string): Resolved {
    return resolvedFrom(stepDefinitionPathIn(this.dir, this.shared, id), join(this.dir, 'steps', id + '.md'));
  }

  /** SkillFile: the skill file name resolves to and where it came from. */
  skillFile(name: string): Resolved {
    return resolvedFrom(skillPathIn(this.dir, this.shared, name), join(this.dir, SkillsDir, name + '.md'));
  }

  /** Skill: reads and judges the skill name over the lane's shared tree (throws as ReadSkill). */
  skill(name: string): Skill {
    return readSkillIn(this.dir, this.shared, name);
  }

  /** Step: the step with id (null when absent). */
  step(id: string): Step | null {
    return this.steps.find((s) => s.id === id) ?? null;
  }

  /** RetiredKeys: the YAML path of every retired key the lane declares (RetiredKeyNote), lane order. */
  retiredKeys(): string[] {
    const out: string[] = [];
    if (this.defaults?.tiersDeclared) out.push('defaults.tiers');
    for (const s of this.steps) if (s.modelTierDeclared) out.push(yjoin(s.yamlPath(), 'model_tier'));
    return out;
  }

  /** RequiresAcceptance: true unless the lane declares `acceptance: none`. */
  requiresAcceptance(): boolean {
    return this.acceptance !== AcceptanceNone;
  }
}

/** (*Lane).RequiresAcceptance on a possibly nil lane: a lane the caller could not load requires one. */
export function requiresAcceptance(l: Lane | null | undefined): boolean {
  return l === null || l === undefined || l.requiresAcceptance();
}

function nodeLine(n: Node | undefined): number {
  return n === undefined ? 0 : n.line;
}

function resolvedFrom(path: string, own: string): Resolved {
  if (path !== own) return { path, from: 'shared' };
  if (statFails(own, false)) return { path: own, from: 'missing' };
  return { path: own, from: 'lane' };
}

/** join appends key to a YAML path. */
function yjoin(path: string, key: string): string {
  return path === '' ? key : path + '.' + key;
}

/** mappingNode: the value node of key in a mapping (null when absent). */
export function mappingNode(m: Node | null | undefined, key: string): Node | null {
  if (!m) return null;
  for (let i = 0; i + 1 < m.content.length; i += 2) if (m.content[i]!.value === key) return m.content[i + 1]!;
  return null;
}

function errText(e: unknown): string {
  return (e as Error).message;
}

/** The result of a load: the lane as far as it could be read (null when unreadable) and every defect. */
export interface LoadResult {
  lane: Lane | null;
  errors: ContractError[];
}

/** Loader: one load's state — the lane dir and every defect found. */
export class Loader {
  readonly dir: string;
  readonly shared: string;
  readonly user: boolean;
  readonly errs: ContractError[] = [];

  constructor(dir: string, shared: string, user: boolean) {
    this.dir = dir;
    this.shared = shared;
    this.user = user;
  }

  /** at records one defect in file at node n (no line when null), off the file line of YAML line 1 minus one. */
  at(code: string, file: string, off: number, n: Node | null | undefined, path: string, msg: string): void {
    const line = n && n.line > 0 ? n.line + off : 0;
    this.errs.push({ code, file, line, path, message: msg });
  }

  load(): Lane | null {
    const file = join(this.dir, WorkflowFile);
    const old = join(this.dir, Contract4File);
    const oldErr = statFails(old, false);
    let raw: Uint8Array | null = null;
    let err: unknown = null;
    try {
      raw = readFile(file);
    } catch (e) {
      if (!(e instanceof GoOSError)) throw e;
      err = e;
    }
    if (err !== null && !oldErr) return this.contract4(old);
    if (err !== null) {
      this.at(CodeLaneFile, file, 0, null, '', `${WorkflowFile} unreadable: ${errText(err)}`);
      return null;
    }
    if (!oldErr) {
      this.at(CodeLaneFile, old, 0, null, '', `the lane carries ${Contract4File}, the lane file of the earlier releases, beside its ${WorkflowFile} — ${Contract4Hint}`);
    }
    const root = this.laneFile(file, raw!);
    if (root === null) return null;
    const off = 0;
    const lane = new Lane(this.dir, this.shared);
    const declared = declaredContract(root);
    if (declared !== null) lane.adapted = adaptLane(root, declared);
    const keys = this.mapping(file, off, root, '', laneKeys, removedKeys.get('lane'));
    lane.setNodes(keys);

    const cn = keys.get('contract');
    if (cn === undefined) {
      this.at(CodeContractMissing, file, off, root, 'contract', `the lane declares no contract version (add \`contract: ${ContractVersion}\`)`);
    } else {
      const v = this.intValue(file, off, cn, 'contract');
      if (v !== null) {
        lane.contract = v;
        if (v > ContractVersion) {
          this.at(CodeContractVersion, file, off, cn, 'contract', `the lane targets contract ${v}, this daemon implements contract ${ContractVersion} (contracts ${MinContractVersion}–${ContractVersion} load; see docs/upgrade.md, section ${goQuote(UpgradeSection)})`);
        } else if (v < MinContractVersion) {
          this.at(CodeContractRetired, file, off, cn, 'contract', `the lane targets contract ${v}, which this daemon no longer reads: it implements contract ${ContractVersion} and reads contract ${MinContractVersion} through an adapter — migrate the lane (see docs/upgrade.md, section ${goQuote(UpgradeSection)})`);
        }
      }
    }
    const dirName = base(clean(this.dir));
    const nn = keys.get('name');
    if (nn === undefined) {
      this.at(CodeMissingKey, file, off, root, 'name', `the lane declares no name (its directory name, ${goQuote(dirName)})`);
    } else {
      const v = this.stringValue(file, off, nn, 'name');
      if (v !== null) {
        lane.name = v;
        if (!idPattern.test(v)) this.at(CodeName, file, off, nn, 'name', `${goQuote(v)} is not a lane name (^[a-z][a-z0-9-]{0,39}$)`);
        else if (v !== dirName) this.at(CodeName, file, off, nn, 'name', `${goQuote(v)} is not the lane's directory name ${goQuote(dirName)}`);
      }
    }
    const dn = keys.get('description');
    if (dn === undefined) {
      this.at(CodeDescription, file, off, root, 'description', 'the lane declares no description');
    } else {
      const v = this.stringValue(file, off, dn, 'description');
      if (v !== null) {
        lane.description = v;
        if (trimSpace(v) === '') this.at(CodeDescription, file, off, dn, 'description', 'the description is empty');
      }
    }
    const defn = keys.get('defaults');
    if (defn !== undefined) lane.defaults = this.defaults(file, off, defn);
    const maxNode = keys.get('max_rewinds');
    const hasMax = maxNode !== undefined;
    if (maxNode !== undefined) {
      const v = this.intValue(file, off, maxNode, 'max_rewinds');
      if (v !== null) {
        if (v < 0) this.at(CodeInvalidValue, file, off, maxNode, 'max_rewinds', `${v} is negative (0 = every gate FAIL parks the work item)`);
        lane.maxRewinds = v;
      }
    }
    const un = keys.get('uncounted_rewinds');
    if (un !== undefined) lane.uncountedRewinds = this.uncountedRewinds(file, off, un);
    const ex = keys.get('exclusive');
    if (ex !== undefined) lane.exclusive = this.boolValue(file, off, ex, 'exclusive') ?? false;
    const ac = keys.get('acceptance');
    if (ac !== undefined) {
      const v = this.stringValue(file, off, ac, 'acceptance');
      if (v !== null) {
        if (v === AcceptanceRequired || v === AcceptanceNone) lane.acceptance = v;
        else this.at(CodeInvalidValue, file, off, ac, 'acceptance', `${goQuote(v)} is not an acceptance (want ${AcceptanceRequired} or ${AcceptanceNone})`);
      }
    }
    const cb = keys.get('children_branch');
    if (cb !== undefined) {
      const v = this.stringValue(file, off, cb, 'children_branch');
      if (v !== null) {
        lane.childrenBranch = v;
        const msg = childrenBranchDefect(v);
        if (msg !== '') this.at(CodeInvalidValue, file, off, cb, 'children_branch', msg);
      }
    }
    const fn = keys.get('fits');
    if (fn !== undefined) lane.fits = this.fits(file, off, fn);
    const ep = keys.get('epic');
    if (ep !== undefined) lane.epic = this.boolValue(file, off, ep, 'epic') ?? false;
    const rr = keys.get('resume_reset');
    if (rr !== undefined) {
      const v = this.stringValue(file, off, rr, 'resume_reset');
      if (v !== null) lane.resumeReset = v;
    }
    const ll = keys.get('landing_lock');
    if (ll !== undefined) lane.leaseInterval = this.landingLock(file, off, ll);
    const stepsNode = keys.get('steps');
    if (stepsNode === undefined) {
      this.at(CodeMissingKey, file, off, root, 'steps', 'the lane declares no steps');
      return lane;
    }
    lane.steps = this.steps(file, off, stepsNode);
    for (const s of lane.steps) s.access = composeAccess(s.access, lane.defaults?.access);

    // lane-wide rules over the steps
    const onFail = lane.steps.some((s) => s.onFailTarget !== '');
    if (onFail && !hasMax) {
      this.at(CodeMissingKey, file, off, root, 'max_rewinds', 'a step declares on_fail, so the lane must declare max_rewinds (its rewind budget)');
    } else if (!onFail && hasMax) {
      this.at(CodeInvalidValue, file, off, maxNode, 'max_rewinds', 'no step declares on_fail, so the lane has nothing to rewind: remove max_rewinds');
    }
    if (!onFail && un !== undefined) {
      this.at(CodeInvalidValue, file, off, un, 'uncounted_rewinds', 'no step declares on_fail, so the lane has nothing to rewind: remove uncounted_rewinds');
    }
    if (lane.epic && lane.childrenBranch === '') {
      this.at(CodeInvalidValue, file, off, ep, 'epic', 'an epic lane\'s own work items work on the children branch, so the lane must declare children_branch too');
    }
    if (lane.epic && lane.resumeReset === '') {
      this.at(CodeInvalidValue, file, off, ep, 'epic', 'an owner-resumed epic\'s changed-children marker resets the lane to a step, so the lane must declare resume_reset too');
    }
    if (!lane.epic && lane.resumeReset !== '') {
      this.at(CodeInvalidValue, file, off, rr, 'resume_reset', 'the lane declares no epic: no changed-children marker of its work items ever resets it, so resume_reset names nothing');
    }
    if (lane.resumeReset !== '' && !lane.steps.some((s) => s.id === lane.resumeReset)) {
      this.at(CodeInvalidValue, file, off, rr, 'resume_reset', `${goQuote(lane.resumeReset)} is not a step of this lane`);
    }
    if (lane.leaseInterval !== null) this.landingLockSteps(file, off, ll!, lane);
    this.definitions(lane);
    return lane;
  }

  /** landingLock decodes `landing_lock` (the nested mapping only). */
  landingLock(file: string, off: number, n: Node): LeaseInterval {
    const keys = this.mapping(file, off, n, 'landing_lock', landingLockKeys, undefined);
    const ll: LeaseInterval = { enter: '', exit: '' };
    const en = keys.get('enter');
    if (en === undefined) {
      this.at(CodeMissingKey, file, off, n, 'landing_lock.enter', 'the interval declares no enter step (its first step and re-entry point)');
    } else {
      const v = this.stringValue(file, off, en, 'landing_lock.enter');
      if (v !== null) ll.enter = v;
    }
    const xn = keys.get('exit');
    if (xn === undefined) {
      this.at(CodeMissingKey, file, off, n, 'landing_lock.exit', 'the interval declares no exit step (its last step)');
    } else {
      const v = this.stringValue(file, off, xn, 'landing_lock.exit');
      if (v !== null) ll.exit = v;
    }
    return ll;
  }

  /** landingLockSteps judges the interval's two step ids against the lane. */
  landingLockSteps(file: string, off: number, n: Node, lane: Lane): void {
    let enterIdx = -1;
    let exitIdx = -1;
    const li = lane.leaseInterval!;
    lane.steps.forEach((s, i) => {
      if (s.id === li.enter) enterIdx = i;
      if (s.id === li.exit) exitIdx = i;
    });
    if (li.enter !== '' && enterIdx < 0) this.at(CodeInvalidValue, file, off, n, 'landing_lock.enter', `${goQuote(li.enter)} is not a step of this lane`);
    if (li.exit !== '' && exitIdx < 0) this.at(CodeInvalidValue, file, off, n, 'landing_lock.exit', `${goQuote(li.exit)} is not a step of this lane`);
    if (enterIdx >= 0 && exitIdx >= 0 && enterIdx > exitIdx) {
      this.at(CodeInvalidValue, file, off, n, 'landing_lock', `enter ${goQuote(li.enter)} follows exit ${goQuote(li.exit)}: the interval is closed and names one range`);
    }
  }

  /** contract4 refuses a lane whose only lane file is a workflow.md (WFC-101 with its rewrite). */
  contract4(file: string): Lane {
    const lane = new Lane(this.dir, this.shared);
    let raw: Uint8Array | null = null;
    try {
      raw = readFile(file);
    } catch (e) {
      if (!(e instanceof GoOSError)) throw e;
    }
    if (raw !== null) {
      const fm = splitFrontmatter(raw);
      if (fm.ok) {
        const v = contract4Version(fm.front!);
        if (v !== null) lane.contract = v;
      }
    }
    this.at(CodeContractVersion, file, 0, null, 'contract', `the lane is a ${Contract4File}, the lane file of the earlier releases (it declares contract ${lane.contract}); this daemon implements contract ${ContractVersion} (see docs/upgrade.md, section ${goQuote(UpgradeSection)}) — ${Contract4Hint}`);
    return lane;
  }

  /** laneFile: the YAML mapping of a workflow.yaml (null after recording the defect). */
  laneFile(file: string, raw: Uint8Array): Node | null {
    const dec = new Decoder(raw);
    let doc: Node | null;
    try {
      doc = dec.decode();
    } catch (e) {
      if (!(e instanceof YAMLError)) throw e;
      this.at(CodeLaneFile, file, 0, null, '', `${WorkflowFile} does not parse: ${e.message}`);
      return null;
    }
    if (doc === null) {
      this.at(CodeLaneFile, file, 0, null, '', `${WorkflowFile} is empty`);
      return null;
    }
    let more: Node | null;
    try {
      more = dec.decode();
    } catch (e) {
      if (!(e instanceof YAMLError)) throw e;
      this.at(CodeLaneFile, file, 0, null, '', `${WorkflowFile} does not parse: ${e.message}`);
      return null;
    }
    if (more !== null) {
      this.at(CodeLaneFile, file, 0, more, '', `${WorkflowFile} holds more than one YAML document: a lane is one mapping`);
      return null;
    }
    if (doc.content.length === 0) {
      this.at(CodeLaneFile, file, 0, null, '', `${WorkflowFile} is empty`);
      return null;
    }
    const root = doc.content[0]!;
    if (root.kind !== MappingNode) {
      this.at(CodeLaneFile, file, 0, root, '', `${WorkflowFile} is not a mapping of the lane keys`);
      return null;
    }
    return root;
  }

  /**
   * mapping walks one mapping node against its closed key set: a duplicate
   * key is WFC-110, a removed key or any other unknown key WFC-111. It
   * answers the known keys' value nodes.
   */
  mapping(file: string, off: number, n: Node, path: string, known: ReadonlyMap<string, KeySpec>, removed: ReadonlyMap<string, string> | undefined): Map<string, Node> {
    const out = new Map<string, Node>();
    if (n.kind !== MappingNode) {
      this.at(CodeInvalidValue, file, off, n, path, 'want a mapping');
      return out;
    }
    const seen = new Set<string>();
    for (let i = 0; i + 1 < n.content.length; i += 2) {
      const k = n.content[i]!;
      const v = n.content[i + 1]!;
      const p = yjoin(path, k.value);
      if (seen.has(k.value)) {
        this.at(CodeLaneFile, file, off, k, p, 'duplicate key');
        continue;
      }
      seen.add(k.value);
      const hint = removed?.get(k.value);
      if (hint !== undefined) {
        this.at(CodeUnknownKey, file, off, k, p, hint);
        continue;
      }
      if (!known.has(k.value)) {
        this.at(CodeUnknownKey, file, off, k, p, `this lane uses key ${goQuote(k.value)}, which this pf (workflow contract ${ContractVersion}) does not know: upgrade pf — a newer release may define it (the keys this pf takes here: ${sortedGo(known.keys()).join(', ')})`);
        continue;
      }
      out.set(k.value, v);
    }
    return out;
  }

  /** stringValue decodes a string scalar (WFC-112 otherwise; null). */
  stringValue(file: string, off: number, n: Node, path: string): string | null {
    if (n.kind !== ScalarNode || n.tag !== '!!str') {
      this.at(CodeInvalidValue, file, off, n, path, 'want a string');
      return null;
    }
    return n.value;
  }

  /** intValue decodes an integer scalar (WFC-112 otherwise; null). */
  intValue(file: string, off: number, n: Node, path: string): GoInt | null {
    const v = n.kind === ScalarNode && n.tag === '!!int' ? decodeInt(n) : null;
    if (v === null) {
      this.at(CodeInvalidValue, file, off, n, path, 'want an integer');
      return null;
    }
    return goInt(v);
  }

  /** boolValue decodes a boolean scalar (WFC-112 otherwise; null). */
  boolValue(file: string, off: number, n: Node, path: string): boolean | null {
    const v = n.kind === ScalarNode && n.tag === '!!bool' ? decodeBool(n) : null;
    if (v === null) {
      this.at(CodeInvalidValue, file, off, n, path, 'want true or false');
      return null;
    }
    return v;
  }

  /** stringMap decodes a mapping of string to string (WFC-112 otherwise). */
  stringMap(file: string, off: number, n: Node, path: string): Map<string, GoStr> | null {
    if (n.kind !== MappingNode) {
      this.at(CodeInvalidValue, file, off, n, path, 'want a mapping of strings');
      return null;
    }
    const out = new Map<string, GoStr>();
    for (let i = 0; i + 1 < n.content.length; i += 2) {
      const k = n.content[i]!;
      const v = n.content[i + 1]!;
      const p = yjoin(path, k.value);
      if (out.has(k.value)) {
        this.at(CodeLaneFile, file, off, k, p, 'duplicate key');
        continue;
      }
      const s = this.stringValue(file, off, v, p);
      if (s !== null) out.set(k.value, s);
    }
    return out;
  }

  /** candidates decodes a model-candidate list, each in canonical form (WFC-198 otherwise). */
  candidates(file: string, off: number, n: Node, path: string): string[] | null {
    if (n.kind !== SequenceNode) {
      this.at(CodeInvalidValue, file, off, n, path, 'want a list of model candidates');
      return null;
    }
    let out: string[] | null = null;
    n.content.forEach((c, i) => {
      const p = `${path}[${i}]`;
      const s = this.stringValue(file, off, c, p);
      if (s === null) return;
      let canon: string;
      try {
        canon = normalizeCandidate(s);
      } catch (e) {
        if (!(e instanceof CandidateError)) throw e;
        this.at(CodeModelCandidate, file, off, c, p, e.message);
        return;
      }
      (out ??= []).push(canon);
    });
    return out;
  }

  /** defaults decodes the lane's `defaults`. */
  defaults(file: string, off: number, n: Node): Defaults {
    const keys = this.mapping(file, off, n, 'defaults', defaultsKeys, removedKeys.get('defaults'));
    const d: Defaults = { modelCandidates: null, tiersDeclared: false };
    const c = keys.get('model_candidates');
    if (c !== undefined) d.modelCandidates = this.candidates(file, off, c, 'defaults.model_candidates');
    const t = keys.get('tiers');
    if (t !== undefined) {
      if (t.kind !== MappingNode) this.at(CodeInvalidValue, file, off, t, 'defaults.tiers', 'want a mapping (the key is retired: delete it)');
      else d.tiersDeclared = true;
    }
    const a = keys.get('access');
    if (a !== undefined) d.access = this.access(file, off, a, 'defaults.access');
    return d;
  }

  /** uncountedRewinds decodes the lane's `uncounted_rewinds`. */
  /** fits decodes and judges a lane's `fits`. */
  fits(file: string, off: number, n: Node): LaneFits {
    const keys = this.mapping(file, off, n, 'fits', fitsKeys, removedKeys.get('fits'));
    const f: LaneFits = { confPaths: '', paths: null, maxFiles: 0 };
    const cn = keys.get('conf_paths');
    if (cn !== undefined) {
      const s = this.stringValue(file, off, cn, 'fits.conf_paths');
      if (s !== null) {
        if (!confKeyPattern.test(s)) this.at(CodeInvalidValue, file, off, cn, 'fits.conf_paths', `${goQuote(s)} is not a conf key (^[a-z][a-z0-9_]{0,63}$)`);
        else f.confPaths = s;
      }
    }
    const pn = keys.get('paths');
    if (pn !== undefined) {
      f.paths = this.nameList(file, off, pn, 'fits.paths', 'path glob', (s) =>
        trimSpace(s) === '' || s.startsWith('/') || s.split('/').includes('..') ? `${goQuote(s)} is not a repository-relative glob (non-empty, not absolute, no .. segment)` : '');
    }
    const mn = keys.get('max_files');
    if (mn !== undefined) {
      const v = this.intValue(file, off, mn, 'fits.max_files');
      if (v !== null) {
        if (v < 1) this.at(CodeInvalidValue, file, off, mn, 'fits.max_files', `${v} is not a file count (want 1 or more)`);
        else f.maxFiles = v;
      }
    }
    return f;
  }

  uncountedRewinds(file: string, off: number, n: Node): UncountedRewinds {
    const keys = this.mapping(file, off, n, 'uncounted_rewinds', uncountedRewindsKeys, removedKeys.get('uncounted_rewinds'));
    const c: UncountedRewinds = { reasonContains: '', max: DefaultUncountedRewinds };
    const rn = keys.get('reason_contains');
    if (rn === undefined) {
      this.at(CodeMissingKey, file, off, n, 'uncounted_rewinds.reason_contains', 'the class declares no reason_contains (the substring a gate FAIL\'s one-line reason carries)');
    } else {
      const s = this.stringValue(file, off, rn, 'uncounted_rewinds.reason_contains');
      if (s !== null) {
        if (trimSpace(s) === '') this.at(CodeInvalidValue, file, off, rn, 'uncounted_rewinds.reason_contains', 'the reason substring is blank');
        else c.reasonContains = s;
      }
    }
    const mn = keys.get('max');
    if (mn !== undefined) {
      const v = this.intValue(file, off, mn, 'uncounted_rewinds.max');
      if (v !== null) {
        if (v < 0) this.at(CodeInvalidValue, file, off, mn, 'uncounted_rewinds.max', `${v} is negative (0 = every matching FAIL parks the work item)`);
        else c.max = v;
      }
    }
    return c;
  }

  /** steps decodes and judges the step list. */
  steps(file: string, off: number, n: Node): Step[] {
    if (n.kind !== SequenceNode) {
      this.at(CodeInvalidValue, file, off, n, 'steps', 'want a list of steps');
      return [];
    }
    if (n.content.length === 0) {
      this.at(CodeMissingKey, file, off, n, 'steps', 'the lane declares no steps');
      return [];
    }
    const out: Step[] = [];
    const seen = new Set<string>();
    n.content.forEach((sn, i) => {
      const s = this.step(file, off, sn, `steps[${i}]`, seen);
      if (s.id !== '') seen.add(s.id);
      out.push(s);
    });
    this.rewindOnlyCoverage(file, off, n, out);
    this.fixupOnlyPlace(file, off, n, out);
    this.wrapPlace(file, off, n, out);
    return out;
  }

  /**
   * wrapPlace judges the wrap step: the work item is wrapping up from its dispatch on, and nothing sends work back
   * from wrapping, so it is the lane's one last step, no gate, never skipped and never run only by a rewind.
   */
  wrapPlace(file: string, off: number, n: Node, steps: Step[]): void {
    let first = -1;
    steps.forEach((s, i) => {
      if (!s.wrap) return;
      let why = '';
      if (first >= 0) why = `step ${goQuote(steps[first]!.id)} is already the lane's wrap step: a lane has one`;
      else if (i !== steps.length - 1) why = 'it is not the lane\'s last step: the steps after it would run while the work item wraps up';
      else if (s.gate) why = 'it is a gate: nothing rewinds from wrapping';
      else if (s.skippable || s.rewindOnly || s.fixupOnly) why = 'it may be skipped: every run wraps up through it';
      if (first < 0) first = i;
      if (why === '') return;
      this.at(CodeInvalidValue, file, off, mappingNode(n.content[i], 'wrap'), `steps[${i}](${s.id}).wrap`, `step ${goQuote(s.id)} declares wrap, but ${why}`);
    });
  }

  /**
   * fixupOnlyPlace judges every fixup_only step's place: the gate right before it is the one whose fixup hand-off
   * runs it, and its own fail must have somewhere to send the work back to, so both are gates declaring on_fail.
   */
  fixupOnlyPlace(file: string, off: number, n: Node, steps: Step[]): void {
    steps.forEach((s, i) => {
      if (!s.fixupOnly) return;
      let why = '';
      const prev = i > 0 ? steps[i - 1]! : null;
      if (prev === null || !prev.gate || prev.onFailTarget === '') why = 'the step right before it is no gate declaring on_fail: nothing hands off fixup to run it';
      else if (!s.gate || s.onFailTarget === '') why = 'the step itself is no gate declaring on_fail: a fix it cannot finish has nowhere to send the work back';
      if (why === '') return;
      this.at(CodeInvalidValue, file, off, mappingNode(n.content[i], 'fixup_only'), `steps[${i}](${s.id}).fixup_only`,
        `step ${goQuote(s.id)} declares fixup_only, but ${why}`);
    });
  }

  /** rewindOnlyCoverage judges every rewind_only step against the gates' rewind ranges. */
  rewindOnlyCoverage(file: string, off: number, n: Node, steps: Step[]): void {
    const idx = new Map<string, number>();
    steps.forEach((s, i) => idx.set(s.id, i));
    steps.forEach((s, i) => {
      if (!s.rewindOnly) return;
      let covered = false;
      for (const g of steps) {
        if (!g.gate || g.onFailTarget === '') continue;
        const t = idx.get(g.onFailTarget);
        if (t !== undefined && t <= i && i < idx.get(g.id)!) {
          covered = true;
          break;
        }
      }
      if (covered) return;
      this.at(CodeInvalidValue, file, off, mappingNode(n.content[i], 'rewind_only'), `steps[${i}](${s.id}).rewind_only`,
        `step ${goQuote(s.id)} declares rewind_only, but no gate's [on_fail target, gate) range covers it: the first round skips the step and no rewind would ever reach it, so it would never run — drop the key or place the step inside a gate's rewind range`);
    });
  }

  /** step decodes and judges one step entry; seen holds the ids declared before it. */
  step(file: string, off: number, n: Node, path: string, seen: Set<string>): Step {
    const idPath = yjoin(path, 'id');
    const idn = mappingNode(n, 'id');
    if (idn !== null && idn.kind === ScalarNode && idn.value !== '') path = `${path}(${idn.value})`;
    const keys = this.mapping(file, off, n, path, stepKeys, removedKeys.get('step'));
    const s = new Step(path, keys);
    const v0 = keys.get('id');
    if (v0 === undefined) {
      this.at(CodeStepID, file, off, n, idPath, 'the step declares no id');
    } else {
      const id = this.stringValue(file, off, v0, idPath);
      if (id !== null) {
        s.id = id;
        if (!idPattern.test(id)) this.at(CodeStepID, file, off, v0, idPath, `${goQuote(id)} is not a step id (^[a-z][a-z0-9-]{0,39}$)`);
        else if (id === SessionStepID) this.at(CodeStepID, file, off, v0, idPath, `${goQuote(id)} is reserved: it is the current step of a work item a session holds by hand`);
        else if (seen.has(id)) this.at(CodeStepID, file, off, v0, idPath, `duplicate step id ${goQuote(id)}`);
      }
    }
    let v = keys.get('gate');
    if (v !== undefined) s.gate = this.boolValue(file, off, v, yjoin(path, 'gate')) ?? false;
    v = keys.get('on_fail');
    if (v !== undefined) {
      const of = this.mapping(file, off, v, yjoin(path, 'on_fail'), onFailKeys, removedKeys.get('on_fail'));
      const t = of.get('target');
      if (t === undefined) {
        this.at(CodeOnFail, file, off, v, yjoin(path, 'on_fail'), 'on_fail declares no target');
      } else {
        const target = this.stringValue(file, off, t, yjoin(path, 'on_fail.target'));
        if (target !== null) {
          s.onFailTarget = target;
          if (!s.gate) this.at(CodeOnFail, file, off, v, yjoin(path, 'on_fail'), 'on_fail on a step that is not a gate');
          else if (target === s.id || !seen.has(target)) this.at(CodeOnFail, file, off, t, yjoin(path, 'on_fail.target'), `${goQuote(target)} is not an earlier step of the lane`);
        }
      }
    }
    v = keys.get('budget');
    if (v !== undefined) {
      const b = this.mapping(file, off, v, yjoin(path, 'budget'), budgetKeys, undefined);
      const w = b.get('wall_minutes');
      if (w !== undefined) {
        const m = this.intValue(file, off, w, yjoin(path, 'budget.wall_minutes'));
        if (m !== null) {
          if (m <= 0) this.at(CodeInvalidValue, file, off, w, yjoin(path, 'budget.wall_minutes'), `${m} is not a positive number of minutes`);
          s.wallMinutes = m;
        }
      }
      const tm = b.get('tool_minutes');
      if (tm !== undefined) {
        const m = this.intValue(file, off, tm, yjoin(path, 'budget.tool_minutes'));
        if (m !== null) {
          if (m <= 0) this.at(CodeInvalidValue, file, off, tm, yjoin(path, 'budget.tool_minutes'), `${m} is not a positive number of minutes`);
          else if (m > MaxToolMinutes) this.at(CodeInvalidValue, file, off, tm, yjoin(path, 'budget.tool_minutes'), `${m} exceeds the contract's bound of ${MaxToolMinutes} minutes`);
          else if (s.wallMinutes > 0 && m > s.wallMinutes) this.at(CodeInvalidValue, file, off, tm, yjoin(path, 'budget.tool_minutes'), `${m} exceeds the step's wall_minutes (${s.wallMinutes}): the tool window never outlasts the wall estimate`);
          s.toolMinutes = m;
        }
      }
    }
    v = keys.get('waivable');
    if (v !== undefined) {
      const b = this.boolValue(file, off, v, yjoin(path, 'waivable'));
      if (b !== null) {
        if (b && !s.gate) this.at(CodeInvalidValue, file, off, v, yjoin(path, 'waivable'), 'waivable is a gate\'s: the step declares no gate: true');
        else s.waivable = b;
      }
    }
    v = keys.get('skippable');
    if (v !== undefined) s.skippable = this.boolValue(file, off, v, yjoin(path, 'skippable')) ?? false;
    v = keys.get('rewind_only');
    if (v !== undefined) s.rewindOnly = this.boolValue(file, off, v, yjoin(path, 'rewind_only')) ?? false;
    v = keys.get('fixup_only');
    if (v !== undefined) s.fixupOnly = this.boolValue(file, off, v, yjoin(path, 'fixup_only')) ?? false;
    v = keys.get('human_mergeable');
    if (v !== undefined) s.humanMergeable = this.boolValue(file, off, v, yjoin(path, 'human_mergeable')) ?? false;
    v = keys.get('wrap');
    if (v !== undefined) s.wrap = this.boolValue(file, off, v, yjoin(path, 'wrap')) ?? false;
    v = keys.get('model_candidates');
    if (v !== undefined) s.modelCandidates = this.candidates(file, off, v, yjoin(path, 'model_candidates'));
    v = keys.get('model_tier');
    if (v !== undefined && this.stringValue(file, off, v, yjoin(path, 'model_tier')) !== null) s.modelTierDeclared = true;
    v = keys.get('skill');
    if (v !== undefined) {
      const name = this.stringValue(file, off, v, yjoin(path, 'skill'));
      if (name !== null) {
        if (!idPattern.test(name)) this.at(CodeInvalidValue, file, off, v, yjoin(path, 'skill'), `${goQuote(name)} is not a skill name (^[a-z][a-z0-9-]{0,39}$)`);
        else s.skill = name;
      }
    }
    v = keys.get('resources');
    if (v !== undefined) s.resources = this.resources(file, off, v, yjoin(path, 'resources'));
    v = keys.get('hub');
    if (v !== undefined) [s.hub, s.hubAttrs] = this.hub(file, off, v, yjoin(path, 'hub'));
    v = keys.get('wrap_attrs');
    if (v !== undefined) s.wrapAttrs = this.wrapAttrs(file, off, v, yjoin(path, 'wrap_attrs'));
    v = keys.get('fast_check_proof');
    if (v !== undefined) s.fastCheckProof = this.proof(file, off, v, yjoin(path, 'fast_check_proof'), 'fast_check_proof');
    v = keys.get('facts_proof');
    if (v !== undefined) s.factsProof = this.proof(file, off, v, yjoin(path, 'facts_proof'), 'facts_proof');
    v = keys.get('record_proof');
    if (v !== undefined) s.recordProof = this.proof(file, off, v, yjoin(path, 'record_proof'), 'record_proof', false);
    v = keys.get('vars');
    if (v !== undefined) {
      s.vars = this.stringMap(file, off, v, yjoin(path, 'vars'));
      s.varLines = new Map();
      for (let i = 0; i + 1 < v.content.length; i += 2) s.varLines.set(v.content[i]!.value, v.content[i]!.line + off);
    }
    v = keys.get('vars_files');
    if (v !== undefined) this.varsFiles(file, off, v, yjoin(path, 'vars_files'), s);
    v = keys.get('params');
    if (v !== undefined) s.params = this.stepParams(file, off, v, yjoin(path, 'params'), s);
    v = keys.get('access');
    if (v !== undefined) s.access = this.access(file, off, v, yjoin(path, 'access'));
    return s;
  }

  /**
   * access decodes an `access` map (a step's, `defaults.access`): a duplicate key is WFC-110; a session's key
   * (AccessSessionOnlyHints), an unknown key and a bad value are WFC-112 — a session's key with its rewrite. It answers
   * the keys it could read.
   */
  access(file: string, off: number, n: Node, path: string): StepAccess {
    const a: { files?: AccessFiles; network?: AccessNetwork; deny?: AccessAction[] } = {};
    if (n.kind !== MappingNode) {
      this.at(CodeInvalidValue, file, off, n, path, 'want a mapping of files, network and deny');
      return a;
    }
    const keys = new Map<string, Node>();
    for (let i = 0; i + 1 < n.content.length; i += 2) {
      const k = n.content[i]!;
      const p = yjoin(path, k.value);
      if (keys.has(k.value)) {
        this.at(CodeLaneFile, file, off, k, p, 'duplicate key');
        continue;
      }
      keys.set(k.value, n.content[i + 1]!);
      const hint = AccessSessionOnlyHints.get(k.value);
      if (hint !== undefined) this.at(CodeInvalidValue, file, off, k, p, hint);
      else if (!accessKeys.has(k.value)) this.at(CodeInvalidValue, file, off, k, p, `${goQuote(k.value)} is not an access key (a step's access takes files, network and deny)`);
    }
    let v = keys.get('files');
    if (v !== undefined) {
      const s = this.stringValue(file, off, v, yjoin(path, 'files'));
      if (s !== null) {
        if (AccessFilesScopes.includes(s)) a.files = s as AccessFiles;
        else this.at(CodeInvalidValue, file, off, v, yjoin(path, 'files'), `${goQuote(s)} is not a files scope (want any, workspace or read-only)`);
      }
    }
    v = keys.get('network');
    if (v !== undefined) {
      const s = this.stringValue(file, off, v, yjoin(path, 'network'));
      if (s !== null) {
        if (AccessNetworkValues.includes(s)) a.network = s as AccessNetwork;
        else this.at(CodeInvalidValue, file, off, v, yjoin(path, 'network'), `${goQuote(s)} is not a network value (want open or off)`);
      }
    }
    v = keys.get('deny');
    if (v !== undefined) {
      const deny = this.accessDeny(file, off, v, yjoin(path, 'deny'));
      if (deny !== null) a.deny = deny;
    }
    return a;
  }

  /**
   * accessDeny decodes `access.deny`: each action a built-in class or a `cmd:<glob>` whose glob, control characters
   * aside (a tab folds like a blank), trims to a command — kept trimmed with its blank runs folded to one space — and
   * each at most once.
   */
  accessDeny(file: string, off: number, n: Node, path: string): AccessAction[] | null {
    if (n.kind !== SequenceNode) {
      this.at(CodeInvalidValue, file, off, n, path, 'want a list of actions');
      return null;
    }
    const out: AccessAction[] = [];
    n.content.forEach((c, i) => {
      const p = `${path}[${i}]`;
      const v = this.stringValue(file, off, c, p);
      if (v === null) return;
      let action = v;
      if (!AccessActionClasses.includes(v)) {
        if (!v.startsWith(AccessCmdPrefix)) {
          this.at(CodeInvalidValue, file, off, c, p, `${goQuote(v)} is not an action (want push, destructive, install or cmd:<glob>)`);
          return;
        }
        const glob = v.slice(AccessCmdPrefix.length);
        if (/[\u0000-\u001f\u007f]/.test(glob.replaceAll('\t', ' '))) {
          this.at(CodeInvalidValue, file, off, c, p, `${goQuote(v)}: a cmd: glob holds no control character`);
          return;
        }
        if (trimSpace(glob) === '') {
          this.at(CodeInvalidValue, file, off, c, p, `${goQuote(v)} names no command (cmd:<glob>, e.g. cmd:docker push *)`);
          return;
        }
        action = AccessCmdPrefix + trimSpace(glob).replace(/[ \t]+/g, ' ');
      }
      if (out.includes(action as AccessAction)) {
        this.at(CodeInvalidValue, file, off, c, p, `action ${goQuote(action)} is listed twice`);
        return;
      }
      out.push(action as AccessAction);
    });
    return out;
  }

  /** stepParams decodes a step's `params`. */
  stepParams(file: string, off: number, n: Node, path: string, s: Step): Map<string, string> | null {
    if (n.kind !== MappingNode) {
      this.at(CodeInvalidValue, file, off, n, path, 'want a mapping of param name to its default value');
      return null;
    }
    const out = new Map<string, string>();
    const seen = new Set<string>();
    for (let i = 0; i + 1 < n.content.length; i += 2) {
      const k = n.content[i]!;
      const v = n.content[i + 1]!;
      const p = yjoin(path, k.value);
      if (seen.has(k.value)) {
        this.at(CodeLaneFile, file, off, k, p, 'duplicate key');
        continue;
      }
      seen.add(k.value);
      if (!ParamName.test(k.value)) {
        this.at(CodeInvalidValue, file, off, k, p, `${goQuote(k.value)} is not a param name (${ParamNameSrc})`);
        continue;
      }
      const val = this.stringValue(file, off, v, p);
      if (val === null) continue;
      const why = paramValueProblem(val);
      if (why !== '') {
        this.at(CodeInvalidValue, file, off, v, p, why);
        continue;
      }
      if (s.varLines?.has(k.value)) {
        const key = s.fileVars?.has(k.value) ? 'vars_files' : 'vars';
        this.at(CodePlaceholder, file, off, k, p, `param ${goQuote(k.value)} collides with the var declared in ${key}.${k.value}: a name is a var's or a param's, never both`);
        continue;
      }
      if (!statFails(sharedFragmentIn(this.shared, k.value), false)) {
        this.at(CodePlaceholder, file, off, k, p, `param ${goQuote(k.value)} shadows the fragment ${SharedDir}/${k.value}.md`);
        continue;
      }
      out.set(k.value, val);
    }
    return out;
  }

  /** varsFiles decodes a step's `vars_files` into its vars. */
  varsFiles(file: string, off: number, n: Node, path: string, s: Step): void {
    if (n.kind !== MappingNode) {
      this.at(CodeInvalidValue, file, off, n, path, 'want a mapping of var name to a file of the lane');
      return;
    }
    const seen = new Set<string>();
    for (let i = 0; i + 1 < n.content.length; i += 2) {
      const k = n.content[i]!;
      const v = n.content[i + 1]!;
      const p = yjoin(path, k.value);
      if (seen.has(k.value)) {
        this.at(CodeLaneFile, file, off, k, p, 'duplicate key');
        continue;
      }
      seen.add(k.value);
      const rel = this.stringValue(file, off, v, p);
      if (rel === null) continue;
      if (s.varLines?.has(k.value)) {
        this.at(CodeInvalidValue, file, off, k, p, `var ${goQuote(k.value)} is declared in vars and in vars_files: a var takes one of the two`);
        continue;
      }
      let text: GoStr;
      try {
        text = laneFileText(this.dir, rel);
      } catch (e) {
        if (!(e instanceof LaneFileError)) throw e;
        this.at(CodeInvalidValue, file, off, v, p, e.message);
        continue;
      }
      (s.vars ??= new Map()).set(k.value, text);
      (s.varLines ??= new Map()).set(k.value, k.line + off);
      (s.fileVars ??= new Set()).add(k.value);
    }
  }

  /** resources decodes a step's `resources`: the admission and the locks. */
  resources(file: string, off: number, n: Node, path: string): Resources {
    const keys = this.mapping(file, off, n, path, resourcesKeys, undefined);
    const r = new Resources(AdmissionNone);
    const a = keys.get('admission');
    if (a !== undefined) {
      const v = this.stringValue(file, off, a, yjoin(path, 'admission'));
      if (v !== null) {
        if (v === AdmissionNone || v === AdmissionHeavy) r.admission = v;
        else this.at(CodeInvalidValue, file, off, a, yjoin(path, 'admission'), `${goQuote(v)} is not an admission (want ${AdmissionNone} or ${AdmissionHeavy})`);
      }
    }
    const lk = keys.get('locks');
    if (lk !== undefined) {
      if (lk.kind !== SequenceNode) {
        this.at(CodeInvalidValue, file, off, lk, yjoin(path, 'locks'), `want a list of locks (${LockMerge})`);
        return r;
      }
      lk.content.forEach((c, i) => {
        const p = `${path}.locks[${i}]`;
        const v = this.stringValue(file, off, c, p);
        if (v === null) return;
        if (v === LockBar) this.at(CodeInvalidValue, file, off, c, p, LockBarRemovedHint);
        else if (v !== LockMerge) this.at(CodeInvalidValue, file, off, c, p, `${goQuote(v)} is not a lock (want ${LockMerge})`);
        else if (r.locks?.includes(v)) this.at(CodeInvalidValue, file, off, c, p, `lock ${goQuote(v)} is listed twice`);
        else (r.locks ??= []).push(v);
      });
    }
    return r;
  }

  /** hub decodes a step's `hub`: its verbs and its attrs keys. */
  hub(file: string, off: number, n: Node, path: string): [string[] | null, string[] | null] {
    const keys = this.mapping(file, off, n, path, hubKeys, undefined);
    let verbs: string[] | null = null;
    let attrs: string[] | null = null;
    const v = keys.get('verbs');
    if (v !== undefined) {
      verbs = this.nameList(file, off, v, yjoin(path, 'verbs'), 'hub verb', (s) =>
        HubVerbs.includes(s) ? '' : `${goQuote(s)} is not a hub verb (want one of ${HubVerbs.join(', ')}; a step writes attrs keys by naming them in hub.attrs)`);
    }
    const a = keys.get('attrs');
    if (a !== undefined) {
      attrs = this.nameList(file, off, a, yjoin(path, 'attrs'), 'attrs key', (s) =>
        wrapAttrName.test(s) ? '' : `${goQuote(s)} is not an attrs key (${wrapAttrNameSrc})`);
    }
    return [verbs, attrs];
  }

  /** nameList decodes a list of names, each at most once and each passing bad. */
  nameList(file: string, off: number, n: Node, path: string, what: string, bad: (s: string) => string): string[] | null {
    if (n.kind !== SequenceNode) {
      this.at(CodeInvalidValue, file, off, n, path, `want a list of ${what}s`);
      return null;
    }
    const out: string[] = [];
    n.content.forEach((c, i) => {
      const p = `${path}[${i}]`;
      const v = this.stringValue(file, off, c, p);
      if (v === null) return;
      const why = bad(v);
      if (why !== '') {
        this.at(CodeInvalidValue, file, off, c, p, why);
        return;
      }
      if (out.includes(v)) {
        this.at(CodeInvalidValue, file, off, c, p, `${what} ${goQuote(v)} is listed twice`);
        return;
      }
      out.push(v);
    });
    return out;
  }

  /** proof decodes one proof key's mapping: per repo (fast_check_proof, facts_proof, carrying {repo}) or one file (record_proof). */
  proof(file: string, off: number, n: Node, path: string, key: string, perRepo = true): FastCheckProof {
    const m = this.mapping(file, off, n, path, perRepo ? fastCheckProofKeys : recordProofKeys, undefined);
    const fp: FastCheckProof = { result: '', command: '' };
    const r = m.get('result');
    if (r === undefined) {
      this.at(CodeMissingKey, file, off, n, yjoin(path, 'result'), `${key} declares no result (${perRepo ? "the result file's path template, carrying {repo}" : "the result file's path"})`);
    } else {
      const s = this.stringValue(file, off, r, yjoin(path, 'result'));
      if (s !== null) {
        if (trimSpace(s) === '') this.at(CodeInvalidValue, file, off, r, yjoin(path, 'result'), 'the result path is empty');
        else if (isAbs(s)) this.at(CodeInvalidValue, file, off, r, yjoin(path, 'result'), 'the result path is absolute: it is relative to the capsule');
        else if (s.split('/').includes('..')) this.at(CodeInvalidValue, file, off, r, yjoin(path, 'result'), 'the result path carries a .. segment: it stays inside the capsule');
        else if (perRepo && !s.includes('{repo}')) this.at(CodeInvalidValue, file, off, r, yjoin(path, 'result'), 'the result path carries no {repo}: the daemon fills it with the task repo\'s name');
        else fp.result = s;
      }
    }
    const c = m.get('command');
    if (c === undefined) {
      this.at(CodeMissingKey, file, off, n, yjoin(path, 'command'), `${key} declares no command (${perRepo ? 'the line that writes a fresh result, carrying {repo}' : 'the line that writes a fresh result'})`);
    } else {
      const s = this.stringValue(file, off, c, yjoin(path, 'command'));
      if (s !== null) {
        if (s.includes('\n') || s.includes('\r')) this.at(CodeInvalidValue, file, off, c, yjoin(path, 'command'), 'the command is more than one line');
        else if (trimSpace(s) === '') this.at(CodeInvalidValue, file, off, c, yjoin(path, 'command'), `the command is empty (${perRepo ? 'it is one line carrying {repo}' : 'it is one line'})`);
        else if (perRepo && !s.includes('{repo}')) this.at(CodeInvalidValue, file, off, c, yjoin(path, 'command'), 'the command carries no {repo}: the daemon fills it with the task repo\'s name');
        else fp.command = s;
      }
    }
    return fp;
  }

  /** wrapAttrs decodes a step's `wrap_attrs`: attr names, each at most once. */
  wrapAttrs(file: string, off: number, n: Node, path: string): string[] | null {
    return this.nameList(file, off, n, path, 'wrap attr name', (s) =>
      wrapAttrName.test(s) ? '' : `${goQuote(s)} is not a wrap attr name (${wrapAttrNameSrc})`);
  }

  /** definitions resolves, renders and parses every step's definition file and its skill. */
  definitions(lane: Lane): void {
    for (const s of lane.steps) {
      if (s.id === '' || !idPattern.test(s.id)) continue;
      this.definition(s);
      if (s.skill !== '') this.skill(s);
    }
  }

  /** definition reads, renders and parses the step's definition file. */
  definition(s: Step): Definition | null {
    const path = stepDefinitionPathIn(this.dir, this.shared, s.id);
    let raw: Uint8Array;
    try {
      raw = readFile(path);
    } catch (e) {
      if (!(e instanceof GoOSError)) throw e;
      this.at(CodeDefinitionMissing, path, 0, null, '', `definition ${goQuote(s.id)} resolves to no file (want ${'steps/' + s.id + '.md'} under the lane, or ${this.sharedRel('steps/' + s.id + '.md')}): ${e.message}`);
      return null;
    }
    const { out: rendered, problems } = renderDefinitionRaw(this.shared, raw, s.vars, s.params);
    for (const p of problems) {
      const e: ContractError = { code: CodePlaceholder, file: path, line: p.line, path: '', message: p.msg };
      if (p.varName !== '') {
        const key = s.fileVars?.has(p.varName) ? 'vars_files.' : 'vars.';
        e.file = join(this.dir, WorkflowFile);
        e.line = s.varLines?.get(p.varName) ?? 0;
        e.path = yjoin(s.yamlPath(), key + p.varName);
        e.message = `${p.msg} (definition ${path})`;
      }
      this.errs.push(e);
    }
    const { def, errs } = parseDefinition(path, s.id, rendered);
    this.errs.push(...errs);
    return def;
  }

  /** sharedRel names rel under the loader's shared tree for a defect. */
  sharedRel(rel: string): string {
    if (this.shared === siblingShared(this.dir)) return '../' + SharedDir + '/' + rel;
    return join(this.shared, rel);
  }

  /** skill judges the step's skill file at load (WFC-200). */
  skill(s: Step): void {
    const path = skillPathIn(this.dir, this.shared, s.skill);
    let raw: Uint8Array;
    try {
      raw = readFile(path);
    } catch (e) {
      if (!(e instanceof GoOSError)) throw e;
      this.at(CodeSkill, path, 0, null, '', `skill ${goQuote(s.skill)} resolves to no file (want ${SkillsDir + '/' + s.skill + '.md'} under the lane, or ${this.sharedRel(SkillsDir + '/' + s.skill + '.md')}): ${e.message}`);
      return;
    }
    this.errs.push(...parseSkill(path, s.skill, raw).errs);
  }
}

/**
 * composeAccess: a step's access from its own map over the layer under it (defaults.access) — each key from the nearest
 * layer that declares it; undefined when neither declares one.
 */
export function composeAccess(own: StepAccess | undefined, under: StepAccess | undefined): StepAccess | undefined {
  const files = own?.files ?? under?.files;
  const network = own?.network ?? under?.network;
  const deny = own?.deny ?? under?.deny;
  if (files === undefined && network === undefined && deny === undefined) return undefined;
  return {
    ...(files !== undefined ? { files } : {}),
    ...(network !== undefined ? { network } : {}),
    ...(deny !== undefined ? { deny } : {}),
  };
}

/** A vars_files value that is no regular file inside the lane: `.message` is Go's error text. */
export class LaneFileError extends Error {}

/**
 * laneFileText reads the file rel names inside the lane at dir (a
 * vars_files value): a relative slash path inside the lane directory,
 * naming a regular file reached through no symbolic link.
 */
export function laneFileText(dir: string, rel: string): GoStr {
  const c = clean(rel);
  if (rel === '' || rel.startsWith('/') || rel.includes('\\') || c === '.' || c === '..' || c.startsWith('../')) {
    throw new LaneFileError(`${goQuote(rel)} is not a file inside the lane directory (want a relative path such as fragments/<name>.md)`);
  }
  let p = dir;
  for (const part of c.split('/')) {
    p = join(p, part);
    let st;
    try {
      st = lstat(p);
    } catch (e) {
      if (!(e instanceof GoOSError)) throw e;
      throw new LaneFileError(`${goQuote(rel)} resolves to no file of the lane: ${e.message}`);
    }
    if (st.isSymlink) {
      throw new LaneFileError(`${goQuote(rel)} passes through the symbolic link ${p}: a var file is a regular file of the lane (its snapshot copies no link)`);
    }
  }
  if (!lstat(p).isRegular) throw new LaneFileError(`${goQuote(rel)} is not a regular file`);
  try {
    return goStr(readFile(p));
  } catch (e) {
    if (!(e instanceof GoOSError)) throw e;
    throw new LaneFileError(`${goQuote(rel)} is unreadable: ${e.message}`);
  }
}

/** One WFC-195 defect of a definition render. */
interface PlaceholderProblem {
  line: number;
  /** the declared var the problem is about ("" for a placeholder of the definition) */
  varName: string;
  msg: string;
}

/** Count of "\n" bytes in b before end. */
function lineAt(raw: Uint8Array, idx: number): number {
  let n = 1;
  for (let i = 0; i < idx; i++) if (raw[i] === 0x0a) n++;
  return n;
}

function indexOfAscii(raw: Uint8Array, s: string): number {
  const needle = utf8.encode(s);
  outer: for (let i = 0; i + needle.length <= raw.length; i++) {
    for (let k = 0; k < needle.length; k++) if (raw[i + k] !== needle[k]) continue outer;
    return i;
  }
  return -1;
}

/**
 * renderDefinition renders one definition with vars, params and the shared
 * fragments its other placeholders name, answering every placeholder
 * problem.
 */
function renderDefinitionRaw(shared: string, raw: Uint8Array, vars: ReadonlyMap<string, GoStr> | null, params: ReadonlyMap<string, string> | null): { out: Uint8Array; problems: PlaceholderProblem[] } {
  const problems: PlaceholderProblem[] = [];
  const lineOf = (name: string) => {
    const idx = indexOfAscii(raw, '{{' + name + '}}');
    return idx < 0 ? 0 : lineAt(raw, idx);
  };
  const varNames = sortedGo(vars?.keys() ?? []);
  for (const name of varNames) {
    if (!statFails(sharedFragmentIn(shared, name), false)) {
      problems.push({ line: 0, varName: name, msg: `var ${goQuote(name)} shadows the fragment ${SharedDir}/${name}.md` });
    }
  }
  const used = new Set<string>();
  const values = new Map<string, Uint8Array>();
  const missing = new Set<string>();
  const out = replacePlaceholders(raw, (name) => {
    const v = vars?.get(name);
    if (v !== undefined) {
      used.add(name);
      return trimRightBytes(bytesOf(v), '\n');
    }
    const pv = params?.get(name);
    if (pv !== undefined) return utf8.encode(pv);
    const known = values.get(name);
    if (known !== undefined) return known;
    let text: Uint8Array;
    try {
      text = readFile(sharedFragmentIn(shared, name));
    } catch (e) {
      if (!(e instanceof GoOSError)) throw e;
      missing.add(name);
      return null;
    }
    const t = trimSpaceBytes(text);
    values.set(name, t);
    return t;
  });
  for (const name of sortedGo(missing)) {
    problems.push({ line: lineOf(name), varName: '', msg: `{{${name}}} resolves to no var or param of the step and no fragment ${SharedDir}/${name}.md` });
  }
  for (const name of varNames) {
    if (!used.has(name)) problems.push({ line: 0, varName: name, msg: `var ${goQuote(name)} is used by no placeholder of the definition` });
  }
  return { out, problems };
}

/** Definition: one parsed definition file — its frontmatter keys and its body (the prompt text). */
export interface Definition {
  path: string;
  name: string;
  description: string;
  body: GoStr;
}

/** decodeDefinition: the one parse of a rendered definition file (judges nothing). */
export function decodeDefinition(raw: Uint8Array): { root: Node | null; body: GoStr; hasFront: boolean; err: string | null } {
  const fm = splitFrontmatter(raw);
  if (!fm.ok) return { root: null, body: goStr(trimSpaceBytes(raw)), hasFront: false, err: null };
  let doc: Node;
  try {
    doc = unmarshalNode(fm.front!);
  } catch (e) {
    if (!(e instanceof YAMLError)) throw e;
    return { root: null, body: '', hasFront: true, err: `frontmatter does not parse: ${e.message}` };
  }
  if (doc.content.length === 0 || doc.content[0]!.kind !== MappingNode) {
    return { root: null, body: goStr(trimSpaceBytes(fm.body!)), hasFront: true, err: 'the frontmatter is not a mapping' };
  }
  return { root: doc.content[0]!, body: goStr(trimSpaceBytes(fm.body!)), hasFront: true, err: null };
}

/**
 * parseDefinition decodes one rendered definition file and judges it: a
 * frontmatter of the closed key set (a removed `output` refused with its
 * rewrite), a name equal to id, a description (WFC-191), a non-empty body.
 */
export function parseDefinition(path: string, id: string, raw: Uint8Array): { def: Definition | null; errs: ContractError[] } {
  const l = new Loader('', '', false);
  const { root, body, hasFront, err } = decodeDefinition(raw);
  if (!hasFront) {
    l.at(CodeDefinitionFront, path, 0, null, '', 'no frontmatter block (a definition declares its name and description)');
    return { def: null, errs: l.errs };
  }
  if (err !== null) {
    l.at(CodeDefinitionFront, path, 0, null, '', err);
    return { def: null, errs: l.errs };
  }
  const off = 1;
  const d: Definition = { path, name: '', description: '', body };
  const keys = new Map<string, Node>();
  const seen = new Set<string>();
  const removedDef = removedKeys.get('definition')!;
  for (let i = 0; i + 1 < root!.content.length; i += 2) {
    const k = root!.content[i]!;
    const v = root!.content[i + 1]!;
    const hint = removedDef.get(k.value);
    if (seen.has(k.value)) l.at(CodeDefinitionFront, path, off, k, k.value, 'duplicate key');
    else if (hint !== undefined) l.at(CodeDefinitionFront, path, off, k, k.value, hint);
    else if ((defKeys.get(k.value)?.type ?? '') === '') l.at(CodeDefinitionFront, path, off, k, k.value, `unknown key (a definition takes ${sortedGo(defKeys.keys()).join(', ')})`);
    else keys.set(k.value, v);
    seen.add(k.value);
  }
  const n = keys.get('name');
  if (n === undefined) l.at(CodeDefinitionFront, path, off, root, 'name', `the definition declares no name (want ${goQuote(id)})`);
  else if (n.kind !== ScalarNode || n.tag !== '!!str' || n.value !== id) l.at(CodeDefinitionFront, path, off, n, 'name', `name ${goQuote(n.value)} is not the definition's file name ${goQuote(id)}`);
  else d.name = n.value;
  const dn = keys.get('description');
  if (dn === undefined || dn.kind !== ScalarNode || trimSpace(dn.value) === '') {
    l.at(CodeDefinitionFront, path, off, dn ?? root, 'description', 'the definition declares no description');
  } else {
    d.description = dn.value;
  }
  if (bytesOf(d.body).length === 0) l.at(CodeDefinitionFront, path, 0, null, '', 'the definition\'s body is empty');
  return { def: d, errs: l.errs };
}

/** A placeholder problem of a dispatch-time render: `.message` is Go's error text. */
export class RenderError extends Error {}

/** renderDefinitionFile: RenderDefinition over an explicit shared tree (throws). */
export function renderDefinitionIn(dir: string, shared: string, id: string, vars: ReadonlyMap<string, GoStr> | null, params: ReadonlyMap<string, string> | null): Uint8Array {
  const path = stepDefinitionPathIn(dir, shared, id);
  const raw = readFile(path);
  const { out, problems } = renderDefinitionRaw(shared, raw, vars, params);
  if (problems.length > 0) throw new RenderError(`${path}: ${CodePlaceholder}: ${problems.map((p) => p.msg).join('; ')}`);
  return out;
}

/**
 * RenderDefinition: the definition id of the lane at dir rendered with
 * vars, params and its fragments (the whole file). Throws a RenderError on
 * a placeholder problem, the GoPathError of a missing file.
 */
export function renderDefinition(dir: string, id: string, vars: ReadonlyMap<string, GoStr> | null, params: ReadonlyMap<string, string> | null): Uint8Array {
  return renderDefinitionIn(dir, siblingShared(dir), id, vars, params);
}

/** readDefinition over an explicit shared tree. */
export function readDefinitionIn(dir: string, shared: string, id: string, vars: ReadonlyMap<string, GoStr> | null, params: ReadonlyMap<string, string> | null): Definition {
  const rendered = renderDefinitionIn(dir, shared, id, vars, params);
  const path = stepDefinitionPathIn(dir, shared, id);
  const { body, err } = decodeDefinition(rendered);
  if (err !== null) throw new RenderError(`${path}: ${err}`);
  return { path, name: '', description: '', body };
}

/** ReadDefinition: the dispatch-time read of what load judged (throws). */
export function readDefinition(dir: string, id: string, vars: ReadonlyMap<string, GoStr> | null, params: ReadonlyMap<string, string> | null): Definition {
  return readDefinitionIn(dir, siblingShared(dir), id, vars, params);
}

/**
 * The contract a workflow.md's frontmatter declares: yaml.Unmarshal into
 * struct{ Contract int `yaml:"contract"` } (null when it errs).
 */
const Contract4T = y.struct('struct { Contract int "yaml:\\"contract\\"" }', [y.field('contract', y.int)]);

function contract4Version(front: Uint8Array): GoInt | null {
  try {
    const v = unmarshal(front, Contract4T) as { contract: bigint } | null;
    return goInt(v?.contract ?? 0n);
  } catch (e) {
    if (e instanceof YAMLError) return null;
    throw e;
  }
}

function finish(l: Loader): LoadResult {
  const lane = l.load();
  sortErrors(l.errs);
  return { lane, errors: l.errs };
}

/**
 * Load reads the lane at dir and judges it against the contract: the lane
 * as far as it could be read (null only when the workflow.yaml cannot be
 * read at all) and every defect, in file and line order.
 */
export function load(dir: string): LoadResult {
  return finish(new Loader(dir, siblingShared(dir), false));
}

/** LoadUser reads a workspace's user lane at dir over the built-in shared tree at shared. */
export function loadUser(dir: string, shared: string): LoadResult {
  return finish(new Loader(dir, shared, true));
}

/**
 * A capsule's lane snapshot this pf does not run as it stands: one written for another workflow contract version
 * (WFC-100 / WFC-101), or one whose only defects are keys this pf does not know (WFC-111 — a newer pf wrote it).
 */
export interface ForeignSnapshot {
  /** WFC-100, WFC-101 or WFC-102 (a contract version this pf does not load), WFC-111 (unknown keys) */
  code: string;
  /** the contract version the snapshot declares (0 when it declares none) */
  contract: GoInt;
  /** WFC-111: the YAML path of every unknown key, in file order */
  keys: string[];
  /**
   * whether an earlier pf wrote it (no contract, a retired one, a workflow.md, or keys an older contract had that its
   * adapter does not drop) rather than a newer one: the park tells the owner to re-file, not to upgrade
   */
  older: boolean;
}

/**
 * foreignSnapshot judges one load of a capsule's lane snapshot: null when the snapshot runs here, or when its
 * defects are not only unknown keys (the strict load refuses it as before).
 */
export function foreignSnapshot({ lane, errors }: LoadResult): ForeignSnapshot | null {
  const contract = lane !== null ? lane.contract : 0;
  const other = errors.find((e) => e.code === CodeContractMissing || e.code === CodeContractVersion || e.code === CodeContractRetired);
  if (other !== undefined) {
    const older = other.code !== CodeContractVersion || base(other.file) === Contract4File || contract < ContractVersion;
    return { code: other.code, contract, keys: [], older };
  }
  if (lane === null || errors.length === 0 || errors.some((e) => e.code !== CodeUnknownKey)) return null;
  return { code: CodeUnknownKey, contract, keys: errors.map((e) => e.path), older: contract < ContractVersion };
}

/** LoadStrict: load, the defects thrown as one LoadError. */
export function loadStrict(dir: string): Lane {
  const { lane, errors } = load(dir);
  const err = asLoadError(dir, errors);
  if (err !== null) throw err;
  return lane!;
}

