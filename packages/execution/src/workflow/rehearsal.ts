// rehearsal.ts — the release rehearsal contract: a repository declares, in `.polyforge/rehearsal.json` on its default
// branch, the procedure that rehearses its release (stopping before anything is published). The rehearse lane runs it
// (it reads run and rerun, the same rules). One loader judges a declaration and collects every defect, each with an
// RHS-* code and its JSON path.

const idPatternSrc = '^[a-z][a-z0-9-]{0,39}$';
type JSONSchema = Record<string, unknown>;
type KeySpec = {type: string; required: boolean; schema: JSONSchema | null};
const pattern = (pattern: string) => ({type: 'string', pattern});
function object(keys: ReadonlyMap<string, KeySpec>) {
  const properties: JSONSchema = {};
  const required: string[] = [];
  for (const key of [...keys.keys()].sort()) {
    const entry = keys.get(key)!;
    properties[key] = { description: entry.type, ...entry.schema };
    if (entry.required) required.push(key);
  }
  return { type: 'object', properties, additionalProperties: false, ...(required.length && { required }) } as JSONSchema;
}

/** The one rehearsal contract version this build implements. */
export const RehearsalContract = 1;
/** Where a repository declares its rehearsal, from the repository's root. */
export const RehearsalRel = '.polyforge/rehearsal.json';

export const CodeRehContract = 'RHS-100';
export const CodeRehContractVersion = 'RHS-101';
export const CodeRehFile = 'RHS-110';
export const CodeRehUnknownKey = 'RHS-111';
export const CodeRehInvalidValue = 'RHS-112';
export const CodeRehMissingKey = 'RHS-113';

/** The tool window a step allows one command (the workflow contract's tool_minutes bound): a run must fit in it. */
export const MaxRehearsalMinutes = 180;
export const DefaultRehearsalMinutes = 170;
export const MaxReleasePaths = 200;
export const MaxRequires = 16;
export const DefaultDailyAfter = '00:00';

const hhmmSrc = '^([01][0-9]|2[0-3]):[0-5][0-9]$';
const argv: JSONSchema = { type: 'array', minItems: 1, items: pattern('\\S') };
function spec(type: string, required: boolean, schema: JSONSchema | null): KeySpec {
  return { type, required, schema };
}

export const rehearsalRunKeys = new Map<string, KeySpec>([
  ['command', spec('[]string, required, non-empty: argv run from the repository\'s clone with PF_REHEARSAL_COMMIT and PF_REHEARSAL_OUT; exit 0 green, 1 red, any other an error; it writes a pf-rehearsal-result/1 file', true, argv)],
  ['timeout_minutes', spec(`int 1-${MaxRehearsalMinutes} (default ${DefaultRehearsalMinutes}): the run is killed past it (an error)`, false, { type: 'integer', minimum: 1, maximum: MaxRehearsalMinutes })],
]);
export const rehearsalRerunKeys = new Map<string, KeySpec>([
  ['command', spec('[]string, required, non-empty: the same procedure for named checks only; the comma-joined names are its last argument', true, argv)],
]);
export const rehearsalEnvironmentKeys = new Map<string, KeySpec>([
  ['probe', spec('[]string: argv whose output enters the host\'s environment fingerprint beside the generic lines (a changed fingerprint forces a rehearsal)', false, argv)],
]);

/** rehearsalKeys: the closed key set of a rehearsal.json. */
export const rehearsalKeys = new Map<string, KeySpec>([
  ['contract', spec('int, required, == 1', true, { const: RehearsalContract })],
  ['run', spec('map {command, timeout_minutes}, required', true, object(rehearsalRunKeys))],
  ['rerun', spec('map {command}, required', true, object(rehearsalRerunKeys))],
  ['release_paths', spec(`[]glob (path.matchesGlob, from the repository root; at most ${MaxReleasePaths}): a landing touching one fires a rehearsal at once`, false, { type: 'array', maxItems: MaxReleasePaths, items: pattern('^[^/\\s][^\\s]*$') })],
  ['requires', spec(`[]capability id (at most ${MaxRequires}): only a host declaring every one rehearses (the one holding the release environment)`, false, { type: 'array', maxItems: MaxRequires, uniqueItems: true, items: pattern(idPatternSrc) })],
  ['environment', spec('map {probe}', false, object(rehearsalEnvironmentKeys))],
  ['daily_after', spec(`HH:MM in UTC (default ${DefaultDailyAfter}): a day's rehearsal fires from then on`, false, pattern(hhmmSrc))],
]);

/** A loaded declaration. */
export interface Rehearsal {
  run: string[];
  timeoutMinutes: number;
  rerun: string[];
  releasePaths: string[];
  requires: string[];
  probe: string[];
  dailyAfter: string;
}

export interface RehearsalError {
  code: string;
  path: string;
  message: string;
}

export interface RehearsalLoad {
  rehearsal: Rehearsal | null;
  errors: RehearsalError[];
}

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** loadRehearsal: a rehearsal.json's text judged; every defect at once, the declaration only when there is none. */
export function loadRehearsal(text: string): RehearsalLoad {
  const errors: RehearsalError[] = [];
  const bad = (code: string, path: string, message: string): void => {
    errors.push({ code, path, message });
  };
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch (err) {
    bad(CodeRehFile, '', `${RehearsalRel} is not JSON: ${(err as Error).message}`);
    return { rehearsal: null, errors };
  }
  if (!isObj(doc)) {
    bad(CodeRehFile, '', `${RehearsalRel} is not one JSON object`);
    return { rehearsal: null, errors };
  }
  const closed = (o: Record<string, unknown>, path: string, keys: ReadonlyMap<string, KeySpec>): void => {
    for (const k of Object.keys(o)) if (!keys.has(k)) bad(CodeRehUnknownKey, path + k, `unknown key ${k}`);
    for (const [k, s] of keys) if (s.required && !(k in o)) bad(k === 'contract' && path === '' ? CodeRehContract : CodeRehMissingKey, path + k, `${k} is required`);
  };
  const argvAt = (v: unknown, path: string): string[] => {
    if (!Array.isArray(v) || v.length === 0 || !v.every((a) => typeof a === 'string' && /\S/.test(a))) {
      bad(CodeRehInvalidValue, path, 'not a non-empty list of non-empty strings');
      return [];
    }
    return v as string[];
  };
  closed(doc, '', rehearsalKeys);
  if ('contract' in doc && doc['contract'] !== RehearsalContract) bad(CodeRehContractVersion, 'contract', `contract ${JSON.stringify(doc['contract'])} is not ${RehearsalContract}`);
  const out: Rehearsal = { run: [], timeoutMinutes: DefaultRehearsalMinutes, rerun: [], releasePaths: [], requires: [], probe: [], dailyAfter: DefaultDailyAfter };
  const run = doc['run'];
  if (run !== undefined) {
    if (!isObj(run)) bad(CodeRehInvalidValue, 'run', 'not a map');
    else {
      closed(run, 'run.', rehearsalRunKeys);
      if ('command' in run) out.run = argvAt(run['command'], 'run.command');
      const t = run['timeout_minutes'];
      if (t !== undefined) {
        if (typeof t !== 'number' || !Number.isInteger(t) || t < 1 || t > MaxRehearsalMinutes) bad(CodeRehInvalidValue, 'run.timeout_minutes', `not an int 1-${MaxRehearsalMinutes}`);
        else out.timeoutMinutes = t;
      }
    }
  }
  const rerun = doc['rerun'];
  if (rerun !== undefined) {
    if (!isObj(rerun)) bad(CodeRehInvalidValue, 'rerun', 'not a map');
    else {
      closed(rerun, 'rerun.', rehearsalRerunKeys);
      if ('command' in rerun) out.rerun = argvAt(rerun['command'], 'rerun.command');
    }
  }
  const paths = doc['release_paths'];
  if (paths !== undefined) {
    if (!Array.isArray(paths) || paths.length > MaxReleasePaths || !paths.every((p) => typeof p === 'string' && /^[^/\s]\S*$/.test(p))) {
      bad(CodeRehInvalidValue, 'release_paths', `not a list of at most ${MaxReleasePaths} relative globs`);
    } else out.releasePaths = paths as string[];
  }
  const req = doc['requires'];
  if (req !== undefined) {
    const id = new RegExp(idPatternSrc);
    if (!Array.isArray(req) || req.length > MaxRequires || !req.every((r) => typeof r === 'string' && id.test(r)) || new Set(req).size !== req.length) {
      bad(CodeRehInvalidValue, 'requires', `not a list of at most ${MaxRequires} distinct capability ids`);
    } else out.requires = req as string[];
  }
  const env = doc['environment'];
  if (env !== undefined) {
    if (!isObj(env)) bad(CodeRehInvalidValue, 'environment', 'not a map');
    else {
      closed(env, 'environment.', rehearsalEnvironmentKeys);
      if ('probe' in env) out.probe = argvAt(env['probe'], 'environment.probe');
    }
  }
  const daily = doc['daily_after'];
  if (daily !== undefined) {
    if (typeof daily !== 'string' || !new RegExp(hhmmSrc).test(daily)) bad(CodeRehInvalidValue, 'daily_after', 'not HH:MM (UTC)');
    else out.dailyAfter = daily;
  }
  return { rehearsal: errors.length === 0 ? out : null, errors };
}
