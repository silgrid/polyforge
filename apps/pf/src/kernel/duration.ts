const units = new Map([
  ['h', 3_600_000_000_000n], ['m', 60_000_000_000n], ['s', 1_000_000_000n],
  ['ms', 1_000_000n], ['us', 1000n], ['µs', 1000n], ['μs', 1000n], ['ns', 1n],
]);

/** Flags and task wall times are signed 64-bit nanoseconds, not Date milliseconds. */
export function durationNs(input: string): bigint | null {
  const text = input.replace(/^[+-]/, '');
  if (text === '0') return 0n;
  if (!text) return null;
  const term = /(\d+\.?\d*|\.\d+)([uµμmn]s|[hms])/y;
  let total = 0n;
  while (term.lastIndex < text.length) {
    const match = term.exec(text);
    if (!match) return null;
    const unit = units.get(match[2]!)!;
    const [whole, fraction = ''] = match[1]!.split('.');
    total += BigInt(whole || '0') * unit;
    // Fractional units truncate independently, before summing the parts.
    if (fraction) {
      let digits = 0n, scale = 1;
      for (const digit of fraction) {
        const next = digits * 10n + BigInt(digit);
        if (next > 1n << 63n) break;
        digits = next;
        scale *= 10;
      }
      total += BigInt(Math.trunc(Number(digits) * (Number(unit) / scale)));
    }
    if (total > 1n << 63n) return null;
  }
  if (input.startsWith('-')) return -total;
  return total < 1n << 63n ? total : null;
}

export { durationText } from '@polyforge/kernel';
