// allowed.ts — the cli-unit golden runs of `pf watch` / `pf step` where the
// TS pf differs from the Go pf on purpose (polyforge#286 dev.29 C6), each
// with the cut or ruling behind it and the replay problems it may show.
// watch.test.ts pins the TS behaviour of every one of them exactly;
// golden.test.ts accepts a run listed here only when every problem the
// replay reports matches one of its patterns.

/** One allowed difference. */
export interface Allowed {
  test: string;
  runs: readonly number[];
  why: string;
  problems: readonly RegExp[];
}

/** Go's `Usage of pf watch:` listing loses the deleted flags' stanzas. */
const usageListing = /^stderr line \d+: want " {2}-all", got " {2}-artifact string"$/;
/** The work-item-required refusal loses its pointer at the deleted decision feed. */
const wiRequired = /^stderr line 1: want "pf: watch: a work item id is required \(pf watch <wi> --once\), or use `pf watch decisions`", got "pf: watch: a work item id is required \(pf watch <wi> --once\)"$/;

export const ALLOWED: readonly Allowed[] = [
  {
    test: 'TestRetiredWatchFacesAreGone',
    runs: [1, 2, 3],
    why: 'D1/D4: the flag set has no -all (watch dismiss) and no -demand (summarize); -json no longer names decisions/dismiss',
    problems: [usageListing],
  },
  { test: 'TestDaemonFaceVerbExitCodeGoldens', runs: [16], why: 'D1/D4: as TestRetiredWatchFacesAreGone 1-3', problems: [usageListing] },
  { test: 'TestRetiredWatchFacesAreGone', runs: [4], why: 'D1: the refusal no longer points at `pf watch decisions`', problems: [wiRequired] },
  { test: 'TestDaemonFaceVerbExitCodeGoldens', runs: [15], why: 'D1: as TestRetiredWatchFacesAreGone 4', problems: [wiRequired] },
  {
    test: 'TestRetiredWatchFacesAreGone',
    runs: [5, 6, 7],
    why: 'C-2 (TS-SPLIT §9.1): the retired chat-watcher words are not refused by name; `watch <word> <wi>` is two work item ids',
    problems: [/^stderr line 1: first difference at offset 9: want "pf: watch (adopt|subscribe|unsubscribe): retired with the chat subscriptions — .*", got "pf: watch: expected one work item id \(with --once\)"$/],
  },
  {
    test: 'TestRetiredWatchFacesAreGone',
    runs: [8, 9, 11, 12, 13, 14, 15],
    why: 'C-2 (TS-SPLIT §9.1): a retired word is read as a work item id — the snapshot read resolves its Cell (GET /profiles, unrecorded here) and the station answers',
    problems: [/^unrecorded request: GET \/profiles$/, /^stderr line 1: first difference at offset 4: want "pf: watch (list|ack|subscribe|unsubscribe|adopt): retired with the chat subscriptions — .*", got "pf: DAEMON-410: the Host's effective workspace index could not be read \(GET \/profile…"$/],
  },
];

/** C0's A1 (interface.md §2): DAEMON-410's remedy names the station instead of the deleted `pf daemon ensure`. */
export const A1 = (p: string): boolean =>
  /^std(err|out) line \d+: first difference at offset \d+: want "… nothing was sent — start or repair the daemon with `pf daemon ensure`/.test(p) &&
  /got "…[^"]*start or repair the station \(the workstation launcher runs it\)/.test(p);

/** The allowance covering one replayed run (null = none). */
export function allowedFor(test: string, run: number, problems: readonly string[]): Allowed | 'A1' | null {
  if (problems.length > 0 && problems.every(A1)) return 'A1';
  for (const a of ALLOWED) {
    if (a.test !== test || !a.runs.includes(run)) continue;
    if (problems.length > 0 && problems.every((p) => a.problems.some((re) => re.test(p)))) return a;
  }
  return null;
}
