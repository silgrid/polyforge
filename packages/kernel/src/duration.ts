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

/** The text of a signed 64-bit nanosecond duration: h/m parts and the first unit that fits, its fraction trimmed. */
export function durationText(value: bigint): string {
  const ns = BigInt.asIntN(64, value);
  if (ns === 0n) return '0s';
  if (ns < 0n) return '-' + positiveDuration(-ns);
  return positiveDuration(ns);
}

const durationUnits: Record<string, bigint> = { ns: 1n, us: 1000n, 'µs': 1000n, ms: 1_000_000n, s: 1_000_000_000n };
const hour = 3_600_000_000_000n, minute = 60_000_000_000n;

function positiveDuration(ns: bigint): string {
  const suffix = ns < 1000n ? 'ns' : ns < 1_000_000n ? 'µs' : ns < 1_000_000_000n ? 'ms' : 's';
  const unit = durationUnits[suffix]!;
  const hours = ns / hour;
  const minutes = ns / minute % 60n;
  const whole = ns % minute / unit;
  const fraction = (unit + ns % unit).toString().slice(1).replace(/0+$/, '');
  return `${hours ? `${hours}h` : ''}${hours || minutes ? `${minutes}m` : ''}${whole}${fraction ? '.' + fraction : ''}${suffix}`;
}
