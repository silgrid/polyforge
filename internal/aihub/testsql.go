//go:build aihub_testsql

package aihub

// A build with the aihub_testsql tag embeds one deploy/sql version more than the
// default build, so the round trip migrate, roll back, restore the snapshot can be
// run with two real binaries. Only the binary changes: this package's own tests
// keep the default set under the tag too.
//
// No release, deploy or Bundle build passes the tag. A store it migrated must never
// reach a real host: every default build refuses it as newer.

import (
	"io/fs"
	"testing/fstest"
)

// testSQLVersion is far above any real version, so it is applied last. Not
// v0.99.0 (provenance-ok: cross-file fixture version): tests write that one as a
// version no build embeds.
const testSQLVersion = "v0.999.0"

const testSQLProbe = `-- aihub_testsql's probe: 0 = applied (the marker table exists), 1 = apply.
SELECT CASE WHEN (SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'aihub_testsql_marker') = 1 THEN 0 ELSE 1 END;
`

const testSQLUpgrade = `-- aihub_testsql's upgrade: one new, empty table; no existing table or row changes.
CREATE TABLE aihub_testsql_marker (id INTEGER PRIMARY KEY, note TEXT NOT NULL);
`

// UseTestSQLVersion must be called once, before any store is opened.
func UseTestSQLVersion() {
	embeddedSQL = withTestSQLVersion(embeddedSQL)
}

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
