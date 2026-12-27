package test

// carries: tools/gate/lib/sql-frozen.sh, tools/gate/groups.tsv, tools/release/lib/aihub-build.sh

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

// writeGateReleaseConfig writes a throwaway release config so the gate
// script can source lib/common.sh without the machine's real settings.
func writeGateReleaseConfig(t *testing.T, dir string) string {
	t.Helper()
	cfg := filepath.Join(dir, "release.env")
	wf(t, cfg, fmt.Sprintf(`PF_RELEASE_PUBLIC_KEY=%s/pub.pem
PF_RELEASE_DATA_DIR=%s/data
PF_RELEASE_DL_ORIGIN=https://dl.invalid
PF_RELEASE_SITE_ORIGIN=https://site.invalid
PF_RELEASE_SIGNING_KEY=%s/key.pem
PF_RELEASE_MIRROR=%s/mirror
PF_RELEASE_STATE_DIR=%s/state
PF_RELEASE_SCRATCH=%s/scratch
PF_RELEASE_VM_HOST=192.0.2.10
PF_RELEASE_VM_PUB_USER=pubtest
PF_RELEASE_VM_PUB_KEY=%s/pub-key
`, dir, dir, dir, dir, dir, dir, dir), 0o600)
	if err := os.Chmod(cfg, 0o600); err != nil {
		t.Fatal(err)
	}
	return cfg
}

func gateSQLFrozenEnv(cfg string) []string {
	var env []string
	for _, kv := range os.Environ() {
		name, _, _ := strings.Cut(kv, "=")
		if strings.HasPrefix(name, "PF_RELEASE_") || strings.HasPrefix(name, "RELEASE_") {
			continue
		}
		env = append(env, kv)
	}
	return append(env, "PF_RELEASE_CONFIG="+cfg)
}

// TestGateSQLFrozenScriptRefusesShippedEditsAndAllowsRetired: the gate
// item's script compares HEAD against shipped_revs with sql_frozen, takes
// the repository and state directory as optional arguments, refuses a
// comment-only edit of a tag-shipped dir and of a recorded channel
// release's dir, allows edits under the retired v2.x dirs, and refuses when
// the shipped revisions cannot be read.
func TestGateSQLFrozenScriptRefusesShippedEditsAndAllowsRetired(t *testing.T) {
	root := v1Root(t)
	script := filepath.Join(root, "tools", "gate", "lib", "sql-frozen.sh")
	tmp := t.TempDir()
	cfg := writeGateReleaseConfig(t, tmp)
	env := gateSQLFrozenEnv(cfg)

	repo := filepath.Join(tmp, "repo")
	if err := os.MkdirAll(repo, 0o755); err != nil {
		t.Fatal(err)
	}
	git := func(args ...string) string {
		t.Helper()
		cmd := exec.Command("git", append([]string{"-c", "user.email=t@t", "-c", "user.name=t"}, args...)...)
		cmd.Dir = repo
		out, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatalf("git %v: %v\n%s", args, err, out)
		}
		return strings.TrimSpace(string(out))
	}
	run := func() (string, error) {
		t.Helper()
		cmd := exec.Command("bash", script, repo, filepath.Join(tmp, "state"))
		cmd.Env = env
		out, err := cmd.CombinedOutput()
		return string(out), err
	}
	edit := func(rel, body string) string {
		t.Helper()
		wf(t, filepath.Join(repo, rel), body, 0o644)
		git("add", "-A")
		git("commit", "-q", "-m", "edit "+rel)
		return git("rev-parse", "HEAD")
	}

	git("init", "-q", "-b", "main")
	wf(t, filepath.Join(repo, "deploy", "sql", "v0.3.0", "upgrade.sql"), "SELECT 1;\n", 0o644)
	wf(t, filepath.Join(repo, "deploy", "sql", "v2.4.0", "upgrade.sql"), "SELECT 2;\n", 0o644)
	wf(t, filepath.Join(repo, "deploy", "sql", "v2.20.8", "upgrade.sql"), "SELECT 3;\n", 0o644)
	git("add", "-A")
	git("commit", "-q", "-m", "shipped tree")
	git("tag", "v0.3.0")
	recorded := edit("deploy/sql/v0.3.1/upgrade.sql", "SELECT 4;\n")

	state := filepath.Join(tmp, "state")
	if err := os.MkdirAll(state, 0o755); err != nil {
		t.Fatal(err)
	}
	wf(t, filepath.Join(state, "releases.tsv"),
		"0.3.0-rc.1\tbundle\tt\tw\tf\t"+recorded+"\n", 0o644)

	if out, err := run(); err != nil {
		t.Fatalf("unchanged shipped dirs must pass: %v\n%s", err, out)
	}

	edit("deploy/sql/v0.3.1/upgrade.sql", "SELECT 4; -- comment\n")
	if out, err := run(); err == nil || !strings.Contains(out, "deploy/sql/v0.3.1") {
		t.Fatalf("a comment-only edit of the recorded release's dir must be refused, got %v\n%s", err, out)
	}

	edit("deploy/sql/v0.3.0/upgrade.sql", "SELECT 1; -- comment\n")
	if out, err := run(); err == nil || !strings.Contains(out, "deploy/sql/v0.3.0") {
		t.Fatalf("a comment-only edit of a tag-shipped dir must be refused, got %v\n%s", err, out)
	}

	env = append(gateSQLFrozenEnv(""), "XDG_CONFIG_HOME="+filepath.Join(tmp, "no-config"))
	if out, err := run(); err == nil || !strings.Contains(out, "deploy/sql/v0.3.0") || !strings.Contains(out, "没有发布配置，只比对了 tag") {
		t.Fatalf("a host without a release config must refuse it by the tag and say so, got %v\n%s", err, out)
	}
	git("checkout", "v0.3.0", "--", "deploy/sql/v0.3.0")
	git("checkout", recorded, "--", "deploy/sql/v0.3.1")
	git("commit", "-q", "-m", "restore the shipped dirs")
	if out, err := run(); err != nil || !strings.Contains(out, "没有发布配置，只比对了 tag") {
		t.Fatalf("a host without a release config passes unchanged tag dirs and says what it compared, got %v\n%s", err, out)
	}
	env = gateSQLFrozenEnv(filepath.Join(tmp, "no-release.env"))
	if out, err := run(); err == nil || !strings.Contains(out, "no-release.env") {
		t.Fatalf("a named release config that is missing must fail, got %v\n%s", err, out)
	}
	env = gateSQLFrozenEnv(cfg)

	edit("deploy/sql/v2.4.0/upgrade.sql", "SELECT 2; -- comment\n")
	edit("deploy/sql/v2.20.8/upgrade.sql", "SELECT 3; -- comment\n")
	if out, err := run(); err != nil {
		t.Fatalf("edits of retired v2.x dirs must pass: %v\n%s", err, out)
	}

	realGit, err := exec.LookPath("git")
	if err != nil {
		t.Fatal(err)
	}
	for name, body := range map[string]string{
		"git": `case " $* " in *" tag "*) exit 1;; esac; exec "` + realGit + `" "$@"`,
		"awk": "exit 1",
	} {
		bin := filepath.Join(tmp, "failing-"+name)
		wf(t, filepath.Join(bin, name), "#!/bin/sh\n"+body+"\n", 0o755)
		env = append(gateSQLFrozenEnv(cfg), "PATH="+bin+string(os.PathListSeparator)+os.Getenv("PATH"))
		if out, err := run(); err == nil || !strings.Contains(out, "读不到已发布版本") {
			t.Errorf("a failing %s must refuse, as the shipped revisions are unknown, got %v\n%s", name, err, out)
		}
	}
}
