import type { cli } from '@polyforge/contract/host';

/**
 * One part of a row a reader may act on alone. subject: the repo and its workspace (absent = the row's own scope);
 * status: pass | fail | warn; hint: the fix.
 */
export interface DoctorCheckItem {
  subject?: string;
  name: string;
  status: string;
  detail?: string;
  hint?: string;
}

/** status: pass | fail | skip | warn; cell: the Cell a Cell-level row examined ("" or absent = a Host-level row). */
export interface DoctorCheck {
  name: string;
  status: string;
  detail: string;
  cell?: string;
  items?: DoctorCheckItem[];
}

/** An entry of the --json `cells` object. */
export interface DoctorCellHarnesses {
  harnesses?: Record<string, cli.HarnessStatus> | null;
  execution_disabled?: string;
  probe_error?: string;
}

/** The --json document. */
export interface DoctorReport {
  ok: boolean;
  checks: DoctorCheck[] | null;
  cells?: Record<string, DoctorCellHarnesses> | null;
}

/** One named Cell's block of the human output. */
export interface DoctorSection {
  profile: string;
  path: string;
  checks: DoctorCheck[];
}

export type Row = [status: string, detail: string, items?: DoctorCheckItem[]];

export const startStation = 'start the station (open the Polyforge app and connect to this host)';

export const docRowCap = 20;

/** Ends with "… N more" when cut. */
export function capRows(rows: readonly string[]): string[] {
  if (rows.length > docRowCap) return [...rows.slice(0, docRowCap), `… ${rows.length - docRowCap} more`];
  return [...rows];
}

/** In binary units ("512 B", "1.5 KiB"). */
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
  // one decimal of v/div, exact because div is a power of two, rounded half to even as Go does
  let tenths = (v * 10n) / div;
  const rem = (v * 10n) % div;
  if (rem * 2n > div || (rem * 2n === div && tenths % 2n === 1n)) tenths++;
  return `${tenths / 10n}.${tenths % 10n} ${'KMGTPE'[exp]}iB`;
}

export function passOrFail(ok: boolean): string {
  return ok ? 'pass' : 'fail';
}

export function row(c: DoctorCheck): Row {
  return c.items && c.items.length > 0 ? [c.status, c.detail, c.items] : [c.status, c.detail];
}
