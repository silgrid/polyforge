// carries: .polyforge/deploy.sh
package test

// A deploy that a step process started must go to the AIHub of the work item's own Cell, or a public release could land on an
// internal hub. AIHUB_HOST, an ssh alias resolved locally with ssh -G, has to match PF_CELL_SERVER before any network work.

import (
	"path/filepath"
	"strings"
	"testing"
)

// cellWorld states the Cell facts the daemon injects.
func cellWorld(t *testing.T, cellServer string, extra ...string) *deployWorld {
	t.Helper()
	d := newReadyWorld(t)
	d.env = append(d.env, "PF_CELL=public", "PF_CELL_SERVER="+cellServer)
	d.env = append(d.env, extra...)
	return d
}

func TestDeployCellTargetCheckRefusesMismatch(t *testing.T) {
	for name, args := range map[string][]string{
		"real deploy": {"v2.3.0", "--confirm", "v2.3.0"},
		"dry-run":     {"v2.3.0", "--dry-run"},
	} {
		t.Run(name, func(t *testing.T) {
			d := cellWorld(t, "http://other.example:8080")
			out, err := d.run("", args...)
			if exitCode(err) != 1 || !strings.Contains(out, "REFUSED") {
				t.Fatalf("want exit 1 + REFUSED, got %v\n%s", err, out)
			}
			for _, want := range []string{"fakehost", "other.example"} {
				if !strings.Contains(out, want) {
					t.Errorf("the refusal must name both sides, missing %q:\n%s", want, out)
				}
			}
			if got := d.logOf("log-ssh") + d.logOf("log-gh") + d.logOf("log-docker"); got != "" {
				t.Errorf("network/tool work happened before the refusal:\n%s", got)
			}
			d.assertNothingMutated("v2.2.1")
		})
	}
}

func TestDeployCellTargetCheckResolvesAlias(t *testing.T) {
	for name, host := range map[string]string{
		"plain hostname": "fakehost",
		"ssh alias":      "deploy-alias",
	} {
		t.Run(name, func(t *testing.T) {
			d := cellWorld(t, "http://fakehost:8080",
				"FAKE_SSH_G_HOSTNAME=fakehost", "AIHUB_HOST=root@"+host)
			out, err := d.run("", "v2.3.0", "--dry-run")
			if err != nil || !strings.Contains(out, "dry-run: steps 0-1 ran read-only") {
				t.Fatalf("a matching Cell server must let the dry-run run: %v\n%s", err, out)
			}
			d.assertNothingMutated("v2.2.1")
		})
	}
}

func TestDeployCellTargetCheckPreflight(t *testing.T) {
	bad := cellWorld(t, "http://other.example:8080")
	out, err := bad.run("", "--preflight")
	if exitCode(err) != 1 || !strings.Contains(out, "preflight FAILED") ||
		!strings.Contains(out, "fakehost") || !strings.Contains(out, "other.example") {
		t.Fatalf("a mismatched target must fail the preflight naming both sides, got %v\n%s", err, out)
	}
	// Preflight reports every problem in one message, so its read-only probes may run.
	bad.assertNothingMutated("v2.2.1")

	good := cellWorld(t, "http://fakehost:8080")
	out, err = good.run("", "--preflight")
	if err != nil || !strings.Contains(out, "preflight OK (target fakehost)") {
		t.Fatalf("a matching target must keep the preflight OK, got %v\n%s", err, out)
	}
}

// The merged value is judged: a named Cell's AIHUB_HOST comes from its PF_DEPLOY_ENV file, which may carry the wrong host, and the
// environment wins over the file.
func TestDeployCellTargetCheckFileSourcedTarget(t *testing.T) {
	// worldDeployFile sets AIHUB_HOST in a PF_DEPLOY_ENV file only.
	worldDeployFile := func(host string) *deployWorld {
		d := newReadyWorld(t)
		d.env = withoutEnv(d.env, "AIHUB_HOST")
		cellEnv := filepath.Join(d.w, "cfg", "deploy-cell.env")
		wf(t, cellEnv, "AIHUB_HOST="+host+"\n", 0o600)
		d.env = append(d.env, "PF_DEPLOY_ENV="+cellEnv, "PF_CELL=public")
		return d
	}
	t.Run("file-sourced mismatch refuses", func(t *testing.T) {
		for name, args := range map[string][]string{
			"real deploy": {"v2.3.0", "--confirm", "v2.3.0"},
			"dry-run":     {"v2.3.0", "--dry-run"},
		} {
			d := worldDeployFile("root@fakehost")
			d.env = append(d.env, "PF_CELL_SERVER=http://other.example:8080")
			out, err := d.run("", args...)
			if exitCode(err) != 1 || !strings.Contains(out, "REFUSED") {
				t.Fatalf("%s: want exit 1 + REFUSED, got %v\n%s", name, err, out)
			}
			for _, want := range []string{"fakehost", "other.example"} {
				if !strings.Contains(out, want) {
					t.Errorf("%s: the refusal must name both sides, missing %q:\n%s", name, want, out)
				}
			}
			if got := d.logOf("log-ssh") + d.logOf("log-gh") + d.logOf("log-docker"); got != "" {
				t.Errorf("%s: network/tool work happened before the refusal:\n%s", name, got)
			}
			d.assertNothingMutated("v2.2.1")
		}
	})
	t.Run("file-sourced match lets the dry-run run", func(t *testing.T) {
		d := worldDeployFile("root@fakehost")
		d.env = append(d.env, "PF_CELL_SERVER=http://fakehost:8080")
		out, err := d.run("", "v2.3.0", "--dry-run")
		if err != nil || !strings.Contains(out, "dry-run: steps 0-1 ran read-only") {
			t.Fatalf("a matching Cell file must let the dry-run run: %v\n%s", err, out)
		}
		d.assertNothingMutated("v2.2.1")
	})
	t.Run("the environment still wins over the file", func(t *testing.T) {
		d := worldDeployFile("root@fakehost")
		d.env = append(d.env, "PF_CELL_SERVER=http://fakehost:8080", "AIHUB_HOST=root@mismatch.example")
		out, err := d.run("", "v2.3.0", "--dry-run")
		if exitCode(err) != 1 || !strings.Contains(out, "REFUSED") || !strings.Contains(out, "mismatch.example") {
			t.Fatalf("the merged AIHUB_HOST (the environment's) is what the check compares, got %v\n%s", err, out)
		}
		if !strings.Contains(out, "fakehost") {
			t.Errorf("the refusal names the Cell's server side too:\n%s", out)
		}
		d.assertNothingMutated("v2.2.1")
	})
}

// A person who runs the script by hand has no Cell facts.
func TestDeployCellTargetCheckSkippedWithoutCell(t *testing.T) {
	for name, args := range map[string][]string{
		"dry-run":   {"v2.3.0", "--dry-run"},
		"preflight": {"--preflight"},
	} {
		t.Run(name, func(t *testing.T) {
			d := newReadyWorld(t)
			out, err := d.run("", args...)
			if err != nil {
				t.Fatalf("a manual run must be unaffected: %v\n%s", err, out)
			}
			if !strings.Contains(out, "target check: skipped (no Cell stated)") {
				t.Errorf("a manual run must say the check was skipped:\n%s", out)
			}
		})
	}
}
