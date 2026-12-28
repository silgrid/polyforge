//go:build aihub_testsql

package aihub

// A store this tag's build migrated must never reach a real host.

import (
	"io/fs"
	"testing/fstest"
)

// Far above any real version, so it is applied last.
const testSQLVersion = "v0.999.0"

const testSQLProbe = `-- aihub_testsql's probe: 0 = applied (the marker table exists), 1 = apply.
SELECT CASE WHEN (SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'aihub_testsql_marker') = 1 THEN 0 ELSE 1 END;
`

const testSQLUpgrade = `-- aihub_testsql's upgrade: one new, empty table; no existing table or row changes.
CREATE TABLE aihub_testsql_marker (id INTEGER PRIMARY KEY, note TEXT NOT NULL);
`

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
