// schedule.ts — the schedule contract: a timed job a host runs on its own clock. A schedule is a directory
// `<name>/schedule.yaml` (with its scripts/) — a workspace's own under `.polyforge/schedules/`, a built-in one under
// the host Bundle's `workflows/_schedules/`, a published one in the AIHub workflow registry (kind schedule). One
// loader judges every one of them (the station before it runs one, `pf workflows validate` and publish); every defect
// is a ContractError with an SCH-* code, its file:line and YAML path, all collected before the answer.
//
// A check is a deterministic command (no model): exit 0 fires, exit 1 skips, anything else is a check error, and its
// stdout is one JSON object the actions read through placeholders. The actions are the data plane's four verbs only —
// file, submit, comment, msg — executed by the station in its own process, so the ticket's source is the station's
// stamp, never the check's word. A built-in schedule replaces check and actions with `run: {builtin: <handler>}`, a
// station handler; only the Bundle's tree may declare one.

import { lstatSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { compareGo } from '../gostd/text.ts';
import { contentHash } from './snapshot.ts';
import { Decoder, MappingNode, nodeShortTag, ScalarNode, SequenceNode, YAMLError, decodeBool, decodeInt, type Node } from '../yaml/index.ts';
import { encodeLine } from '../contract/gojson.ts';
import { go } from '../contract/gotype.ts';
import type { ContractError } from './contract.ts';
import { idPattern, idPatternSrc, object, pattern, wrapAttrName, wrapAttrNameSrc, type JSONSchema, type KeySpec } from './registry.ts';
import { MaxEveryMs, MinBuiltinEveryMs, MinEveryMs, parseCron, parseDuration } from './schedule-cron.ts';
import { placeholders, strayBraces } from './schedule-template.ts';

/** The one schedule contract version this build implements. */
export const ScheduleContract = 1;
/** The definition file of a schedule directory. */
export const ScheduleFile = 'schedule.yaml';
/** The built-in schedules' directory inside the Bundle's workflows tree, and a workspace's own under `.polyforge/`. */
export const BuiltinSchedulesDir = '_schedules';
export const WorkspaceSchedulesDir = 'schedules';

export const ScheduleScopeProject = 'project';
export const ScheduleScopeGlobal = 'global';

export const CodeSchedContract = 'SCH-100';
export const CodeSchedContractVersion = 'SCH-101';
export const CodeSchedFile = 'SCH-110';
export const CodeSchedUnknownKey = 'SCH-111';
export const CodeSchedInvalidValue = 'SCH-112';
export const CodeSchedMissingKey = 'SCH-113';
export const CodeSchedName = 'SCH-120';
export const CodeSchedDescription = 'SCH-121';
export const CodeSchedTrigger = 'SCH-130';
export const CodeSchedCheck = 'SCH-140';
export const CodeSchedAction = 'SCH-150';
export const CodeSchedPlaceholder = 'SCH-160';

/** ScheduleCodes: the meaning of every SCH-* code. */
export const ScheduleCodes: ReadonlyMap<string, string> = new Map([
  [CodeSchedContract, '`contract` missing'],
  [CodeSchedContractVersion, '`contract` is not the schedule contract this pf implements'],
  [CodeSchedFile, 'schedule.yaml missing, unparsable or not one mapping, or a duplicate key'],
  [CodeSchedUnknownKey, 'unknown key (at any level)'],
  [CodeSchedInvalidValue, 'a value of the wrong type or outside its range'],
  [CodeSchedMissingKey, 'a required key is missing'],
  [CodeSchedName, '`name` malformed or not the directory name'],
  [CodeSchedDescription, '`description` missing or empty'],
  [CodeSchedTrigger, '`trigger` is not exactly one of every / cron, or its value is malformed or out of range'],
  [CodeSchedCheck, '`check` and `run` misdeclared: a schedule declares check with actions, or (built-in only) run'],
  [CodeSchedAction, 'an action is not exactly one of file / submit / comment / msg, or misses what it needs'],
  [CodeSchedPlaceholder, 'a placeholder names nothing the run provides, or a stray brace'],
]);

/** The data-plane verbs an action may use. */
export const ActionVerbs: readonly string[] = ['file', 'submit', 'comment', 'msg'];
export const Priorities: readonly string[] = ['low', 'normal', 'high', 'urgent'];
export const RelationKinds: readonly string[] = ['blocks', 'supersedes', 'related', 'fixes', 'follows_up'];

/** The limits' bounds and defaults. */
export const DefaultPerRun = 1;
export const MaxPerRun = 20;
export const DefaultPerDay = 24;
export const MaxPerDay = 1000;
export const DefaultOpen = 1;
export const MaxOpen = 1000;
export const DefaultCheckTimeoutMs = 60_000;
export const MaxCheckTimeoutMs = 600_000;
export const MaxActions = 10;
export const MaxParamBytes = 256;

const durationSrc = '^[1-9][0-9]{0,6}(s|m|h)$';
const tmpl = (desc: string): KeySpec => ({ type: desc, required: false, schema: { type: 'string' } });
function spec(type: string, required: boolean, schema: JSONSchema | null): KeySpec {
  return { type, required, schema };
}

export const triggerKeys = new Map<string, KeySpec>([
  ['every', spec('duration <n>s|m|h, 30s (1s for a built-in) to 24h: fire every interval, the first one interval after the host starts the schedule', false, pattern(durationSrc))],
  ['cron', spec('five fields (minute hour day-of-month month day-of-week), evaluated in UTC; `*`, values, ranges, lists and /steps', false, pattern('\\S'))],
]);

export const checkKeys = new Map<string, KeySpec>([
  ['run', spec('string, required, one line: the command the host runs in the project\'s workspace (a path under scripts/ is the schedule\'s own file); exit 0 fires, 1 skips, any other is a check error; stdout is one JSON object', true, pattern('\\S'))],
  ['timeout', spec('duration <n>s|m|h, at most 10m (default 60s): the check is killed past it (a check error)', false, pattern(durationSrc))],
]);

export const runKeys = new Map<string, KeySpec>([
  ['builtin', spec('handler name, required: the station handler a built-in schedule runs (the Bundle\'s _schedules only)', true, pattern(idPatternSrc))],
  ['opt_in', spec('bool (default false): the schedule is off on every host until that host\'s operator switches it on (pf ops schedules enable <name>)', false, { type: 'boolean' })],
]);

export const limitsKeys = new Map<string, KeySpec>([
  ['per_run', spec('int 1-20 (default 1): the work items one run may file', false, { type: 'integer', minimum: 1, maximum: MaxPerRun })],
  ['per_day', spec('int 1-1000 (default 24): the runs that fire per UTC day on one host', false, { type: 'integer', minimum: 1, maximum: MaxPerDay })],
  ['open', spec('int 0-1000 (default 1; 0 = no bound): no file while this many work items the schedule filed are still open', false, { type: 'integer', minimum: 0, maximum: MaxOpen })],
]);

export const relationKeys = new Map<string, KeySpec>([
  ['kind', spec('blocks|supersedes|related|fixes|follows_up, required', true, { enum: RelationKinds })],
  ['from', spec('template, required: the other work item (id or slug); the filed one is the relation\'s second end', true, { type: 'string' })],
]);

export const fileKeys = new Map<string, KeySpec>([
  ['goal', spec('template, required: the new work item\'s goal', true, { type: 'string' })],
  ['content', tmpl('template: its body')],
  ['bundle', spec('lane name: the lane it binds (required with ready)', false, pattern(idPatternSrc))],
  ['ready', spec('bool (default false): file it ready (it needs a bundle); otherwise it is a draft the preparation analyses', false, { type: 'boolean' })],
  ['priority', spec('low|normal|high|urgent (default normal)', false, { enum: Priorities })],
  ['labels', spec('[]string, at most 20', false, { type: 'array', items: { type: 'string' }, maxItems: 20 })],
  ['relations', spec('[]map {kind, from}: relations written in the same transaction as the work item', false, { type: 'array', items: object(relationKeys) })],
]);

export const submitKeys = new Map<string, KeySpec>([
  ['wi', spec('template, required: the work item to submit (often {{filed}})', true, { type: 'string' })],
]);

export const commentKeys = new Map<string, KeySpec>([
  ['wi', spec('template, required: the work item the comment goes on', true, { type: 'string' })],
  ['body', spec('template, required: the comment', true, { type: 'string' })],
]);

export const msgKeys = new Map<string, KeySpec>([
  ['to', spec('template, required: the conversation the message goes to (a user or a group)', true, { type: 'string' })],
  ['body', spec('template, required: the message', true, { type: 'string' })],
]);

export const actionVerbKeys: ReadonlyMap<string, ReadonlyMap<string, KeySpec>> = new Map([
  ['file', fileKeys], ['submit', submitKeys], ['comment', commentKeys], ['msg', msgKeys],
]);

export const actionKeys = new Map<string, KeySpec>([...actionVerbKeys].map(([verb, keys]) => [verb, spec(`map {${[...keys.keys()].join(', ')}}`, false, object(keys))]));

/** scheduleKeys: the closed key set of a schedule.yaml. */
export const scheduleKeys = new Map<string, KeySpec>([
  ['contract', spec('int, required, == 1', true, { const: ScheduleContract })],
  ['name', spec('string, required, ^[a-z][a-z0-9-]{0,39}$, == directory name', true, pattern(idPatternSrc))],
  ['description', spec('string, required, non-empty', true, pattern('\\S'))],
  ['scope', spec('project|global (default project): once per project the host serves, or once per host (built-in only)', false, { enum: [ScheduleScopeProject, ScheduleScopeGlobal] })],
  ['trigger', spec('map {every | cron}, required: exactly one of them', true, object(triggerKeys))],
  ['lock', spec('bool (default false): run under the AIHub lease of the schedule (per project, or global): a host that finds it held skips the run', false, { type: 'boolean' })],
  ['check', spec('map {run, timeout}: required unless run', false, object(checkKeys))],
  ['action', spec('[]map with exactly one of file|submit|comment|msg, 1-10 entries: required with check', false, { type: 'array', minItems: 1, maxItems: MaxActions, items: { type: 'object', minProperties: 1, maxProperties: 1, properties: Object.fromEntries([...actionKeys].map(([k, s]) => [k, s.schema])), additionalProperties: false } })],
  ['limits', spec('map {per_run, per_day, open}', false, object(limitsKeys))],
  ['idempotency_key', spec('template, required when an action files: two runs rendering the same key file one work item', false, { type: 'string' })],
  ['params', spec('map <name> -> one-line string (at most 256 bytes): {{params.<name>}}; a project overrides one in its workspace yaml', false, { type: 'object', propertyNames: pattern(wrapAttrNameSrc), additionalProperties: { type: 'string' } })],
  ['run', spec('map {builtin, opt_in}: a built-in schedule\'s station handler, instead of check and action (the Bundle\'s _schedules only)', false, object(runKeys))],
]);

/** One action, its values still templates. */
export type ScheduleAction =
  | { verb: 'file'; goal: string; content: string; bundle: string; ready: boolean; priority: string; labels: string[]; relations: { kind: string; from: string }[] }
  | { verb: 'submit'; wi: string }
  | { verb: 'comment'; wi: string; body: string }
  | { verb: 'msg'; to: string; body: string };

/** A schedule as its loader read it. */
export interface Schedule {
  dir: string;
  name: string;
  description: string;
  scope: string;
  /** exactly one of everyMs (> 0) and cron ('' = none) */
  everyMs: number;
  cron: string;
  lock: boolean;
  /** '' when the schedule runs a built-in handler */
  checkRun: string;
  checkTimeoutMs: number;
  builtin: string;
  /** a built-in schedule off on a host until switched on there */
  optIn: boolean;
  actions: ScheduleAction[];
  perRun: number;
  perDay: number;
  open: number;
  idempotencyKey: string;
  params: Record<string, string>;
}

export interface ScheduleLoadResult {
  schedule: Schedule | null;
  errors: ContractError[];
}

/** The roots a placeholder may start with; `filed` only after a file action. */
const PlaceholderRoots = new Set(['check', 'params', 'project', 'schedule', 'fire', 'filed']);

class SchedLoader {
  readonly errs: ContractError[] = [];
  readonly file: string;
  constructor(file: string) {
    this.file = file;
  }

  at(code: string, n: Node | null | undefined, path: string, msg: string): void {
    this.errs.push({ code, file: this.file, line: n && n.line > 0 ? n.line : 0, path, message: msg });
  }

  mapping(n: Node, path: string, known: ReadonlyMap<string, KeySpec>): Map<string, Node> {
    const out = new Map<string, Node>();
    if (n.kind !== MappingNode) {
      this.at(CodeSchedInvalidValue, n, path, 'want a mapping');
      return out;
    }
    for (let i = 0; i + 1 < n.content.length; i += 2) {
      const k = n.content[i]!;
      const p = path === '' ? k.value : `${path}.${k.value}`;
      if (out.has(k.value)) {
        this.at(CodeSchedFile, k, p, 'duplicate key');
        continue;
      }
      if (!known.has(k.value)) {
        this.at(CodeSchedUnknownKey, k, p, `unknown key ${JSON.stringify(k.value)} (the keys taken here: ${[...known.keys()].sort().join(', ')})`);
        continue;
      }
      out.set(k.value, n.content[i + 1]!);
    }
    for (const [k, s] of known) if (s.required && !out.has(k) && !(path === '' && k === 'contract')) this.at(CodeSchedMissingKey, n, path === '' ? k : `${path}.${k}`, `${k} is required`);
    return out;
  }

  str(n: Node | undefined, path: string): string | null {
    if (n === undefined) return null;
    if (n.kind !== ScalarNode || nodeShortTag(n) !== '!!str') {
      this.at(CodeSchedInvalidValue, n, path, 'want a string');
      return null;
    }
    return n.value;
  }

  int(n: Node | undefined, path: string, lo: number, hi: number, dflt: number): number {
    if (n === undefined) return dflt;
    const v = n.kind === ScalarNode && nodeShortTag(n) === '!!int' ? decodeInt(n) : null;
    if (v === null || Number(v) < lo || Number(v) > hi) {
      this.at(CodeSchedInvalidValue, n, path, `want an integer from ${lo} to ${hi}`);
      return dflt;
    }
    return Number(v);
  }

  bool(n: Node | undefined, path: string): boolean {
    if (n === undefined) return false;
    const v = n.kind === ScalarNode && nodeShortTag(n) === '!!bool' ? decodeBool(n) : null;
    if (v === null) {
      this.at(CodeSchedInvalidValue, n, path, 'want true or false');
      return false;
    }
    return v;
  }

  template(n: Node | undefined, path: string, params: ReadonlySet<string>, filed: boolean): string {
    const s = this.str(n, path);
    if (s === null) return '';
    if (strayBraces(s)) this.at(CodeSchedPlaceholder, n, path, 'a `{{` or `}}` that is no placeholder');
    for (const p of placeholders(s)) {
      const [root, second] = p.split('.') as [string, string | undefined];
      if (!PlaceholderRoots.has(root)) {
        this.at(CodeSchedPlaceholder, n, path, `{{${p}}} names nothing a run provides (check.<path>, params.<name>, project, schedule, fire, filed)`);
      } else if (root === 'params' && (second === undefined || !params.has(second))) {
        this.at(CodeSchedPlaceholder, n, path, `{{${p}}}: no such parameter in params`);
      } else if (root === 'filed' && !filed) {
        this.at(CodeSchedPlaceholder, n, path, '{{filed}} needs an earlier file action');
      } else if (root !== 'check' && root !== 'params' && second !== undefined) {
        this.at(CodeSchedPlaceholder, n, path, `{{${p}}}: ${root} has no fields`);
      }
    }
    return s;
  }
}

function parseRoot(l: SchedLoader, raw: Uint8Array): Node | null {
  const dec = new Decoder(raw);
  let doc: Node | null;
  let more: Node | null;
  try {
    doc = dec.decode();
    more = doc === null ? null : dec.decode();
  } catch (e) {
    if (!(e instanceof YAMLError)) throw e;
    l.at(CodeSchedFile, null, '', `${ScheduleFile} does not parse: ${e.message}`);
    return null;
  }
  if (doc === null || doc.content.length === 0) {
    l.at(CodeSchedFile, null, '', `${ScheduleFile} is empty`);
    return null;
  }
  if (more !== null) {
    l.at(CodeSchedFile, more, '', `${ScheduleFile} holds more than one YAML document`);
    return null;
  }
  const root = doc.content[0]!;
  if (root.kind !== MappingNode) {
    l.at(CodeSchedFile, root, '', `${ScheduleFile} is not a mapping of the schedule keys`);
    return null;
  }
  return root;
}

/**
 * loadSchedule judges the schedule directory dir. builtin: dir is a built-in schedule of the Bundle (it may declare
 * run and a sub-30 s interval). Every defect is collected; schedule is null when a defect was found.
 */
export function loadSchedule(dir: string, opts: { builtin?: boolean } = {}): ScheduleLoadResult {
  const file = join(dir, ScheduleFile);
  const l = new SchedLoader(file);
  let raw: Uint8Array;
  try {
    raw = readFileSync(file);
  } catch (e) {
    l.at(CodeSchedFile, null, '', `${ScheduleFile} unreadable: ${(e as Error).message}`);
    return { schedule: null, errors: l.errs };
  }
  const root = parseRoot(l, raw);
  if (root === null) return { schedule: null, errors: l.errs };
  const builtin = opts.builtin === true;
  const keys = l.mapping(root, '', scheduleKeys);
  const s: Schedule = {
    dir, name: '', description: '', scope: ScheduleScopeProject, everyMs: 0, cron: '', lock: false, checkRun: '',
    checkTimeoutMs: DefaultCheckTimeoutMs, builtin: '', optIn: false, actions: [], perRun: DefaultPerRun, perDay: DefaultPerDay,
    open: DefaultOpen, idempotencyKey: '', params: {},
  };

  const cn = keys.get('contract');
  if (cn === undefined) {
    l.at(CodeSchedContract, root, 'contract', `the schedule declares no contract version (add \`contract: ${ScheduleContract}\`)`);
  } else {
    const v = l.int(cn, 'contract', 0, Number.MAX_SAFE_INTEGER, 0);
    if (v !== ScheduleContract && l.errs.every((e) => e.path !== 'contract')) {
      l.at(CodeSchedContractVersion, cn, 'contract', `the schedule targets contract ${v}, this pf implements schedule contract ${ScheduleContract}`);
    }
  }
  const dirName = basename(dir);
  const name = l.str(keys.get('name'), 'name');
  if (name !== null) {
    s.name = name;
    if (!idPattern.test(name)) l.at(CodeSchedName, keys.get('name'), 'name', `${JSON.stringify(name)} is not a schedule name (^[a-z][a-z0-9-]{0,39}$)`);
    else if (name !== dirName) l.at(CodeSchedName, keys.get('name'), 'name', `${JSON.stringify(name)} is not the directory name ${JSON.stringify(dirName)}`);
  }
  const desc = l.str(keys.get('description'), 'description');
  if (desc !== null) {
    s.description = desc;
    if (desc.trim() === '') l.at(CodeSchedDescription, keys.get('description'), 'description', 'the description is empty');
  }
  const scope = l.str(keys.get('scope'), 'scope');
  if (scope !== null) {
    if (scope !== ScheduleScopeProject && scope !== ScheduleScopeGlobal) l.at(CodeSchedInvalidValue, keys.get('scope'), 'scope', 'want project or global');
    else if (scope === ScheduleScopeGlobal && !builtin) l.at(CodeSchedInvalidValue, keys.get('scope'), 'scope', 'global is a built-in schedule\'s scope: a schedule of yours runs per project (scope: project)');
    else s.scope = scope;
  }

  const tn = keys.get('trigger');
  if (tn !== undefined) {
    const t = l.mapping(tn, 'trigger', triggerKeys);
    const every = t.get('every');
    const cron = t.get('cron');
    if ((every === undefined) === (cron === undefined) && tn.kind === MappingNode) {
      l.at(CodeSchedTrigger, tn, 'trigger', 'declare exactly one of every and cron');
    } else if (every !== undefined) {
      const v = l.str(every, 'trigger.every');
      const ms = v === null ? null : parseDuration(v);
      const min = builtin ? MinBuiltinEveryMs : MinEveryMs;
      if (v !== null && (ms === null || ms < min || ms > MaxEveryMs)) {
        l.at(CodeSchedTrigger, every, 'trigger.every', `${JSON.stringify(v)}: want <n>s|m|h from ${min / 1000}s to 24h`);
      } else if (ms !== null) s.everyMs = ms;
    } else if (cron !== undefined) {
      const v = l.str(cron, 'trigger.cron');
      if (v !== null) {
        try {
          parseCron(v);
          s.cron = v.trim();
        } catch (e) {
          l.at(CodeSchedTrigger, cron, 'trigger.cron', `${JSON.stringify(v)}: ${(e as Error).message}`);
        }
      }
    }
  }
  s.lock = l.bool(keys.get('lock'), 'lock');

  const pn = keys.get('params');
  if (pn !== undefined) {
    if (pn.kind !== MappingNode) l.at(CodeSchedInvalidValue, pn, 'params', 'want a mapping of strings');
    else {
      for (let i = 0; i + 1 < pn.content.length; i += 2) {
        const k = pn.content[i]!;
        const p = `params.${k.value}`;
        if (!wrapAttrName.test(k.value)) l.at(CodeSchedInvalidValue, k, p, 'a parameter name is ^[a-z][a-z0-9_]{0,63}$');
        else if (Object.hasOwn(s.params, k.value)) l.at(CodeSchedFile, k, p, 'duplicate key');
        const v = l.str(pn.content[i + 1], p);
        if (v === null) continue;
        if (v.includes('\n') || Buffer.byteLength(v) > MaxParamBytes) l.at(CodeSchedInvalidValue, pn.content[i + 1], p, `want one line of at most ${MaxParamBytes} bytes`);
        s.params[k.value] = v;
      }
    }
  }
  const params = new Set(Object.keys(s.params));

  const rn = keys.get('run');
  const chk = keys.get('check');
  const act = keys.get('action');
  if (rn !== undefined) {
    if (!builtin) {
      l.at(CodeSchedCheck, rn, 'run', 'run names a built-in handler: only the Bundle\'s built-in schedules declare it — declare check and action');
    } else {
      const r = l.mapping(rn, 'run', runKeys);
      const h = l.str(r.get('builtin'), 'run.builtin');
      if (h !== null && !idPattern.test(h)) l.at(CodeSchedInvalidValue, r.get('builtin'), 'run.builtin', 'want a handler name (^[a-z][a-z0-9-]{0,39}$)');
      else if (h !== null) s.builtin = h;
      s.optIn = l.bool(r.get('opt_in'), 'run.opt_in');
    }
    for (const k of ['check', 'action', 'limits', 'idempotency_key'] as const) {
      if (keys.has(k)) l.at(CodeSchedCheck, keys.get(k), k, `a schedule that runs a built-in handler declares no ${k}`);
    }
  } else if (chk === undefined || act === undefined) {
    l.at(CodeSchedCheck, root, chk === undefined ? 'check' : 'action', 'declare check (the command that decides) and action (what a fire does)');
  }
  if (chk !== undefined && rn === undefined) {
    const c = l.mapping(chk, 'check', checkKeys);
    const run = l.str(c.get('run'), 'check.run');
    if (run !== null) {
      if (run.trim() === '' || run.includes('\n')) l.at(CodeSchedCheck, c.get('run'), 'check.run', 'want one non-empty line');
      else s.checkRun = run.trim();
    }
    const to = l.str(c.get('timeout'), 'check.timeout');
    if (to !== null) {
      const ms = parseDuration(to);
      if (ms === null || ms > MaxCheckTimeoutMs) l.at(CodeSchedCheck, c.get('timeout'), 'check.timeout', `${JSON.stringify(to)}: want <n>s|m|h of at most 10m`);
      else s.checkTimeoutMs = ms;
    }
  }
  let files = false;
  if (act !== undefined && rn === undefined) {
    if (act.kind !== SequenceNode || act.content.length === 0 || act.content.length > MaxActions) {
      l.at(CodeSchedAction, act, 'action', `want a list of 1 to ${MaxActions} actions`);
    } else {
      act.content.forEach((an, i) => {
        const p = `action[${i}]`;
        if (an.kind !== MappingNode || an.content.length !== 2) {
          l.at(CodeSchedAction, an, p, `want a mapping with exactly one of ${ActionVerbs.join(', ')}`);
          return;
        }
        const verb = an.content[0]!.value;
        const known = actionVerbKeys.get(verb);
        if (known === undefined) {
          l.at(CodeSchedAction, an.content[0], p, `${JSON.stringify(verb)} is not an action: an action uses the data plane's ${ActionVerbs.join(', ')} only`);
          return;
        }
        const vp = `${p}.${verb}`;
        const m = l.mapping(an.content[1]!, vp, known);
        const t = (k: string): string => l.template(m.get(k), `${vp}.${k}`, params, files);
        switch (verb) {
          case 'file': {
            const a: ScheduleAction = { verb, goal: t('goal'), content: t('content'), bundle: '', ready: l.bool(m.get('ready'), `${vp}.ready`), priority: 'normal', labels: [], relations: [] };
            const b = l.str(m.get('bundle'), `${vp}.bundle`);
            if (b !== null) {
              if (!idPattern.test(b)) l.at(CodeSchedInvalidValue, m.get('bundle'), `${vp}.bundle`, 'want a lane name');
              else a.bundle = b;
            }
            if (a.ready && b === null) l.at(CodeSchedAction, m.get('ready'), `${vp}.ready`, 'a work item filed ready binds its lane: declare bundle');
            const pr = l.str(m.get('priority'), `${vp}.priority`);
            if (pr !== null) {
              if (!Priorities.includes(pr)) l.at(CodeSchedInvalidValue, m.get('priority'), `${vp}.priority`, `want one of ${Priorities.join(', ')}`);
              else a.priority = pr;
            }
            const ln = m.get('labels');
            if (ln !== undefined) {
              if (ln.kind !== SequenceNode || ln.content.length > 20) l.at(CodeSchedInvalidValue, ln, `${vp}.labels`, 'want a list of at most 20 strings');
              else for (const [j, x] of ln.content.entries()) { const v = l.str(x, `${vp}.labels[${j}]`); if (v !== null) a.labels.push(v); }
            }
            const rl = m.get('relations');
            if (rl !== undefined) {
              if (rl.kind !== SequenceNode) l.at(CodeSchedInvalidValue, rl, `${vp}.relations`, 'want a list of {kind, from}');
              else rl.content.forEach((rx, j) => {
                const rp = `${vp}.relations[${j}]`;
                const rm = l.mapping(rx, rp, relationKeys);
                const kind = l.str(rm.get('kind'), `${rp}.kind`);
                if (kind !== null && !RelationKinds.includes(kind)) l.at(CodeSchedInvalidValue, rm.get('kind'), `${rp}.kind`, `want one of ${RelationKinds.join(', ')}`);
                const from = l.template(rm.get('from'), `${rp}.from`, params, files);
                if (kind !== null) a.relations.push({ kind, from });
              });
            }
            s.actions.push(a);
            files = true;
            break;
          }
          case 'submit':
            s.actions.push({ verb, wi: t('wi') });
            break;
          case 'comment':
            s.actions.push({ verb, wi: t('wi'), body: t('body') });
            break;
          case 'msg':
            s.actions.push({ verb, to: t('to'), body: t('body') });
            break;
        }
      });
    }
  }
  const ik = keys.get('idempotency_key');
  if (ik !== undefined && rn === undefined) {
    s.idempotencyKey = l.template(ik, 'idempotency_key', params, false);
    if (s.idempotencyKey.trim() === '' && l.errs.every((e) => e.path !== 'idempotency_key')) l.at(CodeSchedInvalidValue, ik, 'idempotency_key', 'the key is empty');
  } else if (files) {
    l.at(CodeSchedAction, root, 'idempotency_key', 'an action files a work item: declare idempotency_key, so two runs (two hosts, a retry) file it once');
  }
  const lm = keys.get('limits');
  if (lm !== undefined && rn === undefined) {
    const m = l.mapping(lm, 'limits', limitsKeys);
    s.perRun = l.int(m.get('per_run'), 'limits.per_run', 1, MaxPerRun, DefaultPerRun);
    s.perDay = l.int(m.get('per_day'), 'limits.per_day', 1, MaxPerDay, DefaultPerDay);
    s.open = l.int(m.get('open'), 'limits.open', 0, MaxOpen, DefaultOpen);
  }
  l.errs.sort((a, b) => a.line - b.line);
  return { schedule: l.errs.length === 0 ? s : null, errors: l.errs };
}

/** scheduleDirs: the schedule directories under root (each holding a schedule.yaml), sorted; [] when root is missing. */
export function scheduleDirs(root: string): string[] {
  let names: string[];
  try {
    names = readdirSync(root);
  } catch {
    return [];
  }
  return names.sort().filter((n) => {
    try {
      return statSync(join(root, n)).isDirectory() && statSync(join(root, n, ScheduleFile)).isFile();
    } catch {
      return false;
    }
  }).map((n) => join(root, n));
}

/** isScheduleDir: dir carries a schedule.yaml (and so is judged as a schedule, not a lane). */
export function isScheduleDir(dir: string): boolean {
  try {
    return statSync(join(dir, ScheduleFile)).isFile();
  } catch {
    return false;
  }
}

/**
 * scheduleFiles: the schedule directory's regular files, slash paths relative to dir in Go byte order (a symbolic
 * link or any other special file is left out: a registry archive cannot carry one).
 */
export function scheduleFiles(dir: string): string[] {
  const out: string[] = [];
  const walk = (rel: string): void => {
    for (const n of readdirSync(join(dir, rel)).sort(compareGo)) {
      const r = rel === '' ? n : `${rel}/${n}`;
      const st = lstatSync(join(dir, r));
      if (st.isDirectory()) walk(r);
      else if (st.isFile()) out.push(r);
    }
  };
  walk('');
  return out.sort(compareGo);
}

/** scheduleHash: the directory's content hash ("sha256:<hex>"), equal to its registry archive's. */
export function scheduleHash(dir: string): string {
  return contentHash(dir, scheduleFiles(dir));
}

/** The schema file name of the schedule contract, beside the lane schema in workflows/_schema/. */
export const ScheduleSchemaFile = `schedule-${ScheduleContract}.schema.json`;

/** scheduleSchema: the JSON Schema of a schedule.yaml, rendered from the key sets (an editor's aid; the loader judges). */
export function scheduleSchema(): string {
  const s = object(scheduleKeys);
  s['$schema'] = 'http://json-schema.org/draft-07/schema#';
  s['title'] = `schedule.yaml (schedule contract ${ScheduleContract})`;
  s['description'] = `A schedule's schedule.yaml under schedule contract ${ScheduleContract}, generated from the schedule key sets: each key's own value. The rules across keys (exactly one trigger, check with action or a built-in run, placeholders) are the schedule loader's (\`pf workflows validate\`); docs/reference/schedule-contract.md.`;
  return encodeLine(go.any, s, { escapeHTML: false, indent: '  ' });
}
