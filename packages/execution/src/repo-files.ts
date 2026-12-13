// Git paths and repository names sort by UTF-8 bytes, not UTF-16 code units.
export const compareNames = (a: string, b: string) => Buffer.compare(Buffer.from(a), Buffer.from(b));
export const missing = (err: unknown) => (err as NodeJS.ErrnoException)?.code === 'ENOENT';

export function manifestTime(ns: bigint): string {
  const fraction = ((ns % 1_000_000_000n) + 1_000_000_000n) % 1_000_000_000n;
  const second = new Date(Number((ns - fraction) / 1_000_000n)).toISOString().slice(0, -5);
  const tail = String(fraction).padStart(9, '0').replace(/0+$/, '');
  return second + (tail ? `.${tail}` : '') + 'Z';
}
