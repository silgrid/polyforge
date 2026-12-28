// carries: tools/aihub-backup.sh
package test

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

const backupName = "aihub-backup-v0.3.0-dev.1-20261228T000000Z"

func aihubBackup(t *testing.T, onServer string) (out string, err error, local string) {
	t.Helper()
	w := t.TempDir()
	server := filepath.Join(w, "srv", backupName)
	local = filepath.Join(w, "copies")
	wf(t, filepath.Join(w, "bin", "ssh"), `#!/bin/sh
while [ "$1" != aihub-host ]; do shift; done
shift
case "$1" in python3) cd "$FAKE_SERVER" && sh -c "$FAKE_AFTER_COPY" ;; esac
exec sh -c "$*"
`, 0o755)
	wf(t, filepath.Join(server, "memory", "m1", "a.md"), "a memory\n", 0o644)
	wf(t, filepath.Join(local, "aihub-backup-v0.2.9-20261201T000000Z", "aihub.db"), "an older copy", 0o644)
	py := "import sqlite3, sys\nc = sqlite3.connect(sys.argv[1])\nc.execute('create table memories(id integer, content text)')\nc.executemany('insert into memories values (?, ?)', [(i, 'x' * 500) for i in range(100)])\nc.commit()"
	if b, err := exec.Command("python3", "-I", "-c", py, filepath.Join(server, "aihub.db")).CombinedOutput(); err != nil {
		t.Fatalf("fixture: %v\n%s", err, b)
	}
	before, after, _ := strings.Cut(onServer, "|")
	if b, err := exec.Command("sh", "-c", "cd \"$1\" && "+before, "sh", server).CombinedOutput(); err != nil {
		t.Fatalf("%s: %v\n%s", before, err, b)
	}
	cmd := exec.Command("sh", "../tools/aihub-backup.sh", "aihub-host:"+server, local)
	cmd.Env = append(os.Environ(), "PATH="+filepath.Join(w, "bin")+":"+os.Getenv("PATH"), "FAKE_SERVER="+server, "FAKE_AFTER_COPY="+after)
	b, err := cmd.CombinedOutput()
	if old, _ := os.ReadFile(filepath.Join(local, "aihub-backup-v0.2.9-20261201T000000Z", "aihub.db")); string(old) != "an older copy" {
		t.Errorf("the older local copy changed: %q", old)
	}
	return string(b), err, local
}

func TestAihubBackupCopiesAndChecks(t *testing.T) {
	out, err, local := aihubBackup(t, "true|true")
	if err != nil || !strings.HasPrefix(out, "ok: ") || !strings.Contains(out, "2 files equal") {
		t.Fatalf("want one ok line, got %v\n%s", err, out)
	}
	if b, _ := os.ReadFile(filepath.Join(local, backupName, "memory", "m1", "a.md")); string(b) != "a memory\n" {
		t.Errorf("the memory file was not copied: %q", b)
	}
}

func TestAihubBackupNamesTheFileThatDiffers(t *testing.T) {
	out, err, _ := aihubBackup(t, "true|echo changed >memory/m1/a.md")
	if exitCode(err) != 1 || !strings.Contains(out, "in: memory/m1/a.md \n") {
		t.Fatalf("want exit 1 naming memory/m1/a.md only, got %v\n%s", err, out)
	}
}

func TestAihubBackupRefusesADamagedDatabase(t *testing.T) {
	out, err, _ := aihubBackup(t, "dd if=/dev/zero of=aihub.db bs=4096 seek=2 count=3 conv=notrunc|true")
	if exitCode(err) != 1 || !strings.Contains(out, "aihub.db is damaged") {
		t.Fatalf("want exit 1 naming the damaged aihub.db, got %v\n%s", err, out)
	}
}
