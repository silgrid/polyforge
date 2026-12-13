// Versions: a release's (a Bundle, an image, the Mac app, a channel payload) and the order of any dotted version (the
// tools the host installs, a harness). A Polyforge release orders by release-order.mjs (X.dev.N before X), never by
// compareVersions.
import { compareReleaseVersions, parseReleasePayloadVersion, parseReleaseTag } from './release-order.mjs';

export { compareReleaseVersions, parseReleasePayloadVersion, parseReleaseTag };

export const UPDATE_CHANNELS = ['release', 'rc'] as const;
export type UpdateChannel = typeof UPDATE_CHANNELS[number];
export const DEFAULT_UPDATE_CHANNEL: UpdateChannel = 'rc';
export const isUpdateChannel = (value: unknown): value is UpdateChannel => UPDATE_CHANNELS.includes(value as UpdateChannel);

/** Read the selected channel first for ties, then every steadier one. */
export function channelsFrom(name: UpdateChannel): UpdateChannel[] {
  return UPDATE_CHANNELS.slice(0, UPDATE_CHANNELS.indexOf(name) + 1).reverse();
}

/** X.Y.Z with an optional pre-release (0.3.0-dev.26): no build metadata, no leading zeros. */
export const releaseVersion = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;

/**
 * <0, 0 or >0 as `a` is older than, the same as or newer than `b`: the dotted numbers in order (a missing one counts as
 * 0, so 1.104 is 1.104.0), then semver precedence of the pre-release (0.3.0-dev.2 < 0.3.0-dev.10 < 0.3.0).
 */
export function compareVersions(a: string, b: string): number {
  const parse = (value: string) => {
    const [core, pre] = value.split(/-(.*)/s);
    return { core: core.split('.').map(Number), pre: pre === undefined ? undefined : pre.split('.') };
  };
  const x = parse(a);
  const y = parse(b);
  for (let i = 0; i < Math.max(x.core.length, y.core.length); i++) {
    const difference = (x.core[i] || 0) - (y.core[i] || 0);
    if (difference) return difference;
  }
  if (!x.pre || !y.pre) return x.pre ? -1 : y.pre ? 1 : 0;
  for (let i = 0; i < Math.min(x.pre.length, y.pre.length); i++) {
    const p = x.pre[i];
    const q = y.pre[i];
    if (p === q) continue;
    const m = /^\d+$/.test(p);
    const n = /^\d+$/.test(q);
    if (m && n) return Number(p) - Number(q);
    if (m !== n) return m ? -1 : 1;
    return p < q ? -1 : 1;
  }
  return x.pre.length - y.pre.length;
}

/** Whether `candidate` is a Polyforge release newer than `current` in the release order; false when either is not one. */
export function newerRelease(candidate: string, current: string): boolean {
  return Boolean(parseReleasePayloadVersion(candidate) && parseReleasePayloadVersion(current)) &&
    compareReleaseVersions(candidate, current) > 0;
}

/**
 * A release version or `<release>-local.<YYYYMMDDTHHMM>` in UTC. undefined for anything else.
 */
export function parseHostVersion(value: unknown): { base: string; local: string | null } | undefined {
  if (typeof value !== 'string') return;
  const local = /^(.+)-local\.(\d{8}T\d{4})(?![\s\S])/.exec(value);
  const base = local ? local[1]! : value;
  if (!parseReleasePayloadVersion(base)) return;
  if (!local) return { base, local: null };
  const time = local[2]!;
  const at = new Date(`${time.slice(0, 4)}-${time.slice(4, 6)}-${time.slice(6, 8)}T${time.slice(9, 11)}:${time.slice(11, 13)}Z`);
  return Number.isNaN(at.getTime()) || localStamp(at) !== time ? undefined : { base, local: time };
}

const localStamp = (at: Date) => at.toISOString().replace(/[-:]/g, '').slice(0, 13);

/** The version of a local build of the release `base` made at `at`. */
export function localHostVersion(base: string, at: Date): string {
  const version = `${base}-local.${localStamp(at)}`;
  if (!parseHostVersion(version)) throw new TypeError('Expected a Polyforge release version and a four-digit UTC year');
  return version;
}

/**
 * The order of two host package versions: the bases first by the release order; with the same base a local build is
 * newer than the release, and of two local builds the later one. SemVer would rank a local build above the next RC
 * because an alphanumeric identifier sorts above a numeric one.
 */
export function compareHostVersions(left: string, right: string): -1 | 0 | 1 {
  const a = parseHostVersion(left), b = parseHostVersion(right);
  if (!a || !b) throw new TypeError('Expected two host package versions');
  const base = compareReleaseVersions(a.base, b.base);
  if (base) return base;
  if (a.local === b.local) return 0;
  if (a.local === null || b.local === null) return a.local === null ? -1 : 1;
  return a.local < b.local ? -1 : 1;
}

/**
 * Whether the plain version `version` (22.19.0, an optional leading v) satisfies the npm `engines` range `range`: `||`
 * alternatives of space-separated comparators (`>= > <= < =`, bare, `^`, `~`, x-ranges `22.x` / `*`) and hyphen
 * ranges `a - b`. undefined when either is not one of these: the caller says it could not judge, never guesses.
 */
export function satisfiesRange(version: string, range: string): boolean | undefined {
  const plain = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(version.trim());
  if (!plain) return;
  const have = plain.slice(1).map(Number);
  const cmp = (a: number[], b: number[]) => a[0]! - b[0]! || a[1]! - b[1]! || a[2]! - b[2]!;
  const part = /^v?(\d+|[xX*])(?:\.(\d+|[xX*]))?(?:\.(\d+|[xX*]))?$/;
  // A partial version's parts, the wildcards and missing ones left undefined.
  const parse = (text: string) => {
    const found = part.exec(text);
    if (!found) return;
    const parts = found.slice(1, 4).map(item => item === undefined || /^[xX*]$/.test(item) ? undefined : Number(item));
    return parts.findIndex(item => item === undefined) === -1 || parts.slice(parts.findIndex(item => item === undefined)).every(item => item === undefined)
      ? parts : undefined;
  };
  const known = (parts: (number | undefined)[]) => parts.filter((item): item is number => item !== undefined).length;
  const floor = (parts: (number | undefined)[]) => parts.map(item => item ?? 0);
  // The exclusive upper bound of a partial version (1.2 → 1.3.0, 1 → 2.0.0); none for `*`.
  const ceiling = (parts: (number | undefined)[]) => {
    const n = known(parts);
    if (!n) return;
    const out = floor(parts).slice(0, n);
    out[n - 1]! += 1;
    return [...out, 0, 0, 0].slice(0, 3);
  };
  const test = (comparator: string): boolean | undefined => {
    const found = /^(>=|<=|>|<|=|\^|~)?\s*(.+)$/.exec(comparator);
    const parts = found && parse(found[2]!);
    if (!found || !parts) return;
    const op = found[1] ?? '';
    const low = floor(parts);
    const n = known(parts);
    const below = (bound: number[] | undefined) => !bound || cmp(have, bound) < 0;
    switch (op) {
      case '>=': return cmp(have, low) >= 0;
      case '>': return n === 3 ? cmp(have, low) > 0 : !below(ceiling(parts));
      case '<=': return n === 3 ? cmp(have, low) <= 0 : below(ceiling(parts));
      case '<': return cmp(have, low) < 0;
      case '^': {
        if (cmp(have, low) < 0) return false;
        const lead = low[0] ? 0 : low[1] || n < 3 ? (low[0] || n < 2 ? 0 : 1) : 2;
        const bound = n <= lead ? ceiling(parts) : [...low.slice(0, lead), low[lead]! + 1, 0, 0].slice(0, 3);
        return below(bound);
      }
      case '~': return cmp(have, low) >= 0 && below(ceiling(n >= 2 ? parts.slice(0, 2) : parts));
      default: return cmp(have, low) >= 0 && (n === 3 ? cmp(have, low) === 0 : below(ceiling(parts)));
    }
  };
  const alternatives = range.trim() === '' ? ['*'] : range.split('||').map(item => item.trim());
  let result = false;
  for (const alternative of alternatives) {
    const hyphen = /^(\S+)\s+-\s+(\S+)$/.exec(alternative);
    const comparators = hyphen ? [`>=${hyphen[1]}`, `<=${hyphen[2]}`]
      : (alternative || '*').replace(/(>=|<=|>|<|=|\^|~)\s+/g, '$1').split(/\s+/);
    let all = true;
    for (const comparator of comparators) {
      const ok = test(comparator);
      if (ok === undefined) return;
      all &&= ok;
    }
    result ||= all;
  }
  return result;
}
