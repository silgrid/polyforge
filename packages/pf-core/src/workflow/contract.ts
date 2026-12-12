// contract.ts — the workflow contract's version and its typed load errors
// (port of internal/common/workflow/contract.go, polyforge#286 dev.29 B1;
// docs/reference/workflow-contract.md). A lane is read by exactly one
// loader (load.ts); every defect it finds is one ContractError carrying a
// WFC-* code, the file and line it sits at and the YAML path of the key,
// and the loader collects every defect before it answers. Frozen at
// dev.28: the codes, their meanings and every message are the Go pf's.

import { go, type GoType } from '../../../contract/index.ts';
import { base } from '../gostd/filepath.ts';
import { compareGo } from '../gostd/text.ts';

/** ContractVersion: the workflow contract version this build implements; the executor knows this model alone. */
export const ContractVersion = 2;

/**
 * MinContractVersion: the oldest contract a lane may declare. A lane of [MinContractVersion, ContractVersion) loads
 * through the adapters of contract-adapt.ts; an older one is retired (WFC-102). The window keeps the current version
 * and the one before it, so each adapter lives for one release after its bump.
 */
export const MinContractVersion = ContractVersion - 1;

/** UpgradeSection: the docs/upgrade.md section the WFC-101/WFC-102 refusals name. */
export const UpgradeSection = 'v0.3.0, workflow contract 2: a contract 1 lane runs through an adapter (polyforge#437, rc.3)';

export const CodeContractMissing = 'WFC-100';
export const CodeContractVersion = 'WFC-101';
export const CodeContractRetired = 'WFC-102';
export const CodeLaneFile = 'WFC-110';
export const CodeUnknownKey = 'WFC-111';
export const CodeInvalidValue = 'WFC-112';
export const CodeMissingKey = 'WFC-113';
export const CodeName = 'WFC-120';
export const CodeDescription = 'WFC-121';
export const CodeShadowsBuiltin = 'WFC-122';
export const CodeLaneMissing = 'WFC-123';
export const CodeStepID = 'WFC-130';
export const CodeOnFail = 'WFC-140';
export const CodeDefinitionMissing = 'WFC-190';
export const CodeDefinitionFront = 'WFC-191';
export const CodePlaceholder = 'WFC-195';
export const CodeModelCandidate = 'WFC-198';
export const CodeSkill = 'WFC-200';

/** SessionStepID: the current step a work item shows while a session holds it by hand; no lane step may take it. */
export const SessionStepID = 'session';

/** Codes: the meaning of every code in force (the registry's error-code table). */
export const Codes: ReadonlyMap<string, string> = new Map([
  [CodeContractMissing, '`contract` missing'],
  [CodeContractVersion, '`contract` is newer than the version this daemon implements, or the lane is a workflow.md (the lane file of the earlier releases)'],
  [CodeContractRetired, '`contract` is older than the oldest version this daemon still reads through an adapter (MinContractVersion)'],
  [CodeLaneFile, 'workflow.yaml missing, unparsable or not one mapping, a duplicate key, or a workflow.md beside it'],
  [CodeUnknownKey, 'unknown or removed key (at any level)'],
  [CodeInvalidValue, 'a value of the wrong type or outside its range'],
  [CodeMissingKey, 'a required key is missing'],
  [CodeName, '`name` malformed or not the lane\'s directory name'],
  [CodeDescription, '`description` missing or empty'],
  [CodeShadowsBuiltin, 'a user lane named like a built-in lane of its lane set (it never shadows the built-in lane)'],
  [CodeLaneMissing, '(claim) the work item\'s lane is not in its workspace\'s lane set (the built-in lanes and that workspace\'s user lanes); the work item stays `ready`'],
  [CodeStepID, 'step id malformed or duplicated'],
  [CodeOnFail, '`on_fail` on a non-gate step, or a target that is not an earlier step'],
  [CodeDefinitionMissing, 'a step\'s definition file is missing'],
  [CodeDefinitionFront, 'a definition file\'s frontmatter is missing, unparsable, carries an unknown key, or its `name`/`description` is wrong'],
  [CodePlaceholder, 'a placeholder no var, param or fragment resolves; a var nothing uses; a name held by both a var and a param, or a var or param shadowing a fragment'],
  [CodeModelCandidate, 'a model candidate is not `<harness>:<model>[:<effort>]`'],
  [CodeSkill, '`skill` resolves to no file (<lane>/skills/<name>.md, else _shared/skills/<name>.md), or its frontmatter is not {name == the file name, description, commands: []string} over a non-empty body'],
]);

/**
 * One contract defect of a lane: its WFC-* code, the file and 1-based line
 * (0 when the defect has no line) and the YAML path of the key ("" for the
 * file itself).
 */
export interface ContractError {
  code: string;
  file: string;
  line: number;
  path: string;
  message: string;
}

/** ContractError's Go type, as encoding/json writes it. */
export const ContractErrorType: GoType<ContractError> = go.struct<ContractError>('workflow.ContractError', () => [
  go.field('code', go.string),
  go.field('file', go.string),
  go.field('line', go.int, 'omitempty'),
  go.field('path', go.string, 'omitempty'),
  go.field('message', go.string),
]);

/** ContractError.Error(): `<code> <file>[:<line>] [<path>: ]<message>`. */
export function contractErrorText(e: ContractError): string {
  let s = e.code + ' ' + e.file;
  if (e.line > 0) s += ':' + e.line;
  s += ' ';
  if (e.path !== '') s += e.path + ': ';
  return s + e.message;
}

/** LoadError: a lane the loader refused, every defect in file and line order. */
export class LoadError extends Error {
  readonly dir: string;
  readonly errors: ContractError[];
  constructor(dir: string, errors: ContractError[]) {
    let s = `workflow lane ${dir} refused (${errors.length} contract error`;
    if (errors.length !== 1) s += 's';
    s += '):';
    for (const c of errors) s += '\n  ' + contractErrorText(c);
    super(s);
    this.name = 'LoadError';
    this.dir = dir;
    this.errors = errors;
  }
}

/** AsLoadError: errs as a LoadError for dir (null when there are none). */
export function asLoadError(dir: string, errs: ContractError[]): LoadError | null {
  return errs.length === 0 ? null : new LoadError(dir, errs);
}

/**
 * sortErrors orders defects in place: each lane's lane file first, then the
 * other files by path, each by line, then code (a stable sort).
 */
export function sortErrors(errs: ContractError[]): void {
  const rank = (e: ContractError) => {
    const b = base(e.file);
    return b === 'workflow.yaml' || b === 'workflow.md' ? 0 : 1;
  };
  errs.sort((a, b) => {
    const ra = rank(a);
    const rb = rank(b);
    if (ra !== rb) return ra - rb;
    if (a.file !== b.file) return compareGo(a.file, b.file);
    if (a.line !== b.line) return a.line < b.line ? -1 : 1;
    return compareGo(a.code, b.code);
  });
}
