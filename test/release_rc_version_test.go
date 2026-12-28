// carries: .polyforge/deploy.sh, conformance/tables/release-versions.json, test/release_rc_version_test.go

package test

import (
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
)

func releaseOrder(t *testing.T) []string {
	t.Helper()
	b, err := os.ReadFile(filepath.Join("..", "conformance", "tables", "release-versions.json"))
	if err != nil {
		t.Fatal(err)
	}
	var table struct{ Ordered [][2]string }
	if err := json.Unmarshal(b, &table); err != nil {
		t.Fatal(err)
	}
	tags := make([]string, len(table.Ordered))
	for i, p := range table.Ordered {
		tags[i] = p[1]
	}
	if len(tags) < 2 {
		t.Fatalf("the shared vectors order %d versions", len(tags))
	}
	return tags
}

func scriptPart(t *testing.T, file string, re *regexp.Regexp) string {
	t.Helper()
	b, err := os.ReadFile(filepath.Join("..", file))
	if err != nil {
		t.Fatal(err)
	}
	m := re.FindSubmatch(b)
	if m == nil {
		t.Fatalf("%s: %s not found", file, re)
	}
	return string(m[1])
}

func TestDeployVordFollowsTheReleaseOrder(t *testing.T) {
	tags := releaseOrder(t)
	awkVar := scriptPart(t, ".polyforge/deploy.sh", regexp.MustCompile(`(?s)\nvcmp\(\) \{\n[^\n]*"\$(V[A-Z]+_AWK)"`))
	lib := scriptPart(t, ".polyforge/deploy.sh", regexp.MustCompile(`(?s)\n(`+awkVar+`='.*?'\n)`)) +
		scriptPart(t, ".polyforge/deploy.sh", regexp.MustCompile(`(?s)\n(vsort_uniq\(\) \{\n.*?\n\}\n)`))
	pairs := `LC_ALL=C awk "$` + awkVar + `"'
  { t[++n] = $0 }
  END { for (i = 1; i <= n; i++) for (j = 1; j <= n; j++) print t[i], t[j], vord(t[i], t[j]) }'`
	in := strings.Join(tags, "\n") + "\n"
	run := func(script, stdin string) string {
		t.Helper()
		cmd := exec.Command("sh", "-c", lib+script)
		cmd.Stdin = strings.NewReader(stdin)
		out, err := cmd.Output()
		if err != nil {
			t.Fatalf("%v: %s", err, script)
		}
		return string(out)
	}
	pos := map[string]int{}
	for i, v := range tags {
		pos[v] = i
	}
	lines := strings.Split(strings.TrimSpace(run(pairs, in)), "\n")
	if len(lines) != len(tags)*len(tags) {
		t.Fatalf("vord compared %d pairs, want %d", len(lines), len(tags)*len(tags))
	}
	for _, l := range lines {
		f := strings.Fields(l)
		if want := fmt.Sprint(sign(pos[f[0]] - pos[f[1]])); f[2] != want {
			t.Errorf("deploy.sh vord %s %s = %s, want %s", f[0], f[1], f[2], want)
		}
	}
	rev := make([]string, len(tags))
	for i, v := range tags {
		rev[len(tags)-1-i] = v
	}
	if got := run("vsort_uniq", strings.Join(append(rev, rev[0]), "\n")+"\n"); got != in {
		t.Errorf("vsort_uniq = %q, want %q", got, in)
	}
}

func sign(n int) int {
	switch {
	case n > 0:
		return 1
	case n < 0:
		return -1
	}
	return 0
}

func TestDeployRcTargetCoreSQLIsAProbedCandidate(t *testing.T) {
	d := newDeployWorld(t, "v0.3.0-dev.30")
	d.release("v0.3.0-dev.30", true, digNew, digNew)
	dir := filepath.Join(d.repo, "deploy", "sql", "v0.3.0")
	wf(t, filepath.Join(dir, "upgrade.sql"), testUpgradeSQL, 0o644)
	wf(t, filepath.Join(dir, "rollback.sql"), testRollbackSQL, 0o644)
	wf(t, filepath.Join(dir, "probe.sql"), testProbeSQL, 0o644)
	d.git("add", "-A")
	d.git("commit", "-q", "-m", "sql v0.3.0")
	d.release("v0.3.0-rc.1", true, digNew, digNew)
	if err := os.RemoveAll(filepath.Join(d.repo, "deploy", "sql")); err != nil {
		t.Fatal(err)
	}
	out, err := d.run("", "v0.3.0-rc.1", "--dry-run")
	if err != nil || strings.Contains(out, "OLDER") ||
		!strings.Contains(out, "upgrade SQL candidates (dry-run - the probes run at deploy time): v0.3.0") {
		t.Fatalf("an rc target over a dev build is an upgrade naming its core dir v0.3.0 as a candidate: %v\n%s", err, out)
	}
}

func TestDeployDevelopmentBuildOrder(t *testing.T) {
	const dev = "v0.3.0-rc.4.dev.1"
	t.Run("over the previous rc", func(t *testing.T) {
		d := newDeployWorld(t, "v0.3.0-rc.3")
		d.release("v0.3.0-rc.3", true, digOld, digOld)
		for _, v := range []string{"v0.3.0", "v0.3.13"} {
			dir := filepath.Join(d.repo, "deploy", "sql", v)
			wf(t, filepath.Join(dir, "upgrade.sql"), testUpgradeSQL, 0o644)
			wf(t, filepath.Join(dir, "rollback.sql"), testRollbackSQL, 0o644)
			wf(t, filepath.Join(dir, "probe.sql"), testProbeSQL, 0o644)
		}
		d.git("add", "-A")
		d.git("commit", "-q", "-m", "sql")
		d.release(dev, true, digNew, digNew)
		out, err := d.run("", dev, "--dry-run")
		if err != nil || strings.Contains(out, "OLDER") ||
			!strings.Contains(out, "upgrade SQL candidates (dry-run - the probes run at deploy time): v0.3.0 v0.3.13") {
			t.Fatalf("a development build over the previous rc is an upgrade naming its tree's dirs as candidates: %v\n%s", err, out)
		}
	})
	t.Run("below its anchor", func(t *testing.T) {
		d := newDeployWorld(t, "v0.3.0-rc.4")
		d.release("v0.3.0-rc.4", true, digOld, digOld)
		d.release(dev, true, digNew, digNew)
		out, err := d.run("", dev, "--dry-run")
		if exitCode(err) != 1 || !strings.Contains(out, dev+" is OLDER than the running v0.3.0-rc.4") {
			t.Fatalf("a development build over its anchor is a downgrade: %v\n%s", err, out)
		}
	})
	t.Run("its anchor over it", func(t *testing.T) {
		d := newDeployWorld(t, dev)
		d.release(dev, true, digOld, digOld)
		d.release("v0.3.0-rc.4", true, digNew, digNew)
		out, err := d.run("", "v0.3.0-rc.4", "--dry-run")
		if err != nil || strings.Contains(out, "OLDER") {
			t.Fatalf("the anchor over its development build is an upgrade: %v\n%s", err, out)
		}
	})
}

func TestDeployDateFormDevBuildOrder(t *testing.T) {
	const target = "v0.3.0-dev.20261217.1"
	t.Run("over the rc with its tree's sql dirs", func(t *testing.T) {
		d := newDeployWorld(t, "v0.3.0-rc.5")
		d.release("v0.3.0-rc.5", true, digOld, digOld)
		for _, v := range []string{"v0.3.0", "v0.3.18"} {
			dir := filepath.Join(d.repo, "deploy", "sql", v)
			wf(t, filepath.Join(dir, "upgrade.sql"), testUpgradeSQL, 0o644)
			wf(t, filepath.Join(dir, "rollback.sql"), testRollbackSQL, 0o644)
			wf(t, filepath.Join(dir, "probe.sql"), testProbeSQL, 0o644)
		}
		d.git("add", "-A")
		d.git("commit", "-q", "-m", "sql")
		d.release(target, true, digNew, digNew)
		out, err := d.run("", target, "--dry-run")
		if err != nil || strings.Contains(out, "OLDER") ||
			!strings.Contains(out, "upgrade SQL candidates (dry-run - the probes run at deploy time): v0.3.0 v0.3.18") {
			t.Fatalf("a date-form development target over rc.5 is an upgrade naming v0.3.0 and v0.3.18: %v\n%s", err, out)
		}
	})
	for _, old := range []string{"v0.3.0.dev.1", "v0.3.0"} {
		t.Run("below "+old, func(t *testing.T) {
			d := newDeployWorld(t, old)
			d.release(old, true, digOld, digOld)
			d.release(target, true, digNew, digNew)
			out, err := d.run("", target, "--dry-run")
			if exitCode(err) != 1 || !strings.Contains(out, target+" is OLDER than the running "+old) {
				t.Fatalf("a date-form development target over %s is a downgrade: %v\n%s", old, err, out)
			}
		})
	}
}
