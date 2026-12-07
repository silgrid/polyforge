// registry.ts — the contract registry (port of
// internal/common/workflow/registry.go, polyforge#286 dev.29 B1): every key
// a lane, a step and a definition file may carry, the keys the contract
// removed (each with its rewrite), the lane properties and the error codes
// (contract.ts). The loader (load.ts) judges a lane against exactly this;
// test/workflow/registry-render.ts renders it as the text
// testdata/contract.v1.golden pins and the lane file's keys as
// workflows/_schema/workflow-1.schema.json. Frozen at dev.28 (workflow-1):
// every string here is the Go registry's, byte for byte.

import { Claude, Pi } from './candidate.ts';
import { ContractVersion } from './contract.ts';
import { sortedGo } from '../gostd/text.ts';

/** A JSON Schema object (Go's map[string]any; encoded with sorted keys). */
export type JSONSchema = { [key: string]: unknown };

/**
 * One key of a mapping the contract defines: its type (the dump's wording),
 * whether it is required, and for a key of the lane file its value's JSON
 * Schema (null for a definition's or a skill's key).
 */
export interface KeySpec {
  readonly type: string;
  readonly required: boolean;
  readonly schema: JSONSchema | null;
}

function spec(type: string, required: boolean, schema: JSONSchema | null): KeySpec {
  return { type, required, schema };
}

/** The grammar of a lane name and of a step id (idPattern). */
export const idPatternSrc = '^[a-z][a-z0-9-]{0,39}$';
export const idPattern = /^[a-z][a-z0-9-]{0,39}$/;

/** The shape of a wrap attr's name and of an attrs key (wrapAttrName). */
export const wrapAttrNameSrc = '^[a-z][a-z0-9_]{0,63}$';
export const wrapAttrName = /^[a-z][a-z0-9_]{0,63}$/;

/** ParamName: the shape of a step parameter's name (the wrap-attr shape). */
export const ParamName = wrapAttrName;
export const ParamNameSrc = wrapAttrNameSrc;

/** The values of a lane's `acceptance`: absent is AcceptanceRequired. */
export const AcceptanceRequired = 'required';
export const AcceptanceNone = 'none';

/** The resources values. LockBar is refused with LockBarRemovedHint. */
export const AdmissionNone = 'none';
export const AdmissionHeavy = 'heavy';
export const LockBar = 'bar';
export const LockMerge = 'merge';

/** contract4 prefixes the rewrite of every key removed before workflow contract 1. */
const contract4 = 'removed before workflow contract 1: ';

/** LockBarRemovedHint: the rewrite of a refused `locks: [bar]`. */
export const LockBarRemovedHint = contract4 + 'the bar lock is gone; delete `bar` from resources.locks (a step that runs heavy commands declares `resources: {admission: heavy}`)';

/** MaxToolMinutes bounds a step's budget.tool_minutes. */
export const MaxToolMinutes = 180;

/** DefaultUncountedRewinds: `uncounted_rewinds.max`'s default. */
export const DefaultUncountedRewinds = 2;

/** HubVerbs: the `pf step hub` verbs a step's `hub.verbs` may name. */
export const HubVerbs: readonly string[] = ['get', 'list', 'file', 'wrap-attrs', 'batch'];

/** SkillsDir: the directory of a lane's (or the shared tree's) skills. */
export const SkillsDir = 'skills';

/** pattern: a string matching re (an ECMA-262 pattern the Go one shares). */
export function pattern(re: string): JSONSchema {
  return { type: 'string', pattern: re };
}

/** candidates: a model-candidate list, each entry with a harness of the closed set. */
export function candidates(): JSONSchema {
  return { type: 'array', items: pattern('^\\s*(' + Claude + '|' + Pi + ')\\s*:\\s*\\S') };
}

/** object: the closed mapping of keys (each key's schema with its type as the description). */
export function object(keys: ReadonlyMap<string, KeySpec>): JSONSchema {
  const props: JSONSchema = {};
  const required: string[] = [];
  for (const k of sortedGo(keys.keys())) {
    const s = keys.get(k)!;
    const p: JSONSchema = { description: s.type };
    for (const [kk, v] of Object.entries(s.schema ?? {})) p[kk] = v;
    props[k] = p;
    if (s.required) required.push(k);
  }
  const o: JSONSchema = { type: 'object', properties: props, additionalProperties: false };
  if (required.length > 0) o['required'] = required;
  return o;
}

/** fastCheckProofKeys: the closed key set of `fast_check_proof` (and `facts_proof`). */
export const fastCheckProofKeys = new Map<string, KeySpec>([
  ["result", spec("string, required: the result file's path relative to the capsule, carrying {repo} (WFC-112 otherwise)", true, pattern("\\{repo\\}"))],
  ["command", spec("string, required: one line carrying {repo} (WFC-112 otherwise): the command a refusal quotes to write a fresh proof", true, pattern("\\{repo\\}"))],
]);

/** recordProofKeys: the closed key set of `record_proof` (one result for the step, no {repo}). */
export const recordProofKeys = new Map<string, KeySpec>([
  ["result", spec("string, required: the result file's path relative to the capsule (one file for the step)", true, pattern("\\S"))],
  ["command", spec("string, required: one line: the command a refusal quotes to write a fresh result", true, pattern("\\S"))],
]);

export const hubKeys = new Map<string, KeySpec>([
  ["verbs", spec("[]get|list|file|wrap-attrs|batch, each at most once (default none): the `pf step hub` verbs the step may call", false, {"type": "array", "items": {"enum": HubVerbs}, "uniqueItems": true})],
  ["attrs", spec("[]attrs key (^[a-z][a-z0-9_]{0,63}$), each at most once (default none): the top-level attrs keys the step may write (`pf step hub attrs <wi> --set <key>`); listing one lets the step call attrs, and the daemon refuses a write of any other key", false, {"type": "array", "items": pattern(wrapAttrNameSrc), "uniqueItems": true})],
]);

export const onFailKeys = new Map<string, KeySpec>([
  ["target", spec("an earlier step id, required", true, pattern(idPatternSrc))],
]);

export const budgetKeys = new Map<string, KeySpec>([
  ["wall_minutes", spec("int > 0", false, {"type": "integer", "minimum": 1})],
  ["tool_minutes", spec("int > 0, <= 180, <= wall_minutes when both are declared: the step's own tool window", false, {"type": "integer", "minimum": 1, "maximum": MaxToolMinutes})],
]);

export const resourcesKeys = new Map<string, KeySpec>([
  ["admission", spec("none|heavy (default none): a heavy-run admission slot for the dispatch", false, {"enum": [AdmissionNone, AdmissionHeavy]})],
  ["locks", spec("[]merge: the task repos' per-repo merge locks", false, {"type": "array", "items": {"enum": [LockMerge]}, "uniqueItems": true})],
]);

export const uncountedRewindsKeys = new Map<string, KeySpec>([
  ["reason_contains", spec("string, required, non-empty: the substring a gate FAIL's one-line hand-off reason carries when its rewind falls in the class (the stable prefix of the failing step's script summary; the rest of the line varies)", true, pattern("\\S"))],
  ["max", spec("int >= 0 (the default 2 when the lane declares none): the class's own rewind budget, spent exactly like max_rewinds", false, {"type": "integer", "minimum": 0})],
]);

/** fitsKeys: the closed key set of a lane's `fits`. */
export const fitsKeys = new Map<string, KeySpec>([
  ["conf_paths", spec('string ^[a-z][a-z0-9_]{0,63}$: a .polyforge/verify-scope.conf key each touched repository declares its fitting paths under (one path or prefix per line); a repository that declares none fits nothing', false, pattern("^[a-z][a-z0-9_]{0,63}$"))],
  ["paths", spec('[]glob, each repository-relative, non-empty, not absolute, no .. segment: every expected path matches one', false, {"type": "array", "items": {"type": "string", "minLength": 1}, "uniqueItems": true})],
  ["max_files", spec('int >= 1: the most files (new plus modified, every repository) a fitting change touches', false, {"type": "integer", "minimum": 1})],
]);

export const landingLockKeys = new Map<string, KeySpec>([
  ["enter", spec("string, required: a step id of this lane, the interval's first step and its re-entry point", true, pattern(idPatternSrc))],
  ["exit", spec("string, required: the same step or a later one, the interval's last step", true, pattern(idPatternSrc))],
]);

/** The access values: the files scopes, the network values, the built-in action classes (harness/access's sets). */
export const AccessFilesScopes: readonly string[] = ['any', 'workspace', 'read-only'];
export const AccessNetworkValues: readonly string[] = ['open', 'off'];
export const AccessActionClasses: readonly string[] = ['push', 'destructive', 'install'];

/** AccessCmdPrefix starts a command-glob action (`cmd:<glob>`). */
export const AccessCmdPrefix = 'cmd:';

/** AccessSessionOnlyHints: the authorization keys only a session takes, each with the rewrite a step declaring it is refused with (WFC-112). */
export const AccessSessionOnlyHints: ReadonlyMap<string, string> = new Map([
  ["autonomy", "autonomy is a session's key, not a step's: a step runs unattended and asks nobody before it acts — delete it (to keep a step from an action, list the action in deny)"],
  ["confirm", "confirm is a session's key, not a step's: a step runs unattended and nobody answers a confirmation — move its actions to deny, or delete it"],
  ["enforce", "enforce is a session's key, not a step's: a step has no hard isolation (the isolated worker runs no shell, and a step needs one) — delete it; files and network hold a step's file and web tools only"],
]);

/** accessKeys: the closed key set of `access` (a step's and `defaults.access`; auth-model §4.1). */
export const accessKeys = new Map<string, KeySpec>([
  ["files", spec("any|workspace|read-only (the built-in default any): where the step's file tools may write — workspace: inside its capsule; read-only: never under the capsule's repos/ (artifacts/ stays writable); a shell command goes around it", false, {"enum": AccessFilesScopes})],
  ["network", spec("open|off (the built-in default off): open offers the step its harness's web tools (Claude's WebFetch and WebSearch; Pi has none); the model endpoint is no network here, and a shell reaches the network either way", false, {"enum": AccessNetworkValues})],
  ["deny", spec("[]push|destructive|install|cmd:<glob>, each at most once (default none): the actions refused with a reason — a built-in action class or a command glob (`*` its only wildcard, matched command segment by segment; the glob trimmed and its blank runs folded to one space); a layer's list replaces the next layer's whole", false, {"type": "array", "items": {"anyOf": [{"enum": AccessActionClasses}, pattern("^cmd:.*\\S")]}, "uniqueItems": true})],
]);

export const defaultsKeys = new Map<string, KeySpec>([
  ["access", spec("map {files, network, deny} (default none): every step's access key the step does not declare itself", false, object(accessKeys))],
  ["model_candidates", spec("[]<harness>:<model>[:<effort>]", false, candidates())],
  ["tiers", spec("retired: accepted (a mapping) and never read — the capability tier is gone and every step runs on its own model_candidates, else the workspace yaml and the host default chain; delete the key", false, {"type": "object"})],
]);

/** stepKeys: the closed key set of one `steps` entry. */
export const stepKeys = new Map<string, KeySpec>([
  ["access", spec("map {files, network, deny} (default none): the step's tool surface — each key from the nearest layer that declares it: this map, else defaults.access, else the built-in default (files any, network off, no deny); autonomy, confirm and enforce are a session's keys (WFC-112 with the rewrite)", false, object(accessKeys))],
  ["id", spec("string, required, ^[a-z][a-z0-9-]{0,39}$, unique", true, pattern(idPatternSrc))],
  ["gate", spec("bool", false, {"type": "boolean"})],
  ["on_fail", spec("map {target}, gate only", false, object(onFailKeys))],
  ["waivable", spec("bool (default false), gate only: the gate may hand off waive on the owner's word", false, {"type": "boolean"})],
  ["skippable", spec("bool (default false): a project may switch the step off with `steps.<project>.<step>.skip: true` in its workspace yaml, fixed when the work item is first claimed; a switched-off step is never dispatched (its execution status is skipped), and the wrap_attrs of skipped steps at the lane's end pass to the last step that runs", false, {"type": "boolean"})],
  ["rewind_only", spec("bool (default false): the step runs only after a rewind covers it — the first round records it skipped without a dispatch, and it runs once any rewind that covers it (a gate FAIL's or an owner's) resets it to pending; a project skip of a `skippable` it declares wins over it, and the loader refuses the declaration when no gate's [on_fail target, gate) range covers the step (WFC-112)", false, {"type": "boolean"})],
  ["fixup_only", spec("bool (default false): the step runs only when the gate right before it hands off fixup (its pass with a targeted fix owed); any other pass of that gate records the step skipped without a dispatch. The step before it must be a gate declaring on_fail and the step itself a gate declaring on_fail (WFC-112 otherwise)", false, {"type": "boolean"})],
  ["human_mergeable", spec("bool (default false): a project may declare the step's work done by a person with `steps.<project>.<step>.by: human` in its workspace yaml, fixed when the work item is first claimed; the step then asks the owner to do its work instead of running it itself, and a claim of a lane that does not declare the step human_mergeable is refused naming it", false, {"type": "boolean"})],
  ["protected_stop", spec("bool (default false): the step's `pf step ask` question is a human stop the daemon's automatic reply never answers (polyforge#239) — for an owner-only stop a gate flag cannot express (a hold only the owner's word clears, an owner-ruled revert). A gate is protected without the key; a step of a lane this build cannot verify is protected too", false, {"type": "boolean"})],
  ["wrap", spec("bool (default false): the lane's wrap step — the work item is wrapping up from its dispatch on (the daemon marks it before the step starts), the step writes the run's conclusion, marks the run notes, reports the follow-ups and writes the wrap summary; it must be the lane's last step, no gate and never skipped (skippable, rewind_only, fixup_only), and a lane has at most one (WFC-112). A lane without one wraps up when its last step ends", false, {"type": "boolean"})],
  ["budget", spec("map {wall_minutes, tool_minutes}", false, object(budgetKeys))],
  ["model_candidates", spec("[]<harness>:<model>[:<effort>]: the step's own model chain", false, candidates())],
  ["model_tier", spec("retired: accepted (a string) and never read — the capability tier is gone and the step runs on its own model_candidates, else the workspace yaml and the host default chain; delete the key", false, {"type": "string"})],
  ["params", spec("map <name> -> a single-line string (the lane default): the step's declared parameters. <name> is ^[a-z][a-z0-9_]{0,63}$, collides with no var or fragment (WFC-195), and a parameter the definition's placeholders never use is allowed (a script reads it); a value is one line of at most 256 bytes (WFC-112). The final value is composed at EVERY dispatch — lane default < the project's steps.<project>.<step-id>.params.<name> in its workspace yaml < the work item's pf override — fills the definition's {{<name>}} and reaches the step's scripts as PF_PARAM_<NAME>", false, {"type": "object", "propertyNames": pattern(wrapAttrNameSrc), "additionalProperties": {"type": "string"}})],
  ["vars", spec("map[string]string", false, {"type": "object", "additionalProperties": {"type": "string"}})],
  ["vars_files", spec("map <var> -> a file of the lane (fragments/<name>.md), relative to the lane directory and inside it: the var's value is the file's text, exactly as if written in vars; a var is declared in vars or in vars_files, not both", false, {"type": "object", "additionalProperties": {"type": "string", "minLength": 1}})],
  ["skill", spec("skill name: <lane>/skills/<name>.md, else _shared/skills/<name>.md, rendered into the prompt", false, pattern(idPatternSrc))],
  ["resources", spec("map {admission, locks}: what the daemon takes for the step's dispatch", false, object(resourcesKeys))],
  ["hub", spec("map {verbs, attrs} (default none): what the step may call through `pf step hub`", false, object(hubKeys))],
  ["wrap_attrs", spec("[]attr name (^[a-z][a-z0-9_]{0,63}$), each at most once (default none): the wrap attrs the step registers (`pf step hub wrap-attrs <name>`) before its round may hand off done; listing one lets the step call wrap-attrs. When the steps at the lane's end are skipped (a skippable step a project switched off), their wrap_attrs are the last running step's to register", false, {"type": "array", "items": pattern(wrapAttrNameSrc), "uniqueItems": true})],
  ["fast_check_proof", spec("map {result, command} (default none): the fast-check proof this step's done needs for each task repo it changed — a `pf-step-result/1` file with verdict pass whose heads carry the repo at its current HEAD; a repo the step did not change and a fast-forward need none", false, object(fastCheckProofKeys))],
  ["record_proof", spec("map {result, command} (default none): the step's own record check, needed before its done, fixup and fail — one `pf-step-result/1` file with verdict pass whose heads carry every task repo at its current HEAD and whose details.status names the status handed off", false, object(recordProofKeys))],
  ["facts_proof", spec("map {result, command} (default none): the mechanical facts summary this step's done needs for each task repo it changed (polyforge#241) — a `pf-step-result/1` file `facts.py handoff` writes, verdict pass whose heads carry the repo at its current HEAD; a repo the step did not change and a fast-forward need none; its refusal names every hit beside the result file", false, object(fastCheckProofKeys))],
]);

/** laneKeys: the closed key set of a workflow.yaml. */
export const laneKeys = new Map<string, KeySpec>([
  ["contract", spec("int, required, == ContractVersion", true, {"const": ContractVersion})],
  ["name", spec("string, required, ^[a-z][a-z0-9-]{0,39}$, == directory name", true, pattern(idPatternSrc))],
  ["description", spec("string, required, non-empty", true, pattern("\\S"))],
  ["max_rewinds", spec("int >= 0; required when any step declares on_fail, refused otherwise", false, {"type": "integer", "minimum": 0})],
  ["uncounted_rewinds", spec("map {reason_contains, max}: the lane-declared class of gate-FAIL rewinds charged to no budget — a gate FAIL whose one-line hand-off reason carries reason_contains rewinds without spending max_rewinds, counted on its own toward max (the default 2 when the lane declares none; 0 = every matching FAIL parks the work item, exactly like a spent max_rewinds); allowed only when a step declares on_fail, refused otherwise", false, object(uncountedRewindsKeys))],
  ["acceptance", spec("required|none (default required): whether a work item on the lane must list an acceptance criterion before it runs", false, {"enum": [AcceptanceNone, AcceptanceRequired]})],
  ["children_branch", spec("string: the branch-name template the daemon checks a sub-ticket of this lane's work items out on — it must carry {seq} (the parent's seq), may carry {project} (the parent's project name), and its substituted name must be a legal git branch ref (WFC-112 otherwise)", false, pattern("\\{seq\\}"))],
  ["epic", spec("bool (default false): the lane's own work items are epics — the lane must also declare children_branch and resume_reset (WFC-112 otherwise), and a first claim checks such a work item out on the children branch substituted with its own seq, records no fixed target (it merges into the origin's default branch) and snapshots its children", false, {"type": "boolean"})],
  ["resume_reset", spec("string: the step id an owner-resumed epic's changed-children marker resets the lane to — required when the lane declares epic, refused without it, and it must name a step of this lane (WFC-112 otherwise)", false, pattern(idPatternSrc))],
  ["landing_lock", spec("map {enter, exit} (default none): the lane-declared landing-lock interval — the closed step range in which the daemon holds the server landing lease of the ticket's repositories at its target branch, acquired before the enter step first dispatches and released when the exit step is done or the workflow leaves the interval; enter is the re-entry point after a release", false, object(landingLockKeys))],
  ["owner_asks", spec("bool (default false): whether a step of the lane may put a question to the owner at run time (`pf step ask`); a lane that does not declare it takes none — the daemon refuses the call, and the step records what it decided or doubts (`pf step note`) and goes on, or hands off blocked to park the work item", false, {"type": "boolean"})],
  ["fits", spec("map {conf_paths, paths, max_files} (default none): the machine-checkable part of what the lane fits — the pre-submit analysis's expected paths must lie inside the paths each touched repository declares under the conf key conf_paths (its .polyforge/verify-scope.conf), inside the lane's own paths globs, and number at most max_files; a lane that breaks its own fits is a question for a person, and the analysis suggests another lane", false, object(fitsKeys))],
  ["exclusive", spec("bool (default false): one unfinished work item per project on the lane — a create on it reaches aihub exclusive, refused while another is not done, failed or canceled", false, {"type": "boolean"})],
  ["defaults", spec("map {model_candidates, tiers, access}", false, object(defaultsKeys))],
  ["steps", spec("[]step, required, non-empty", true, {"type": "array", "minItems": 1, "items": object(stepKeys)})],
]);

/** skillKeys: the closed key set of a skill file's frontmatter. */
export const skillKeys = new Map<string, KeySpec>([
  ["name", spec("string, required, == file name", true, null)],
  ["description", spec("string, required, non-empty", true, null)],
  ["commands", spec("[]string, required (may be empty): the pre-written commands the skill runs by name", true, null)],
]);

/** defKeys: the closed key set of a step definition file's frontmatter. */
export const defKeys = new Map<string, KeySpec>([
  ["name", spec("string, required, == file name", true, null)],
  ["description", spec("string, required, non-empty", true, null)],
]);

/**
 * removedKeys: the keys removed before contract 1, keyed by the mapping they
 * sat in ("step", "on_fail", "definition"), each with its rewrite.
 */
export const removedKeys: ReadonlyMap<string, ReadonlyMap<string, string>> = new Map([
  ["step", new Map([
    ["inputs", contract4 + "delete the key; every step reads artifacts/handoff.md first, and its skill (or definition) names the files it reads before it starts"],
    ["verifies", contract4 + "delete the key; the step's skill says what it reads and checks of its upstream before it starts"],
    ["outputs", contract4 + "delete the key; the step hands off with `pf step handoff` (a body, the --evidence files), and its skill says what the hand-off carries"],
    ["verdicts", contract4 + "delete the key; a gate hands off done (its pass) or fail, and a verdict a later command needs is in that command's result file"],
    ["effects", contract4 + "delete the key; the step registers its aihub writes with `pf step hub <verb>`, and its `hub:` names the verbs it may call and the attrs keys it may write"],
    ["handoff", contract4 + "delete the key; the step registers the record its wrap carries with `pf step hub wrap-attrs <name> @<file>` and declares `wrap_attrs: [<name>]` (its done is refused until the record is registered)"],
    ["attrs", contract4 + "delete the key, its material (attrs/<name>.md or _shared/attr_<name>.md) and the workspace yaml's steps.<project>.<step>.attrs overrides"],
  ])],
  ["on_fail", new Map([
    ["charge", contract4 + "delete the key; a FAIL is charged to max_rewinds unless the gate hands it off with --per-owner (the owner's word)"],
  ])],
  ["definition", new Map([
    ["output", contract4 + "delete the output schema; the step hands off with `pf step handoff`, and its skill (or this definition) says what the hand-off carries"],
  ])],
]);

/** Properties: the lane-property registry. */
export const Properties: ReadonlyMap<string, string> = new Map([
  ["acceptance", "whether a work item on the lane must list an acceptance criterion (`## Acceptance` or `## 验收`) before it runs (absent = required; none = the lane has no criterion to list): pf submit refuses an item without one only on a lane that requires it, the daemon's auto claim skips such an item only there, pf queue marks it only there, and pf file create prints the carried-by hint only there; the pre-submit analysis check (a `## 分析` / `## Analysis` section with content) applies on the same lanes — refused by pf submit, skipped by the auto claim, marked 需要交互：未分析 by pf queue; a lane the reader cannot load counts as required; an execution ticket in preparation or parked has its analysis re-scheduled with `pf file analysis redo`, the old `## 分析` text kept verbatim in `## 历次分析` and the new draft unconfirmed again, with the strong guarantee local to that daemon"],
  ["children_branch", "the branch-name template the daemon's claim of a sub-ticket reads from the PARENT's lane (the lane of the work item its `parent_id` names — never the sub-ticket's own): {seq} is the parent's seq and {project} its project name; the sub-ticket's first claim fixes the substituted branch into runtime-state/target-branch.json before the task repos are cloned, every (re-)claim checks the fixed value out (the carrier restore included) and the daemon creates the branch on each origin from the default branch tip with a non-forced push when the remote does not carry it; a claim that cannot read the parent or its lane is refused naming why; a parent whose lane declares none leaves the sub-ticket untouched"],
  ["epic", "the lane's own work items are epics: the lane must also declare children_branch and resume_reset (the loader refuses the key without them, WFC-112); a first claim fixes the children branch substituted with the work item's own seq into runtime-state/target-branch.json as the record's checkout key — no target key, so every reader keeps its default-branch logic and the epic merges into the origin's default branch — and snapshots the item's children into runtime-state/children.json, which the driver re-checks against aihub before every dispatch; a sub-ticket's claim reads the parent's lane exactly as before"],
  ["resume_reset", "the step id an owner-resumed epic's changed-children marker (runtime-state/epic-resume.json) resets the lane to — required when the lane declares epic and refused without it (WFC-112), and it must name a step of this lane: the runtime writes it into the marker and the driver lands it as one owner-class rewind, charged to no budget; the Go code names no step id (workflow contract ⑥)"],
  ["owner_asks", "whether a step of the lane may ask the owner at run time: the daemon's `pf step ask` reads it from the capsule's lane snapshot and refuses the call on a lane that does not declare it true; nothing else reads it"],
  ["fits", "the machine-checkable part of what the lane fits: the station's preparation checks the analysis's expected paths and file count against it (the conf key's declared paths of each touched repository, the lane's globs, max_files) and makes a work item bound to a lane it does not fit a question for a person; the analysis prompt lists it beside each lane's description when it suggests a lane; nothing else reads it"],
  ["exclusive", "one unfinished work item per project on the lane: the daemon's data-plane proxy reads it in the project's lane set (the built-in lanes, the project's installed public workflows, the workspace's user lanes) and forwards a work-item create on the lane (`pf file create --bundle <lane>`) to aihub exclusive, refused CORE-409 OPEN_ON_BUNDLE while another work item of the project on the lane is not done, failed or canceled; nothing else reads it"],
]);
