// wsyaml.ts — the workspace-level per-project settings file `.polyforge.yaml`
// as ONE strict-schema loader (Go: internal/polyforge/workspace/workspace.go,
// polyforge#286 dev.29 B2), over src/yaml's yaml.v3 node trees so every
// refusal reads as Go's — but a YAML syntax error, in npm yaml's words
// since dev.30 COMPAT.
//
// The grammar is closed:
//
//	steps:                               # optional section
//	  <project-name>:                    # one entry per project
//	    default: { models: [...] }       # optional: every step of this project
//	    <step-id>:                       # optional: the steps with this id
//	      models: [...]                  # model candidates <harness>:<model>
//	      skip: true|false               # switch the step off (skippable steps)
//	      by: human                      # the step's takeover mode
//	      params: { <name>: <value> }    # the step's param values
//	schedules:                           # optional section
//	  <project-name>:
//	    <schedule-name>:                 # a built-in, workspace or installed schedule
//	      params: { <name>: <value> }    # values for params the schedule declares
//	tiers:                               # retired (polyforge#316): parsed, never read
//	  <project-name>:
//	    <tier>: { models: [...] }
//
// The `tiers:` section belonged to the capability tier, which is gone: a file
// that still carries it loads exactly as before (the same grammar), nothing
// composes from it, and pf doctor's `workspace yaml` row names it with its
// rewrite. Transitional: it is refused with that rewrite once no supported
// release reads it (the next workflow contract bump).
//
// An absent, empty or comments-only file answers null (absent-equivalent).
// A `schedules:` entry naming no schedule, or a param its schedule does not
// declare, governs nothing (the station only overrides declared params) and is
// a doctor warn, not a refusal: another Cell sharing the file may run it.
//
// Any other key at any level, a duplicate key, a type mismatch, an empty
// entry, a bad candidate, the retired `harness` and removed `attrs` keys and
// the removed `integrate:` section are refusals naming the yaml path.
//
// dev.29 cut (cut-list D6): legacy.go's migration is gone, so a root
// `summarize:` or `memory_policy:` section (moved to cli.toml by v0.3) is
// refused with Go's LegacyReason text — each section's key and line —
// without its `pf config migrate` pointer: that verb is deleted with it
// (dev.29 C8-3).

import { readFileSync } from 'node:fs';
import { Decoder, YAMLError, decodeBool, decodeString, MappingNode, SequenceNode, ScalarNode, AliasNode, type Node } from '../yaml/index.ts';
import { ParamName, ParamNameSrc, RetiredHarnessHint, paramValueProblem, type Lane, type LaneSet } from '../workflow/index.ts';
import { normalizeCandidate } from './candidate.ts';
import { DefaultKey } from './memorypolicy.ts';
import { compareGo, encodeGoString, fsPath, goQuote } from '../gostd/text.ts';
import { join } from '../gostd/filepath.ts';
import { isNotExist, readFileError } from '../gostd/oserr.ts';

/** The workspace-level defaults file every consumer reads. */
export const FileName = '.polyforge.yaml';
/** The per-project key whose list governs every step without its own (one binding with memorypolicy.ts's). */
export { DefaultKey };
/** The bundle-less step id of the one-shot task agent. */
export const TaskKey = 'task';
/** The section of per-project schedule param values. */
export const SchedulesKey = 'schedules';
/** The retired section of per-project tier lists (parsed, never read; doctor warns). */
export const TiersKey = 'tiers';
/** The removed section of the daemon's automatic batch trigger. */
export const IntegrateKey = 'integrate';
/** The rewrite of a refused `integrate:` section. */
export const IntegrateRemovedHint = 'removed: the daemon no longer files integration batches on its own — a person files a batch with `pf file create --bundle integrate --project <p>` and `pf submit`, so `auto` and `quiet` govern nothing; delete the whole `integrate:` section';
/** The retired root sections (moved to cli.toml), in the order Go's refusal names them (Go: LegacyKeys). */
export const SummarizeKey = 'summarize';
export const MemoryPolicyKey = 'memory_policy';
/** The one takeover mode a step entry's `by` knows. */
export const ByHuman = 'human';
/** The rewrite of a step entry's `attrs` key. */
export const AttrsRemovedHint = 'removed: step attrs are gone — delete the key (a step that should behave differently says so in its definition or a `vars` entry of its lane)';
/** The refusal suffix of a YAML merge key. */
export const MergeKeyReason = 'YAML merge keys (`<<`) are not supported — use anchors on lists (`models: &x [...]` / `{ models: *x }`)';
/** The docs/upgrade.md section that explains the per-step keys (a stale key's warning names it). */
export const StaleKeySection = 'v0.2.0, the first public release: workflow contract 1';
/** The rewrite a stale key's warning carries. */
export const StaleKeyHint = 'a per-step key is `default`, `task` or the id of a step of an installed lane — a sub-definition takes the models of the step that dispatches it (the verify-judge: `verification`\'s), see docs/upgrade.md, section "' + StaleKeySection + '"';

/** Whether a per-step key belongs to no bundle step (the project default and the task lane). */
export function bundlelessKey(key: string): boolean {
  return key === DefaultKey || key === TaskKey;
}

/**
 * The parsed `.polyforge.yaml`. Maps keep the file's order; Go's maps are
 * unordered, so nothing may depend on that order (the loader's refusals are
 * the first defect in file order, as in Go).
 */
export interface WorkspaceConfig {
  /** project → (default or a step id → candidate list): steps.<project>.<key>.models. */
  models: Map<string, Map<string, string[]>> | null;
  /** project → step id → bool (null when no entry declares skip). */
  skip: Map<string, Map<string, boolean>> | null;
  /** project → step id → mode (null when no entry declares by). */
  by: Map<string, Map<string, string>> | null;
  /** project → step id → param name → value (null when no entry declares params). */
  params: Map<string, Map<string, Map<string, string>>> | null;
  /** project → tier → candidate list (null when the section is absent): retired, read by nothing but doctor's warning. */
  tiers: Map<string, Map<string, string[]>> | null;
  /** project → schedule name → param name → value (null when the section is absent or null). */
  schedules: Map<string, Map<string, Map<string, string>>> | null;
}

/** The typed load failure: the file that refused and the reason. */
export class WorkspaceError extends Error {
  readonly path: string;
  readonly reason: string;
  constructor(path: string, reason: string) {
    super(path + ': ' + reason);
    this.name = 'WorkspaceError';
    this.path = path;
    this.reason = reason;
  }
}

/** The yaml path of one workspace root. */
export function pathFor(workspaceRoot: string): string {
  return join(workspaceRoot, FileName);
}

/** Load: reads and strictly validates <root>/.polyforge.yaml (null = absent-equivalent). */
export function loadWorkspaceYAML(workspaceRoot: string): WorkspaceConfig | null {
  const path = pathFor(workspaceRoot);
  let raw: Buffer;
  try {
    raw = readFileSync(fsPath(path));
  } catch (err) {
    if (isNotExist(err)) return null;
    throw new WorkspaceError(path, `unreadable: ${readFileError(path, err).message}`);
  }
  return loadWorkspaceYAMLBytes(raw, path);
}

/** LoadBytes: Load over proposed bytes (a string is taken as a Go string). */
export function loadWorkspaceYAMLBytes(raw: Uint8Array | string, path: string): WorkspaceConfig | null {
  const bytes = typeof raw === 'string' ? encodeGoString(raw) : raw;
  const r = parse(bytes);
  if (r.reason !== '') throw new WorkspaceError(path, r.reason);
  return r.cfg;
}

interface KeyVal {
  key: string;
  val: Node;
}

type Parsed<T> = { value: T; reason: '' } | { value: null; reason: string };

const fail = <T>(reason: string): Parsed<T> => ({ value: null, reason });
const ok = <T>(value: T): Parsed<T> => ({ value, reason: '' });
const oneLine = (msg: string) => msg.split('\n').join('; ');

/** parse: one yaml document walked node by node; reason "" with cfg null is absent-equivalent. */
function parse(raw: Uint8Array): { cfg: WorkspaceConfig | null; reason: string } {
  const dec = new Decoder(raw);
  let doc: Node | null;
  try {
    doc = dec.decode();
  } catch (err) {
    if (err instanceof YAMLError) return { cfg: null, reason: oneLine(err.message) };
    throw err;
  }
  if (doc === null) return { cfg: null, reason: '' };
  try {
    if (dec.decode() !== null) return { cfg: null, reason: 'the file must hold exactly one YAML document (found a second `---` document)' };
  } catch (err) {
    if (!(err instanceof YAMLError)) throw err;
    return {
      cfg: null,
      reason: 'content after the top-level document does not parse (no keys may follow a flow-style `{...}` top level or a `...` end marker): ' + oneLine(err.message),
    };
  }
  if (doc.content.length === 0) return { cfg: null, reason: '' };
  const root = deref(doc.content[0]!);
  if (isNull(root)) return { cfg: null, reason: '' };
  if (root.kind !== MappingNode) return { cfg: null, reason: 'the file must be a mapping with a `steps:` section' };
  const top = mapping(root, '');
  if (top.reason !== '') return { cfg: null, reason: top.reason };
  let stepsNode: Node | null = null;
  let tiersNode: Node | null = null;
  let schedulesNode: Node | null = null;
  const cfg: WorkspaceConfig = { models: null, skip: null, by: null, params: null, tiers: null, schedules: null };
  for (const kv of top.value!) {
    switch (kv.key) {
      case 'steps':
        stepsNode = kv.val;
        break;
      case IntegrateKey:
        return { cfg: null, reason: '`' + IntegrateKey + ':` ' + IntegrateRemovedHint };
      case TiersKey:
        tiersNode = kv.val;
        break;
      case SchedulesKey:
        schedulesNode = kv.val;
        break;
      case SummarizeKey:
      case MemoryPolicyKey:
        return { cfg: null, reason: legacyReason(root) };
      default:
        return { cfg: null, reason: `unknown top-level key ${goQuote(kv.key)} (only \`steps\`, \`schedules\` and \`tiers\`)` };
    }
  }
  if (tiersNode !== null && !isNull(tiersNode)) {
    const t = tiersSection(tiersNode);
    if (t.reason !== '') return { cfg: null, reason: t.reason };
    cfg.tiers = t.value;
  }
  if (schedulesNode !== null && !isNull(schedulesNode)) {
    const sc = schedulesSection(schedulesNode);
    if (sc.reason !== '') return { cfg: null, reason: sc.reason };
    cfg.schedules = sc.value;
  }
  if (stepsNode === null || isNull(stepsNode)) {
    if (cfg.tiers === null && cfg.schedules === null) return { cfg: null, reason: '' };
    return { cfg, reason: '' };
  }
  if (stepsNode.kind !== MappingNode) return { cfg: null, reason: 'steps: must be a mapping of project → step entries' };
  const byProject = mapping(stepsNode, 'steps');
  if (byProject.reason !== '') return { cfg: null, reason: byProject.reason };
  cfg.models = new Map();
  for (const pkv of byProject.value!) {
    const project = pkv.key;
    const pn = pkv.val;
    const where = 'steps.' + project;
    if (isNull(pn) || (pn.kind === MappingNode && pn.content.length === 0)) {
      return { cfg: null, reason: `${where}: entry is empty — declare ${DefaultKey} or a step id, or remove it` };
    }
    if (pn.kind !== MappingNode) return { cfg: null, reason: where + ': must be a mapping of step entries (`default` or a step id)' };
    const entries = mapping(pn, where);
    if (entries.reason !== '') return { cfg: null, reason: entries.reason };
    const pm = new Map<string, string[]>();
    cfg.models.set(project, pm);
    for (const ekv of entries.value!) {
      const e = stepEntry(ekv.val, where + '.' + ekv.key);
      if (e.reason !== '') return { cfg: null, reason: e.reason };
      const v = e.value!;
      if ((v.skip !== null || v.by !== null || v.params !== null) && bundlelessKey(ekv.key)) {
        let leaf = 'skip';
        let noun = 'skip switches off one step a lane declares skippable';
        if (v.by !== null) {
          leaf = 'by';
          noun = 'by names a step\'s takeover mode, and only a step a lane declares human_mergeable takes `human`';
        } else if (v.params !== null) {
          leaf = 'params';
          noun = 'params sets the values of the params a lane declares on a step';
        }
        return { cfg: null, reason: `${where}.${ekv.key}.${leaf}: not allowed (\`${ekv.key}\` is no step: ${noun})` };
      }
      if (v.hasModels) pm.set(ekv.key, v.models!);
      if (v.skip !== null) {
        cfg.skip ??= new Map();
        if (!cfg.skip.has(project)) cfg.skip.set(project, new Map());
        cfg.skip.get(project)!.set(ekv.key, v.skip);
      }
      if (v.by !== null) {
        cfg.by ??= new Map();
        if (!cfg.by.has(project)) cfg.by.set(project, new Map());
        cfg.by.get(project)!.set(ekv.key, v.by);
      }
      if (v.params !== null) {
        cfg.params ??= new Map();
        if (!cfg.params.has(project)) cfg.params.set(project, new Map());
        cfg.params.get(project)!.set(ekv.key, v.params);
      }
    }
  }
  return { cfg, reason: '' };
}

/** ProjectKeys: every project the file keys (steps.<project>, schedules.<project> and tiers.<project>), sorted. */
export function projectKeys(c: WorkspaceConfig | null): string[] | null {
  if (c === null) return null;
  const seen = new Set<string>([...(c.models?.keys() ?? []), ...(c.schedules?.keys() ?? []), ...(c.tiers?.keys() ?? [])]);
  return [...seen].sort(compareGo);
}

function tiersSection(n: Node): Parsed<Map<string, Map<string, string[]>>> {
  if (n.kind !== MappingNode) return fail(TiersKey + ': must be a mapping of project → `{ <tier>: { models: [...] } }`');
  const byProject = mapping(n, TiersKey);
  if (byProject.reason !== '') return fail(byProject.reason);
  const out = new Map<string, Map<string, string[]>>();
  for (const pkv of byProject.value!) {
    const project = pkv.key;
    const pn = pkv.val;
    const where = TiersKey + '.' + project;
    if (isNull(pn) || (pn.kind === MappingNode && pn.content.length === 0)) {
      return fail(where + ': entry is empty — declare a tier (`cheap: { models: [...] }`), or remove it');
    }
    if (pn.kind !== MappingNode) return fail(where + ': must be a mapping of tier → `{ models: [...] }`');
    const tiers = mapping(pn, where);
    if (tiers.reason !== '') return fail(tiers.reason);
    const pm = new Map<string, string[]>();
    out.set(project, pm);
    for (const tkv of tiers.value!) {
      const tw = where + '.' + tkv.key;
      if (tkv.val.kind !== MappingNode) return fail(tw + ': must be `{ models: [...] }`');
      const keys = mapping(tkv.val, tw);
      if (keys.reason !== '') return fail(keys.reason);
      let mn: Node | null = null;
      for (const kv of keys.value!) {
        if (kv.key !== 'models') return fail(`${tw}.${kv.key}: not allowed (a tier entry's one key is \`models\`)`);
        mn = kv.val;
      }
      const list = modelsList(mn, tw);
      if (list.reason !== '') return fail(list.reason);
      pm.set(tkv.key, list.value!);
    }
  }
  return ok(out);
}

function schedulesSection(n: Node): Parsed<Map<string, Map<string, Map<string, string>>>> {
  if (n.kind !== MappingNode) return fail(SchedulesKey + ': must be a mapping of project → schedule entries');
  const byProject = mapping(n, SchedulesKey);
  if (byProject.reason !== '') return fail(byProject.reason);
  const out = new Map<string, Map<string, Map<string, string>>>();
  for (const pkv of byProject.value!) {
    const where = SchedulesKey + '.' + pkv.key;
    const pn = pkv.val;
    if (isNull(pn) || (pn.kind === MappingNode && pn.content.length === 0)) return fail(where + ': entry is empty — name a schedule (`pull-ready: { params: {...} }`), or remove it');
    if (pn.kind !== MappingNode) return fail(where + ': must be a mapping of schedule name → `{ params: {...} }`');
    const names = mapping(pn, where);
    if (names.reason !== '') return fail(names.reason);
    const pm = new Map<string, Map<string, string>>();
    out.set(pkv.key, pm);
    for (const skv of names.value!) {
      const sw = where + '.' + skv.key;
      if (isNull(skv.val) || (skv.val.kind === MappingNode && skv.val.content.length === 0)) return fail(sw + ': entry is empty — declare `params`, or remove it');
      if (skv.val.kind !== MappingNode) return fail(sw + ': must be `{ params: { <name>: <value> } }`');
      const keys = mapping(skv.val, sw);
      if (keys.reason !== '') return fail(keys.reason);
      for (const kv of keys.value!) {
        if (kv.key !== 'params') return fail(`${sw}.${kv.key}: not allowed (a schedule entry's one key is \`params\`)`);
        const p = paramValues(kv.val, sw + '.params');
        if (p.reason !== '') return fail(p.reason);
        pm.set(skv.key, p.value!);
      }
    }
  }
  return ok(out);
}

interface StepEntryVal {
  models: string[] | null;
  hasModels: boolean;
  skip: boolean | null;
  by: string | null;
  params: Map<string, string> | null;
}

function stepEntry(en: Node, where: string): Parsed<StepEntryVal> {
  const e: StepEntryVal = { models: null, hasModels: false, skip: null, by: null, params: null };
  if (en.kind !== MappingNode) return fail(where + ': must be `{ models: [...] }` or `{ skip: true }`');
  const keys = mapping(en, where);
  if (keys.reason !== '') return fail(keys.reason);
  let mn: Node | null = null;
  for (const kv of keys.value!) {
    switch (kv.key) {
      case 'models':
        mn = kv.val;
        break;
      case 'skip': {
        const b = kv.val.kind === ScalarNode && kv.val.tag === '!!bool' ? decodeBool(kv.val) : null;
        if (b === null) return fail(where + '.skip: must be true or false');
        e.skip = b;
        break;
      }
      case 'by': {
        const s = kv.val.kind === ScalarNode && kv.val.tag === '!!str' ? decodeString(kv.val) : null;
        if (s === null) return fail(where + '.by: takes `human` (the one takeover mode this release knows)');
        if (s !== ByHuman) return fail(`${where}.by: takes \`${ByHuman}\`, not ${goQuote(s)} (the one takeover mode this release knows)`);
        e.by = s;
        break;
      }
      case 'params': {
        const p = paramValues(kv.val, where + '.params');
        if (p.reason !== '') return fail(p.reason);
        e.params = p.value;
        break;
      }
      case 'attrs':
        return fail(where + '.attrs: ' + AttrsRemovedHint);
      case 'harness':
        return fail(where + '.harness: ' + RetiredHarnessHint);
      default:
        return fail(`${where}.${kv.key}: not allowed (a step entry's keys are \`models\`, beside its \`skip\` switch, \`by\` mode and \`params\` values)`);
    }
  }
  if (e.skip !== null && e.by !== null) {
    return fail(`${where}: declares both skip and by — a step is either switched off (skip: true) or taken over by a person (by: human), never both`);
  }
  if (mn === null) {
    if (e.skip === null && e.by === null && e.params === null) return fail(where + ': entry is empty — declare `models`, `skip`, `by` or `params`, or remove it');
    return ok(e);
  }
  const list = modelsList(mn, where);
  if (list.reason !== '') return fail(list.reason);
  e.models = list.value;
  e.hasModels = true;
  return ok(e);
}

function paramValues(n: Node, where: string): Parsed<Map<string, string>> {
  if (n.kind !== MappingNode) return fail(where + ': must be a mapping of param name → value');
  const keys = mapping(n, where);
  if (keys.reason !== '') return fail(keys.reason);
  if (keys.value!.length === 0) return fail(where + ': is empty — declare a param value, or remove it');
  const out = new Map<string, string>();
  for (const kv of keys.value!) {
    const p = where + '.' + kv.key;
    if (!ParamName.test(kv.key)) return fail(`${p}: ${goQuote(kv.key)} is not a param name (${ParamNameSrc})`);
    if (kv.val.kind !== ScalarNode || kv.val.tag !== '!!str') return fail(p + ': must be a string (quote it)');
    const why = paramValueProblem(kv.val.value);
    if (why !== '') return fail(p + ': ' + why);
    out.set(kv.key, kv.val.value);
  }
  return ok(out);
}

function modelsList(mn: Node | null, where: string): Parsed<string[]> {
  if (mn === null) return fail(where + ': entry is empty — declare `models`, or remove it');
  if (mn.kind !== SequenceNode) return fail(where + '.models: must be a list of `<harness>:<model>` candidates');
  const list: string[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < mn.content.length; i++) {
    const item = mn.content[i]!;
    if (item.kind !== ScalarNode || item.tag !== '!!str') return fail(`${where}.models[${i}]: must be a plain \`<harness>:<model>\` string`);
    let c: string;
    try {
      c = normalizeCandidate(item.value);
    } catch (err) {
      return fail(`${where}.models[${i}]: ${(err as Error).message}`);
    }
    if (seen.has(c)) return fail(`${where}.models[${i}]: repeats ${goQuote(c)}`);
    seen.add(c);
    list.push(c);
  }
  return ok(list);
}

/** A mapping node's entries in file order (aliases followed), refusing a merge, null, non-scalar or duplicate key. */
function mapping(n: Node, where: string): Parsed<KeyVal[]> {
  const out: KeyVal[] = [];
  const seen = new Set<string>();
  const prefix = where === '' ? '' : where + '.';
  for (let i = 0; i + 1 < n.content.length; i += 2) {
    const k = n.content[i]!;
    if (k.kind === ScalarNode && (k.tag === '!!merge' || k.value === '<<')) return fail(orTop(where) + ': ' + MergeKeyReason);
    if (k.kind !== ScalarNode) return fail(`${orTop(where)}: keys must be plain names`);
    if (k.tag === '!!null') return fail(`${orTop(where)}: a null key (\`~\` / \`null\`) is not a name`);
    if (seen.has(k.value)) return fail(`${prefix}${k.value}: duplicate key`);
    seen.add(k.value);
    out.push({ key: k.value, val: deref(n.content[i + 1]!) });
  }
  return ok(out);
}

function orTop(where: string): string {
  return where === '' ? 'top level' : where;
}

function deref(n: Node): Node {
  let x: Node | null = n;
  while (x !== null && x.kind === AliasNode) x = x.alias;
  return x ?? n;
}

function isNull(n: Node): boolean {
  return n.kind === ScalarNode && n.tag === '!!null';
}

/**
 * Go: LegacyReason(LegacySections(raw)) without the deleted MigrateHint — every retired root section of the
 * (already strict-mapped: scalar keys only) root, in file order, by its key's 1-based line.
 */
function legacyReason(root: Node): string {
  const parts: string[] = [];
  for (let i = 0; i + 1 < root.content.length; i += 2) {
    const k = root.content[i]!;
    if (k.value === SummarizeKey || k.value === MemoryPolicyKey) parts.push(`line ${k.line}: \`${k.value}:\``);
  }
  return parts.join(', ') + ' moved to cli.toml and is no longer read from the workspace yaml';
}

/**
 * StaleKeys: the per-step keys of cfg no lane of the set carries (nor
 * default/task), sorted, as `steps.<project>.<key>`; a param a lane of the
 * set does not declare on a step it carries as
 * `steps.<project>.<key>.params.<name>`. An unreadable lane root is the
 * set's error (thrown).
 */
export function staleKeys(cfg: WorkspaceConfig | null, set: LaneSet): string[] | null {
  if (cfg === null) return null;
  const s = set.stepIDs();
  if (s.error !== null) throw s.error;
  const steps = s.ids ?? new Set<string>();
  const d = set.declaredParams();
  if (d.error !== null) throw d.error;
  const declared = d.params ?? new Map<string, Set<string>>();
  const seen = new Set<string>();
  const stale: string[] = [];
  const note = (project: string, key: string) => {
    const name = `steps.${project}.${key}`;
    if (!bundlelessKey(key) && !steps.has(key) && !seen.has(name)) {
      seen.add(name);
      stale.push(name);
    }
  };
  for (const [project, keys] of cfg.models ?? []) for (const key of keys.keys()) note(project, key);
  for (const [project, keys] of cfg.skip ?? []) for (const key of keys.keys()) note(project, key);
  for (const [project, keys] of cfg.by ?? []) for (const key of keys.keys()) note(project, key);
  for (const [project, keys] of cfg.params ?? []) {
    for (const [key, values] of keys) {
      if (!steps.has(key)) {
        note(project, key);
        continue;
      }
      for (const name of values.keys()) {
        if (!declared.get(key)?.has(name)) stale.push(`steps.${project}.${key}.params.${name}`);
      }
    }
  }
  return stale.sort(compareGo);
}

/**
 * StaleScheduleKeys: the schedules entries of cfg that govern nothing over known (schedule name → its declared
 * params), sorted: `schedules.<project>.<name>` for a name known lacks, `schedules.<project>.<name>.params.<param>`
 * for a param its schedule does not declare.
 */
export function staleScheduleKeys(cfg: WorkspaceConfig | null, known: ReadonlyMap<string, ReadonlySet<string>>): string[] {
  const out: string[] = [];
  for (const [project, names] of cfg?.schedules ?? []) {
    for (const [name, params] of names) {
      const declared = known.get(name);
      if (declared === undefined) {
        out.push(`${SchedulesKey}.${project}.${name}`);
        continue;
      }
      for (const k of params.keys()) if (!declared.has(k)) out.push(`${SchedulesKey}.${project}.${name}.params.${k}`);
    }
  }
  return out.sort(compareGo);
}

/** SkippedSteps: the lane's steps the project switches off (only steps the lane declares skippable), in lane order. */
export function skippedSteps(cfg: WorkspaceConfig | null, lane: Lane | null, project: string): string[] | null {
  if (cfg === null || lane === null) return null;
  const out: string[] = [];
  for (const st of lane.steps) if (st.skippable && cfg.skip?.get(project)?.get(st.id) === true) out.push(st.id);
  return out.length === 0 ? null : out;
}

/**
 * HumanMergeSteps: per step of lane the project's `by` declares, the mode —
 * only where the lane declares the step human_mergeable; a `by` on a step
 * the lane carries without it is the refusal reason.
 */
export function humanMergeSteps(cfg: WorkspaceConfig | null, lane: Lane | null, project: string): { modes: Map<string, string> | null; reason: string } {
  const by = cfg?.by?.get(project);
  if (cfg === null || lane === null || by === undefined) return { modes: null, reason: '' };
  let modes: Map<string, string> | null = null;
  for (const st of lane.steps) {
    const mode = by.get(st.id);
    if (mode === undefined) continue;
    if (!st.humanMergeable) {
      return {
        modes: null,
        reason: `steps.${project}.${st.id}.by: the ${lane.name} lane declares no \`human_mergeable: true\` on step \`${st.id}\`, so it cannot take the human mode — remove the by key or run the work item on a lane that declares it`,
      };
    }
    modes ??= new Map();
    modes.set(st.id, mode);
  }
  return { modes, reason: '' };
}
