// disk.ts — the "disk watermark" row of `pf doctor` (Go: internal/polyforge/cli/doctor_disk.go). For every mapped
// workspace that exists: the filesystem holding it — used, total and df's
// used percentage. A filesystem several workspaces share is reported once.
// Used above 70% warns; the row never fails. An unreadable filesystem is
// named and warns: never a faked green. Read-only.

import { statfsSync, statSync } from 'node:fs';
import { failureDetail, pathError } from './gofs.ts';
import { capRows, fmtSize, type DoctorCheck } from './report.ts';

/** the used share of a filesystem above which the row warns */
export const diskWatermarkPct = 70;

/** One filesystem's usage in bytes; dev identifies it. */
export interface DiskFS {
  dev: bigint;
  total: bigint;
  used: bigint;
  avail: bigint;
}

/** Go statfsDisk: the filesystem holding path; an Error names why it cannot be read. */
export function statfsDisk(path: string): DiskFS | Error {
  let st;
  try {
    st = statfsSync(path, { bigint: true });
  } catch (e) {
    return new Error(failureDetail(e));
  }
  let info;
  try {
    info = statSync(path, { bigint: true });
  } catch (e) {
    return pathError('stat', path, e);
  }
  const total = st.blocks * st.bsize;
  const free = st.bfree * st.bsize;
  return { dev: info.dev, total, used: total - free, avail: st.bavail * st.bsize };
}

/** The filesystem probe (a test seam: the tests put a filesystem on either side of the watermark). */
export const diskSeams = { diskStat: statfsDisk as (path: string) => DiskFS | Error };

/** df's used percentage: used over what a user can fill (used + available), rounded up. */
export function usedPct(d: DiskFS): number {
  const room = d.used + d.avail;
  if (room === 0n) return 0;
  return Number((d.used * 100n + room - 1n) / room);
}

/** Go diskCheck: the row over the existing mapped workspaces. */
export function diskCheck(wss: readonly string[]): DoctorCheck {
  const c: DoctorCheck = { name: 'disk watermark', status: 'pass', detail: '' };
  if (wss.length === 0) {
    c.status = 'skip';
    c.detail = 'no mapped workspace directory to measure';
    return c;
  }
  const order: bigint[] = [];
  const groups = new Map<bigint, { fs: DiskFS; wss: string[] }>();
  const unreadable: string[] = [];
  let above = false;
  for (const ws of wss) {
    const d = diskSeams.diskStat(ws);
    if (d instanceof Error) {
      unreadable.push(ws + ': ' + d.message);
      continue;
    }
    let g = groups.get(d.dev);
    if (g === undefined) {
      g = { fs: d, wss: [] };
      groups.set(d.dev, g);
      order.push(d.dev);
    }
    g.wss.push(ws);
  }
  const parts: string[] = [];
  for (const dev of order) {
    const g = groups.get(dev)!;
    const pct = usedPct(g.fs);
    parts.push(`${pct}% used (${fmtSize(g.fs.used)} of ${fmtSize(g.fs.total)}) — ${g.wss.join(', ')}`);
    if (pct > diskWatermarkPct) above = true;
  }
  c.detail = `filesystems holding the mapped workspaces (warn above ${diskWatermarkPct}% used): ${parts.join('; ')}`;
  if (parts.length === 0) c.detail = "no mapped workspace's filesystem could be read";
  if (above) {
    c.status = 'warn';
    c.detail += `; above the ${diskWatermarkPct}% watermark — free space before steps fail on a full disk (\`pf doctor\` names what \`--prune-capsules\` and \`--prune-scratch\` reclaim)`;
  }
  if (unreadable.length > 0) {
    c.status = 'warn';
    c.detail += '; not measured: ' + capRows(unreadable).join('; ');
  }
  return c;
}
