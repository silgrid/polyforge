// carries: .polyforge/deploy.sh, test/deploy_dev_channel_test.go
package test

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

const devRunID = "sha256:f99f7c4aa535c627149aae7b638471755e45e9d5adc3734feb0ce9eb3665e911"

func (d *deployWorld) setRunningID(id string) {
	f := filepath.Join(d.w, "dk-server", "img", "aihub-app_aihub")
	b, err := os.ReadFile(f)
	if err != nil {
		d.t.Fatal(err)
	}
	lines := strings.SplitN(string(b), "\n", 2)
	wf(d.t, f, id+"\n"+lines[1], 0o644)
}

func newDevDeployWorld(t *testing.T, sql, oldShape bool) *deployWorld {
	t.Helper()
	d := newDeployWorld(t, "v0.3.0-dev.25")
	d.setRunningID(devRunID)
	d.git("tag", "v0.3.0-dev.25")
	if sql {
		dir := filepath.Join(d.repo, "deploy", "sql", "v0.3.0")
		wf(t, filepath.Join(dir, "upgrade.sql"), testUpgradeSQL, 0o644)
		wf(t, filepath.Join(dir, "rollback.sql"), testRollbackSQL, 0o644)
		wf(t, filepath.Join(dir, "probe.sql"), testProbeSQL, 0o644)
		d.git("add", "-A")
		d.git("commit", "-q", "-m", "sql v0.3.0")
	}
	d.release("v0.3.0-dev.30")
	if err := os.RemoveAll(filepath.Join(d.repo, "deploy", "sql")); err != nil {
		t.Fatal(err)
	}
	if oldShape {
		d.addProjectsColumn("identifier_hash")
	}
	return d
}

func (d *deployWorld) addProjectsColumn(col string) {
	d.t.Helper()
	py := "import sqlite3, sys\nc = sqlite3.connect(sys.argv[1])\nc.execute('ALTER TABLE projects ADD COLUMN %s TEXT' % sys.argv[2])\nc.commit()"
	if out, err := exec.Command("python3", "-I", "-c", py, d.dbPath(), col).CombinedOutput(); err != nil {
		d.t.Fatalf("fixture column: %v\n%s", err, out)
	}
}

func TestDeployDevRunningTaggedUpgrades(t *testing.T) {
	d := newDevDeployWorld(t, false, false)
	out, err := d.run("", "v0.3.0-dev.30", "--dry-run")
	if err != nil {
		t.Fatalf("dry-run failed: %v\n%s", err, out)
	}
	if !strings.Contains(out, "upgrade SQL: none") {
		t.Errorf("dry-run lacks the SQL plan:\n%s", out)
	}
	d.assertNothingMutated("v0.3.0-dev.25")
	out, err = d.run("", "v0.3.0-dev.30", "--confirm", "v0.3.0-dev.30")
	if err != nil {
		t.Fatalf("deploy failed: %v\n%s", err, out)
	}
	if got, want := lastLine(out), "deployed=v0.3.0-dev.30 previous=v0.3.0-dev.25"; got != want {
		t.Errorf("last line = %q, want %q", got, want)
	}
	if !strings.Contains(out, "reused the running container's image "+devRunID) {
		t.Errorf("the rollback image must be the reused running image:\n%s", out)
	}
	if !strings.Contains(d.composeText(), "image: polyforge/aihub:v0.3.0-dev.30") {
		t.Errorf("compose not on dev.30:\n%s", d.composeText())
	}
}

func TestDeployDevForeignLineAndRetiredFlag(t *testing.T) {
	d := newDevDeployWorld(t, false, false)
	out, err := d.run("", "v0.3.0-dev.30", "--dry-run", "--running-image", devRunID)
	if exitCode(err) != 2 || !strings.Contains(out, "unknown flag --running-image") {
		t.Fatalf("want exit 2 naming the unknown flag, got %v\n%s", err, out)
	}
	if d.logOf("log-ssh") != "" {
		t.Errorf("a usage error reached the server:\n%s", d.logOf("log-ssh"))
	}
}

func TestDeployDevReleaseRecordIsTheTag(t *testing.T) {
	d := newDeployWorld(t, "v0.3.0-dev.30")
	d.setRunningID(devRunID)
	wf(t, filepath.Join(d.w, "dk-server", "img", "polyforge_aihub_v0.3.0-dev.30"), devRunID+"\nv0.3.0-dev.30\n\naihub\n", 0o644)
	d.release("v0.3.0-dev.30", "v0.3.0-dev.31", "v0.3.0-dev.29")
	out, err := d.run("", "v0.3.0-dev.29", "--dry-run")
	if exitCode(err) != 1 || !strings.Contains(out, "OLDER than the running v0.3.0-dev.30") {
		t.Fatalf("a dev downgrade must be refused, got %v\n%s", err, out)
	}
	out, err = d.run("", "v0.3.0-dev.31", "--confirm", "v0.3.0-dev.31")
	if err != nil {
		t.Fatalf("deploy over a released dev version failed: %v\n%s", err, out)
	}
	if got, want := lastLine(out), "deployed=v0.3.0-dev.31 previous=v0.3.0-dev.30"; got != want {
		t.Errorf("last line = %q, want %q", got, want)
	}
	if !strings.Contains(out, "rollback image polyforge/aihub:v0.3.0-dev.30 already exists and reports v0.3.0-dev.30\n") {
		t.Errorf("the rollback image must be the tag already on the server:\n%s", out)
	}
}

func TestDeployDateFormDevRunningTag(t *testing.T) {
	const running = "v0.3.0-dev.20261217.1"
	t.Run("tagged upgrades to the stable release", func(t *testing.T) {
		d := newDeployWorld(t, running)
		d.setRunningID(devRunID)
		d.git("tag", running)
		d.release("v0.3.0")
		out, err := d.run("", "v0.3.0", "--dry-run")
		if err != nil || strings.Contains(out, "OLDER") || strings.Contains(out, "foreign version line") {
			t.Fatalf("a tagged date-form dev running version must be recognized as a pre-release: %v\n%s", err, out)
		}
	})
}

func TestDeployDevCoreSQLIsAProbedCandidate(t *testing.T) {
	t.Run("dry-run names it", func(t *testing.T) {
		d := newDevDeployWorld(t, true, false)
		out, err := d.run("", "v0.3.0-dev.30", "--dry-run")
		if err != nil || !strings.Contains(out, "upgrade SQL candidates (dry-run - the probes run at deploy time): v0.3.0") {
			t.Fatalf("dry-run must name v0.3.0 as a candidate: %v\n%s", err, out)
		}
	})
	t.Run("applied: skipped", func(t *testing.T) {
		d := newDevDeployWorld(t, true, false)
		out, err := d.run("", "v0.3.0-dev.30", "--confirm", "v0.3.0-dev.30")
		if err != nil {
			t.Fatalf("deploy failed: %v\n%s", err, out)
		}
		if !strings.Contains(out, "upgrade SQL v0.3.0: already applied (probe) - skipped") || !strings.Contains(out, "upgrade SQL:    none") {
			t.Fatalf("an applied core dir must be skipped:\n%s", out)
		}
	})
	t.Run("not applied: run in the window", func(t *testing.T) {
		d := newDevDeployWorld(t, true, true)
		out, err := d.run("", "v0.3.0-dev.30", "--confirm", "v0.3.0-dev.30")
		if err != nil {
			t.Fatalf("deploy failed: %v\n%s", err, out)
		}
		if !strings.Contains(out, "upgrade SQL:    applied v0.3.0") || dbHasColumn(t, d.dbPath()) {
			t.Fatalf("the core dir's upgrade must run in the window:\n%s", out)
		}
	})
}

func TestDeployPruneNeedsConfirmation(t *testing.T) {
	for name, extra := range map[string][]string{
		"none named":     nil,
		"only one named": {"--confirm-prune", "aihub-backup-v2.0.0-20260101T000000Z"},
		"only two named": {"--confirm-prune", "aihub-backup-v2.0.0-20260101T000000Z,aihub-backup-v2.1.0-20260201T000000Z"},
	} {
		t.Run(name, func(t *testing.T) {
			d, srv := retentionWorld(t)
			before := strings.Join(dirNames(t, srv), " ")
			beforeCompose := d.composeText()
			out, err := d.run("", append([]string{"v2.3.0", "--confirm", "v2.3.0"}, extra...)...)
			if exitCode(err) != 1 || !strings.Contains(out, "REFUSED: this deploy would delete backup(s)") ||
				!strings.Contains(out, "aihub-backup-v2.2.0-20260301T000000Z") || !strings.Contains(out, "--confirm-prune "+retentionPrune) ||
				!strings.Contains(out, "write all to") {
				t.Fatalf("want exit 1 naming the backups, the flag and the keep file, got %v\n%s", err, out)
			}
			if after := strings.Join(dirNames(t, srv), " "); after != before {
				t.Errorf("a refused deploy changed the backup dirs:\n%s\n%s", before, after)
			}
			if afterCompose := d.composeText(); afterCompose != beforeCompose {
				t.Errorf("a refused deploy changed compose:\n%s\n%s", beforeCompose, afterCompose)
			}
			if dl := d.logOf("log-docker"); strings.Contains(dl, "stop") {
				t.Errorf("a refused deploy stopped the service:\n%s", dl)
			}
			if m := d.serverDockerMutations(); len(m) != 0 || strings.Contains(d.sshLog(), "flock -n") {
				t.Errorf("a refused deploy touched the server: %v\n%s", m, d.sshLog())
			}
		})
	}
	t.Run("a name that is no backup dir", func(t *testing.T) {
		d := newReadyWorld(t)
		out, err := d.run("", "v2.3.0", "--confirm", "v2.3.0", "--confirm-prune", "../data")
		if exitCode(err) != 2 {
			t.Fatalf("want exit 2, got %v\n%s", err, out)
		}
	})
}

func (d *deployWorld) keep(n string) {
	wf(d.t, filepath.Join(d.w, "srv", "compose", ".deploy.keep"), n+"\n", 0o644)
}

func TestDeployBackupKeep(t *testing.T) {
	t.Run("all", func(t *testing.T) {
		d, srv := retentionWorld(t)
		d.keep("all")
		out, err := d.run("", "v2.3.0", "--confirm", "v2.3.0")
		if err != nil {
			t.Fatalf("deploy failed: %v\n%s", err, out)
		}
		names := strings.Join(dirNames(t, srv), " ")
		for _, kept := range []string{"aihub-backup-v2.0.0-20260101T000000Z", "aihub-backup-v2.1.0-20260201T000000Z",
			"aihub-backup-v2.2.0-20260301T000000Z"} {
			if !strings.Contains(names, kept) {
				t.Errorf("BACKUP_KEEP=all lost %s: %s", kept, names)
			}
		}
		if !strings.Contains(out, "this deploy deletes no backup (keep every verified aihub-backup-* dir (BACKUP_KEEP=all))") || strings.Contains(out, "retention: pruned") {
			t.Errorf("BACKUP_KEEP=all must plan and do no prune:\n%s", out)
		}
	})
	t.Run("5", func(t *testing.T) {
		d, srv := retentionWorld(t)
		d.keep("5")
		out, err := d.run("", "v2.3.0", "--confirm", "v2.3.0")
		if err != nil {
			t.Fatalf("deploy failed: %v\n%s", err, out)
		}
		if strings.Contains(out, "retention: pruned") || !strings.Contains(strings.Join(dirNames(t, srv), " "), "aihub-backup-v2.0.0-20260101T000000Z") {
			t.Errorf("BACKUP_KEEP=5 must keep 4 old + this one:\n%s", out)
		}
	})
	t.Run("2 with its confirmation", func(t *testing.T) {
		d, srv := retentionWorld(t)
		d.keep("2")
		names := "aihub-backup-v2.0.0-20260101T000000Z,aihub-backup-v2.1.0-20260201T000000Z,aihub-backup-v2.2.0-20260301T000000Z"
		out, err := d.run("", "v2.3.0", "--confirm", "v2.3.0", "--confirm-prune", names)
		if err != nil {
			t.Fatalf("deploy failed: %v\n%s", err, out)
		}
		got := strings.Join(dirNames(t, srv), " ")
		if strings.Contains(got, "aihub-backup-v2.2.0-20260301T000000Z") || !strings.Contains(got, "aihub-backup-v1.9.0-20260401T000000Z") {
			t.Errorf("BACKUP_KEEP=2 must keep the newest old one and this run's: %s\n%s", got, out)
		}
	})
	t.Run("3 with its confirmation", func(t *testing.T) {
		d, srv := retentionWorld(t)
		d.keep("3")
		names := "aihub-backup-v2.0.0-20260101T000000Z,aihub-backup-v2.1.0-20260201T000000Z"
		out, err := d.run("", "v2.3.0", "--confirm", "v2.3.0", "--confirm-prune", names)
		if err != nil {
			t.Fatalf("deploy failed: %v\n%s", err, out)
		}
		got := strings.Join(dirNames(t, srv), " ")
		for _, gone := range []string{"aihub-backup-v2.0.0-20260101T000000Z", "aihub-backup-v2.1.0-20260201T000000Z"} {
			if strings.Contains(got, gone) {
				t.Errorf("BACKUP_KEEP=3 left %s: %s", gone, got)
			}
		}
		for _, kept := range []string{"aihub-backup-v2.2.0-20260301T000000Z", "aihub-backup-v1.9.0-20260401T000000Z",
			"aihub-backup-v2.2.1-"} {
			if !strings.Contains(got, kept) {
				t.Errorf("BACKUP_KEEP=3 lost %s: %s", kept, got)
			}
		}
	})
	t.Run("1 with its confirmation", func(t *testing.T) {
		d, srv := retentionWorld(t)
		d.keep("1")
		names := retentionPrune + ",aihub-backup-v1.9.0-20260401T000000Z"
		out, err := d.run("", "v2.3.0", "--confirm", "v2.3.0", "--confirm-prune", names)
		if err != nil {
			t.Fatalf("deploy failed: %v\n%s", err, out)
		}
		got := strings.Join(dirNames(t, srv), " ")
		for _, gone := range []string{"aihub-backup-v2.0.0-20260101T000000Z", "aihub-backup-v2.1.0-20260201T000000Z",
			"aihub-backup-v2.2.0-20260301T000000Z", "aihub-backup-v1.9.0-20260401T000000Z"} {
			if strings.Contains(got, gone) {
				t.Errorf("BACKUP_KEEP=1 left %s: %s", gone, got)
			}
		}
		if !strings.Contains(got, "aihub-backup-v2.2.1-") {
			t.Errorf("BACKUP_KEEP=1 lost this run's backup: %s\n%s", got, out)
		}
	})
	for _, bad := range []string{"0", "x", "-1", "03"} {
		t.Run("bad "+bad, func(t *testing.T) {
			d := newReadyWorld(t)
			d.keep(bad)
			out, err := d.run("", "v2.3.0", "--dry-run")
			if exitCode(err) != 2 || !strings.Contains(out, "BACKUP_KEEP must be all or a whole number") ||
				!strings.Contains(out, ".deploy.keep") {
				t.Fatalf("want exit 2 naming .deploy.keep, got %v\n%s", err, out)
			}
			if d.logOf("log-ssh") != "" {
				t.Errorf("a usage error reached the server:\n%s", d.logOf("log-ssh"))
			}
		})
	}
}

func TestDeployPlanNamesAIHubSnapshots(t *testing.T) {
	seed := func(d *deployWorld) string {
		dir := filepath.Join(d.w, "srv", "data", "aihub", "backups")
		for _, n := range []string{
			"aihub-2026-10-22T01_00_00Z.db", "aihub-2026-10-22T02_00_00Z.db",
			"aihub-2026-11-01T00_00_00.5Z.db", "aihub-2026-12-01T00_00_00Z.db",
			"aihub-manual-copy.db", "notes.txt",
		} {
			wf(t, filepath.Join(dir, n), "x\n", 0o644)
		}
		return dir
	}
	t.Run("default keep", func(t *testing.T) {
		d := newDevDeployWorld(t, false, false)
		dir := seed(d)
		out, err := d.run("", "v0.3.0-dev.30", "--dry-run")
		if err != nil {
			t.Fatalf("dry-run failed: %v\n%s", err, out)
		}
		want := "removes at its next database backup (keeps the newest 3, the AIHub default; this deploy runs none): aihub-2026-10-22T02_00_00Z.db aihub-2026-10-22T01_00_00Z.db"
		if !strings.Contains(out, want) {
			t.Fatalf("plan lacks %q:\n%s", want, out)
		}
		if ents, _ := os.ReadDir(dir); len(ents) != 6 {
			t.Errorf("the dry-run touched the snapshots: %d entries left", len(ents))
		}
	})
	t.Run("the compose file's keep", func(t *testing.T) {
		d := newDevDeployWorld(t, false, false)
		seed(d)
		cf := filepath.Join(d.w, "srv", "compose", "docker-compose.yml")
		wf(t, cf, strings.Replace(d.composeText(), "    ports:\n", "    command: [\"--backup-keep\", \"5\"]\n    ports:\n", 1), 0o644)
		out, err := d.run("", "v0.3.0-dev.30", "--dry-run")
		if err != nil {
			t.Fatalf("dry-run failed: %v\n%s", err, out)
		}
		if !strings.Contains(out, "keeps the newest 5, the aihub service's --backup-keep") || !strings.Contains(out, "this deploy runs none): nothing") {
			t.Fatalf("plan must use the compose file's --backup-keep:\n%s", out)
		}
	})
}

func TestDeployPruneOnlyTheConfirmedPlan(t *testing.T) {
	d, srv := retentionWorld(t)
	late := filepath.Join(srv, "aihub-backup-v1.0.0-20250601T000000Z")
	d.env = append(d.env, "FAKE_ON_CP_SEED="+late)
	out, err := d.run("", "v2.3.0", "--confirm", "v2.3.0", "--confirm-prune", retentionPrune)
	if err != nil {
		t.Fatalf("deploy failed: %v\n%s", err, out)
	}
	if _, err := os.Stat(late); err != nil {
		t.Fatalf("a backup outside the confirmed plan was deleted: %v\n%s", err, out)
	}
	if !strings.Contains(out, "retention: kept on the server, not in the plan --confirm-prune named: aihub-backup-v1.0.0-20250601T000000Z") {
		t.Errorf("the kept late backup must be named:\n%s", out)
	}
	if strings.Contains(strings.Join(dirNames(t, srv), " "), "aihub-backup-v2.0.0-20260101T000000Z") {
		t.Errorf("the confirmed prune did not run:\n%s", out)
	}
}
