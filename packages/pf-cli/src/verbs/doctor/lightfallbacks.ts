// lightfallbacks.ts — `pf doctor`'s "light verification fallbacks" row
// (polyforge#286 dev.29 C8; Go: internal/polyforge/cli/
// doctor_light_fallbacks.go). It reads, never writes, the latest verify run
// of every live capsule of the mapped workspaces and, when a light request
// ran full, counts those capsules and names the fallback reasons by
// category. Always pass (skip with no mapped workspace directory).

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { readDir } from './gofs.ts';
import { compareGo } from '@polyforge/pf-core/gostd';
import { capsuleProject } from './gitdirs.ts';
import { ownsCapsule, type DoctorRun } from './ladder.ts';
import type { Row } from './report.ts';

/** Go lightFallbacksCheck: the row body. */
export function lightFallbacksCheck(r: DoctorRun): Row {
  if (r.present.length === 0) return ['skip', 'no mapped workspace directory exists'];
  const note = lightFallbackNote(r.present, (ws, project) => ownsCapsule(r, ws, project));
  if (note !== '') return ['pass', note];
  return ['pass', "no live capsule's latest light verification ran full"];
}

/** Go lightFallbackKind: one tier.reasons entry's reason category; unknown text is `other`. */
export function lightFallbackKind(reason: string): string {
  let s = reason;
  if (s.startsWith('repos/')) {
    const rest = s.slice('repos/'.length);
    const i = rest.indexOf(': ');
    if (i >= 0) s = rest.slice(i + 2);
  }
  const has = (...prefixes: string[]) => prefixes.some((p) => s.startsWith(p));
  if (has('go list failed', 'unexpected go list -test output shape')) return 'go package graph';
  if (s.includes("analyzer's own config file")) return 'stack config file changed';
  if (has('carries:') || s.includes('covered by no carries')) return 'carries';
  if (has('conf rejects')) return 'conf';
  if (has('no supported stack manifest', 'several stack manifests', 'cannot read package.json')) return 'no analyzer';
  if (has('python:', 'rust:')) return 'analyzer could not resolve';
  if (has('not a git work tree', 'cannot resolve the base', 'cannot diff') || s.includes('outside the engine root') || s.includes("engine root's place")) return 'git';
  if (has('engine-failed:', 'empty:') || s === 'no touched repo has a plan') return 'unplanned';
  if (s.includes('no fallback diagnostic')) return 'unexplained';
  return 'other';
}

/** strconv.Atoi's accepted text. */
function atoi(s: string): number | null {
  if (!/^[+-]?[0-9]+$/.test(s)) return null;
  const n = Number(s);
  return Number.isSafeInteger(n) ? n : null;
}

/**
 * Go lightFallbackNote: the latest verify run (runtime-state/verify/<n>/
 * result.json, the highest numeric <n>) of every live capsule — a
 * `.quarantined.` one is a set-aside scene — counted when its light request
 * ran full ("" when none did). owns null counts every capsule.
 */
export function lightFallbackNote(wss: readonly string[], owns: ((ws: string, project: string) => boolean) | null): string {
  let capsules = 0;
  const kinds = new Map<string, number>();
  const bump = (k: string) => kinds.set(k, (kinds.get(k) ?? 0) + 1);
  for (const ws of wss) {
    const root = join(ws, 'capsules');
    let entries;
    try {
      entries = readDir(root);
    } catch {
      continue;
    }
    for (const e of entries) {
      if (!e.isDir || e.name.includes('.quarantined.')) continue;
      if (owns !== null && !owns(ws, capsuleProject(join(root, e.name)))) continue;
      const runs = join(root, e.name, 'runtime-state', 'verify');
      let latest = -1;
      try {
        for (const rr of readDir(runs)) {
          const n = atoi(rr.name);
          if (n !== null && rr.isDir && n > latest) latest = n;
        }
      } catch {
        // no runs
      }
      if (latest < 0) continue;
      let raw: string;
      try {
        raw = readFileSync(join(runs, String(latest), 'result.json'), 'utf8');
      } catch {
        continue;
      }
      let tier: { requested?: unknown; effective?: unknown; reasons?: unknown } | undefined;
      try {
        const doc = JSON.parse(raw) as { tier?: unknown };
        tier = typeof doc === 'object' && doc !== null && typeof doc.tier === 'object' && doc.tier !== null ? (doc.tier as typeof tier) : {};
      } catch {
        continue;
      }
      if (tier!.requested !== 'light' || tier!.effective !== 'full') continue;
      const reasons = Array.isArray(tier!.reasons) ? (tier!.reasons as unknown[]).filter((x): x is string => typeof x === 'string') : [];
      capsules++;
      if (reasons.length === 0) bump('unexplained');
      for (const why of reasons) bump(lightFallbackKind(why));
    }
  }
  if (capsules === 0) return '';
  const names = [...kinds.keys()].sort(compareGo);
  return `the latest light verification of ${capsules} capsule(s) ran full — reasons: ${names.map((k) => `${k} ×${kinds.get(k)}`).join(', ')}`;
}
