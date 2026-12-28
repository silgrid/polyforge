export interface Layout {
  hostPath: string;
  repo: string;
  tmpRoot: string;
  nnnRoot: string;
  procHome: string;
  randDirs: Map<string, string>;
  makeRandDir: (prefix: string) => string;
  nowISO: string;
  now: Date;
}

export const DEAD_PORT = '1';

const PH_PROC_HOME = '/tmp/pf-test-home-<n>';

export function fill(s: string, L: Layout): string {
  if (!s.includes('<')) return s;
  s = s.split(PH_PROC_HOME).join(L.procHome);
  s = s.replace(/\/tmp\/([A-Za-z][A-Za-z_-]*)-<n>/g, (_m, prefix: string) => {
    let dir = L.randDirs.get(prefix);
    if (dir === undefined) {
      dir = L.makeRandDir(prefix);
      L.randDirs.set(prefix, dir);
    }
    return dir;
  });
  s = s.replace(/<tmp>\/(\d{3})/g, (_m, nnn: string) => `${L.nnnRoot}/${nnn}`);
  s = s.split('<tmp>').join(L.tmpRoot);
  s = s.split('<repo>').join(L.repo);
  s = s.split('<PATH>').join(L.hostPath);
  s = s.split('127.0.0.1:<port>').join(`127.0.0.1:${DEAD_PORT}`);
  s = s.split('<now>').join(L.nowISO);
  s = s.split('<sha256>').join('0'.repeat(64));
  return s;
}

const recTmpSuffix = /<tmp>\/[^/\t\n\f\r "'\\]+\/(\d{3})/g;
const recPort = /127\.0\.0\.1:\d+/g;
const recTmpRand = /\/tmp\/([A-Za-z][A-Za-z_-]*?)-?\d{4,}/g;
const recDisk = /\d+% used \([\d.]+ [KMGTP]?i?B of [\d.]+ [KMGTP]?i?B\)/g;
const recSize = /(capsules\/|reclaimable \d+ \() ?[\d.]+ [KMGTP]?i?B/g;
const recSHA = /(sha256\\?"[\t\n\f\r ]*:[\t\n\f\r ]*\\?")[0-9a-f]{64}/g;
export const recStamp = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})/g;

const stampParts = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(?:(Z)|([+-])(\d{2}):(\d{2}))$/;

export function parseStamp(m: string): Date | null {
  const p = stampParts.exec(m);
  if (!p) return null;
  const [year, mon, day, hh, mm, ss] = [p[1], p[2], p[3], p[4], p[5], p[6]].map(Number) as [number, number, number, number, number, number];
  if (mon < 1 || mon > 12 || day < 1 || day > 31 || hh > 23 || mm > 59 || ss > 59) return null;
  const ms = p[7] ? Number((p[7] + '000').slice(0, 3)) : 0;
  let t = Date.UTC(year, mon - 1, day, hh, mm, ss, ms);
  if (!p[8]) {
    const sign = p[9] === '-' ? -1 : 1;
    t -= sign * (Number(p[10]) * 60 + Number(p[11])) * 60_000;
  }
  return new Date(t);
}

const TWO_DAYS_MS = 48 * 3600 * 1000;

export function norm(s: string, L: Layout, keep: ReadonlySet<string> = new Set()): string {
  if (L.hostPath !== '') s = s.split(L.hostPath).join('<PATH>');
  if (L.repo !== '' && L.repo !== '/') s = s.split(L.repo).join('<repo>');
  s = s.split(L.procHome).join(PH_PROC_HOME);
  for (const [prefix, dir] of L.randDirs) s = s.split(dir).join(`/tmp/${prefix}-<n>`);
  s = s.split(L.tmpRoot).join('<tmp>');
  s = s.replace(recTmpSuffix, '<tmp>/$1');
  s = s.replace(recTmpRand, '/tmp/$1-<n>');
  s = s.replace(recPort, '127.0.0.1:<port>');
  s = s.replace(recDisk, '<usage>');
  s = s.replace(recSize, '$1<size>');
  s = s.replace(recSHA, '$1<sha256>');
  const now = L.now.getTime();
  s = s.replace(recStamp, (m) => {
    if (keep.has(m)) return m;
    const at = parseStamp(m);
    return at !== null && Math.abs(at.getTime() - now) < TWO_DAYS_MS ? '<now>' : m;
  });
  return s;
}

export function stampsIn(values: Iterable<string>, into: Set<string> = new Set()): Set<string> {
  for (const v of values) for (const m of v.matchAll(recStamp)) into.add(m[0]);
  return into;
}
