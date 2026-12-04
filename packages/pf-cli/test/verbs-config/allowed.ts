// allowed.ts — the registered allowed differences of the config verbs and the `pf workflows` texts the C4
// lane changed (polyforge#286 dev.29 C4; handoff §4), as a rewrite of a copy of the cli-unit recording the
// replay then runs over (replaySuite's golden option). One list, used by golden.test.ts (C4) and C7's
// verbs-workflows/replay.test.ts — T lifts it into the allowed-difference list.
//
//   A-C4-1  no flock file: Go's writers left <file>.lock / .polyforge.lock beside every config file they
//           wrote; the TS writer lock is a directory removed after the write (F16, ruling R1) — those
//           entries leave the recorded files and tree_after;
//   A-C4-2  the remedies naming the deleted `pf daemon ensure` name the station (TS-SPLIT §9.1 text list;
//           the wording of C0's DAEMON-410 remedy): `pf config set steps.…` and the `pf workflows` listing;
//   A-C4-3  `pf help workflows` no longer describes the installed release's lanes as validate's fallback
//           (TS-SPLIT §9.1 C-4 removed it; docs/reference/commands.md is H's).
// and, for the other lanes' runs in the same groups, C0's registered A1 (C0 interface §2): the DAEMON-410
// remedies name the station, and the local commands no longer list the deleted `pf profile`.

import { cpSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { GOLDEN_DIR } from '../replay/suite.ts';

export const ALLOWED = {
  lockFile: /(?:^|\/)(?:cli(?:-[a-z0-9-]+)?\.toml\.lock|\.polyforge\.lock)$/,
  /** Go text → TS text, applied to every run's stdout and stderr in this order */
  text: [
    [
      'start or repair the daemon with `pf daemon ensure` and retry, or name the Cell with --profile; local commands (pf config, pf doctor, pf init, pf profile) work without it',
      'start or repair the station (the workstation launcher runs it) and retry, or name the Cell with --profile; local commands (pf config, pf doctor, pf init) work without it',
    ],
    [
      'start it with `pf daemon ensure`; local commands (pf config, pf doctor, pf init, pf profile) work without it',
      'start the station (the workstation launcher runs it); local commands (pf config, pf doctor, pf init) work without it',
    ],
    ['; start it (pf daemon ensure) and retry', '; start the station (the workstation launcher runs it) and retry'],
    ['; start it (pf daemon ensure)', '; start the station (the workstation launcher runs it)'],
    [
      "working directory): the built-in lanes the daemon runs (its workflows dir; the\ninstalled release's when the daemon does not answer) and the workspace's user\nlanes (.polyforge/workflows/<lane>/). Every defect prints with its WFC code,\nfile:line and YAML path; any defect exits 1.\n",
      "working directory): the built-in lanes the daemon runs (its workflows dir) and the\nworkspace's user lanes (.polyforge/workflows/<lane>/). Every defect prints with its\nWFC code, file:line and YAML path; any defect exits 1.\n",
    ],
  ] as const,
};

type Rec = Record<string, unknown> & { kind?: string };

/** A copy of the recording under into/golden with ALLOWED applied; answers its dir and how much it rewrote. */
export function allowedGolden(into: string): { dir: string; lockEntries: number; texts: number } {
  const dir = join(into, 'golden');
  mkdirSync(dir, { recursive: true });
  let lockEntries = 0;
  let texts = 0;
  for (const name of readdirSync(GOLDEN_DIR)) {
    const src = join(GOLDEN_DIR, name);
    if (!name.endsWith('.jsonl')) {
      cpSync(src, join(dir, name));
      continue;
    }
    const lines = readFileSync(src, 'utf8').split('\n').map((line) => {
      if (line.trim() === '') return line;
      const r = JSON.parse(line) as Rec;
      if (r.kind !== 'run') return line;
      let changed = false;
      for (const field of ['files', 'tree_after'] as const) {
        const m = r[field] as Record<string, unknown> | undefined;
        if (!m) continue;
        for (const p of Object.keys(m)) {
          if (ALLOWED.lockFile.test(p)) {
            delete m[p];
            lockEntries++;
            changed = true;
          }
        }
      }
      for (const field of ['stdout', 'stderr'] as const) {
        let s = r[field] as string | undefined;
        if (s === undefined) continue;
        for (const [go, ts] of ALLOWED.text) {
          if (s.includes(go)) {
            s = s.replaceAll(go, ts);
            texts++;
            changed = true;
          }
        }
        r[field] = s;
      }
      return changed ? JSON.stringify(r) : line;
    });
    writeFileSync(join(dir, name), lines.join('\n'));
  }
  return { dir, lockEntries, texts };
}
