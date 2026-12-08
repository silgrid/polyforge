// workspace.ts — the workspace layout rows of `pf doctor` (polyforge#286
// dev.29 C8; Go: internal/polyforge/cli/doctor_workspace.go; the
// convention itself is @polyforge/pf-core/layout, B2's port of
// workspace/layout.go). They run per mapped workspace that exists, never
// fail and never write — except --prune-scratch:
//
//   - "workspace layout": root and .polyforge/ entries outside the
//     convention with their suggested destination, a notes file whose
//     managed block lacks the layout section or carries an outdated one,
//     and a CLAUDE.md beside AGENTS.md with a duplicate managed block.
//   - "workspace scratch": every scratch/ entry outside the categories and
//     every batch past its retention, by full path, no cap;
//     --prune-scratch removes only the stale batches.
//   - "workspace memory policy": a mapped workspace path whose cli.toml
//     declares no [memory_policy."<path>".<entry>] block.

import { join } from 'node:path';
import type { Config } from '@polyforge/pf-core/config';
import { ClaudeNotes, layoutBlock, layoutSection, layoutSectionText, notes, scratch, ScratchDir, strayEntries } from '@polyforge/pf-core/layout';
import { FileName } from '@polyforge/pf-core/config';
import { goQuote } from '@polyforge/pf-core/gostd';
import { capRows, docChLayout, docChMemPolicy, docChScratch, type DoctorCheck } from './report.ts';
import { errorText } from '@polyforge/pf-core/errors';

const trimNL = (s: string): string => (s.endsWith('\n') ? s.slice(0, -1) : s);

/** Go workspaceLayoutCheck: warns about entries outside the convention. */
export function workspaceLayoutCheck(wss: readonly string[]): DoctorCheck {
  const c: DoctorCheck = { name: docChLayout, status: '', detail: '' };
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
        notesOut.push(`${path} has no <!-- polyforge:layout --> section in its polyforge-managed block — run \`pf init ${ws}\` to add it`);
      } else if (sec !== null && sec.has) {
        // a section that is not the current one is an outdated convention
        // (pre-#121) — `pf init` replaces it in place; the trailing newline
        // is trimmed on both sides
        try {
          const { text } = layoutSectionText(path);
          if (trimNL(text) !== trimNL(layoutBlock())) notesOut.push(`${path} carries an outdated layout section — run \`pf init ${ws}\` to refresh it`);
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
    c.detail = `every mapped workspace keeps the layout (root: .repo/, capsules/, scratch/, www/, .polyforge/, CLAUDE.md, CLAUDE.local.md, AGENTS.md, go.work, go.work.sum, ${FileName} and dot-entries other than ${FileName} backups; .polyforge/: the legacy v1 repo-map/, watchers/)`;
  }
  return c;
}

/** Go memoryPolicyCheck: warns about a mapped workspace path whose cli.toml declares no memory_policy block. */
export function memoryPolicyCheck(cfg: Config, wss: readonly string[]): DoctorCheck {
  const c: DoctorCheck = { name: docChMemPolicy, status: 'pass', detail: '' };
  const missing = wss.filter((ws) => (cfg.memoryPolicy?.get(ws)?.size ?? 0) === 0);
  if (missing.length === 0) {
    c.detail = `every mapped workspace path declares a [memory_policy."<path>".<entry>] block in cli.toml (${wss.length})`;
    return c;
  }
  c.status = 'warn';
  c.detail = capRows(missing)
    .map((ws) => `cli.toml declares no [memory_policy.${goQuote(ws)}.default] block — the step prompts carry the built-in default policy; run \`pf init ${ws}\` to write an editable copy, then edit it`)
    .join('; ');
  return c;
}

/** The one wording of the categories' retentions. */
export const scratchRetention = 'raw/ 3 days, tasks/ 14 days, sessions/ 14 days';

/** Go scratchCheck: reports — or, with prune, removes — every mapped workspace's stale scratch batches, and reports every stray. */
export function scratchCheck(wss: readonly string[], now: Date, prune: boolean): DoctorCheck {
  const c: DoctorCheck = { name: docChScratch, status: 'pass', detail: '' };
  const stale: string[] = [];
  const stray: string[] = [];
  const errs: string[] = [];
  const nowNs = BigInt(now.getTime()) * 1_000_000n;
  for (const ws of wss) {
    let rep;
    try {
      rep = scratch(ws, nowNs, prune);
    } catch (e) {
      errs.push(`${ws}: ${errorText(e)}`);
      continue;
    }
    for (const n of rep.stale) stale.push(join(ws, ScratchDir, n));
    for (const n of rep.stray) stray.push(join(ws, ScratchDir, n));
    for (const sk of rep.skipped) errs.push(join(ws, ScratchDir, sk));
  }
  const parts: string[] = [];
  if (stray.length > 0) {
    c.status = 'warn';
    parts.push(
      `${stray.length} scratch entr(ies) outside the layout: ${stray.join('; ')} — move them into raw/, tasks/ or sessions/, or delete them by hand; --prune-scratch never removes them (the top level holds only raw/, tasks/, sessions/)`,
    );
  }
  if (stale.length > 0 && !prune) {
    c.status = 'warn';
    parts.push(`${stale.length} batch(es) past retention (${scratchRetention}): ${stale.join('; ')} — \`pf doctor --prune-scratch\` removes them`);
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
  c.detail = parts.join('; ');
  return c;
}
