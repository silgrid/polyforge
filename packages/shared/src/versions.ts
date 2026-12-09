// Versions: a release's (a Bundle, an image, the Mac app, a channel payload) and the order of any dotted version (the
// tools the host installs, a harness, a release).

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

/**
 * The oldest AIHub release this host works with: a release no newer than the host, since the host and its AIHub
 * upgrade together. An older AIHub keeps the butler from pulling or filing until it is upgraded.
 */
export const minAihubVersion = '0.3.0-rc.4';

/**
 * Whether an AIHub reporting `reported` is older than `min`. An AIHub that reports nothing (null) predates the version
 * route and is too old; a build that is no release (`dev`, an empty answer) never gates. A leading `v` is the tag's.
 */
export function aihubTooOld(reported: string | null, min: string): boolean {
  if (reported === null) return true;
  const version = reported.startsWith('v') ? reported.slice(1) : reported;
  if (!releaseVersion.test(version)) return false;
  return compareVersions(version, min) < 0;
}
