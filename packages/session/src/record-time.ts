// Timeline ordering and process birth checks must not round fractions to milliseconds.
export function instantNanos(text: string): bigint | null {
  const m = /^(\d{4}-\d\d-\d\d)T(\d\d?):(\d\d):(\d\d)(?:[.,](\d+))?(Z|[+-]\d\d:\d\d)$/.exec(text);
  if (!m) return null;
  const [, date, hour, minute, second, fraction = '', zone] = m;
  const ms = Date.parse(`${date}T${hour!.padStart(2, '0')}:${minute}:${second}Z`);
  if (!Number.isFinite(ms) || new Date(ms).toISOString().slice(0, 10) !== date) return null;
  const h = Number(zone!.slice(1, 3)), min = Number(zone!.slice(4));
  if (h > 24 || min > 60) return null;
  const offset = (h * 60 + min) * (zone![0] === '-' ? -60000 : 60000);
  return BigInt(ms - offset) * 1000000n + BigInt(fraction.slice(0, 9).padEnd(9, '0'));
}

export function elapsed(ns: bigint): string {
  if (ns < 0n) return '-' + elapsed(-ns);
  if (ns === 0n) return '0s';
  const unit = ns < 1000n ? 1n : ns < 1000000n ? 1000n : ns < 1000000000n ? 1000000n : 1000000000n;
  if (unit < 1000000000n) return String(Number(ns) / Number(unit)) + (unit === 1n ? 'ns' : unit === 1000n ? 'µs' : 'ms');
  const hours = ns / 3600000000000n, minutes = ns / 60000000000n % 60n;
  const part = String(ns % unit).padStart(9, '0').replace(/0+$/, '');
  return (hours ? `${hours}h` : '') + (hours || minutes ? `${minutes}m` : '') + `${ns / unit % 60n}${part ? '.' + part : ''}s`;
}
