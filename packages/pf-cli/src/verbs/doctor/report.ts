// report.ts — `pf doctor`'s report shape (polyforge#286 dev.29 C8; Go:
// internal/polyforge/cli/verbs_doctor.go doctorCheck/doctorReport/
// doctorSection, doctor_harnesses.go doctorCellHarnesses, the row-name
// constants of every doctor_*.go, doctor_workspace.go capRows and
// doctor_gitdirs.go fmtSize).
//
// --json emits {"ok", "checks": [{"name", "status", "detail", "cell"?, "items"?}],
// "cells"?: {<cell>: {"harnesses"?, "execution_disabled"?, "probe_error"?}}}
// — field order and omitempty exactly Go's json.Marshal of doctorReport
// (the descriptors below stand in for the Go struct tags; doctor has no
// schema of its own). `items` (rc.1) is a row's parts, one entry each, for
// a reader that acts on them one by one (a settings page); the human output
// and `detail` stay whole. The rows the dev.29 cut-list deletes (D7, Y1, Y3,
// plan-arch's bare-metal rows, the owner's 12-04 ruling on `harness
// claude`) have no name here.

import { cli, go, type GoType } from '../../../../contract/index.ts';

/**
 * One part of a row a reader may act on alone: a tool the row probed or resolved. subject names where it was judged
 * (a repo and its workspace; absent = the row's own scope), status is pass | fail | warn, detail the part's own
 * words (what it answered, or why not), hint the fix the row names for it.
 */
export interface DoctorCheckItem {
  subject?: string;
  name: string;
  status: string;
  detail?: string;
  hint?: string;
}
export const DoctorCheckItem: GoType<DoctorCheckItem> = go.struct('cli.doctorCheckItem', () => [
  go.field('subject', go.string, 'omitempty'),
  go.field('name', go.string),
  go.field('status', go.string),
  go.field('detail', go.string, 'omitempty'),
  go.field('hint', go.string, 'omitempty'),
]);

/** One check row: status is pass | fail | skip | warn; cell names the Cell a Cell-level row examined ("" / absent = a Host-level row); items its parts (absent = none). */
export interface DoctorCheck {
  name: string;
  status: string;
  detail: string;
  cell?: string;
  items?: DoctorCheckItem[];
}
export const DoctorCheck: GoType<DoctorCheck> = go.struct('cli.doctorCheck', () => [
  go.field('name', go.string),
  go.field('status', go.string),
  go.field('detail', go.string),
  go.field('cell', go.string, 'omitempty'),
  go.field('items', go.slice(DoctorCheckItem), 'omitempty'),
]);

/** One Cell's entry of the --json `cells` object (doctor_harnesses.go doctorCellHarnesses). */
export interface DoctorCellHarnesses {
  harnesses?: Record<string, cli.HarnessStatus> | null;
  execution_disabled?: string;
  probe_error?: string;
}
export const DoctorCellHarnesses: GoType<DoctorCellHarnesses> = go.struct('cli.doctorCellHarnesses', () => [
  go.field('harnesses', go.map(cli.HarnessStatus), 'omitempty'),
  go.field('execution_disabled', go.string, 'omitempty'),
  go.field('probe_error', go.string, 'omitempty'),
]);

/** The --json document (verbs_doctor.go doctorReport; its unexported sections never marshal). */
export interface DoctorReport {
  ok: boolean;
  checks: DoctorCheck[] | null;
  cells?: Record<string, DoctorCellHarnesses> | null;
}
export const DoctorReport: GoType<DoctorReport> = go.struct('cli.doctorReport', () => [
  go.field('ok', go.bool),
  go.field('checks', go.slice(DoctorCheck)),
  go.field('cells', go.map(DoctorCellHarnesses), 'omitempty'),
]);

/** One named Cell's block of the human output: its header facts and its Cell-level rows. */
export interface DoctorSection {
  profile: string;
  path: string;
  checks: DoctorCheck[];
}

/** A row's verdict: [status, detail], and its items when it has any. */
export type Row = [status: string, detail: string, items?: DoctorCheckItem[]];

// The check names (stable faces; the details carry the specifics).
export const docChConfig = 'config';
export const docChMapping = 'workspace mapping';
export const docChDirs = 'workspace dirs';
export const docChYaml = 'workspace yaml';
export const docChProjects = 'aihub projects';
export const docChServer = 'server reach';
export const docChSocket = 'daemon socket';
/** the warn-only cli.toml hot-reload row */
export const docChReload = 'config reload';
export const docChAuth = 'auth';
/** the workflow contract row (WFC-123) */
export const docChLanes = 'workflow lanes';
/** a mapped project with no lane to run work items on (no official lane installed yet) */
export const docChLanesAvailable = 'lanes available';
export const docChLayout = 'workspace layout';
export const docChScratch = 'workspace scratch';
export const docChMemPolicy = 'workspace memory policy';
export const docChCapsuleRetention = 'capsule retention';
export const docChRebuildables = 'rebuildable artifacts';
export const docChDisk = 'disk watermark';
export const docChRepoClones = 'workspace repo clones';
export const docChLightFallbacks = 'light verification fallbacks';
export const docChBuild = 'pf build';
export const docChPython = 'python3';
export const docChDevNull = 'null device';
export const docChAuditTools = 'audit tools';
export const docChHostRequires = 'host prerequisites';
export const docChEnvs = 'environment declarations';
export const docChCommandPath = 'daemon command path';
/** the station HOME's git identity row (dev.30 GITID) */
export const docChGitIdentity = 'git identity';

/** The station remedy every row that once named `pf daemon ensure` names instead (dev.29: the daemon verb is gone; C0's DAEMON-410 wording). */
export const startStation = 'start the station (the host\'s service manager runs it)';

/** docRowCap bounds the rows one check's detail lists. */
export const docRowCap = 20;

/** Go capRows: the first docRowCap rows, then "… N more". */
export function capRows(rows: readonly string[]): string[] {
  if (rows.length > docRowCap) return [...rows.slice(0, docRowCap), `… ${rows.length - docRowCap} more`];
  return [...rows];
}

/** Go fmtSize: a byte count in binary units ("512 B", "1.5 KiB"). */
export function fmtSize(n: number | bigint): string {
  const v = BigInt(n);
  const unit = 1024n;
  if (v < unit) return `${v} B`;
  let div = unit;
  let exp = 0;
  for (let m = v / unit; m >= unit; m /= unit) {
    div *= unit;
    exp++;
  }
  // %.1f of v/div: exact (div is a power of two), rounded half to even as Go's strconv does
  let tenths = (v * 10n) / div;
  const rem = (v * 10n) % div;
  if (rem * 2n > div || (rem * 2n === div && tenths % 2n === 1n)) tenths++;
  return `${tenths / 10n}.${tenths % 10n} ${'KMGTPE'[exp]}iB`;
}

/** Go passOrFail. */
export function passOrFail(ok: boolean): string {
  return ok ? 'pass' : 'fail';
}

/** A check value's row (Go doctorCheck.row), its items along. */
export function row(c: DoctorCheck): Row {
  return c.items && c.items.length > 0 ? [c.status, c.detail, c.items] : [c.status, c.detail];
}
