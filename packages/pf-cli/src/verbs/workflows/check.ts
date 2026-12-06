// check.ts — `pf [--json] workflows check <lane-dir> [--scenarios <dir>]
// [--cwd <dir>]`, the authoring lint of a custom lane (polyforge#286
// dev.29 C7; Go: internal/polyforge/cli/verbs_workflow_check.go). Its rules
// are stricter than the workflow contract and only lint; its codes (WFL-*)
// are outside the contract; its report is validate's shape with a severity
// and a rule per finding and a review list per lane (every script with its
// sha256, every high-risk key). An error-level finding exits 1. A lane the
// loader refuses is one WFL-100 and nothing else. The rules (the
// workflow-management design's static checks): S4 rewind bounds, S5
// reachability, S6 acceptance carriers of the test scenarios, S7 models on
// this machine, S8 lane-wide notes, S10 authoring safety. It runs no lane
// script.

import { basename, join } from 'node:path';
import { isPlaceholder, loadFileConfig, loadWorkspaceYAML, resolveSteps, type Catalog, type WorkspaceConfig } from '@polyforge/pf-core/config';
import { go, GoTyped, type GoType } from '@polyforge/pf-core/contract';
import {
  acceptanceCriteria, contractErrorText, ContractVersion, LockMerge, mappingNode, resourcesHolds, SkillsDir, SourceWorkspace, WorkflowFile,
  type Lane, type Step,
} from '@polyforge/pf-core/workflow';
import { relaxations } from '@polyforge/harness/access';
import { parseCommandArgs, type CliContext, type FlagSet } from '../../kernel/index.ts';
import {
  cwdWorkspace, emitJSON, exists, goAbs, isDir, laneFiles, loadLaneDir, onlyFlags, S, stringFlag, Wrapped,
  type JudgedLane,
} from './common.ts';
import { compareGo, readFile } from '@polyforge/pf-core/gostd';
import * as simulate from '@polyforge/pf-engine/simulate';
import { errorText } from '@polyforge/pf-core/errors';

/** The one lint profile: a lane written for a workspace (the authoring rules). */
export const checkProfile = 'authoring';

const sevError = 'error';
const sevWarning = 'warning';
const sevInfo = 'info';

/** lintCodes: the one table of the WFL codes — severity, the design's static check, meaning. */
export const lintCodes: ReadonlyMap<string, { severity: string; rule: string; meaning: string }> = new Map([
  ['WFL-100', { severity: sevError, rule: 'load', meaning: 'the lane does not load (its WFC defects: pf workflows validate); no other rule ran' }],
  ['WFL-140', { severity: sevInfo, rule: 'S4', meaning: 'the rewind bound: max_rewinds over the longest rewind range' }],
  ['WFL-141', { severity: sevWarning, rule: 'S4', meaning: 'overlapping rewind ranges share one max_rewinds budget' }],
  ['WFL-142', { severity: sevInfo, rule: 'S4', meaning: 'a gate without on_fail ends the work item failed_gate on a FAIL' }],
  ['WFL-143', { severity: sevWarning, rule: 'S4', meaning: 'on_fail under max_rewinds 0: every FAIL asks the owner first' }],
  ['WFL-150', { severity: sevError, rule: 'S5', meaning: 'every step is skippable or rewind_only: nothing is left to run' }],
  ['WFL-160', { severity: sevError, rule: 'S6', meaning: "a test scenario's work item lists no acceptance criterion" }],
  ['WFL-161', { severity: sevError, rule: 'S6', meaning: 'an acceptance criterion names no carrier step' }],
  ['WFL-162', { severity: sevError, rule: 'S6', meaning: "an acceptance criterion's carrier is no first-round step of the lane" }],
  ['WFL-163', { severity: sevError, rule: 'S6', meaning: 'a test scenario is invalid' }],
  ['WFL-164', { severity: sevWarning, rule: 'S6', meaning: 'the lane requires acceptance and has no test scenario' }],
  ['WFL-170', { severity: sevWarning, rule: 'S7', meaning: 'a step resolves to placeholder models or to no model on this machine' }],
  ['WFL-171', { severity: sevInfo, rule: 'S7', meaning: "the machine's or the workspace's configuration does not load: models not judged" }],
  ['WFL-172', { severity: sevWarning, rule: 'S7', meaning: 'a retired key (model_tier, defaults.tiers): accepted and never read' }],
  ['WFL-180', { severity: sevInfo, rule: 'S8', meaning: 'exclusive: one unfinished work item per project on the lane' }],
  ['WFL-181', { severity: sevInfo, rule: 'S8', meaning: 'a merge-class step has no protected stop before it' }],
  ['WFL-190', { severity: sevError, rule: 'S10', meaning: 'a custom lane declares an epic key' }],
  ['WFL-191', { severity: sevError, rule: 'S10', meaning: 'a step declares no budget.wall_minutes' }],
  ['WFL-192', { severity: sevError, rule: 'S10', meaning: 'a file outside the authoring layout' }],
  ['WFL-193', { severity: sevError, rule: 'S10', meaning: 'a symlink in the lane' }],
  ['WFL-194', { severity: sevWarning, rule: 'S10', meaning: 'a script no step references' }],
  ['WFL-195', { severity: sevInfo, rule: 'S10', meaning: "a lane's own definition overrides the shared one" }],
]);

/** authoringLayout: the files a custom lane may carry (path.Match patterns, lane-relative). */
export const authoringLayout = [WorkflowFile, 'README.md', 'steps/*.md', SkillsDir + '/*.md', 'fragments/*.md', 'tests/*.yaml', 'scripts/*.py'];

/** checkFinding: a contract defect's shape plus its severity and rule. */
export interface CheckFinding {
  code: string;
  file: string;
  line: number;
  path: string;
  message: string;
  severity: string;
  rule: string;
}

export interface CheckRef {
  step: string;
  via: string;
}

/** checkReview: a script (file, path, sha256, size, referenced_by) or a high-risk key (key, step, file, line, path, value). */
export interface CheckReview {
  kind: string;
  file: string;
  path: string;
  sha256: string;
  size: number;
  referencedBy: CheckRef[] | null;
  key: string;
  step: string;
  line: number;
  value: string;
}

export interface CheckLane {
  name: string;
  dir: string;
  source: string;
  ok: boolean;
  errors: CheckFinding[];
  review: CheckReview[];
  scenarios: string;
}

/** checkReport: `pf --json workflows check`'s document. */
export interface CheckReport {
  ok: boolean;
  contract: number;
  profile: string;
  workspace: string;
  lanes: CheckLane[];
}

const CheckFindingT = go.struct<CheckFinding>('cli.checkFinding', () => [
  go.field('code', S), go.field('file', S), go.field('line', go.int, 'omitempty'), go.field('path', S, 'omitempty'),
  go.field('message', S), go.field('severity', S), go.field('rule', S),
]);
const CheckRefT = go.struct<CheckRef>('cli.checkRef', () => [go.field('step', S), go.field('via', S)]);
const ScriptReviewT = go.struct('struct', () => [
  go.field('kind', S), go.field('file', S), go.field('path', S), go.field('sha256', S), go.field('size', go.int), go.field('referenced_by', go.slice(CheckRefT)),
]);
const KeyReviewT = go.struct('struct', () => [
  go.field('kind', S), go.field('key', S), go.field('step', S), go.field('file', S), go.field('line', go.int, 'omitempty'), go.field('path', S), go.field('value', S),
]);

/** checkReview.MarshalJSON: each kind's own fields (the interface's union). */
function reviewJSON(r: CheckReview): GoTyped {
  if (r.kind === 'script') {
    return new GoTyped(ScriptReviewT, { kind: r.kind, file: r.file, path: r.path, sha256: r.sha256, size: r.size, referenced_by: r.referencedBy ?? [] });
  }
  return new GoTyped(KeyReviewT, { kind: r.kind, key: r.key, step: r.step, file: r.file, line: r.line, path: r.path, value: r.value });
}

interface CheckReportJSON {
  ok: boolean;
  contract: number;
  profile: string;
  workspace: string;
  lanes: { name: string; dir: string; source: string; ok: boolean; errors: CheckFinding[]; review: GoTyped[]; scenarios: string }[];
}

const CheckReportT: GoType<CheckReportJSON> = go.struct<CheckReportJSON>('cli.checkReport', () => [
  go.field('ok', go.bool), go.field('contract', go.int), go.field('profile', S), go.field('workspace', S, 'omitempty'),
  go.field('lanes', go.slice(go.struct('cli.checkLane', () => [
    go.field('name', S), go.field('dir', S), go.field('source', S, 'omitempty'), go.field('ok', go.bool),
    go.field('errors', go.slice(CheckFindingT)), go.field('review', go.slice(go.any)), go.field('scenarios', S),
  ]))),
]);

/** The report as encoding/json writes it. */
export function checkReportJSON(rep: CheckReport): { type: GoType<CheckReportJSON>; value: CheckReportJSON } {
  return { type: CheckReportT, value: { ...rep, lanes: rep.lanes.map((l) => ({ ...l, review: l.review.map(reviewJSON) })) } };
}

/** Go fmt %d of a Go int. */
const d = (n: number | bigint): string => String(n);

/** linter: one lane's findings and review items. */
class Linter {
  readonly file: string;
  readonly lane: Lane;
  out: CheckFinding[] = [];
  review: CheckReview[] = [];

  constructor(file: string, lane: Lane) {
    this.file = file;
    this.lane = lane;
  }

  add(code: string, file: string, line: number, path: string, message: string): void {
    const c = lintCodes.get(code)!;
    this.out.push({ code, file, line, path, message, severity: c.severity, rule: c.rule });
  }

  stepAt(id: string): number {
    return this.lane.steps.findIndex((s) => s.id === id);
  }

  /** S4: the rewind bound, overlapping ranges, a gate without on_fail, on_fail under a zero budget. */
  rewinds(): void {
    const lane = this.lane;
    let longest = 0;
    let lt = '';
    let lg = '';
    lane.steps.forEach((s, i) => {
      if (!s.gate) return;
      if (s.onFailTarget === '') {
        this.add('WFL-142', this.file, s.keyLine('gate'), s.yamlPath() + '.gate', `gate ${s.id} declares no on_fail: its FAIL ends the work item failed_gate (declare on_fail to rewind instead)`);
        return;
      }
      const t = this.stepAt(s.onFailTarget);
      if (t < 0) return;
      const n = i - t + 1;
      if (n > longest) {
        longest = n;
        lt = s.onFailTarget;
        lg = s.id;
      }
      for (let k = t; k < i; k++) {
        const g = lane.steps[k]!;
        if (g.gate) {
          this.add('WFL-141', this.file, s.keyLine('on_fail'), s.yamlPath() + '.on_fail', `gate ${s.id}'s rewind range ${s.onFailTarget}..${s.id} holds the gate ${g.id}: both rewind under the one max_rewinds budget, and a FAIL of ${s.id} re-runs ${g.id}`);
        }
      }
    });
    if (longest === 0) return;
    const line = lane.keyLine('max_rewinds');
    const mr = Number(lane.maxRewinds);
    this.add('WFL-140', this.file, line, 'max_rewinds', `at most ${d(lane.maxRewinds)} automatic rewind(s) (max_rewinds); the longest rewind range ${lt}..${lg} re-runs ${longest} step(s): a work item asks its owner after at most ${lane.steps.length + mr * longest} dispatches of the lane's ${lane.steps.length} step(s) (an owner's rewind or answer aside)`);
    if (mr === 0) this.add('WFL-143', this.file, line, 'max_rewinds', 'max_rewinds is 0 and the lane declares on_fail: every gate FAIL asks the owner first and on_fail never rewinds on its own');
  }

  /** S5: a lane whose every step may be skipped. */
  reachability(): void {
    if (this.lane.steps.some((s) => !s.skippable && !s.rewindOnly)) return;
    this.add('WFL-150', this.file, this.lane.keyLine('steps'), 'steps', 'every step is skippable or rewind_only: a project that skips every skippable step leaves nothing to run — keep at least one step that always runs');
  }

  /** S6: every scenario is a valid scenario of the lane and, on a lane that requires acceptance, its criteria name first-round carriers. */
  acceptance(dir: string): void {
    let files: string[] = [];
    if (dir !== '') {
      try {
        files = simulate.loadDir(dir);
      } catch (e) {
        this.add('WFL-163', dir, 0, '', `the scenarios directory is unreadable: ${errorText(e)}`);
        return;
      }
    }
    const required = this.lane.requiresAcceptance();
    if (files.length === 0) {
      if (required) this.add('WFL-164', this.file, this.lane.keyLine('acceptance'), '', "the lane requires acceptance and has no test scenario (tests/<name>.yaml): no criterion's carrier was judged");
      return;
    }
    for (const f of files) {
      let sc;
      try {
        sc = simulate.load(f);
      } catch (e) {
        this.add('WFL-163', f, 0, '', errorText(e));
        continue;
      }
      for (const p of simulate.validate(sc, this.lane)) this.add('WFL-163', f, 0, '', p);
      if (!required) continue;
      const items = acceptanceCriteria(sc.workItem.body).items ?? [];
      if (items.length === 0) {
        this.add('WFL-160', f, 0, 'work_item.body', "the lane requires acceptance and the scenario's work item lists no criterion (a `## Acceptance` section of `<criterion> — carried by <step>` items)");
        continue;
      }
      for (const it of items) {
        const s = this.lane.step(it.carrier);
        if (it.carrier === '') this.add('WFL-161', f, 0, 'work_item.body', `criterion ${it.id} names no carrier (end it with \`— carried by <step>\`): ${it.text}`);
        else if (s === null) this.add('WFL-162', f, 0, 'work_item.body', `criterion ${it.id} is carried by ${it.carrier}, which is no step of lane ${this.lane.name}`);
        else if (s.rewindOnly) this.add('WFL-162', f, 0, 'work_item.body', `criterion ${it.id} is carried by ${it.carrier}, a rewind_only step that runs only after a rewind`);
      }
    }
  }

  /**
   * S7: each step resolves to a model on this machine, not to the lane's placeholders or to nothing; a retired key
   * (the capability tier's model_tier and defaults.tiers, polyforge#316) is named with its rewrite.
   */
  models(hostConfigPath: string, ws: string, projects: string[]): void {
    for (const path of this.lane.retiredKeys()) {
      const s = path === 'defaults.tiers' ? null : this.lane.steps.find((x) => path === x.yamlPath() + '.model_tier') ?? null;
      const line = s === null ? this.lane.keyLine('defaults') : s.keyLine('model_tier');
      this.add('WFL-172', this.file, line, path, `${path} is retired: the capability tier is gone and the key is never read — the step runs on its own model_candidates, else the workspace yaml's lists, else the host default chain; delete the key (name a step's own chain with model_candidates)`);
    }
    let catalog: Catalog;
    try {
      catalog = loadFileConfig(hostConfigPath).stepTiers;
    } catch (e) {
      this.add('WFL-171', this.file, 0, '', `the machine's cli.toml does not load, so no step's model was judged: ${errorText(e)}`);
      return;
    }
    let cfg: WorkspaceConfig | null = null;
    if (ws !== '') {
      try {
        cfg = loadWorkspaceYAML(ws);
      } catch (e) {
        this.add('WFL-171', this.file, 0, '', `the workspace yaml of ${ws} does not load, so only the Host catalog was read: ${errorText(e)}`);
        cfg = null;
      }
    }
    // no workspace config (none named, an absent file, or one that does not load) judges this machine alone
    if (cfg === null || projects.length === 0) projects = [''];
    const none = new Map<number, string[]>();
    const placeholder = new Map<number, string[]>();
    const push = (m: Map<number, string[]>, i: number, p: string) => m.set(i, [...(m.get(i) ?? []), p]);
    for (const p of projects) {
      (resolveSteps(this.lane.name, this.lane, cfg, p, null, catalog) ?? []).forEach((r, i) => {
        if (r.modelsFrom === '') push(none, i, p);
        else if (placeholdersOnly(r.models)) push(placeholder, i, p);
      });
    }
    const who = (ps: string[]): string => (ps[0] === '' ? 'this machine' : 'project(s) ' + ps.join(', '));
    this.lane.steps.forEach((s, i) => {
      const ph = placeholder.get(i) ?? [];
      const no = none.get(i) ?? [];
      if (ph.length > 0) {
        this.add('WFL-170', this.file, s.keyLine('id'), s.yamlPath(), `step ${s.id} resolves to placeholder models only for ${who(ph)} (the lane's example models, which no gateway serves): set the host default chain (step_tiers.default in cli.toml) or a list in the workspace yaml`);
      } else if (no.length > 0 && s.modelCandidates !== null) {
        this.add('WFL-170', this.file, s.keyLine('model_candidates'), s.yamlPath() + '.model_candidates', `step ${s.id}'s model_candidates resolve to no model for ${who(no)}: they are placeholders only and no Host or workspace level names a list — the harness default model runs`);
      } else if (no.length > 0) {
        this.add('WFL-170', this.file, s.keyLine('id'), s.yamlPath(), `step ${s.id} resolves to no model for ${who(no)}: it names no list, the lane has no default list, and neither the host default chain nor the workspace yaml names one — the harness default model runs; set the host default chain (step_tiers.default in cli.toml)`);
      }
    });
  }

  /** S8: exclusive, and each merge-class step with no protected stop before it. */
  laneNotes(): void {
    const lane = this.lane;
    if (lane.exclusive) this.add('WFL-180', this.file, lane.keyLine('exclusive'), 'exclusive', 'exclusive: a project has at most one unfinished work item on this lane at a time (aihub refuses a second one)');
    let stop = false;
    for (const s of lane.steps) {
      const merge = resourcesHolds(s.resources, LockMerge) || s.humanMergeable || (lane.leaseInterval !== null && lane.leaseInterval.exit === s.id);
      if (merge && !stop) this.add('WFL-181', this.file, s.keyLine('id'), s.yamlPath(), `step ${s.id} lands work (the merge lock, human_mergeable or the landing-lock exit) and no step before it is a protected_stop: nothing stops for the owner alone before it lands`);
      stop = stop || s.protectedStop;
    }
  }

  /** S10: epic keys, every step's budget, the layout, symlinks, the review list, unreferenced scripts, an overriding definition. */
  safety(dir: string): void {
    const lane = this.lane;
    for (const k of ['epic', 'children_branch', 'resume_reset']) {
      const line = lane.keyLine(k);
      if (line > 0) this.add('WFL-190', this.file, line, k, `${k} is an epic lane's key, and a custom lane may not be an epic (children branches) in this version: remove it`);
    }
    for (const s of lane.steps) {
      if (Number(s.wallMinutes) === 0) this.add('WFL-191', this.file, s.keyLine('id'), s.yamlPath() + '.budget', `step ${s.id} declares no budget.wall_minutes: every step of a custom lane is budgeted (budget: { wall_minutes: <n> })`);
      const def = lane.definitionFile(s.id);
      if (def.from === 'lane' && exists(join(lane.shared, 'steps', s.id + '.md'))) {
        this.add('WFL-195', def.path, 0, '', `steps/${s.id}.md overrides the shared definition of ${s.id}: the built-in one's upgrades no longer reach this step`);
      }
      this.stepKeys(s);
    }
    const ll = lane.leaseInterval;
    if (ll !== null) this.reviewKey('landing_lock', '', lane.keyLine('landing_lock'), 'landing_lock', ll.enter + '..' + ll.exit);
    if (lane.exclusive) this.reviewKey('exclusive', '', lane.keyLine('exclusive'), 'exclusive', 'true');
    for (const f of laneFiles(dir)) {
      const abs = join(dir, f.path);
      if (f.symlink) {
        this.add('WFL-193', abs, 0, '', `${f.path} is a symlink: a custom lane carries its own files only`);
        continue;
      }
      if (!inLayout(f.path)) this.add('WFL-192', abs, 0, '', `${f.path} is outside the authoring layout (${authoringLayout.join(', ')})`);
      if (f.kind !== 'script') continue;
      const refs = this.scriptRefs(basename(f.path));
      if (refs.length === 0) this.add('WFL-194', abs, 0, '', `${f.path} is referenced by no step (a skill's commands, a *_proof.command, a definition or a skill text): drop it or name it where a step runs it`);
      this.review.push({ kind: 'script', file: abs, path: f.path, sha256: f.sha256, size: f.size, referencedBy: refs.length === 0 ? null : refs, key: '', step: '', line: 0, value: '' });
    }
  }

  /** stepKeys: the step's high-risk keys onto the review list. */
  stepKeys(s: Step): void {
    const p = s.yamlPath();
    if ((s.hub?.length ?? 0) > 0) this.reviewKey('hub.verbs', s.id, s.keyLine('hub'), p + '.hub.verbs', s.hub!.join(', '));
    if ((s.hubAttrs?.length ?? 0) > 0) this.reviewKey('hub.attrs', s.id, s.keyLine('hub'), p + '.hub.attrs', s.hubAttrs!.join(', '));
    if (s.resources !== null && (s.resources.locks?.length ?? 0) > 0) this.reviewKey('resources.locks', s.id, s.keyLine('resources'), p + '.resources.locks', s.resources.locks!.join(', '));
    if (s.humanMergeable) this.reviewKey('human_mergeable', s.id, s.keyLine('human_mergeable'), p + '.human_mergeable', 'true');
    if (s.waivable) this.reviewKey('waivable', s.id, s.keyLine('waivable'), p + '.waivable', 'true');
    if (s.fastCheckProof !== null) this.reviewKey('fast_check_proof.command', s.id, s.keyLine('fast_check_proof'), p + '.fast_check_proof.command', s.fastCheckProof.command);
    if (s.factsProof !== null) this.reviewKey('facts_proof.command', s.id, s.keyLine('facts_proof'), p + '.facts_proof.command', s.factsProof.command);
    // an access value looser than the built-in default (today network open), at the layer that declares it
    const r = relaxations(s.access);
    for (const key of ['files', 'network', 'deny'] as const) {
      if (r[key] !== 'looser') continue;
      const own = mappingNode(s.node('access'), key);
      const value = String(s.access?.[key]);
      if (own !== null) this.reviewKey('access.' + key, s.id, own.line, p + '.access.' + key, value);
      else this.reviewKey('access.' + key, s.id, this.lane.keyLine('defaults'), 'defaults.access.' + key, value);
    }
  }

  reviewKey(key: string, step: string, line: number, yamlPath: string, value: string): void {
    this.review.push({ kind: 'key', key, step, file: this.file, line, path: yamlPath, value, sha256: '', size: 0, referencedBy: null });
  }

  /** scriptRefs: the steps naming the script base (skill commands, proof commands, their definition's or skill's text). */
  scriptRefs(base: string): CheckRef[] {
    const out: CheckRef[] = [];
    const textHas = (file: string): boolean => {
      try {
        return readFile(file).includes(Buffer.from(base, 'utf8'));
      } catch {
        return false;
      }
    };
    for (const s of this.lane.steps) {
      if (s.skill !== '') {
        try {
          if ((this.lane.skill(s.skill).commands ?? []).includes(base)) out.push({ step: s.id, via: 'skill.commands' });
        } catch {
          // a skill that does not parse names no command
        }
      }
      if (s.fastCheckProof !== null && s.fastCheckProof.command.includes(base)) out.push({ step: s.id, via: 'fast_check_proof.command' });
      if (s.factsProof !== null && s.factsProof.command.includes(base)) out.push({ step: s.id, via: 'facts_proof.command' });
      const def = this.lane.definitionFile(s.id);
      if (def.from !== 'missing' && textHas(def.path)) out.push({ step: s.id, via: 'definition' });
      if (s.skill !== '') {
        const sf = this.lane.skillFile(s.skill);
        if (sf.from !== 'missing' && textHas(sf.path)) out.push({ step: s.id, via: 'skill' });
      }
    }
    return out;
  }
}

/** placeholdersOnly: a non-empty candidate list naming placeholder models only. */
function placeholdersOnly(list: readonly string[] | null): boolean {
  return list !== null && list.length > 0 && list.every((c) => isPlaceholder(c));
}

/** Go path.Match for the layout's patterns (literals and `*`, which never crosses `/`). */
export function pathMatch(pattern: string, name: string): boolean {
  const re = new RegExp('^' + pattern.split('*').map((lit) => lit.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('[^/]*') + '$', 's');
  return re.test(name);
}

/** inLayout: a lane-relative path in the authoring layout. */
export function inLayout(rel: string): boolean {
  return authoringLayout.some((p) => pathMatch(p, rel));
}

/** WorkflowsCheckInput: what a check reads, resolved by its caller. */
export interface WorkflowsCheckInput {
  /** the lane directory, judged like validate judges it (absolute) */
  lane: JudgedLane;
  /** the scenarios directory ("" = the lane's tests/ when it has one), absolute */
  scenarios: string;
  /** the --cwd workspace ("" = none) and its mapped projects */
  workspace: string;
  projects: string[];
  /** the Host cli.toml read for the [step_tiers] catalog ("" = the default location) */
  hostConfigPath: string;
}

/** workflowsCheck: the lint report of one lane (an op: F1 calls it directly). Throws when the lane directory is unreadable. */
export function workflowsCheck(input: WorkflowsCheckInput): CheckReport {
  const sl = input.lane;
  const rep: CheckReport = { ok: false, contract: ContractVersion, profile: checkProfile, workspace: input.workspace, lanes: [] };
  const lane: CheckLane = { name: sl.name, dir: sl.dir, source: sl.source, ok: false, errors: [], review: [], scenarios: '' };
  const file = join(sl.dir, WorkflowFile);
  const l = new Linter(file, sl.lane!);
  if (sl.errors.length > 0 || sl.lane === null) {
    l.add('WFL-100', file, 0, '', `the lane does not load: ${sl.errors.length} contract error(s) (\`pf workflows validate ${sl.dir}\` prints each); no authoring rule ran`);
  } else {
    let scenarios = input.scenarios;
    if (scenarios === '' && isDir(join(sl.dir, 'tests'))) scenarios = join(sl.dir, 'tests');
    lane.scenarios = scenarios;
    l.rewinds();
    l.reachability();
    l.acceptance(scenarios);
    l.models(input.hostConfigPath, input.workspace, input.projects);
    l.laneNotes();
    try {
      l.safety(sl.dir);
    } catch (e) {
      throw new Wrapped(`the lane ${sl.dir} is unreadable: ${errorText(e)}`, e);
    }
  }
  l.out.sort((a, b) => (a.file !== b.file ? compareGo(a.file, b.file) : a.line !== b.line ? a.line - b.line : compareGo(a.code, b.code)));
  l.review.sort((a, b) => (a.kind !== b.kind ? compareGo(a.kind, b.kind) : compareGo(a.path, b.path)));
  lane.errors = l.out;
  lane.review = l.review;
  lane.ok = !lane.errors.some((f) => f.severity === sevError);
  rep.lanes = [lane];
  rep.ok = lane.ok;
  return rep;
}

/** printCheck: the report as text (validate's shape). */
function printCheck(cli: CliContext, rep: CheckReport): void {
  let b = `profile ${rep.profile} (workflow contract ${rep.contract})\n`;
  for (const l of rep.lanes) {
    let where = l.dir;
    if (l.source === SourceWorkspace) where += ' (user lane)';
    const errs = l.errors.filter((f) => f.severity === sevError).length;
    b += l.ok ? `ok    ${l.name}  ${where}\n` : `fail  ${l.name}  ${where} (${errs} error(s))\n`;
    for (const f of l.errors) {
      b += `      ${f.severity.padEnd(7)} ${contractErrorText({ code: f.code, file: f.file, line: f.line, path: f.path, message: f.message })}\n`;
    }
    for (const r of l.review) {
      if (r.kind === 'script') {
        const refs = (r.referencedBy ?? []).map((x) => x.step + ' ' + x.via).join(', ');
        b += `      review  script ${r.path} sha256 ${r.sha256} (${refs === '' ? 'referenced by no step' : refs})\n`;
        continue;
      }
      b += `      review  key ${r.path} = ${r.value}\n`;
    }
  }
  cli.stdout.write(b);
}

/** runWorkflowsCheck: `pf workflows check` (args: what follows `check`). */
export async function runWorkflowsCheck(cli: CliContext, fs: FlagSet, args: string[]): Promise<void> {
  const pos = parseCommandArgs(fs, args);
  onlyFlags(fs, 'workflows check', 'scenarios', 'cwd');
  if (pos.length !== 1) throw new Error(`workflows check: name one lane directory, got ${pos.length} argument(s)`);
  const rep = await workflowsCheckFor(cli, pos[0]!, { scenarios: stringFlag(fs, 'scenarios'), cwd: stringFlag(fs, 'cwd') });
  if (cli.json) {
    const { type, value } = checkReportJSON(rep);
    emitJSON(cli, type, value);
  } else printCheck(cli, rep);
  if (!rep.ok) throw new Error('workflows check: error-level findings — see the report above');
}

/**
 * `pf workflows check <lane-dir> [--scenarios <dir>] [--cwd <dir>]` without argv (the station's, F1): the lint report
 * (checkReportJSON encodes it); a report with ok false is the findings' answer.
 */
export async function workflowsCheckFor(cli: CliContext, laneDir: string, opts: { scenarios?: string; cwd?: string }): Promise<CheckReport> {
  if (!isDir(goAbs(cli.cwd, laneDir))) throw new Error(`workflows check: ${laneDir} is not a lane directory`);
  let ws = '';
  let projects: string[] = [];
  const cwd = opts.cwd ?? '';
  if (cwd !== '') {
    if (!isDir(goAbs(cli.cwd, cwd))) throw new Error(`workflows check: --cwd ${cwd} is not a directory`);
    const cw = await cwdWorkspace(cli, cwd);
    if (cw.workspace !== null) {
      ws = cw.workspace;
      projects = cw.projects;
    }
  }
  let scenarios = opts.scenarios ?? '';
  if (scenarios !== '') {
    if (!isDir(goAbs(cli.cwd, scenarios))) throw new Error(`workflows check: --scenarios ${scenarios} is not a directory`);
    scenarios = goAbs(cli.cwd, scenarios);
  }
  const dir = goAbs(cli.cwd, laneDir);
  let sl: JudgedLane;
  try {
    sl = await loadLaneDir(cli, dir);
  } catch (e) {
    throw new Wrapped(`workflows check: ${errorText(e)}`, e);
  }
  try {
    return workflowsCheck({ lane: sl, scenarios, workspace: ws, projects, hostConfigPath: cli.configPath });
  } catch (e) {
    throw new Wrapped(`workflows check: ${errorText(e)}`, e);
  }
}
