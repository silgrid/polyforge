// Layout checks use @polyforge/workspace for each existing mapped workspace, never
// fail and never write — except --prune-scratch:
//
//   - "workspace layout": root and .polyforge/ entries outside the
//     convention with their suggested destination, a notes file whose
//     managed block lacks the layout section or carries an outdated one,
//     and a CLAUDE.md beside AGENTS.md with a duplicate managed block.
//   - "workspace scratch": every scratch/ entry outside the categories and
//     every batch past its retention, by full path, no cap, and what
//     scratch/keep takes; --prune-scratch, which the host runs once a day
//     (daily-cleaning.ts), removes only the stale batches, so one two days
//     past its retention is a warning.

import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import {
  ClaudeNotes, layoutBlock, layoutSection, layoutSectionText, notes, scratch, ScratchDir, ScratchKeepDir, strayEntries,
} from '@polyforge/workspace';
import { walkDir } from './gofs.ts';
import { capRows, fmtSize, type DoctorCheck } from './report.ts';
import { errorText } from '@polyforge/kernel';

const trimNL = (s: string): string => (s.endsWith('\n') ? s.slice(0, -1) : s);

/** Go workspaceLayoutCheck: warns about entries outside the convention. */
export function workspaceLayoutCheck(wss: readonly string[]): DoctorCheck {
  const c: DoctorCheck = { name: 'workspace layout', status: '', detail: '' };
  const rows: string[] = [];
  const notesOut: string[] = [];
  const errs: string[] = [];
  for (const ws of wss) {
    let name = '';
    let dup = false;
    let nerr: unknown = null;
    try {
      ({ name, dup } = notes(ws));
    } catch (e) {
      nerr = e;
    }
    const path = join(ws, name);
    if (nerr !== null) {
      errs.push(`${ws}: ${errorText(nerr)}`);
    } else {
      let sec: { exists: boolean; has: boolean } | null = null;
      try {
        sec = layoutSection(path);
      } catch (e) {
        errs.push(`${path}: ${errorText(e)}`);
      }
      if (sec !== null && sec.exists && !sec.has) {
        notesOut.push(`${path} has no <!-- polyforge:layout --> section in its polyforge-managed block — initialize ${ws} in Settings › Workspaces to add it`);
      } else if (sec !== null && sec.has) {
        try {
          const { text } = layoutSectionText(path);
          if (trimNL(text) !== trimNL(layoutBlock())) notesOut.push(`${path} carries an outdated layout section — initialize ${ws} in Settings › Workspaces to refresh it`);
        } catch (e) {
          errs.push(`${path}: ${errorText(e)}`);
        }
      }
    }
    if (dup) {
      notesOut.push(`${join(ws, ClaudeNotes)} carries a duplicate polyforge-managed block — ${path} is the canonical notes file; remove the block from ${ClaudeNotes} by hand (pf never edits it)`);
    }
    let strays;
    try {
      strays = strayEntries(ws);
    } catch (e) {
      errs.push(`${ws}: ${errorText(e)}`);
      continue;
    }
    for (const s of strays) rows.push(`${join(ws, s.path)} → ${s.dest}`);
  }
  if (rows.length > 0 || notesOut.length > 0 || errs.length > 0) {
    c.status = 'warn';
    const parts = [...notesOut];
    if (rows.length > 0) {
      parts.push(
        `${rows.length} entr(ies) outside the workspace layout: ${capRows(rows).join('; ')} — share documents through aihub (\`pf file edit <wi> --content @f\` while the work item is open, else \`pf remember --project <p> --type doc.design|doc.review|doc.decision|doc.audit [--work-item <wi>] @f\`), move disposable output to scratch/; nothing was moved or deleted`,
      );
    }
    if (errs.length > 0) parts.push('unreadable: ' + errs.join('; '));
    c.detail = parts.join('; ');
  } else {
    c.status = 'pass';
    c.detail = `every mapped workspace keeps the layout (root: .repo/, capsules/, scratch/, www/, .polyforge/, CLAUDE.md, CLAUDE.local.md, AGENTS.md, go.work, go.work.sum and dot-entries; .polyforge/: the legacy v1 repo-map/, watchers/)`;
  }
  return c;
}

/** The one wording of the categories' retentions. */
export const scratchRetention = 'raw/ 3 days, tasks/ 14 days, sessions/ 14 days';

/** A batch this long past its retention has outlived a daily cleaning. */
const leftBehindNs = 2n * 24n * 3_600_000_000_000n;

/** The bytes of the files under the directory `keep`. */
function keepBytes(keep: string): number {
  let bytes = 0;
  walkDir(keep, (path, entry) => {
    if (entry?.isFile && path !== keep) bytes += lstatSync(path, { throwIfNoEntry: false })?.size ?? 0;
  });
  return bytes;
}

/** Go scratchCheck: reports — or, with prune, removes — every mapped workspace's stale scratch batches, and reports every stray. */
export function scratchCheck(wss: readonly string[], now: Date, prune: boolean): DoctorCheck {
  const c: DoctorCheck = { name: 'workspace scratch', status: 'pass', detail: '' };
  const stale: string[] = [];
  const left: string[] = [];
  const stray: string[] = [];
  const errs: string[] = [];
  const kept: string[] = [];
  let keptBytes = 0;
  const nowNs = BigInt(now.getTime()) * 1_000_000n;
  for (const ws of wss) {
    let rep;
    try {
      rep = scratch(ws, nowNs, prune);
      if (rep.stale.length > 0 && !prune) for (const n of scratch(ws, nowNs - leftBehindNs, false).stale) left.push(join(ws, ScratchDir, n));
    } catch (e) {
      errs.push(`${ws}: ${errorText(e)}`);
      continue;
    }
    for (const n of rep.stale) stale.push(join(ws, ScratchDir, n));
    for (const n of rep.stray) stray.push(join(ws, ScratchDir, n));
    for (const sk of rep.skipped) errs.push(join(ws, ScratchDir, sk));
    const keep = join(ws, ScratchDir, ScratchKeepDir);
    const bytes = keepBytes(keep);
    if (bytes > 0) kept.push(`${keep} holds ${fmtSize(bytes)}`);
    keptBytes += bytes;
  }
  const parts: string[] = [];
  if (stray.length > 0) {
    c.status = 'warn';
    parts.push(
      `${stray.length} scratch entr(ies) outside the layout: ${stray.join('; ')} — move them into raw/, tasks/, sessions/ or keep/, or delete them by hand; --prune-scratch never removes them (the top level holds only raw/, tasks/, sessions/, keep/)`,
    );
  }
  if (stale.length > 0 && !prune) {
    parts.push(`${stale.length} batch(es) past retention (${scratchRetention}): ${stale.join('; ')} — the host removes them once a day, \`pf doctor --prune-scratch\` now`);
    if (left.length > 0) {
      c.status = 'warn';
      parts.push(`the daily cleaning left ${left.length} of them behind: ${left.join('; ')} — the host's log says why`);
    }
  } else if (stale.length > 0) {
    parts.push(`pruned ${stale.length} batch(es) past retention: ${stale.join('; ')}`);
  } else if (prune) {
    parts.push('no batch past retention: nothing pruned');
  } else if (stray.length === 0) {
    parts.push('no stray scratch entry, no batch past its retention (' + scratchRetention + ')');
  }
  if (errs.length > 0) {
    c.status = 'warn';
    parts.push('not checked: ' + errs.join('; '));
  }
  if (keptBytes > 0) {
    parts.push(`never cleaned: ${kept.join('; ')}`);
    c.items = [{ name: 'scratch/keep bytes', status: 'pass', detail: String(keptBytes) }];
  }
  c.detail = parts.join('; ');
  return c;
}
