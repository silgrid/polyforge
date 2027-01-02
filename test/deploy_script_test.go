// carries: .polyforge/deploy.sh
package test

import (
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func exitCode(err error) int {
	if err == nil {
		return 0
	}
	var ee *exec.ExitError
	if errors.As(err, &ee) {
		return ee.ExitCode()
	}
	return -1
}

func (d *deployWorld) composeText() string {
	b, _ := os.ReadFile(filepath.Join(d.w, "srv", "compose", "docker-compose.yml"))
	return string(b)
}

func (d *deployWorld) assertNothingMutated(oldVer string) {
	d.t.Helper()
	if m := d.serverDockerMutations(); len(m) != 0 {
		d.t.Errorf("server docker was changed: %v", m)
	}
	if !strings.Contains(d.composeText(), "image: polyforge/aihub:"+oldVer) {
		d.t.Errorf("compose file changed:\n%s", d.composeText())
	}
	sshLog := d.sshLog()
	for _, bad := range []string{"flock", "docker cp", "rsync", "sed -i"} {
		if strings.Contains(sshLog, bad) {
			d.t.Errorf("mutating ssh call %q recorded:\n%s", bad, sshLog)
		}
	}
	if l := d.logOf("log-nossh"); l != "" {
		d.t.Errorf("the deploy left its server:\n%s", l)
	}
}

func (d *deployWorld) sshLog() string {
	var keep []string
	for _, ln := range strings.Split(d.logOf("log-ssh"), "\n") {
		if !strings.HasPrefix(ln, "ssh for c in docker python3 rsync flock curl;") {
			keep = append(keep, ln)
		}
	}
	return strings.Join(keep, "\n")
}

func (d *deployWorld) lockFree() bool {
	return exec.Command("flock", "-n", filepath.Join(d.w, "srv", "compose", ".deploy.lock"), "true").Run() == nil
}

func newReadyWorld(t *testing.T) *deployWorld {
	d := newDeployWorld(t, "v2.2.1")
	d.release("v2.2.1", "v2.3.0")
	return d
}

func TestDeployConfirmMissingOrMismatchRefusedBeforeAnyWork(t *testing.T) {
	for name, args := range map[string][]string{
		"missing":      {"v2.3.0"},
		"mismatch":     {"v2.3.0", "--confirm", "v2.2.9"},
		"dry-mismatch": {"v2.3.0", "--dry-run", "--confirm", "v9.9.9"},
	} {
		t.Run(name, func(t *testing.T) {
			d := newReadyWorld(t)
			out, err := d.run("deploy\n", args...)
			if exitCode(err) != 1 || !strings.Contains(out, "REFUSED") || !strings.Contains(out, "--confirm") {
				t.Fatalf("want exit 1 + REFUSED, got %v\n%s", err, out)
			}
			if got := d.logOf("log-ssh") + d.logOf("log-docker"); got != "" {
				t.Errorf("network/tool work happened before the refusal:\n%s", got)
			}
			d.assertNothingMutated("v2.2.1")
		})
	}
}

func TestDeployDryRunNeedsNoConfirmAndTakesNoLock(t *testing.T) {
	d := newReadyWorld(t)
	out, err := d.run("", "v2.3.0", "--dry-run", "--confirm", "v2.3.0")
	if err != nil || !strings.Contains(out, "dry-run: steps 0-1 ran read-only") {
		t.Fatalf("dry-run with a matching --confirm failed: %v\n%s", err, out)
	}
	d.assertNothingMutated("v2.2.1")
	if strings.Contains(out, "deployed=") {
		t.Errorf("dry-run must not print a deployed= line\n%s", out)
	}
	for _, want := range []string{
		"; verify /aihub -version == v2.2.1\n",
		"; verify /aihub -version == v2.3.0, git, curl in it\n",
		"for 'docker exec aihub /aihub -version' == v2.3.0 ;",
	} {
		if !strings.Contains(out, want) {
			t.Errorf("the dry-run plan lacks %q\n%s", want, out)
		}
	}
}

func TestDeployLockHeldFailsFastNothingMutated(t *testing.T) {
	d := newReadyWorld(t)
	lock := filepath.Join(d.w, "srv", "compose", ".deploy.lock")
	// A blocking flock, not -n: lockFree's probe takes the lock for an instant, and a non-blocking holder starting then
	// would exit.
	holder := exec.Command("flock", lock, "sleep", "120")
	ownGroup(holder)
	if err := holder.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() { killGroup(holder); _ = holder.Wait() }()
	for i := 0; i < 50 && d.lockFree(); i++ {
		time.Sleep(100 * time.Millisecond)
	}
	if d.lockFree() {
		t.Fatal("could not hold the fake lock")
	}
	out, err := d.run("", "v2.3.0", "--confirm", "v2.3.0")
	if exitCode(err) != 3 || !strings.Contains(out, "LOCK HELD") {
		t.Fatalf("want exit 3 + LOCK HELD, got %v\n%s", err, out)
	}
	if strings.Contains(out, "deployed=") {
		t.Errorf("unexpected deployed= line\n%s", out)
	}
	if m := d.serverDockerMutations(); len(m) != 0 {
		t.Errorf("server docker was changed: %v", m)
	}
	if strings.Contains(d.sshLog(), "docker cp") || strings.Contains(d.sshLog(), "rsync") || !strings.Contains(d.composeText(), "image: polyforge/aihub:v2.2.1") {
		t.Errorf("mutation recorded despite the held lock:\n%s", d.logOf("log-ssh"))
	}
	if _, err := os.Stat(filepath.Join(d.w, "backups")); err == nil {
		t.Errorf("a local backup dir was created")
	}
}

func TestDeployHappyPathHoldsAndReleasesLock(t *testing.T) {
	d := newReadyWorld(t)
	out, err := d.run("", "v2.3.0", "--confirm", "v2.3.0")
	if err != nil {
		t.Fatalf("deploy failed: %v\n%s", err, out)
	}
	lines := strings.Split(strings.TrimSpace(out), "\n")
	if last := lines[len(lines)-1]; last != "deployed=v2.3.0 previous=v2.2.1" {
		t.Errorf("last line = %q", last)
	}
	if !strings.Contains(d.logOf("log-ssh"), "flock -n") {
		t.Errorf("no lock taken:\n%s", d.logOf("log-ssh"))
	}
	if !d.lockFree() {
		t.Errorf("the lock is still held after the script exited")
	}
	if !strings.Contains(d.composeText(), "    stop_grace_period: 15s\n") {
		t.Errorf("compose stop_grace_period is not 15s:\n%s", d.composeText())
	}
	if !strings.Contains(out, "warn > 20s") {
		t.Errorf("the downtime warning threshold is not 20s (above the 15s drain):\n%s", out)
	}
	if !strings.Contains(d.logOf("log-docker"), "stop -t 15 ") {
		t.Errorf("the switch-window stop does not wait 15s:\n%s", d.logOf("log-docker"))
	}
	if b, err := os.ReadFile(filepath.Join(v1Root(t), "deploy", "docker-compose.yml")); err != nil || !strings.Contains(string(b), "stop_grace_period: 15s") {
		t.Errorf("deploy/docker-compose.yml stop_grace_period is not 15s (%v)", err)
	}
}

func TestDeployVerificationFailureAutoRollsBack(t *testing.T) {
	d := newReadyWorld(t)
	d.env = append(d.env, "FAKE_BAD_IMG=polyforge/aihub:v2.3.0")
	out, err := d.run("", "v2.3.0", "--confirm", "v2.3.0")
	if exitCode(err) != 10 {
		t.Fatalf("want exit 10, got %v\n%s", err, out)
	}
	for _, want := range []string{"ROLLED BACK", "AUTOMATIC ROLLBACK to v2.2.1"} {
		if !strings.Contains(out, want) {
			t.Errorf("output lacks %q\n%s", want, out)
		}
	}
	lines := strings.Split(strings.TrimSpace(out), "\n")
	if last := lines[len(lines)-1]; last != "deployed=ROLLED_BACK previous=v2.2.1 attempted=v2.3.0" {
		t.Errorf("last line = %q", last)
	}
	if n := strings.Count(d.logOf("log-docker"), " up -d --no-deps aihub"); n != 2 {
		t.Errorf("want 2 compose ups (new, rollback), got %d\n%s", n, d.logOf("log-docker"))
	}
	if !strings.Contains(d.composeText(), "image: polyforge/aihub:v2.2.1") || strings.Contains(d.composeText(), "aihub:v2.3.0") {
		t.Errorf("compose not rolled back:\n%s", d.composeText())
	}
	if !strings.Contains(d.logOf("log-ssh"), "sed -i 's|image: polyforge/aihub:v2.3.0|image: polyforge/aihub:v2.2.1|'") {
		t.Errorf("no compose edit back to the old image:\n%s", d.logOf("log-ssh"))
	}
	if c, _ := os.ReadFile(filepath.Join(d.w, "dk-server", "container")); strings.TrimSpace(string(c)) != "polyforge/aihub:v2.2.1" {
		t.Errorf("container is not on the old image: %q", c)
	}
	if !d.lockFree() {
		t.Errorf("the lock is still held after the script exited")
	}
}

func TestDeploySwapUpFailureAutoRollsBack(t *testing.T) {
	d := newReadyWorld(t)
	d.env = append(d.env, "FAKE_FAIL_UP_IMG=polyforge/aihub:v2.3.0")
	out, err := d.run("", "v2.3.0", "--confirm", "v2.3.0")
	if exitCode(err) != 10 || !strings.Contains(out, "ROLLED BACK") {
		t.Fatalf("want exit 10 + ROLLED BACK, got %v\n%s", err, out)
	}
	if !strings.Contains(d.composeText(), "image: polyforge/aihub:v2.2.1") {
		t.Errorf("compose not rolled back:\n%s", d.composeText())
	}
}

func TestDeployRollbackFailureIsLoudExit11(t *testing.T) {
	d := newReadyWorld(t)
	d.env = append(d.env, "FAKE_BAD_IMG=polyforge/aihub:v2.3.0", "FAKE_FAIL_UP_IMG=polyforge/aihub:v2.2.1")
	out, err := d.run("", "v2.3.0", "--confirm", "v2.3.0")
	if exitCode(err) != 11 {
		t.Fatalf("want exit 11, got %v\n%s", err, out)
	}
	for _, want := range []string{"ROLLBACK FAILED", "ACT BY HAND", "docker compose -f", "docker stop aihub", "deployed=UNKNOWN previous=v2.2.1 attempted=v2.3.0"} {
		if !strings.Contains(out, want) {
			t.Errorf("output lacks %q\n%s", want, out)
		}
	}
	if strings.Contains(out, "deployed=ROLLED_BACK") {
		t.Errorf("must not claim a rollback\n%s", out)
	}
}

func TestDeployLockSessionDyingBeforeSwapDiesNothingSwapped(t *testing.T) {
	d := newReadyWorld(t)
	d.env = append(d.env, "FAKE_KILL_LOCK_ON_LOAD=package")
	out, err := d.run("", "v2.3.0", "--confirm", "v2.3.0")
	if exitCode(err) != 1 || !strings.Contains(out, "deploy lock session died") {
		t.Fatalf("want exit 1 + lock session died, got %v\n%s", err, out)
	}
	if strings.Contains(out, "deployed=") {
		t.Errorf("unexpected deployed= line\n%s", out)
	}
	if n := strings.Count(d.logOf("log-docker"), " up -d --no-deps aihub"); n != 0 {
		t.Errorf("a compose up ran although the lock was gone (%d)\n%s", n, d.logOf("log-docker"))
	}
	if !strings.Contains(d.composeText(), "image: polyforge/aihub:v2.2.1") || strings.Contains(d.composeText(), "aihub:v2.3.0") {
		t.Errorf("compose was edited without the lock:\n%s", d.composeText())
	}
	if c, _ := os.ReadFile(filepath.Join(d.w, "dk-server", "container")); strings.Contains(string(c), "v2.3.0") {
		t.Errorf("container was recreated on the new image: %q", c)
	}
}

func TestDeployPreflightRequiresServerTools(t *testing.T) {
	for _, tool := range []string{"rsync", "flock", "python3"} {
		t.Run(tool, func(t *testing.T) {
			d := newReadyWorld(t)
			d.env = append(d.env, "FAKE_MISSING_TOOL="+tool)
			out, err := d.run("", "v2.3.0", "--dry-run")
			if exitCode(err) != 1 || !strings.Contains(out, "missing on fakehost: "+tool) {
				t.Fatalf("want exit 1 + missing %s, got %v\n%s", tool, err, out)
			}
			d.assertNothingMutated("v2.2.1")
		})
	}
}

func TestDeployLogScanOnlyGoRuntimeSignatures(t *testing.T) {
	logs := func(t *testing.T, d *deployWorld, body string) {
		p := filepath.Join(d.w, "service.log")
		wf(t, p, body, 0o644)
		d.env = append(d.env, "FAKE_LOGS_FILE="+p)
	}
	t.Run("git proxy fatal is not a crash", func(t *testing.T) {
		d := newReadyWorld(t)
		logs(t, d, "2026/10/13 git proxy: fatal: the remote end hung up unexpectedly\nfatal: repository not found\nerror: some warning\n")
		out, err := d.run("", "v2.3.0", "--confirm", "v2.3.0")
		if err != nil || !strings.Contains(out, "deployed=v2.3.0 previous=v2.2.1") {
			t.Fatalf("a git fatal: line must not fail the deploy: %v\n%s", err, out)
		}
		if strings.Contains(out, "ROLLED BACK") {
			t.Errorf("rolled back on a git fatal: line\n%s", out)
		}
	})
	for name, line := range map[string]string{
		"panic":       "panic: runtime error: index out of range",
		"fatal error": "fatal error: all goroutines are asleep - deadlock!",
		"goroutine":   "goroutine 17 [running]:",
	} {
		t.Run(name+" rolls back", func(t *testing.T) {
			d := newReadyWorld(t)
			logs(t, d, "starting\n"+line+"\n")
			out, err := d.run("", "v2.3.0", "--confirm", "v2.3.0")
			if exitCode(err) != 10 || !strings.Contains(out, "ROLLED BACK") {
				t.Fatalf("want exit 10 + ROLLED BACK, got %v\n%s", err, out)
			}
		})
	}
}

func TestDeployDryRunComposeEditFailureIsFatal(t *testing.T) {
	d := newReadyWorld(t)
	wf(t, filepath.Join(d.w, "srv", "compose", "docker-compose.yml"), "services:\n  web:\n    image: busybox\n", 0o644)
	out, err := d.run("", "v2.3.0", "--dry-run")
	if exitCode(err) != 1 || !strings.Contains(out, "cannot compute the compose edit") {
		t.Fatalf("want exit 1 + compose edit failure, got %v\n%s", err, out)
	}
	if strings.Contains(out, "Nothing was changed.") && strings.Contains(out, "dry-run: steps 0-1 ran") {
		t.Errorf("the dry-run claimed success\n%s", out)
	}
}

func TestDeployUnexpectedExitAfterSwapRollsBackAndCleansUp(t *testing.T) {
	d := newReadyWorld(t)
	d.env = append(d.env, "FAKE_TERM_ON_LOGS=1")
	d.pack("v2.3.0")
	cmd := d.serverCmd("v2.3.0", "--on-server", "--package", d.pkg, "--confirm", "v2.3.0")
	var b strings.Builder
	cmd.Stdout, cmd.Stderr = &b, &b
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	wf(t, filepath.Join(d.w, "deploypid"), fmt.Sprint(cmd.Process.Pid), 0o644)
	err := cmd.Wait()
	out := b.String()
	if exitCode(err) != 10 || !strings.Contains(out, "unexpected exit") || !strings.Contains(out, "ROLLED BACK") {
		t.Fatalf("want exit 10 + rollback after the signal, got %v\n%s", err, out)
	}
	if !strings.Contains(d.composeText(), "image: polyforge/aihub:v2.2.1") {
		t.Errorf("compose not rolled back:\n%s", d.composeText())
	}
	if left, _ := filepath.Glob(filepath.Join(d.w, "pf-deploy.*")); len(left) != 0 {
		t.Errorf("the work dir leaked: %v", left)
	}
	if !d.lockFree() {
		t.Errorf("the lock is still held after the script exited")
	}
}

func seedBackups(t *testing.T, root string, verified bool, names ...string) {
	t.Helper()
	for _, n := range names {
		if err := os.MkdirAll(filepath.Join(root, n, "memory"), 0o755); err != nil {
			t.Fatal(err)
		}
		if verified {
			wf(t, filepath.Join(root, n, ".verified"), "", 0o644)
		}
	}
}

func newBackupDirs(t *testing.T, root string) []string {
	t.Helper()
	m, _ := filepath.Glob(filepath.Join(root, "aihub-backup-v2.2.1-*"))
	return m
}

func dirNames(t *testing.T, root string) []string {
	t.Helper()
	ents, err := os.ReadDir(root)
	if err != nil {
		t.Fatal(err)
	}
	var out []string
	for _, e := range ents {
		out = append(out, e.Name())
	}
	return out
}

func retentionWorld(t *testing.T) (*deployWorld, string) {
	d := newReadyWorld(t)
	srv := filepath.Join(d.w, "srv", "data")
	seedBackups(t, srv, true,
		"aihub-backup-v2.0.0-20260101T000000Z", "aihub-backup-v2.1.0-20260201T000000Z",
		"aihub-backup-v2.2.0-20260301T000000Z", "aihub-backup-v1.9.0-20260401T000000Z",
		"aihub-backup-notes", "aihub-backup-v2.0.0-2026", "aihub-bin-v2.0.0-20260101T000000Z")
	seedBackups(t, srv, false, "aihub-backup-v2.2.5-20260501T000000Z")
	wf(t, filepath.Join(srv, "aihub-backup-v0.1.0-20250101T000000Z"), "a file, not a backup dir\n", 0o644)
	wf(t, filepath.Join(srv, "aihub", "bootstrap-admin.key"), "k_secret\n", 0o600)
	wf(t, filepath.Join(srv, "aihub", "slack.json"), "{}\n", 0o600)
	wf(t, filepath.Join(srv, "aihub", "jira.json"), "{}\n", 0o600)
	return d, srv
}

const retentionPrune = "aihub-backup-v2.0.0-20260101T000000Z,aihub-backup-v2.1.0-20260201T000000Z,aihub-backup-v2.2.0-20260301T000000Z"

func TestDeployBackupRetention(t *testing.T) {
	d, srv := retentionWorld(t)
	out, err := d.run("", "v2.3.0", "--confirm", "v2.3.0", "--confirm-prune", retentionPrune)
	if err != nil {
		t.Fatalf("deploy failed: %v\n%s", err, out)
	}
	srvNames := strings.Join(dirNames(t, srv), " ")
	for _, gone := range []string{"aihub-backup-v2.0.0-20260101T000000Z", "aihub-backup-v2.1.0-20260201T000000Z",
		"aihub-backup-v2.2.0-20260301T000000Z"} {
		if strings.Contains(srvNames, gone) {
			t.Errorf("server still has %s: %s", gone, srvNames)
		}
	}
	for _, kept := range []string{"aihub-backup-v1.9.0-20260401T000000Z", "aihub-backup-v2.2.1-",
		"aihub-backup-notes", "aihub-backup-v2.0.0-2026", "aihub-bin-v2.0.0-20260101T000000Z",
		"aihub-backup-v0.1.0-20250101T000000Z", "aihub"} {
		if !strings.Contains(srvNames, kept) {
			t.Errorf("server lost %s: %s", kept, srvNames)
		}
	}
	wantPruned := "retention: pruned on the server (" + srv + "): aihub-backup-v2.2.0-20260301T000000Z " +
		"aihub-backup-v2.1.0-20260201T000000Z aihub-backup-v2.0.0-20260101T000000Z"
	if !strings.Contains(out, wantPruned) {
		t.Errorf("the server prune is not reported:\n%s", out)
	}
	if !strings.Contains(srvNames, "aihub-backup-v2.2.5-20260501T000000Z") ||
		!strings.Contains(out, "unverified, kept; remove by hand: server ("+srv+"): aihub-backup-v2.2.5-20260501T000000Z") {
		t.Errorf("the unverified server backup is not kept and reported:\n%s", out)
	}
	nb := newBackupDirs(t, srv)
	if len(nb) != 1 {
		t.Fatalf("this run's backup under %s: %v", srv, nb)
	}
	if _, err := os.Stat(filepath.Join(nb[0], ".verified")); err != nil {
		t.Errorf("%s is not marked verified: %v", nb[0], err)
	}
	for _, secret := range []string{"bootstrap-admin.key", "slack.json", "jira.json"} {
		if _, err := os.Stat(filepath.Join(nb[0], secret)); !os.IsNotExist(err) {
			t.Errorf("%s carries %s (%v)", nb[0], secret, err)
		}
	}
}

func TestDeployBackupRetentionFailedRunsNotCounted(t *testing.T) {
	d := newReadyWorld(t)
	srv := filepath.Join(d.w, "srv", "data")
	seedBackups(t, srv, true, "aihub-backup-v2.0.0-20260101T000000Z")
	d.sqlOn(bareMemory)
	for i := 0; i < 2; i++ {
		out, err := d.run("", "v2.3.0", "--confirm", "v2.3.0")
		if exitCode(err) != 1 {
			t.Fatalf("run %d: want exit 1 at step 4, got %v\n%s", i, err, out)
		}
		time.Sleep(1100 * time.Millisecond)
	}
	failed := newBackupDirs(t, srv)
	if len(failed) != 2 {
		t.Fatalf("failed runs left %v, want two backup dirs", failed)
	}
	d.sqlOn("delete from memories")
	out, err := d.run("", "v2.3.0", "--confirm", "v2.3.0")
	if err != nil {
		t.Fatalf("deploy failed: %v\n%s", err, out)
	}
	names := strings.Join(dirNames(t, srv), " ")
	for _, kept := range append([]string{"aihub-backup-v2.0.0-20260101T000000Z"}, failed...) {
		if !strings.Contains(names, filepath.Base(kept)) {
			t.Errorf("lost %s: %s", filepath.Base(kept), names)
		}
	}
	if strings.Contains(out, "retention: pruned on the server") {
		t.Errorf("a prune ran although only 2 verified backups exist:\n%s", out)
	}
	if !strings.Contains(out, "unverified, kept; remove by hand: server") {
		t.Errorf("the failed runs' backups are not reported unverified:\n%s", out)
	}
	for _, f := range failed {
		if _, err := os.Stat(filepath.Join(f, ".verified")); !os.IsNotExist(err) {
			t.Errorf("a failed run's backup %s is marked verified (%v)", f, err)
		}
	}
}

func TestDeployBackupRetentionDryRunAndUnverified(t *testing.T) {
	d, srv := retentionWorld(t)
	before := strings.Join(dirNames(t, srv), " ")
	out, err := d.run("", "v2.3.0", "--dry-run")
	if err != nil {
		t.Fatalf("dry-run failed: %v\n%s", err, out)
	}
	want := "server " + srv + ": aihub-backup-v2.2.0-20260301T000000Z " +
		"aihub-backup-v2.1.0-20260201T000000Z aihub-backup-v2.0.0-20260101T000000Z"
	if !strings.Contains(out, want) {
		t.Errorf("dry-run plan lacks %q:\n%s", want, out)
	}
	if after := strings.Join(dirNames(t, srv), " "); after != before {
		t.Errorf("dry-run changed the backup dirs:\n%s\n%s", before, after)
	}

	if !strings.Contains(out, "--confirm-prune "+retentionPrune) || !strings.Contains(out, "DELETES for good") {
		t.Errorf("dry-run must name the backups it would delete and the --confirm-prune that allows it:\n%s", out)
	}

	d.sqlOn(bareMemory)
	out, err = d.run("", "v2.3.0", "--confirm", "v2.3.0", "--confirm-prune", retentionPrune)
	if exitCode(err) != 1 {
		t.Fatalf("want exit 1 at step 4, got %v\n%s", err, out)
	}
	srvNames := strings.Join(dirNames(t, srv), " ")
	for _, n := range []string{"aihub-backup-v2.0.0-20260101T000000Z", "aihub-backup-v2.1.0-20260201T000000Z",
		"aihub-backup-v2.2.0-20260301T000000Z"} {
		if !strings.Contains(srvNames, n) {
			t.Errorf("an unverified run pruned %s: %s", n, srvNames)
		}
	}
	if strings.Contains(out, "retention: pruned") {
		t.Errorf("an unverified run reported a prune:\n%s", out)
	}
}

func (d *deployWorld) sqlOn(stmt string) {
	d.t.Helper()
	py := "import sqlite3,sys\nc=sqlite3.connect(sys.argv[1])\nc.execute(sys.argv[2])\nc.commit()"
	db := filepath.Join(d.w, "srv", "data", "aihub", "aihub.db")
	if out, err := exec.Command("python3", "-I", "-c", py, db, stmt).CombinedOutput(); err != nil {
		d.t.Fatalf("%s: %v\n%s", stmt, err, out)
	}
}

const bareMemory = "insert into memories(id, status) values (3, 'active')"

func TestDeployStopsOnActiveMemoryWithoutContent(t *testing.T) {
	d := newReadyWorld(t)
	d.sqlOn("insert into memories(id, content, status) values (1, 'doc', 'active'), (2, null, 'redacted')")
	out, err := d.run("", "v2.3.0", "--confirm", "v2.3.0")
	if err != nil {
		t.Fatalf("deploy with a redacted row failed: %v\n%s", err, out)
	}

	d = newReadyWorld(t)
	d.sqlOn("insert into memories(id, content, status) values (1, 'doc', 'active'), (2, null, 'redacted')")
	d.sqlOn(bareMemory)
	out, err = d.run("", "v2.3.0", "--confirm", "v2.3.0")
	if exitCode(err) != 1 || !strings.Contains(out, "1 active memories rows have no content (3)") {
		t.Fatalf("want exit 1 at step 4 naming row 3, got %v\n%s", err, out)
	}
	if strings.Contains(d.logOf("log-docker"), "stop -t") {
		t.Errorf("the service was stopped although step 4 refused:\n%s", d.logOf("log-docker"))
	}
}
