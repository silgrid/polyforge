// disk.ts — the "disk watermark" row of `pf doctor` (polyforge#286 dev.29
// C8; Go: internal/polyforge/cli/doctor_disk.go). For every mapped
// workspace that exists: the filesystem holding it — used, total and df's
// used percentage — and the bytes under its capsules/ (one walk, no symlink
// followed). A filesystem several workspaces share is reported once. Used
// above 70% warns; the row never fails. An unreadable filesystem or
// capsules/ entry is named and warns: never a faked green. Read-only.

import { statfsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { lstatSync } from 'node:fs';
import { SkipDir, walkDir } from './gofs.ts';
import { isNotExist, pathError, strerror } from '@polyforge/pf-core/gostd';
import { capRows, docChDisk, fmtSize, type DoctorCheck } from './report.ts';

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
    return new Error(strerror(e));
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

/** Go capsuleBytes: the regular files under <ws>/capsules (no symlink followed); unread counts the entries the walk could not read. */
export function capsuleBytes(ws: string): { size: number; unread: number } {
  const root = join(ws, 'capsules');
  let size = 0;
  let unread = 0;
  walkDir(root, (p, e, err) => {
    if (err !== null) {
      if (!(p === root && isNotExist(err))) unread++;
      if (e !== null && e.isDir && p !== root) return SkipDir;
      return undefined;
    }
    if (e !== null && e.isFile) {
      try {
        size += lstatSync(p).size;
      } catch {
        unread++;
      }
    }
    return undefined;
  });
  return { size, unread };
}

/** Go diskCheck: the row over the existing mapped workspaces. */
export function diskCheck(wss: readonly string[]): DoctorCheck {
  const c: DoctorCheck = { name: docChDisk, status: 'pass', detail: '' };
  if (wss.length === 0) {
    c.status = 'skip';
    c.detail = 'no mapped workspace directory to measure';
    return c;
  }
  const order: bigint[] = [];
  const groups = new Map<bigint, { fs: DiskFS; rows: string[] }>();
  const unreadable: string[] = [];
  let above = false;
  for (const ws of wss) {
    const d = diskSeams.diskStat(ws);
    if (d instanceof Error) {
      unreadable.push(ws + ': ' + d.message);
      continue;
    }
    const { size, unread } = capsuleBytes(ws);
    let rowText = `${ws} capsules/ ${fmtSize(size)}`;
    if (unread > 0) {
      rowText += ` (${unread} entries unreadable: a floor)`;
      unreadable.push(`${ws} capsules/: ${unread} entries unreadable`);
    }
    let g = groups.get(d.dev);
    if (g === undefined) {
      g = { fs: d, rows: [] };
      groups.set(d.dev, g);
      order.push(d.dev);
    }
    g.rows.push(rowText);
  }
  const parts: string[] = [];
  for (const dev of order) {
    const g = groups.get(dev)!;
    const pct = usedPct(g.fs);
    parts.push(`${pct}% used (${fmtSize(g.fs.used)} of ${fmtSize(g.fs.total)}) — ${g.rows.join(', ')}`);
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
