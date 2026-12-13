const units: Record<string, number> = {
  ns: 1, us: 1000, µs: 1000, μs: 1000, ms: 1e6, s: 1e9, m: 6e10, h: 36e11,
};
const limit = 1n << 63n;

export function durationNanos(input: string): bigint | null {
  const text = input.replace(/^[+-]/, '');
  if (text === '0') return 0n;
  if (!text) return null;
  const part = /(\d*)(?:\.(\d*))?(ns|[uµμm]s|s|m|h)/y;
  let total = 0n;
  while (part.lastIndex < text.length) {
    const m = part.exec(text);
    if (!m || (!m[1] && !m[2])) return null;
    const scale = units[m[3]!]!;
    total += BigInt(m[1]!) * BigInt(scale);
    // Fractions use the longest prefix fitting the signed magnitude, then truncate to ns.
    const digits = (m[2] ?? '').replace(/^0+/, '');
    let n = Math.min(digits.length, 19);
    if (BigInt(digits.slice(0, n)) > limit) n--;
    if (n) total += BigInt(Math.trunc(Number(digits.slice(0, n)) * (scale / 10 ** (m[2]!.length - digits.length + n))));
    if (total > limit) return null;
  }
  return input.startsWith('-') ? -total : total === limit ? null : total;
}

export function displayFloat(value: number): string {
  if (Object.is(value, -0)) return '-0';
  if (!Number.isFinite(value)) return Number.isNaN(value) ? 'NaN' : value < 0 ? '-Inf' : '+Inf';
  const magnitude = Math.abs(value);
  return magnitude === 0 || (magnitude >= 1e-4 && magnitude < 1e6) ? String(value)
    : value.toExponential().replace(/e([+-])(\d)$/, 'e$10$2');
}
