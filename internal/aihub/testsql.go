//go:build aihub_testsql

package aihub

// testsql.go — the aihub_testsql build tag (the built-in
// AIHub's data-safety acceptance). Built with the tag, cmd/aihub embeds
// one deploy/sql version more than the same tree's default build: its
// main package (cmd/aihub/testsql.go, the same tag) calls
// UseTestSQLVersion at init, which appends testSQLVersion to embeddedSQL
// (migrate.go's seam). So `go build -tags aihub_testsql ./cmd/aihub` is
// hub B, one schema version ahead of the default build A, and an
// A → B → A round trip (migrate, then roll back to A, which refuses B's
// store aihub-schema-newer until the snapshot is restored) can be run
// again at will — testsql_test.go does, with both binaries built. This
// package's own tests keep the default embedded set under the tag too:
// only the binary changes.
//
// Only tests and acceptance runs build with the tag: no release, deploy
// or Bundle build passes it (Makefile, tools/release, .polyforge), and a
// default build's embeddedSQL stays deploy/sql itself (the round trip's A
// records no test version). A store B migrated must never reach a real
// host: no A embeds testSQLVersion, so every A refuses that store.
//
// Reach: none of its own — it only adds a version to what `pf aihub
// migrate` and the start gate read; no route, no listener, nothing a step
// agent can call.

import (
	"io/fs"
	"testing/fstest"
)

// testSQLVersion is the test-only version: v0.<minor>.<patch>, so the
// executor owns it (builtinVersionKey), and far above any real version, so
// it is applied last. Not v0.99.0 (provenance-ok: cross-file fixture
// version): tests write that one as a version no build embeds.
const testSQLVersion = "v0.999.0"

// testSQLProbe answers 0 once the store carries the marker table.
const testSQLProbe = `-- aihub_testsql's probe: 0 = applied (the marker table exists), 1 = apply.
SELECT CASE WHEN (SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'aihub_testsql_marker') = 1 THEN 0 ELSE 1 END;
`

// testSQLUpgrade adds the marker table and changes no existing row.
const testSQLUpgrade = `-- aihub_testsql's upgrade: one new, empty table; no existing table or row changes.
CREATE TABLE aihub_testsql_marker (id INTEGER PRIMARY KEY, note TEXT NOT NULL);
`

// UseTestSQLVersion adds testSQLVersion to the embedded migrations; called
// once, at the start of the process, before any store is opened.
func UseTestSQLVersion() {
	embeddedSQL = withTestSQLVersion(embeddedSQL)
}

// withTestSQLVersion answers base with testSQLVersion's directory added at
// its root (its probe.sql and upgrade.sql).
func withTestSQLVersion(base fs.FS) fs.FS {
	m := fstest.MapFS{}
	if err := fs.WalkDir(base, ".", func(path string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return err
		}
		raw, err := fs.ReadFile(base, path)
		if err != nil {
			return err
		}
		m[path] = &fstest.MapFile{Data: raw}
		return nil
	}); err != nil {
		panic("aihub_testsql: copy the embedded deploy/sql: " + err.Error())
	}
	m[testSQLVersion+"/probe.sql"] = &fstest.MapFile{Data: []byte(testSQLProbe)}
	m[testSQLVersion+"/upgrade.sql"] = &fstest.MapFile{Data: []byte(testSQLUpgrade)}
	return m
}
