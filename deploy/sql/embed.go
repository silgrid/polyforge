// Package deploysql embeds the AIHub schema migrations — every
// deploy/sql/<version>/ directory (probe.sql, upgrade.sql, rollback.sql
// and the optional expected_deltas) — into the pf binary (polyforge#286,
// the host's built-in AIHub, P0 G2).
//
// The directories have two executors and one source: .polyforge/deploy.sh
// applies them to a deployed AIHub inside its switch window, and
// `pf aihub migrate` (internal/aihub/migrate.go) applies the embedded
// copies to a store `pf aihub init` created, which records the versions it
// carries in its schema.json. go:embed cannot reach a parent directory, so
// the embedding sits here, beside the directories.
//
// A version directory at or above the built-in floor (v0.3.0) is never
// deleted: a store records it, and a binary that no longer embeds it
// reads that store as newer than itself (aihub-schema-newer) and refuses
// to start on it. A new version line (v1.x) needs the executor taught
// first: a directory name it cannot classify fails `pf aihub migrate` and
// the start gate (internal/aihub/migrate.go), and deploy.sh's VLINE_AWK
// ranks a v1.x below v0.2 until its line mapping is deleted.
package deploysql

import "embed"

// FS carries every deploy/sql/<version>/ directory, as named in the repo.
//
//go:embed v*
var FS embed.FS
