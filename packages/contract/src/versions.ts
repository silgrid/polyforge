// Versions: a release's (a Bundle, an image, the Mac app, a channel payload) and the order of any dotted version (the
// tools the host installs, a harness). A Polyforge release orders by release-order.mjs (X.dev.N before X), never by
// compareVersions.
import { compareReleaseVersions, parseReleasePayloadVersion, parseReleaseTag } from './release-order.mjs';

export { compareReleaseVersions, parseReleasePayloadVersion, parseReleaseTag };

export const UPDATE_CHANNELS = ['release', 'rc'] as const;
export type UpdateChannel = typeof UPDATE_CHANNELS[number];
/** The public channels a user can pick from, plus the internal development channel. */
export type ChannelName = UpdateChannel | 'dev';
export const DEFAULT_UPDATE_CHANNEL: UpdateChannel = 'rc';
export const isUpdateChannel = (value: unknown): value is UpdateChannel => UPDATE_CHANNELS.includes(value as UpdateChannel);

/** Read the selected channel first for ties, then every steadier one; the development channel stands alone. */
export function channelsFrom(name: ChannelName): ChannelName[] {
  if (name === 'dev') return ['dev'];
  return UPDATE_CHANNELS.slice(0, UPDATE_CHANNELS.indexOf(name) + 1).reverse();
}

/** Whether `version` names a development build: its release string contains the development prerelease marker. */
export function isDevVersion(version: string): boolean {
  return version.includes('-dev.');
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
  const release = (value: string) => Boolean(parseReleasePayloadVersion(value)) || DEV_VERSION.test(value);
  return release(candidate) && release(current) && compareHostVersions(candidate, current) > 0;
}

// X.Y.Z-dev.YYYYMMDD.N: a development build's date and sequence number.
const DEV_VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)-dev\.(\d{8})\.([1-9]\d*)$/;

/**
 * A release version or a development version `X.Y.Z-dev.YYYYMMDD.N`: `base` is the comparable release version
 * (`X.Y.Z` for a development build), `dev` is its `YYYYMMDD.N` stamp or null. undefined for anything else.
 */
export function parseHostVersion(value: unknown): { base: string; dev: string | null } | undefined {
  if (typeof value !== 'string') return;
  const development = DEV_VERSION.exec(value);
  if (development) {
    return { base: `${development[1]}.${development[2]}.${development[3]}`, dev: `${development[4]}.${development[5]}` };
  }
  if (!parseReleasePayloadVersion(value)) return;
  return { base: value, dev: null };
}

/** The version a client presents to a host's minClient check; a development client compares by its base release. */
export function clientMinVersion(version: string): string {
  const parsed = parseHostVersion(version);
  return parsed && parsed.dev !== null ? parsed.base : version;
}

const sign = (value: number): -1 | 0 | 1 => value < 0 ? -1 : value > 0 ? 1 : 0;

/**
 * The order of two host package versions. Ordinary releases follow the release order; development versions order by
 * their base release, then date and sequence number, and release-order.mjs is used when it recognizes them.
 */
export function compareHostVersions(left: string, right: string): -1 | 0 | 1 {
  const a = parseHostVersion(left), b = parseHostVersion(right);
  if (!a || !b) throw new TypeError('Expected two host package versions');
  if (a.dev === null && b.dev === null) return sign(compareReleaseVersions(a.base, b.base));
  const leftParsed = parseReleasePayloadVersion(left), rightParsed = parseReleasePayloadVersion(right);
  const kindOf = (parsed: { kind: string }) => parsed.kind;
  if (leftParsed && rightParsed && (kindOf(leftParsed) === 'dev' || kindOf(rightParsed) === 'dev')) {
    return sign(compareReleaseVersions(left, right));
  }
  if (a.dev !== null && b.dev !== null) {
    const base = sign(compareReleaseVersions(a.base, b.base));
    if (base) return base;
    const [aDate, aNumber] = a.dev.split('.');
    const [bDate, bNumber] = b.dev.split('.');
    if (aDate !== bDate) return aDate! < bDate! ? -1 : 1;
    return sign(Number(aNumber) - Number(bNumber));
  }
  const core = (version: string) => /^(\d+)\.(\d+)\.(\d+)/.exec(version)!.slice(1).map(Number);
  const leftCore = core(a.base), rightCore = core(b.base);
  for (let i = 0; i < 3; i++) if (leftCore[i] !== rightCore[i]) return leftCore[i]! < rightCore[i]! ? -1 : 1;
  return a.dev !== null ? -1 : 1;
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
