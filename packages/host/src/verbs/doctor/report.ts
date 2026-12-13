import type { cli } from '@polyforge/contract/host';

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

/** One check row: status is pass | fail | skip | warn; cell names the Cell a Cell-level row examined ("" / absent = a Host-level row); items its parts (absent = none). */
export interface DoctorCheck {
  name: string;
  status: string;
  detail: string;
  cell?: string;
  items?: DoctorCheckItem[];
}

/** One Cell's entry of the --json `cells` object (doctor_harnesses.go doctorCellHarnesses). */
export interface DoctorCellHarnesses {
  harnesses?: Record<string, cli.HarnessStatus> | null;
  execution_disabled?: string;
  probe_error?: string;
}

/** The --json document (verbs_doctor.go doctorReport; its unexported sections never marshal). */
export interface DoctorReport {
  ok: boolean;
  checks: DoctorCheck[] | null;
  cells?: Record<string, DoctorCellHarnesses> | null;
}

/** One named Cell's block of the human output: its header facts and its Cell-level rows. */
export interface DoctorSection {
  profile: string;
  path: string;
  checks: DoctorCheck[];
}

/** A row's verdict: [status, detail], and its items when it has any. */
export type Row = [status: string, detail: string, items?: DoctorCheckItem[]];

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
