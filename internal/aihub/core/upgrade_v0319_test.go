package core

// carries: deploy/sql/<sqlVer0319>/upgrade.sql, deploy/sql/<sqlVer0319>/probe.sql, deploy/sql/<sqlVer0319>/rollback.sql, internal/aihub/core/store.go, internal/aihub/core/messaging_images.go, internal/aihub/core/upgrade_v0319_test.go

// upgrade_v0319_test.go — the chat images window SQL (deploy/sql,
// sqlVer0319) on a populated database of the schema before it: every row
// survives both ways, the upgraded shape is the Core DDL's, the rollback
// takes the image rows alone and leaves a store the older schema's code
// reads, and a binary that opened the store first leaves the window nothing.

import (
	"bytes"
	"database/sql"
	"os"
	"path/filepath"
	"testing"

	"github.com/silgrid/polyforge/internal/common/api"
)

func v0319Fixture(t *testing.T) (string, *sql.DB) {
	t.Helper()
	dataDir, raw := v0318Fixture(t)
	applySQLText(t, raw, loadSQLFileOf(t, sqlVer0318, "upgrade.sql"))
	v0318Round(t, raw)
	return dataDir, raw
}

// v0319Table answers message_images' definition, "" when there is none.
func v0319Table(t *testing.T, db *sql.DB) string {
	t.Helper()
	var stmt string
	err := db.QueryRow(`SELECT COALESCE((SELECT sql FROM sqlite_master WHERE type='table' AND name='message_images'), '')`).Scan(&stmt)
	if err != nil {
		t.Fatal(err)
	}
	return stmt
}

func TestV0319ProbeUpgradeRollbackRoundTrip(t *testing.T) {
	_, raw := v0319Fixture(t)
	rows, shape := v0318Rows(t, raw), v0318Shape(t, raw)
	unchanged := func(when string) {
		t.Helper()
		if got := v0318Rows(t, raw); got != rows {
			t.Fatalf("chat rows %s:\n%s\nwant\n%s", when, got, rows)
		}
		if got := v0318Shape(t, raw); got != shape {
			t.Fatalf("the other chat tables %s:\n%s\nwant\n%s", when, got, shape)
		}
		v030FKClean(t, raw)
	}
	if got := sqlProbe(t, raw, sqlVer0319); got != 1 {
		t.Fatalf("probe before the upgrade = %d, want 1", got)
	}
	up := loadSQLFileOf(t, sqlVer0319, "upgrade.sql")
	fresh, err := Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer fresh.Close()
	for _, round := range []string{"after the upgrade", "after the upgrade that follows a rollback"} {
		if err := w174ApplyTx(t, raw, up); err != nil {
			t.Fatal(err)
		}
		if got := sqlProbe(t, raw, sqlVer0319); got != 0 {
			t.Fatalf("probe %s = %d, want 0", round, got)
		}
		if got, want := v0319Table(t, raw), v0319Table(t, fresh.DB); got != want || want == "" {
			t.Fatalf("message_images %s:\n%s\nwant the Core DDL's\n%s", round, got, want)
		}
		unchanged(round)
		if _, err := raw.Exec(`INSERT INTO message_images(id, message_id, position, mime, size) VALUES ('img_1','msg_5',0,'image/png',9)`); err != nil {
			t.Fatal(err)
		}
		rollbackThrough(t, raw, sqlVer0319)
		if got := sqlProbe(t, raw, sqlVer0319); got != 1 || v0319Table(t, raw) != "" {
			t.Fatalf("probe after the rollback = %d, want 1 and no table", got)
		}
		unchanged("after the rollback")
	}
}

// The Go executor (pf aihub migrate's) applies the version once, and a group
// of the older store then takes an image, whose row goes with its message.
func TestV0319GoExecutorThenAnImageInAnOldGroup(t *testing.T) {
	dataDir, raw := v0319Fixture(t)
	if err := raw.Close(); err != nil {
		t.Fatal(err)
	}
	v, err := LoadSQLVersion(os.DirFS(filepath.Join(repoRoot(t), "deploy", "sql")), sqlVer0319)
	if err != nil {
		t.Fatal(err)
	}
	if applied, err := MigrateVersion(dataDir, v); err != nil || !applied {
		t.Fatalf("migrate: applied %v, %v", applied, err)
	}
	if applied, err := MigrateVersion(dataDir, v); err != nil || applied {
		t.Fatalf("a second migrate: applied %v, %v (want skipped)", applied, err)
	}
	env := newEnvAt(t, dataDir)
	env.Admin.DataDir = dataDir
	png := []byte("\x89PNG\r\n\x1a\nold group")
	sent, err := env.Admin.Send("u-bob", api.SendMessage{ConversationID: "conv_g", Text: "图", ReplyTo: "msg_5",
		Images: []api.SendMessageImage{{Mime: "image/png", Data: png}}})
	if err != nil || len(sent.Images) != 1 {
		t.Fatalf("a send to the upgraded group: %+v %v", sent, err)
	}
	if _, got, err := env.Admin.ReadImage("u-alice", sent.ID, sent.Images[0].ID, false); err != nil || !bytes.Equal(got, png) {
		t.Fatalf("the image reads back as %q %v", got, err)
	}
	if _, err := env.DB.Exec(`DELETE FROM messages WHERE id=?1`, sent.ID); err != nil {
		t.Fatal(err)
	}
	if n := countOf(t, env, "SELECT COUNT(*) FROM message_images"); n != 0 {
		t.Fatalf("%d image rows outlive their message", n)
	}
}

func TestV0319BinaryOpeningTheStoreFirstLeavesTheWindowNothing(t *testing.T) {
	dataDir, raw := v0319Fixture(t)
	if err := raw.Close(); err != nil {
		t.Fatal(err)
	}
	db, err := Open(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if got := sqlProbe(t, db.DB, sqlVer0319); got != 0 {
		t.Fatalf("probe after Open = %d, want 0", got)
	}
}
