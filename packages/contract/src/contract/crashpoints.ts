// crashpoints.ts — the crash points of the kill -9 tests (kernel's at() arms one by name): every
// point the Go pf named, with the package and file it lived in, and whether the TS rewrite keeps it under the same
// name.

export type CrashpointFamily =
  | "adopt.carriers"
  | "adopt.published"
  | "adopt.retired"
  | "aihub.migrate.committed"
  | "aihub.migrate.intent"
  | "aihub.restore.aside"
  | "aihub.restore.built"
  | "aihub.restore.swapped"
  | "aihub.snapshot.synced"
  | "bounded.closing"
  | "claim.after-answer"
  | "claim.before-answer"
  | "components.current-swapped"
  | "components.journaled"
  | "components.published"
  | "components.staged"
  | "config.after-rename"
  | "config.before-rename"
  | "driver.collected"
  | "driver.owner_message"
  | "driver.settled"
  | "driver.writes"
  | "installed.lane-swapping"
  | "lane.briefs-published"
  | "lane.version-appended"
  | "lane.rename-published"
  | "migrate-before-version"
  | "migrate-published"
  | "pause.persisted"
  | "quarantine.between"
  | "queue.replay"
  | "seal.committing"
  | "seal.ended"
  | "seal.notes-marked"
  | "seal.pushed"
  | "seal.summary-written"
  | "seal.wrapping"
  | "installed.lane-swapping"
  | "supersede.between";

export interface CrashpointInfo {
  /** the armed name; <x> marks a computed suffix */
  point: string;
  family: CrashpointFamily;
  package: string;
  file: string;
  /** the TS rewrite keeps it under the same name (plan-test §1.3: not the AIHub's, not the deleted components package's) */
  ts: boolean;
}

export const CRASHPOINTS: readonly CrashpointInfo[] = [
  { point: "aihub.migrate.intent", family: "aihub.migrate.intent", package: "internal/aihub", file: "internal/aihub/migrate.go", ts: false },
  { point: "aihub.migrate.committed", family: "aihub.migrate.committed", package: "internal/aihub", file: "internal/aihub/migrate.go", ts: false },
  { point: "aihub.snapshot.synced", family: "aihub.snapshot.synced", package: "internal/aihub", file: "internal/aihub/snapshot.go", ts: false },
  { point: "aihub.restore.built", family: "aihub.restore.built", package: "internal/aihub", file: "internal/aihub/snapshot.go", ts: false },
  { point: "aihub.restore.aside", family: "aihub.restore.aside", package: "internal/aihub", file: "internal/aihub/snapshot.go", ts: false },
  { point: "aihub.restore.swapped", family: "aihub.restore.swapped", package: "internal/aihub", file: "internal/aihub/snapshot.go", ts: false },
  { point: "migrate-published-<Item>", family: "migrate-published", package: "internal/polyforge/cellcfg", file: "internal/polyforge/cellcfg/migrate.go", ts: true },
  { point: "migrate-before-version", family: "migrate-before-version", package: "internal/polyforge/cellcfg", file: "internal/polyforge/cellcfg/migrate.go", ts: true },
  { point: "config.before-rename", family: "config.before-rename", package: "internal/polyforge/cli", file: "internal/polyforge/cli/config_write.go", ts: true },
  { point: "config.after-rename", family: "config.after-rename", package: "internal/polyforge/cli", file: "internal/polyforge/cli/config_write.go", ts: true },
  { point: "components.staged", family: "components.staged", package: "internal/polyforge/components", file: "internal/polyforge/components/install.go", ts: false },
  { point: "components.published", family: "components.published", package: "internal/polyforge/components", file: "internal/polyforge/components/install.go", ts: false },
  { point: "components.journaled", family: "components.journaled", package: "internal/polyforge/components", file: "internal/polyforge/components/install.go", ts: false },
  { point: "components.current-swapped", family: "components.current-swapped", package: "internal/polyforge/components", file: "internal/polyforge/components/install.go", ts: false },
  { point: "queue.replay:<i>", family: "queue.replay", package: "internal/polyforge/daemon", file: "internal/polyforge/daemon/modes.go", ts: true },
  { point: "driver.collected:<stepID>", family: "driver.collected", package: "internal/polyforge/driver", file: "internal/polyforge/driver/driver.go", ts: true },
  { point: "driver.writes:<stepID>", family: "driver.writes", package: "internal/polyforge/driver", file: "internal/polyforge/driver/handoff.go", ts: true },
  { point: "driver.settled:<stepID>", family: "driver.settled", package: "internal/polyforge/driver", file: "internal/polyforge/driver/handoff.go", ts: true },
  { point: "driver.owner_message:<step>", family: "driver.owner_message", package: "internal/polyforge/driver", file: "internal/polyforge/driver/relay.go", ts: true },
  { point: "adopt.published", family: "adopt.published", package: "internal/polyforge/runtime", file: "internal/polyforge/runtime/adopt.go", ts: true },
  { point: "adopt.carriers", family: "adopt.carriers", package: "internal/polyforge/runtime", file: "internal/polyforge/runtime/adopt.go", ts: true },
  { point: "adopt.retired", family: "adopt.retired", package: "internal/polyforge/runtime", file: "internal/polyforge/runtime/adopt.go", ts: true },
  { point: "bounded.closing", family: "bounded.closing", package: "internal/polyforge/runtime", file: "internal/polyforge/runtime/restart.go", ts: true },
  { point: "claim.before-answer", family: "claim.before-answer", package: "internal/polyforge/runtime", file: "internal/polyforge/runtime/runtime.go", ts: true },
  { point: "claim.after-answer", family: "claim.after-answer", package: "internal/polyforge/runtime", file: "internal/polyforge/runtime/runtime.go", ts: true },
  { point: "seal.ended", family: "seal.ended", package: "internal/polyforge/runtime", file: "internal/polyforge/runtime/runtime.go", ts: true },
  { point: "seal.committing", family: "seal.committing", package: "internal/polyforge/runtime", file: "internal/polyforge/runtime/runtime.go", ts: true },
  { point: "seal.pushed", family: "seal.pushed", package: "internal/polyforge/runtime", file: "internal/polyforge/runtime/runtime.go", ts: true },
  { point: "pause.persisted", family: "pause.persisted", package: "internal/polyforge/runtime", file: "internal/polyforge/runtime/runtime.go", ts: true },
  { point: "quarantine.between", family: "quarantine.between", package: "internal/polyforge/runtime", file: "internal/polyforge/runtime/scene.go", ts: true },
  // TS only: a done close between its wrapping and its done session-end
  { point: "seal.wrapping", family: "seal.wrapping", package: "packages/pf-engine/src/runtime", file: "packages/pf-engine/src/runtime/core/runtime.ts", ts: true },
  // TS only: the seal of a wrapped run gave the run notes left open their default mark, before the session ends
  { point: "seal.notes-marked", family: "seal.notes-marked", package: "packages/pf-engine/src/runtime/core", file: "packages/pf-engine/src/runtime/core/runtime.ts", ts: true },
  // TS only: the run summary of the end being sent was written, before that end
  { point: "seal.summary-written", family: "seal.summary-written", package: "packages/pf-engine/src/runtime/core", file: "packages/pf-engine/src/runtime/core/runtime.ts", ts: true },
  // a release (supersede) between its two durable writes, the event and the dropped record: the next start must still show the event
  { point: "supersede.between", family: "supersede.between", package: "packages/pf-engine/src/runtime/core", file: "packages/pf-engine/src/runtime/core/runtime.ts", ts: true },
  // TS only: an installed lane being swapped for the release's, its old directory set aside and the new one not yet in place
  { point: "installed.lane-swapping", family: "installed.lane-swapping", package: "packages/pf-core/src/workflow", file: "packages/pf-core/src/workflow/installed.ts", ts: true },
  // TS only: a lane publish froze after its briefs, before the header and the pin — a kill -9 test of an interrupted factory sync
  { point: "lane.briefs-published", family: "lane.briefs-published", package: "packages/workflow", file: "packages/workflow/src/service/index.ts", ts: true },
  // TS only: a workspace lane save appended its version, before its published directory is swapped in
  { point: "lane.version-appended", family: "lane.version-appended", package: "packages/workflow", file: "packages/workflow/src/service/index.ts", ts: true },
  // TS only: a workspace lane rename published the new directory, before the old directory is removed
  { point: "lane.rename-published", family: "lane.rename-published", package: "packages/workflow", file: "packages/workflow/src/service/index.ts", ts: true },
];
