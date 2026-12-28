import type { cli } from '@polyforge/contract/host';

export interface DoctorCheckItem {
  subject?: string;
  name: string;
  status: string;
  detail?: string;
  hint?: string;
}

export interface DoctorCheck {
  name: string;
  status: string;
  detail: string;
  cell?: string;
  items?: DoctorCheckItem[];
}

export interface DoctorCellHarnesses {
  harnesses?: Record<string, cli.HarnessStatus> | null;
  execution_disabled?: string;
  probe_error?: string;
}

export interface DoctorReport {
  ok: boolean;
  checks: DoctorCheck[] | null;
  cells?: Record<string, DoctorCellHarnesses> | null;
}

export interface DoctorSection {
  profile: string;
  path: string;
  checks: DoctorCheck[];
}

export type Row = [status: string, detail: string, items?: DoctorCheckItem[]];

export const startStation = 'start the station (open the Polyforge app and connect to this host)';

export const docRowCap = 20;

export function capRows(rows: readonly string[]): string[] {
  if (rows.length > docRowCap) return [...rows.slice(0, docRowCap), `… ${rows.length - docRowCap} more`];
  return [...rows];
}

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
  // Exact, because div is a power of two; rounded half to even as Go does.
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
