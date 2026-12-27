// carries: .polyforge/deploy.sh, test/deploy_dev_channel_test.go
package test

// Fake-environment tests for .polyforge/deploy.sh and the dev channel
// (D30-DEPLOYFIX): a running dev build is recognized
// by its tag (one without a release record is refused); a dev target's core
// deploy/sql dir is a probe-judged candidate; a backup is deleted only when
// --confirm-prune names it (BACKUP_KEEP=all keeps every one); the plan names
// the AIHub snapshots a v0.3.0-dev.30+ AIHub would remove at its next
// database backup. Same world as deploy_image_test.go: nothing real is touched.

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

// devRunID is the running dev.25 container's image ID in these worlds.
const devRunID = "sha256:f99f7c4aa535c627149aae7b638471755e45e9d5adc3734feb0ce9eb3665e911"

// setRunningID rewrites the running container's image ID (line 1 of its
// fake image file), keeping its version and layout.
func (d *deployWorld) setRunningID(id string) {
	f := filepath.Join(d.w, "dk-server", "img", "aihub-app_aihub")
	b, err := os.ReadFile(f)
	if err != nil {
		d.t.Fatal(err)
	}
	lines := strings.SplitN(string(b), "\n", 2)
	wf(d.t, f, id+"\n"+lines[1], 0o644)
}

// newDevDeployWorld: the server runs v0.3.0-dev.25 - image devRunID, its
// tag fetched, no GitHub release and no GHCR image of it here (the
// rollback image is the running image, reused) - and v0.3.0-dev.30 is
// released (tag, release, GHCR image). With sql, the commit tagged v0.3.0-dev.30 carries
// deploy/sql/v0.3.0 (the core release's dir, no tag of its own), removed
// from the working tree afterwards; oldShape gives the fixture db the
// column that dir's upgrade drops (its probe then says "not applied").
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
	d.release("v0.3.0-dev.30", true, digNew, digNew)
	if err := os.RemoveAll(filepath.Join(d.repo, "deploy", "sql")); err != nil {
		t.Fatal(err)
	}
	if oldShape {
		d.addProjectsColumn("identifier_hash")
	}
	return d
}

// addProjectsColumn adds col to the fixture db's projects table.
func (d *deployWorld) addProjectsColumn(col string) {
	d.t.Helper()
	py := "import sqlite3, sys\nc = sqlite3.connect(sys.argv[1])\nc.execute('ALTER TABLE projects ADD COLUMN %s TEXT' % sys.argv[2])\nc.commit()"
	if out, err := exec.Command("python3", "-I", "-c", py, d.dbPath(), col).CombinedOutput(); err != nil {
		d.t.Fatalf("fixture column: %v\n%s", err, out)
	}
}

// TestDeployDevRunningWithoutRecordRefused: a running dev-channel build
// with no tag here is refused - a real deploy and a dry-run alike - naming
// the way out (git fetch --tags, else by hand) and nothing is changed.
func TestDeployDevRunningWithoutRecordRefused(t *testing.T) {
	for name, args := range map[string][]string{
		"real deploy": {"v0.3.0-dev.30", "--confirm", "v0.3.0-dev.30"},
		"dry-run":     {"v0.3.0-dev.30", "--dry-run"},
	} {
		t.Run(name, func(t *testing.T) {
			d := newDevDeployWorld(t, false, false)
			d.git("tag", "-d", "v0.3.0-dev.25") // a build deployed by hand, never released
			out, err := d.run("", args...)
			if exitCode(err) != 1 || !strings.Contains(out, "REFUSED") || !strings.Contains(out, "git fetch --tags") || !strings.Contains(out, "v0.3.0-dev.25") {
				t.Fatalf("want exit 1 + REFUSED naming git fetch --tags, got %v\n%s", err, out)
			}
			d.assertNothingMutated("v0.3.0-dev.25")
		})
	}
}

// TestDeployDevRunningTaggedUpgrades: a running dev build whose tag is
// here upgrades dev.25 -> dev.30 (SemVer pre-release order: an upgrade, no
// --force): the rollback image is the running image, reused (nothing
// built), and the deploy ends on dev.30.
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

// TestDeployDevForeignLineAndRetiredFlag: a foreign line stays foreign, and
// the retired --running-image is an unknown flag (exit 2, nothing read).
func TestDeployDevForeignLineAndRetiredFlag(t *testing.T) {
	t.Run("a foreign line stays foreign", func(t *testing.T) {
		d := newDeployWorld(t, "v0.3.0-gmi.1")
		d.setRunningID(devRunID)
		d.release("v0.3.0-dev.30", true, digNew, digNew)
		out, err := d.run("", "v0.3.0-dev.30", "--confirm", "v0.3.0-dev.30")
		if exitCode(err) != 1 || !strings.Contains(out, "foreign version line") || !strings.Contains(out, "by hand") {
			t.Fatalf("want the foreign-line refusal, got %v\n%s", err, out)
		}
		d.assertNothingMutated("v0.3.0-gmi.1")
	})
	t.Run("--running-image is unknown", func(t *testing.T) {
		d := newDevDeployWorld(t, false, false)
		out, err := d.run("", "v0.3.0-dev.30", "--dry-run", "--running-image", devRunID)
		if exitCode(err) != 2 || !strings.Contains(out, "unknown flag --running-image") {
			t.Fatalf("want exit 2 naming the unknown flag, got %v\n%s", err, out)
		}
		if d.logOf("log-ssh") != "" {
			t.Errorf("a usage error reached the server:\n%s", d.logOf("log-ssh"))
		}
	})
}

// TestDeployDevReleaseRecordIsTheTag: a dev version released by release.sh
// --channel dev carries its tag (and its release), so it is recognized
// like any release; a dev downgrade still needs
// --force.
func TestDeployDevReleaseRecordIsTheTag(t *testing.T) {
	d := newDeployWorld(t, "v0.3.0-dev.30")
	d.setRunningID(devRunID)
	// a deploy by hand left the rollback tag on the server
	wf(t, filepath.Join(d.w, "dk-server", "img", "polyforge_aihub_v0.3.0-dev.30"), devRunID+"\nv0.3.0-dev.30\n\naihub\n", 0o644)
	d.release("v0.3.0-dev.30", true, digOld, digOld)
	d.release("v0.3.0-dev.31", true, digNew, digNew)
	d.release("v0.3.0-dev.29", true, digNew, digNew)
	out, err := d.run("", "v0.3.0-dev.29", "--dry-run")
	if exitCode(err) != 1 || !strings.Contains(out, "OLDER than the running v0.3.0-dev.30") {
		t.Fatalf("a dev downgrade must need --force, got %v\n%s", err, out)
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

// TestDeployDateFormDevRunningTag: a running date-form dev build is recognized by its tag; without one the refusal names the dev-channel build.
func TestDeployDateFormDevRunningTag(t *testing.T) {
	const running = "v0.3.0-dev.20261217.1"
	t.Run("tagged upgrades to the stable release", func(t *testing.T) {
		d := newDeployWorld(t, running)
		d.setRunningID(devRunID)
		d.git("tag", running)
		d.release("v0.3.0", true, digNew, digNew)
		out, err := d.run("", "v0.3.0", "--dry-run")
		if err != nil || strings.Contains(out, "OLDER") || strings.Contains(out, "foreign version line") {
			t.Fatalf("a tagged date-form dev running version must be recognized as a pre-release: %v\n%s", err, out)
		}
	})
	t.Run("no tag names the dev-channel build", func(t *testing.T) {
		d := newDeployWorld(t, running)
		d.setRunningID(devRunID)
		d.release("v0.3.0", true, digNew, digNew)
		out, err := d.run("", "v0.3.0", "--dry-run")
		if exitCode(err) != 1 || !strings.Contains(out, "dev-channel build with no tag "+running) || strings.Contains(out, "foreign version line") {
			t.Fatalf("an untagged date-form dev running version must be named as a dev-channel build: %v\n%s", err, out)
		}
	})
}

// TestDeployDevCoreSQLIsAProbedCandidate: a dev target's core deploy/sql
// dir (v0.3.0 for v0.3.0-dev.30), read from the target's tree, is judged by
// its probe - already applied: skipped, the window runs no SQL; not
// applied: applied in the window. A dry-run names it as a candidate.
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

// TestDeployPruneNeedsConfirmation (owner ruling 2026-12-05): a real deploy
// whose plan deletes backups refuses before any change unless
// --confirm-prune names every one of them - none named, or only some.
func TestDeployPruneNeedsConfirmation(t *testing.T) {
	for name, extra := range map[string][]string{
		"none named":     nil,
		"only one named": {"--confirm-prune", "aihub-backup-v2.0.0-20260101T000000Z"},
	} {
		t.Run(name, func(t *testing.T) {
			d, srv, local := retentionWorld(t)
			before := strings.Join(dirNames(t, srv), " ") + " | " + strings.Join(dirNames(t, local), " ")
			out, err := d.run("", append([]string{"v2.3.0", "--confirm", "v2.3.0"}, extra...)...)
			if exitCode(err) != 1 || !strings.Contains(out, "REFUSED: this deploy would delete backup(s)") ||
				!strings.Contains(out, "aihub-backup-v2.1.0-20260201T000000Z") || !strings.Contains(out, "--confirm-prune "+retentionPrune) ||
				!strings.Contains(out, "BACKUP_KEEP=all") {
				t.Fatalf("want exit 1 naming the backups, the flag and BACKUP_KEEP=all, got %v\n%s", err, out)
			}
			if after := strings.Join(dirNames(t, srv), " ") + " | " + strings.Join(dirNames(t, local), " "); after != before {
				t.Errorf("a refused deploy changed the backup dirs:\n%s\n%s", before, after)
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

// TestDeployBackupKeep: BACKUP_KEEP=all keeps every backup and needs no
// confirmation; BACKUP_KEEP=<N> keeps the newest N; anything else is a
// usage error before any work.
func TestDeployBackupKeep(t *testing.T) {
	t.Run("all", func(t *testing.T) {
		d, srv, _ := retentionWorld(t)
		d.env = append(d.env, "BACKUP_KEEP=all")
		out, err := d.run("", "v2.3.0", "--confirm", "v2.3.0")
		if err != nil {
			t.Fatalf("deploy failed: %v\n%s", err, out)
		}
		names := strings.Join(dirNames(t, srv), " ")
		for _, kept := range []string{"aihub-backup-v2.0.0-20260101T000000Z", "aihub-backup-v2.1.0-20260201T000000Z"} {
			if !strings.Contains(names, kept) {
				t.Errorf("BACKUP_KEEP=all lost %s: %s", kept, names)
			}
		}
		if !strings.Contains(out, "this deploy deletes no backup (keep every verified aihub-backup-* dir (BACKUP_KEEP=all))") || strings.Contains(out, "retention: pruned") {
			t.Errorf("BACKUP_KEEP=all must plan and do no prune:\n%s", out)
		}
	})
	t.Run("5", func(t *testing.T) {
		d, srv, _ := retentionWorld(t)
		d.env = append(d.env, "BACKUP_KEEP=5")
		out, err := d.run("", "v2.3.0", "--confirm", "v2.3.0")
		if err != nil {
			t.Fatalf("deploy failed: %v\n%s", err, out)
		}
		if strings.Contains(out, "retention: pruned") || !strings.Contains(strings.Join(dirNames(t, srv), " "), "aihub-backup-v2.0.0-20260101T000000Z") {
			t.Errorf("BACKUP_KEEP=5 must keep 4 old + this one:\n%s", out)
		}
	})
	t.Run("2 with its confirmation", func(t *testing.T) {
		d, srv, _ := retentionWorld(t)
		d.env = append(d.env, "BACKUP_KEEP=2")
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
	for _, bad := range []string{"0", "x", "-1", "03"} {
		t.Run("bad "+bad, func(t *testing.T) {
			d := newReadyWorld(t)
			d.env = append(d.env, "BACKUP_KEEP="+bad)
			out, err := d.run("", "v2.3.0", "--dry-run")
			if exitCode(err) != 2 || !strings.Contains(out, "BACKUP_KEEP must be all or a whole number") {
				t.Fatalf("want exit 2, got %v\n%s", err, out)
			}
			if d.logOf("log-ssh") != "" {
				t.Errorf("a usage error reached the server:\n%s", d.logOf("log-ssh"))
			}
		})
	}
}

// TestDeployPlanNamesAIHubSnapshots: for a target from v0.3.0-dev.30 on,
// the plan names the AIHub's own snapshots (<data>/backups/aihub-<time>.db)
// its next database backup would remove - beyond the newest --backup-keep, the
// compose file's when it passes one, else 3 - and nothing else in that
// directory; the deploy itself removes none. Older targets name none.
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
	t.Run("an older target names none", func(t *testing.T) {
		d := newDeployWorld(t, "v0.3.0-dev.25")
		d.git("tag", "v0.3.0-dev.25")
		d.release("v0.3.0-dev.29", true, digNew, digNew)
		seed(d)
		out, err := d.run("", "v0.3.0-dev.29", "--dry-run")
		if err != nil {
			t.Fatalf("dry-run failed: %v\n%s", err, out)
		}
		if strings.Contains(out, "AIHub snapshots under") {
			t.Fatalf("a target before v0.3.0-dev.30 has no snapshot retention to name:\n%s", out)
		}
	})
}

// TestDevThirtyFullFlowBothShapes: the dev.30 sequence end to end in the
// fake world - release.sh --channel dev --dry-run (nothing published), then
// --confirm (published), then deploy.sh consuming exactly what it published
// (its aihub-image.digest and SHA256SUMS, its tag) onto both shared AIHub
// shapes running the hand-deployed dev.25: the public one (its own image
// repository polyforge-public/aihub, a verified kit backup due for the
// prune) and gmi (the default image repository, a compose file with a
// service never created). Each: dry-run, then the real deploy.
func TestDevThirtyFullFlowBothShapes(t *testing.T) {
	rw, commit := newDevWorld(t)
	if out, err := rw.run(nil, "--channel", "dev", "--version", devVer, "--commit", commit, "--dry-run"); err != nil {
		t.Fatalf("release dry-run failed: %v\n%s", err, out)
	}
	if p := devPublished(rw.calls()); len(p) > 0 {
		t.Fatalf("the release dry-run published: %v", p)
	}
	if out, err := rw.run(nil, "--channel", "dev", "--version", devVer, "--commit", commit, "--confirm", devVer); err != nil {
		t.Fatalf("release failed: %v\n%s", err, out)
	}
	produced := filepath.Join(rw.fakeRel, devVer)

	type shape struct {
		name, imageRepo string
		prune           bool
	}
	for _, s := range []shape{{"public", "polyforge-public/aihub", true}, {"gmi", "polyforge/aihub", false}} {
		t.Run(s.name, func(t *testing.T) {
			d := newDeployWorld(t, "v0.3.0-dev.25")
			d.setRunningID(devRunID)
			d.git("tag", "v0.3.0-dev.25")
			d.env = append(d.env, "IMAGE_REPO="+s.imageRepo)
			cf := filepath.Join(d.w, "srv", "compose", "docker-compose.yml")
			wf(t, cf, strings.Replace(d.composeText(), "image: polyforge/aihub:v0.3.0-dev.25", "image: "+s.imageRepo+":v0.3.0-dev.25", 1), 0o644)
			// the hand deploy left the rollback tag on the server: the running image
			key := strings.NewReplacer("/", "_", ":", "_").Replace(s.imageRepo + ":v0.3.0-dev.25")
			wf(t, filepath.Join(d.w, "dk-server", "img", key), devRunID+"\nv0.3.0-dev.25\n\naihub\n", 0o644)
			// what release.sh published, as the deployer fetches it
			for _, f := range []string{"aihub-image.digest", "SHA256SUMS"} {
				b, err := os.ReadFile(filepath.Join(produced, f))
				if err != nil {
					t.Fatal(err)
				}
				wf(t, filepath.Join(d.w, "ghrel", devVer, f), string(b), 0o644)
			}
			wf(t, filepath.Join(d.w, "registry", "ghcr.io_silgrid_polyforge-aihub_"+devVer),
				fmt.Sprintf("sha256:id%s\n%s\n%s\naihub\n", devVer, devVer, imageRepoDigest(relFakeDigest)), 0o644)
			d.git("tag", devVer)
			var extra []string
			if s.prune {
				srv := filepath.Join(d.w, "srv", "data")
				seedBackups(t, srv, true, "aihub-backup-v0.2.4-20261125T044510Z",
					"aihub-backup-v0.3.0-dev.23-986fdf0b-20261202T081345Z", "aihub-backup-v0.3.0-dev.23-986fdf0b-20261202T082142Z")
				extra = []string{"--confirm-prune", "aihub-backup-v0.2.4-20261125T044510Z"}
			}
			out, err := d.run("", devVer, "--dry-run")
			if err != nil {
				t.Fatalf("deploy dry-run failed: %v\n%s", err, out)
			}
			for _, want := range []string{"digest " + relFakeDigest + " verified", "upgrade SQL: none",
				"rollback image " + s.imageRepo + ":v0.3.0-dev.25", "dry-run: steps 0-1 ran read-only"} {
				if !strings.Contains(out, want) {
					t.Errorf("deploy dry-run lacks %q:\n%s", want, out)
				}
			}
			if s.prune && !strings.Contains(out, "--confirm-prune aihub-backup-v0.2.4-20261125T044510Z") {
				t.Errorf("the dry-run must name the kit backup it would delete:\n%s", out)
			}
			out, err = d.run("", append([]string{devVer, "--confirm", devVer}, extra...)...)
			if err != nil {
				t.Fatalf("deploy failed: %v\n%s", err, out)
			}
			if got, want := lastLine(out), "deployed="+devVer+" previous=v0.3.0-dev.25"; got != want {
				t.Errorf("last line = %q, want %q", got, want)
			}
			if !strings.Contains(out, "rollback image "+s.imageRepo+":v0.3.0-dev.25 already exists and reports v0.3.0-dev.25") {
				t.Errorf("the rollback image must be the tag the hand deploy left:\n%s", out)
			}
			if !strings.Contains(d.composeText(), "image: "+s.imageRepo+":"+devVer) || !strings.Contains(d.composeText(), "  other:\n    image: busybox") {
				t.Errorf("compose must move only the aihub service:\n%s", d.composeText())
			}
		})
	}
}

// TestDeployPruneOnlyTheConfirmedPlan: step 5 deletes only directories of
// the plan --confirm-prune named; a verified backup that appears after
// the plan (and would now fall beyond the keep) is kept and named.
func TestDeployPruneOnlyTheConfirmedPlan(t *testing.T) {
	d, srv, _ := retentionWorld(t)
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
