// validate.ts — `pf [--json] workflows validate [--workspace <dir>]
// [<lane-dir>…]` (polyforge#286 dev.29 C7; Go:
// internal/polyforge/cli/verbs_workflow.go runWorkflowsValidate): the
// workflow contract's validator. Every lane is read through the one lane
// loader the station runs (load, and loadUser for a workspace's user
// lane): the same keys, the same WFC-* codes, file:line and YAML path,
// every defect at once. With no lane directory it judges the lane set of
// the workspace (--workspace, else the mapped workspace holding the
// working directory): the station's built-in lanes and that workspace's
// user lanes. A named path ending in rehearsal.json is judged as a
// repository's release rehearsal declaration (the rehearsal contract). Any
// defect exits 1.

import { go, type GoType } from '@polyforge/pf-core/contract';
import {
  BuiltinSchedulesDir, ContractErrorType, contractErrorText, ContractVersion, isScheduleDir, LaneSet, loadRehearsal, scheduleDirs, SourceBuiltin,
  SourceWorkspace, WorkspaceSchedulesDir, type ContractError, type SetLane,
} from '@polyforge/pf-core/workflow';
import { readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { scheduleReport, type ScheduleReport } from './schedules.ts';
import { parseCommandArgs, type CliContext, type FlagSet } from '../../kernel/index.ts';
import { emitJSON, goAbs, isDir, laneSetRoot, loadLaneDir, onlyFlags, S, stringFlag, strs, Wrapped, type JudgedLane } from './common.ts';
import { errorText } from '@polyforge/pf-core/errors';

/** laneReport: one lane's verdict. */
export interface LaneReport {
  name: string;
  dir: string;
  /** builtin or workspace; "" for a lane directory outside any user lane root */
  source: string;
  ok: boolean;
  errors: ContractError[];
}

/** validateReport: `pf --json workflows validate`'s document. */
export interface ValidateReport {
  ok: boolean;
  contract: number;
  workspace: string;
  lane_set: string;
  /** the judged workspace's user lane root */
  user_lanes: string;
  /** every Cell mapping the judged directory when several do (null otherwise) */
  cells: string[] | null;
  lanes: LaneReport[];
  /** the schedules judged: the named schedule directories, or the built-in and the workspace's own */
  schedules: ScheduleReport[];
  /** the rehearsal declarations judged: the named rehearsal.json files */
  rehearsals: LaneReport[];
}

const LaneReportT = go.struct<LaneReport>('cli.laneReport', () => [
  go.field('name', S), go.field('dir', S), go.field('source', S, 'omitempty'), go.field('ok', go.bool),
  go.field('errors', go.slice(ContractErrorType)),
]);

export const ValidateReportT: GoType<ValidateReport> = go.struct<ValidateReport>('cli.validateReport', () => [
  go.field('ok', go.bool), go.field('contract', go.int), go.field('workspace', S, 'omitempty'),
  go.field('lane_set', S, 'omitempty'), go.field('user_lanes', S, 'omitempty'), go.field('cells', strs, 'omitempty'),
  go.field('lanes', go.slice(LaneReportT)),
  go.field('schedules', go.slice(LaneReportT), 'omitempty'),
  go.field('rehearsals', go.slice(LaneReportT), 'omitempty'),
]);

/** rehearsalReport: the rehearsal loader's verdict on one rehearsal.json (an unreadable file is RHS-110). */
export function rehearsalReport(file: string): LaneReport {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (e) {
    return { name: 'rehearsal', dir: file, source: '', ok: false, errors: [{ code: 'RHS-110', file, line: 0, path: '', message: errorText(e) }] };
  }
  const errors = loadRehearsal(text).errors.map((e) => ({ code: e.code, file, line: 0, path: e.path, message: e.message }));
  return { name: 'rehearsal', dir: file, source: '', ok: errors.length === 0, errors };
}

/** reportLane: the loader's verdict on one lane. */
export function reportLane(sl: JudgedLane | SetLane): LaneReport {
  return { name: sl.name, dir: sl.dir, source: sl.source, ok: sl.errors.length === 0, errors: sl.errors };
}

/** WorkflowsValidateInput: lane directories (judged one by one), or a lane set (root + workspace). */
export type WorkflowsValidateInput =
  | { dirs: string[]; loadLaneDir(d: string): Promise<JudgedLane>; cwd?: string }
  | { set: { root: string; workspace: string; cells: string[] | null } };

/**
 * workflowsValidate: the validate report (an op: F1 calls it directly).
 * Throws the refusal (an unreadable or empty lane set, a directory that
 * cannot be judged); a report with ok false is the defects' answer.
 */
export async function workflowsValidate(input: WorkflowsValidateInput): Promise<ValidateReport> {
  const rep: ValidateReport = {
    ok: false, contract: ContractVersion, workspace: '', lane_set: '', user_lanes: '', cells: null, lanes: [], schedules: [], rehearsals: [],
  };
  if ('dirs' in input) {
    for (const d of input.dirs) {
      const abs = input.cwd === undefined ? d : goAbs(input.cwd, d);
      if (basename(abs) === 'rehearsal.json') rep.rehearsals.push(rehearsalReport(abs));
      else if (isScheduleDir(abs)) rep.schedules.push(scheduleReport(abs, '', false));
      else rep.lanes.push(reportLane(await input.loadLaneDir(d)));
    }
  } else {
    const { root, workspace, cells } = input.set;
    const set = LaneSet.forWorkspace(root, workspace);
    rep.workspace = workspace;
    rep.lane_set = root;
    rep.user_lanes = set.user;
    rep.cells = cells;
    let lanes: SetLane[];
    try {
      lanes = set.lanes();
    } catch (e) {
      throw new Wrapped(`the lane set ${root} is unreadable: ${errorText(e)}`, e);
    }
    if (lanes.length === 0) throw new Error(`the lane set ${root} holds no lane`);
    rep.lanes = lanes.map(reportLane);
    for (const d of scheduleDirs(join(root, BuiltinSchedulesDir))) rep.schedules.push(scheduleReport(d, SourceBuiltin, true));
    if (workspace !== '') for (const d of scheduleDirs(join(workspace, '.polyforge', WorkspaceSchedulesDir))) rep.schedules.push(scheduleReport(d, SourceWorkspace, false));
  }
  rep.ok = rep.lanes.every((l) => l.ok) && rep.schedules.every((s) => s.ok) && rep.rehearsals.every((r) => r.ok);
  return rep;
}

/** printValidate: the report as text. */
function printValidate(cli: CliContext, rep: ValidateReport): void {
  let b = '';
  if (rep.lane_set !== '') b += `lane set ${rep.lane_set} (workflow contract ${rep.contract})\n`;
  if (rep.user_lanes !== '') b += `user lanes ${rep.user_lanes} (workspace ${rep.workspace})\n`;
  for (const l of rep.lanes) {
    let where = l.dir;
    if (l.source === SourceWorkspace) where += ' (user lane)';
    if (l.ok) {
      b += `ok    ${l.name}  ${where}\n`;
      continue;
    }
    b += `fail  ${l.name}  ${where} (${l.errors.length} contract error(s))\n`;
    for (const e of l.errors) b += `      ${contractErrorText(e)}\n`;
  }
  for (const s of rep.schedules) {
    const where = s.dir + (s.source === SourceWorkspace ? ' (workspace schedule)' : s.source === SourceBuiltin ? ' (built-in schedule)' : ' (schedule)');
    if (s.ok) {
      b += `ok    ${s.name}  ${where}\n`;
      continue;
    }
    b += `fail  ${s.name}  ${where} (${s.errors.length} contract error(s))\n`;
    for (const e of s.errors) b += `      ${contractErrorText(e)}\n`;
  }
  for (const r of rep.rehearsals) {
    if (r.ok) {
      b += `ok    rehearsal  ${r.dir}\n`;
      continue;
    }
    b += `fail  rehearsal  ${r.dir} (${r.errors.length} contract error(s))\n`;
    for (const e of r.errors) b += `      ${contractErrorText(e)}\n`;
  }
  cli.stdout.write(b);
}

/** runWorkflowsValidate: `pf workflows validate` (pos: what follows `validate`). */
export async function runWorkflowsValidate(cli: CliContext, fs: FlagSet, args: string[]): Promise<void> {
  const pos = parseCommandArgs(fs, args);
  if (stringFlag(fs, 'cwd') !== '') throw new Error('workflows validate: --cwd belongs to the listing; name the workspace with --workspace');
  onlyFlags(fs, 'workflows validate', 'workspace');
  const rep = await workflowsValidateFor(cli, pos.length > 0 ? { lanes: pos } : { workspace: stringFlag(fs, 'workspace') });
  if (cli.json) emitJSON(cli, ValidateReportT, rep);
  else printValidate(cli, rep);
  if (!rep.lanes.every((l) => l.ok)) throw new Error('workflows validate: lanes with contract errors — see the report above');
  if (!rep.schedules.every((s) => s.ok)) throw new Error('workflows validate: schedules with contract errors — see the report above');
  if (!rep.ok) throw new Error('workflows validate: rehearsal declarations with contract errors — see the report above');
}

/**
 * `pf workflows validate` without argv (the station's, F1): the named lane directories, or the lane set of a workspace
 * ("" = the mapped workspace holding the working directory). A report with ok false is the defects' answer.
 */
export async function workflowsValidateFor(cli: CliContext, input: { lanes: string[] } | { workspace: string }): Promise<ValidateReport> {
  const pos = 'lanes' in input ? input.lanes : [];
  let ws = 'workspace' in input ? input.workspace : '';
  if (ws !== '') {
    if (!isDir(goAbs(cli.cwd, ws))) throw new Error(`workflows validate: --workspace ${ws} is not a directory`);
    ws = goAbs(cli.cwd, ws);
  }
  let rep: ValidateReport;
  if (pos.length > 0) {
    try {
      rep = await workflowsValidate({ dirs: pos, loadLaneDir: (d) => loadLaneDir(cli, d), cwd: cli.cwd });
    } catch (e) {
      throw new Wrapped(`workflows validate: ${errorText(e)}`, e);
    }
  } else {
    let r;
    try {
      r = await laneSetRoot(cli);
    } catch (e) {
      throw new Wrapped(`workflows validate: ${errorText(e)}; pass lane directories`, e);
    }
    if (ws === '') ws = r.mapping.matchWorkspace(cli.cwd);
    try {
      rep = await workflowsValidate({ set: { root: r.root, workspace: ws, cells: r.cells } });
    } catch (e) {
      throw new Wrapped(`workflows validate: ${errorText(e)}`, e);
    }
  }
  return rep;
}
