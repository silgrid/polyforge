package cli

import (
	"crypto/sha256"
	"fmt"
	"github.com/silgrid/polyforge/internal/polyforge/cellcfg"
	"github.com/silgrid/polyforge/internal/polyforge/supervisor"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
)

// doctor_layout_test.go (polyforge#174): the daemon supervision check
// (offline fail / unsupervised warn / supervised pass), the install
// layout checks (pi local release package, Claude skill symlink) and the
// v1 leftovers check with its backup-first cleanup commands. Every HOME
// is a scratch dir; tmux is a fake on PATH.

// fakeTmuxPath answers a PATH whose tmux exits with code (has-session:
// 0 = the loop session exists), followed by the ambient PATH.
func fakeTmuxPath(t *testing.T, code int) string {
	t.Helper()
	dir := t.TempDir()
	writeScript(t, dir, "tmux", "#!/bin/sh\nexit "+strconv.Itoa(code)+"\n")
	return dir + string(os.PathListSeparator) + os.Getenv("PATH")
}

// layoutRelease creates the release checkout install.sh maintains under
// <home>/.local/share/polyforge/release/current (a link to v9).
func layoutRelease(t *testing.T, home string) string {
	t.Helper()
	rel := filepath.Join(home, ".local", "share", "polyforge", "release")
	files := map[string]string{
		"v9/package.json":                                   `{"pi":{"skills":["./skills/polyforge"],"extensions":["./skills/polyforge/extensions/pf-chat.ts"]}}`,
		"v9/skills/polyforge/SKILL.md":                      "# polyforge\n",
		"v9/skills/polyforge/extensions/pf-chat.ts":         "// pf-chat\n",
		"v9/skills/polyforge/hooks/claude-session-start.sh": "#!/bin/sh\n",
	}
	for name, body := range files {
		p := filepath.Join(rel, filepath.FromSlash(name))
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Symlink("v9", filepath.Join(rel, "current")); err != nil && !os.IsExist(err) {
		t.Fatal(err)
	}
	return filepath.Join(rel, "current")
}

// layoutClaudeLink links <home>/.claude/skills/polyforge to the release.
func layoutClaudeLink(t *testing.T, home string) {
	t.Helper()
	dir := filepath.Join(home, ".claude", "skills")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	target := filepath.Join(home, ".local", "share", "polyforge", "release", "current", "skills", "polyforge")
	if err := os.Symlink(target, filepath.Join(dir, "polyforge")); err != nil {
		t.Fatal(err)
	}
}

func TestDoctorDaemonSupervision(t *testing.T) {
	srv := aiSever(t, &reqRecorder{}, map[string]bool{"polyforge": true}, 0, "")
	t.Run("daemon offline fails with the ensure command", func(t *testing.T) {
		env := doctorServerConfig(t, srv.URL, "k", filepath.Join(t.TempDir(), "dead.sock"), "polyforge")
		env["PATH"] = fakeTmuxPath(t, 0)
		code, _, doc := doctorStatus(t, env, "--json", "doctor")
		if code != 1 || doc.OK {
			t.Fatalf("offline daemon: exit %d ok %v, want 1/false", code, doc.OK)
		}
		st, detail := doctorFind(t, doc, "daemon socket")
		if st != "fail" || !strings.Contains(detail, "pf daemon ensure") {
			t.Fatalf("daemon socket = %s %q, want fail naming `pf daemon ensure`", st, detail)
		}
		if st, _ := doctorFind(t, doc, docChSupervision); st != "skip" {
			t.Fatalf("supervision with the daemon down = %s, want skip", st)
		}
	})
	t.Run("live unsupervised daemon warns with the fix", func(t *testing.T) {
		env := doctorServerConfig(t, srv.URL, "k", liveDaemonSocket(t, "m-u"), "polyforge")
		env["PATH"] = fakeTmuxPath(t, 1) // no polyforge-daemon session
		code, _, doc := doctorStatus(t, env, "--json", "doctor")
		st, detail := doctorFind(t, doc, docChSupervision)
		if st != "warn" || !strings.Contains(detail, "daemon.lock' true; do sleep 2; done; pf daemon ensure") || !strings.Contains(detail, "polyforge-daemon") {
			t.Fatalf("unsupervised = %s %q, want warn with the lock-waiting fix", st, detail)
		}
		if code != 0 || !doc.OK {
			t.Fatalf("a supervision warn must not move the exit code: exit %d ok %v", code, doc.OK)
		}
	})
	t.Run("live daemon without tmux installed warns", func(t *testing.T) {
		env := doctorServerConfig(t, srv.URL, "k", liveDaemonSocket(t, "m-n"), "polyforge")
		env["PATH"] = t.TempDir()
		_, _, doc := doctorStatus(t, env, "--json", "doctor")
		if st, detail := doctorFind(t, doc, docChSupervision); st != "warn" || !strings.Contains(detail, "install tmux") {
			t.Fatalf("no tmux = %s %q, want warn naming tmux", st, detail)
		}
	})
	t.Run("live supervised daemon passes", func(t *testing.T) {
		env := doctorServerConfig(t, srv.URL, "k", liveDaemonSocket(t, "m-s"), "polyforge")
		env["PATH"] = fakeTmuxPath(t, 0)
		_, _, doc := doctorStatus(t, env, "--json", "doctor")
		if st, detail := doctorFind(t, doc, docChSupervision); st != "pass" || !strings.Contains(detail, "polyforge-daemon") {
			t.Fatalf("supervised = %s %q, want pass", st, detail)
		}
	})
}

func TestPiLayoutCheck(t *testing.T) {
	t.Setenv("POLYFORGE_DATA_DIR", "")
	// never this machine's real seed root (review N2): an injected empty
	// root reads as a host wherever no fixture swaps it
	oldSeed := workstationSeedRoot
	workstationSeedRoot = t.TempDir()
	t.Cleanup(func() { workstationSeedRoot = oldSeed })
	cases := []struct {
		name, settings, status, detail string
		release                        bool
	}{
		{"no pi", "", "skip", "not set up", true},
		{"settings absent", "-", "warn", "re-run tools/install.sh", true},
		{"git entry (old layout)", `{"packages":["git:git@github.com:silgrid/polyforge.git@v2.7.0"]}`, "warn", "git clone", true},
		{"local release (tilde)", `{"packages":["npm:x","~/.local/share/polyforge/release/current"]}`, "pass", "release/current", true},
		{"local release (relative, as pi install writes it)", `{"packages":["../../.local/share/polyforge/release/current"]}`, "pass", "release/current", true},
		{"pinned version dir", `{"packages":["~/.local/share/polyforge/release/v9"]}`, "warn", "not the release tools/install.sh manages", true},
		{"release missing", `{"packages":["~/.local/share/polyforge/release/current"]}`, "warn", "no release is checked out", false},
		{"no polyforge package", `{"packages":["npm:x"]}`, "warn", "no polyforge pi package", true},
		{"malformed", "[1,", "warn", "cannot tell", true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			home := displayHome(t, "", tc.settings)
			if tc.release {
				layoutRelease(t, home)
			}
			c := piLayoutCheck(filepath.Join(home, ".pi", "agent"), home)
			if c.Status != tc.status || !strings.Contains(c.Detail, tc.detail) {
				t.Fatalf("got %s %q, want %s carrying %q", c.Status, c.Detail, tc.status, tc.detail)
			}
		})
	}
}

func TestClaudeLayoutCheck(t *testing.T) {
	t.Setenv("POLYFORGE_DATA_DIR", "")
	// never this machine's real seed root (review N2): an injected empty
	// root reads as a host wherever no fixture swaps it
	oldSeed := workstationSeedRoot
	workstationSeedRoot = t.TempDir()
	t.Cleanup(func() { workstationSeedRoot = oldSeed })
	t.Run("no claude", func(t *testing.T) {
		if c := claudeLayoutCheck(t.TempDir(), false); c.Status != "skip" {
			t.Fatalf("got %s %q", c.Status, c.Detail)
		}
	})
	t.Run("symlink to the release passes", func(t *testing.T) {
		home := displayHome(t, "-", "")
		layoutRelease(t, home)
		layoutClaudeLink(t, home)
		if c := claudeLayoutCheck(home, false); c.Status != "pass" {
			t.Fatalf("got %s %q", c.Status, c.Detail)
		}
	})
	t.Run("copied directory warns", func(t *testing.T) {
		home := displayHome(t, "-", "")
		layoutRelease(t, home)
		if err := os.MkdirAll(filepath.Join(home, ".claude", "skills", "polyforge"), 0o755); err != nil {
			t.Fatal(err)
		}
		if c := claudeLayoutCheck(home, false); c.Status != "warn" || !strings.Contains(c.Detail, "copied directory") {
			t.Fatalf("got %s %q", c.Status, c.Detail)
		}
	})
	t.Run("link elsewhere warns", func(t *testing.T) {
		home := displayHome(t, "-", "")
		if err := os.MkdirAll(filepath.Join(home, ".claude", "skills"), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(t.TempDir(), filepath.Join(home, ".claude", "skills", "polyforge")); err != nil {
			t.Fatal(err)
		}
		if c := claudeLayoutCheck(home, false); c.Status != "warn" || !strings.Contains(c.Detail, "links to") {
			t.Fatalf("got %s %q", c.Status, c.Detail)
		}
	})
	t.Run("not installed warns", func(t *testing.T) {
		home := displayHome(t, "-", "")
		if c := claudeLayoutCheck(home, false); c.Status != "warn" || !strings.Contains(c.Detail, "not installed") {
			t.Fatalf("got %s %q", c.Status, c.Detail)
		}
	})
}

// layoutComponents plants a scratch components volume (the test
// stand-in for /components): releases/v9 carrying the release
// checkout shape, current -> releases/v9, answering the volume's root.
func layoutComponents(t *testing.T) string {
	t.Helper()
	root := t.TempDir()
	rel := filepath.Join(root, "releases", "v9")
	for name, body := range map[string]string{
		"package.json":              `{"pi":{"skills":["./skills/polyforge"],"extensions":["./skills/polyforge/extensions/pf-chat.ts"]}}`,
		"skills/polyforge/SKILL.md": "# polyforge\n",
	} {
		p := filepath.Join(rel, filepath.FromSlash(name))
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Symlink("releases/v9", filepath.Join(root, "current")); err != nil {
		t.Fatal(err)
	}
	return root
}

// layoutImage swaps both seams to a scratch machine judged as the
// workstation image — a seed with its manifest and a scratch components
// volume — answering the volume root (the /components stand-in).
func layoutImage(t *testing.T) string {
	t.Helper()
	t.Setenv("POLYFORGE_DATA_DIR", "")
	vol := layoutComponents(t)
	seed := t.TempDir()
	ver := filepath.Join(seed, "releases", "v0.2.4")
	if err := os.MkdirAll(ver, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(ver, "manifest.json"), []byte("{}\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	oldSeed, oldVol := workstationSeedRoot, componentsVolumeRoot
	workstationSeedRoot, componentsVolumeRoot = seed, vol
	t.Cleanup(func() { workstationSeedRoot, componentsVolumeRoot = oldSeed, oldVol })
	return vol
}

// TestPiLayoutCheckImageCurrent (polyforge#175, AC2): inside the image
// the pi package check wants the components volume's current, warns
// with the image's fix (never tools/install.sh, which no image runs),
// and the pre-#162 data-dir release layout is refused with a migration
// note — never bridged.
func TestPiLayoutCheckImageCurrent(t *testing.T) {
	t.Run("the components volume's current passes", func(t *testing.T) {
		vol := layoutImage(t)
		cur := filepath.Join(vol, "current")
		home := displayHome(t, "", `{"packages":["`+cur+`"]}`)
		c := piLayoutCheck(filepath.Join(home, ".pi", "agent"), home)
		if c.Status != "pass" || !strings.Contains(c.Detail, cur) {
			t.Fatalf("got %s %q, want pass naming the components current %s", c.Status, c.Detail, cur)
		}
		if !workstationImage() {
			t.Fatal("the fixture must judge the machine as the image")
		}
	})
	t.Run("a checkout elsewhere warns with the image's fix, never install.sh", func(t *testing.T) {
		vol := layoutImage(t)
		// a local checkout that is NOT the components current (the
		//// relative form pi install writes would resolve to home — an
		// absolute scratch checkout exercises the same branch)
		elsewhere := filepath.Join(t.TempDir(), "checkout")
		if err := os.MkdirAll(filepath.Join(elsewhere, "skills", "polyforge"), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(elsewhere, "skills", "polyforge", "SKILL.md"), []byte("# polyforge\n"), 0o644); err != nil {
			t.Fatal(err)
		}
		home := displayHome(t, "", `{"packages":["`+elsewhere+`"]}`)
		c := piLayoutCheck(filepath.Join(home, ".pi", "agent"), home)
		if c.Status != "warn" || !strings.Contains(c.Detail, elsewhere) {
			t.Fatalf("got %s %q, want warn naming the other checkout", c.Status, c.Detail)
		}
		if strings.Contains(c.Detail, "tools/install.sh") {
			t.Fatalf("the image's fix must not point at tools/install.sh (no image runs it): %s", c.Detail)
		}
		if !strings.Contains(c.Detail, filepath.Join(vol, "current")) {
			t.Fatalf("the image's fix must name the components current: %s", c.Detail)
		}
	})
	t.Run("the pre-#162 data-dir release layout is refused with a migration note", func(t *testing.T) {
		layoutImage(t)
		home := displayHome(t, "", "-")
		// the #161-era volume: <data-dir>/release/<ver> with a current
		// inside — the layout the install transaction refuses
		legacy := filepath.Join(home, ".local", "share", "polyforge", "release")
		if err := os.MkdirAll(filepath.Join(legacy, "v0.1.0"), 0o755); err != nil {
			t.Fatal(err)
		}
		c := piLayoutCheck(filepath.Join(home, ".pi", "agent"), home)
		if c.Status != "warn" {
			t.Fatalf("got %s %q, want the legacy layout refused", c.Status, c.Detail)
		}
		for _, want := range []string{"pre-#162", "migrate"} {
			if !strings.Contains(c.Detail, want) {
				t.Fatalf("the legacy-layout detail must carry %q: %s", want, c.Detail)
			}
		}
		if strings.Contains(c.Detail, "tools/install.sh") {
			t.Fatalf("the image's refusal must not point at tools/install.sh: %s", c.Detail)
		}
	})
}

// TestClaudeLayoutCheckImageCurrent (polyforge#175, AC2): inside the
// image the Claude skill check wants the components current's skill —
// a correct link passes, a copied directory warns with the image's
// fix (never tools/install.sh).
func TestClaudeLayoutCheckImageCurrent(t *testing.T) {
	t.Run("a link to the components current's skill passes", func(t *testing.T) {
		vol := layoutImage(t)
		home := displayHome(t, "-", "")
		dir := filepath.Join(home, ".claude", "skills")
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
		want := filepath.Join(vol, "current", "skills", "polyforge")
		if err := os.Symlink(want, filepath.Join(dir, "polyforge")); err != nil {
			t.Fatal(err)
		}
		c := claudeLayoutCheck(home, false)
		if c.Status != "pass" || !strings.Contains(c.Detail, want) {
			t.Fatalf("got %s %q, want pass naming the components current's skill", c.Status, c.Detail)
		}
	})
	t.Run("a copied directory warns with the image's fix, never install.sh", func(t *testing.T) {
		layoutImage(t)
		home := displayHome(t, "-", "")
		if err := os.MkdirAll(filepath.Join(home, ".claude", "skills", "polyforge"), 0o755); err != nil {
			t.Fatal(err)
		}
		c := claudeLayoutCheck(home, false)
		if c.Status != "warn" || !strings.Contains(c.Detail, "copied directory") {
			t.Fatalf("got %s %q, want the copied-directory warn", c.Status, c.Detail)
		}
		if strings.Contains(c.Detail, "tools/install.sh") {
			t.Fatalf("the image's fix must not point at tools/install.sh: %s", c.Detail)
		}
	})
}

// pinV1Source registers src's owner/repo hash as a v1 source for one
// test (so a fixture without the polyforge name still exercises the
// hashed rule) and restores the pin list afterwards.
func pinV1Source(t *testing.T, src string) {
	t.Helper()
	key := ownerRepoKey(src)
	if key == "" {
		t.Fatalf("no owner/repo in %q", src)
	}
	v1PkgOwnerRepoHashes = append(v1PkgOwnerRepoHashes, fmt.Sprintf("%x", sha256.Sum256([]byte(key))))
	t.Cleanup(func() {
		v1PkgOwnerRepoHashes = v1PkgOwnerRepoHashes[:len(v1PkgOwnerRepoHashes)-1]
	})
}

// TestOwnerRepoKey: the normalization feeding the v1 hash pin — scp,
// https and github.com forms of one repo, with and without @version and
// .git, all yield the same lower-cased owner/repo; a source with fewer
// than two path components yields "".
func TestOwnerRepoKey(t *testing.T) {
	for _, tc := range []struct{ in, want string }{
		{"git:git@github.com:silgrid/polyforge.git", "silgrid/polyforge"},
		{"git:git@github.com:silgrid/polyforge.git@v2.7.0", "silgrid/polyforge"},
		{"https://github.com/silgrid/polyforge.git", "silgrid/polyforge"},
		{"github.com/silgrid/polyforge@v2.7.0", "silgrid/polyforge"},
		{"git@github.com:SILGRID/Polyforge.git", "silgrid/polyforge"},
		{"polyforge", ""},
		{"", ""},
	} {
		if got := ownerRepoKey(tc.in); got != tc.want {
			t.Errorf("ownerRepoKey(%q) = %q, want %q", tc.in, got, tc.want)
		}
	}
}

// TestV1LeftoversCheck: a HOME carrying every v1 artifact warns and the
// printed commands — run in that HOME with fake pi/claude — back up
// first and then remove exactly the v1 artifacts; a clean HOME passes.
func TestV1LeftoversCheck(t *testing.T) {
	t.Setenv("POLYFORGE_DATA_DIR", "")
	// never this machine's real seed root (review N2): an injected empty
	// root reads as a host wherever no fixture swaps it
	oldSeed := workstationSeedRoot
	workstationSeedRoot = t.TempDir()
	t.Cleanup(func() { workstationSeedRoot = oldSeed })
	t.Run("clean home passes", func(t *testing.T) {
		home := displayHome(t, "{}", `{"packages":["~/.local/share/polyforge/release/current"]}`)
		layoutRelease(t, home)
		layoutClaudeLink(t, home)
		if c := v1LeftoversCheck(home, filepath.Join(home, ".pi", "agent")); c.Status != "pass" {
			t.Fatalf("got %s %q", c.Status, c.Detail)
		}
	})
	t.Run("a hashed v1 source without the polyforge name still warns", func(t *testing.T) {
		// The real v1 pi package source (the 1.1.x harness repo) does not
		// carry the polyforge name; it is pinned by sha256 of its
		// owner/repo (polyforge#262). The pin is pointed at a fictional
		// owner/repo here so the fixture carries no internal literal — a
		// name-only rule would pass it.
		v1Src := "git:git@github.com:acme/legacy-harness.git"
		pinV1Source(t, v1Src)
		home := displayHome(t, "{}", `{"packages":["`+v1Src+`"]}`)
		c := v1LeftoversCheck(home, filepath.Join(home, ".pi", "agent"))
		if c.Status != "warn" || !strings.Contains(c.Detail, v1Src) {
			t.Fatalf("got %s %q, want warn naming %s", c.Status, c.Detail, v1Src)
		}
		if !strings.Contains(c.Detail, "pi remove") {
			t.Fatalf("detail lacks the removal command: %s", c.Detail)
		}
	})
	t.Run("a v2 git clone is the pi install layout's finding, not a v1 leftover", func(t *testing.T) {
		home := displayHome(t, "{}", `{"packages":["git:git@github.com:silgrid/polyforge.git@v2.7.0"]}`)
		if c := v1LeftoversCheck(home, filepath.Join(home, ".pi", "agent")); c.Status != "pass" {
			t.Fatalf("got %s %q, want pass", c.Status, c.Detail)
		}
	})
	t.Run("v2 pf-chat settings extensions pass", func(t *testing.T) {
		// polyforge#262 B1: a v2 progress-display extension always lives
		// under skills/polyforge/extensions/pf-chat.ts, so its path contains
		// polyforge. The extensions arm must not run the packages name rule:
		// piDisplayCheck (doctor_display.go) and doctor.md's `pi progress
		// display` row both treat these entries as a passing v2 setup.
		home := displayHome(t, "{}",
			`{"extensions":["/src/polyforge/skills/polyforge/extensions/pf-chat.ts","~/.local/share/polyforge/release/current/skills/polyforge/extensions/pf-chat.ts"]}`)
		if c := v1LeftoversCheck(home, filepath.Join(home, ".pi", "agent")); c.Status != "pass" {
			t.Fatalf("got %s %q, want pass", c.Status, c.Detail)
		}
	})
	t.Run("v1 artifacts warn with working backup-first commands", func(t *testing.T) {
		v1Src := "git:git@github.com:acme/old-polyforge.git"
		home := displayHome(t, `{"enabledPlugins":{"polyforge@acme-market":true}}`,
			`{"packages":["`+v1Src+`","~/.local/share/polyforge/release/current"],"extensions":["/x/plugins/polyforge/pi/extensions/polyforge/index.js"]}`)
		agent := filepath.Join(home, ".pi", "agent")
		for _, p := range []string{
			filepath.Join(agent, "extensions", "polyforge", "index.js"),
			filepath.Join(home, ".claude", "skills", "using-polyforge", "SKILL.md"),
			filepath.Join(home, ".claude", "skills", "pf-spec", "SKILL.md"),
			filepath.Join(home, ".claude", "skills", "unrelated", "SKILL.md"),
		} {
			if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(p, []byte("v1\n"), 0o644); err != nil {
				t.Fatal(err)
			}
		}
		plugDir := filepath.Join(home, ".claude", "plugins")
		if err := os.MkdirAll(plugDir, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(plugDir, "installed_plugins.json"), []byte(`{"version":2,"plugins":{"polyforge@acme-market":[{}],"other@mkt":[{}]}}`), 0o644); err != nil {
			t.Fatal(err)
		}

		c := v1LeftoversCheck(home, agent)
		if c.Status != "warn" {
			t.Fatalf("got %s %q, want warn", c.Status, c.Detail)
		}
		for _, want := range []string{v1Src, "extensions/polyforge", "using-polyforge", "pf-spec", "polyforge@acme-market", "polyforge-v1-backup-", "pi remove", "claude plugin uninstall", "by hand"} {
			if !strings.Contains(c.Detail, want) {
				t.Fatalf("detail lacks %q: %s", want, c.Detail)
			}
		}
		if strings.Contains(c.Detail, "other@mkt") || strings.Contains(c.Detail, "unrelated") || strings.Contains(c.Detail, "pi package ~/.local/share/polyforge/release/current") {
			t.Fatalf("detail names a non-v1 artifact: %s", c.Detail)
		}

		// run the printed commands (the text after "): " up to the manual note)
		_, cmds, ok := strings.Cut(c.Detail, "restart the harness sessions): ")
		if !ok {
			t.Fatalf("no command section in %q", c.Detail)
		}
		cmds, _, _ = strings.Cut(cmds, " — then, by hand")
		bin := t.TempDir()
		journal := filepath.Join(t.TempDir(), "journal")
		writeScript(t, bin, "pi", "#!/bin/sh\necho \"pi $*\" >> "+journal+"\n")
		writeScript(t, bin, "claude", "#!/bin/sh\necho \"claude $*\" >> "+journal+"\n")
		cmd := exec.Command("sh", "-c", cmds)
		cmd.Env = []string{"HOME=" + home, "PATH=" + bin + ":/usr/bin:/bin"}
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("cleanup commands failed: %v\n%s\n%s", err, cmds, out)
		}
		backups, _ := filepath.Glob(filepath.Join(home, "polyforge-v1-backup-*"))
		if len(backups) != 1 {
			t.Fatalf("want exactly one backup dir, got %v", backups)
		}
		for _, rel := range []string{"pi-settings.json", "pi-extension-polyforge/index.js", "claude-skill-using-polyforge/SKILL.md", "claude-skill-pf-spec/SKILL.md", "installed_plugins.json", "claude-settings.json"} {
			if _, err := os.Stat(filepath.Join(backups[0], rel)); err != nil {
				t.Fatalf("backup lacks %s: %v", rel, err)
			}
		}
		for _, gone := range []string{filepath.Join(agent, "extensions", "polyforge"), filepath.Join(home, ".claude", "skills", "using-polyforge")} {
			if _, err := os.Lstat(gone); err == nil {
				t.Fatalf("%s still present after cleanup", gone)
			}
		}
		if _, err := os.Stat(filepath.Join(home, ".claude", "skills", "unrelated")); err != nil {
			t.Fatal("cleanup touched a non-v1 skill")
		}
		raw, _ := os.ReadFile(journal)
		if !strings.Contains(string(raw), "pi remove "+v1Src) || !strings.Contains(string(raw), "claude plugin uninstall polyforge@acme-market") {
			t.Fatalf("harness removal commands not run: %q", raw)
		}
	})
}

// TestClaudeLayoutFix: `--fix-install-layout` links a
// missing skill, repoints a link elsewhere, leaves a correct link
// byte-for-byte alone, and never touches a copied directory, a home
// without ~/.claude, or a skill with no release behind it.
func TestClaudeLayoutFix(t *testing.T) {
	t.Setenv("POLYFORGE_DATA_DIR", "")
	skillOf := func(home string) string { return filepath.Join(home, ".claude", "skills", "polyforge") }
	wantOf := func(home string) string {
		return filepath.Join(home, ".local", "share", "polyforge", "release", "current", "skills", "polyforge")
	}
	readlink := func(t *testing.T, p string) string {
		t.Helper()
		target, err := os.Readlink(p)
		if err != nil {
			t.Fatalf("%s is not a symlink: %v", p, err)
		}
		return target
	}
	t.Run("missing skill with a release is linked, then a no-op", func(t *testing.T) {
		home := displayHome(t, "-", "")
		layoutRelease(t, home)
		if c := claudeLayoutCheck(home, false); c.Status != "warn" || !strings.Contains(c.Detail, "--fix-install-layout") {
			t.Fatalf("report run: %s %q, want warn naming the fix flag", c.Status, c.Detail)
		}
		if _, err := os.Lstat(skillOf(home)); err == nil {
			t.Fatal("the report run created the skill")
		}
		if c := claudeLayoutCheck(home, true); c.Status != "pass" || !strings.Contains(c.Detail, "created") {
			t.Fatalf("fix run: %s %q, want pass", c.Status, c.Detail)
		}
		if got := readlink(t, skillOf(home)); got != wantOf(home) {
			t.Fatalf("link target %q, want %q", got, wantOf(home))
		}
		if c := claudeLayoutCheck(home, true); c.Status != "pass" || strings.Contains(c.Detail, "--fix-install-layout") {
			t.Fatalf("second fix run: %s %q, want a plain pass", c.Status, c.Detail)
		}
		if got := readlink(t, skillOf(home)); got != wantOf(home) {
			t.Fatalf("second run moved the link to %q", got)
		}
	})
	t.Run("a link elsewhere is repointed, its old target untouched", func(t *testing.T) {
		home := displayHome(t, "-", "")
		layoutRelease(t, home)
		other := t.TempDir()
		if err := os.WriteFile(filepath.Join(other, "SKILL.md"), []byte("other\n"), 0o644); err != nil {
			t.Fatal(err)
		}
		if err := os.MkdirAll(filepath.Join(home, ".claude", "skills", "mine"), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(other, skillOf(home)); err != nil {
			t.Fatal(err)
		}
		if c := claudeLayoutCheck(home, true); c.Status != "pass" || !strings.Contains(c.Detail, "repaired") {
			t.Fatalf("fix run: %s %q, want pass", c.Status, c.Detail)
		}
		if got := readlink(t, skillOf(home)); got != wantOf(home) {
			t.Fatalf("link target %q, want %q", got, wantOf(home))
		}
		if b, err := os.ReadFile(filepath.Join(other, "SKILL.md")); err != nil || string(b) != "other\n" {
			t.Fatalf("the old target changed: %q %v", b, err)
		}
		entries, _ := os.ReadDir(filepath.Join(home, ".claude", "skills"))
		var names []string
		for _, e := range entries {
			names = append(names, e.Name())
		}
		if strings.Join(names, ",") != "mine,polyforge" {
			t.Fatalf("skills dir = %v, want only mine and polyforge (no temp link left)", names)
		}
	})
	t.Run("a dangling link with no release keeps the install.sh warning", func(t *testing.T) {
		home := displayHome(t, "-", "")
		if err := os.MkdirAll(filepath.Join(home, ".claude", "skills"), 0o755); err != nil {
			t.Fatal(err)
		}
		gone := filepath.Join(t.TempDir(), "gone")
		if err := os.Symlink(gone, skillOf(home)); err != nil {
			t.Fatal(err)
		}
		c := claudeLayoutCheck(home, true)
		if c.Status != "warn" || !strings.Contains(c.Detail, "tools/install.sh") || strings.Contains(c.Detail, "--fix-install-layout") {
			t.Fatalf("got %s %q, want warn pointing at tools/install.sh only", c.Status, c.Detail)
		}
		if got := readlink(t, skillOf(home)); got != gone {
			t.Fatalf("the link was rewritten to %q without a release", got)
		}
	})
	t.Run("missing skill with no release creates nothing", func(t *testing.T) {
		home := displayHome(t, "-", "")
		c := claudeLayoutCheck(home, true)
		if c.Status != "warn" || !strings.Contains(c.Detail, "tools/install.sh") || strings.Contains(c.Detail, "--fix-install-layout") {
			t.Fatalf("got %s %q, want warn pointing at tools/install.sh only", c.Status, c.Detail)
		}
		for _, p := range []string{skillOf(home), filepath.Join(home, ".claude", "skills"), filepath.Join(home, ".local")} {
			if _, err := os.Lstat(p); err == nil {
				t.Fatalf("the fix created %s without a release", p)
			}
		}
	})
	t.Run("a copied directory is left in place", func(t *testing.T) {
		home := displayHome(t, "-", "")
		layoutRelease(t, home)
		copied := filepath.Join(skillOf(home), "SKILL.md")
		if err := os.MkdirAll(filepath.Dir(copied), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(copied, []byte("copied\n"), 0o644); err != nil {
			t.Fatal(err)
		}
		c := claudeLayoutCheck(home, true)
		if c.Status != "warn" || !strings.Contains(c.Detail, "copied directory") || !strings.Contains(c.Detail, "tools/install.sh") {
			t.Fatalf("got %s %q, want the copied-directory warn", c.Status, c.Detail)
		}
		if st, err := os.Lstat(skillOf(home)); err != nil || !st.IsDir() {
			t.Fatalf("the copied directory was replaced: %v", err)
		}
		if b, _ := os.ReadFile(copied); string(b) != "copied\n" {
			t.Fatalf("the copied skill changed: %q", b)
		}
	})
	t.Run("no ~/.claude is skipped and not created", func(t *testing.T) {
		home := t.TempDir()
		layoutRelease(t, home)
		if c := claudeLayoutCheck(home, true); c.Status != "skip" {
			t.Fatalf("got %s %q, want skip", c.Status, c.Detail)
		}
		if _, err := os.Lstat(filepath.Join(home, ".claude")); err == nil {
			t.Fatal("the fix created ~/.claude")
		}
	})
	t.Run("a correct link is a byte-level no-op", func(t *testing.T) {
		home := displayHome(t, "-", "")
		layoutRelease(t, home)
		layoutClaudeLink(t, home)
		before := readlink(t, skillOf(home))
		stBefore, _ := os.Lstat(skillOf(home))
		for i := 0; i < 2; i++ {
			if c := claudeLayoutCheck(home, true); c.Status != "pass" || strings.Contains(c.Detail, "--fix-install-layout") {
				t.Fatalf("run %d: %s %q, want a plain pass", i, c.Status, c.Detail)
			}
		}
		stAfter, _ := os.Lstat(skillOf(home))
		if after := readlink(t, skillOf(home)); after != before || !stAfter.ModTime().Equal(stBefore.ModTime()) || !os.SameFile(stBefore, stAfter) {
			t.Fatalf("the correct link was rewritten: %q -> %q", before, after)
		}
	})
}

// TestDoctorFixInstallLayoutFlag: the flag is refused
// with --harness (exit 1, nothing written), the default report stays
// read-only, and `pf doctor --fix-install-layout` links the skill.
func TestDoctorFixInstallLayoutFlag(t *testing.T) {
	env := withMappingConfig(t)
	home := t.TempDir()
	env["HOME"] = home
	env["PI_CODING_AGENT_DIR"] = ""
	env["POLYFORGE_DATA_DIR"] = filepath.Join(home, ".local", "share", "polyforge")
	layoutRelease(t, home)
	if err := os.MkdirAll(filepath.Join(home, ".claude"), 0o755); err != nil {
		t.Fatal(err)
	}
	skill := filepath.Join(home, ".claude", "skills", "polyforge")
	want := filepath.Join(env["POLYFORGE_DATA_DIR"], "release", "current", "skills", "polyforge")

	code, _, stderr := runPf(t, env, "doctor", "--harness", "--fix-install-layout")
	if code != 1 || !strings.Contains(stderr, "doctor: --fix-install-layout cannot be combined with --harness") {
		t.Fatalf("--harness --fix-install-layout: exit %d stderr %q, want exit 1 and the refusal", code, stderr)
	}
	if _, err := os.Lstat(skill); err == nil {
		t.Fatal("the refused run created the skill")
	}

	_, _, doc := doctorStatus(t, env, "--json", "doctor")
	if st, detail := doctorFind(t, doc, docChClaudeLayout); st != "warn" || !strings.Contains(detail, "--fix-install-layout") {
		t.Fatalf("report run: %s %q, want warn naming the fix", st, detail)
	}
	if _, err := os.Lstat(skill); err == nil {
		t.Fatal("the default report created the skill")
	}

	_, _, doc = doctorStatus(t, env, "--json", "doctor", "--fix-install-layout")
	if st, detail := doctorFind(t, doc, docChClaudeLayout); st != "pass" {
		t.Fatalf("fix run: %s %q, want pass", st, detail)
	}
	if got, err := os.Readlink(skill); err != nil || got != want {
		t.Fatalf("link = %q %v, want %q", got, err, want)
	}

	_, _, doc = doctorStatus(t, env, "--json", "doctor")
	if st, detail := doctorFind(t, doc, docChClaudeLayout); st != "pass" {
		t.Fatalf("after the fix: %s %q, want pass", st, detail)
	}
}

// TestCellLayoutNote: the supervision row warns on a
// pre-Cell data dir (naming the migration) and on a pre-migration copy kept
// after the rollback window closed; a fresh dir, a migrated one inside the
// window and a clean one say nothing.
func TestCellLayoutNote(t *testing.T) {
	dir := t.TempDir()
	if warn, _ := cellLayoutNote(dir); warn {
		t.Fatal("an empty data dir is fresh, not a warning")
	}
	if err := os.WriteFile(filepath.Join(dir, "daemon-id"), []byte("m\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if warn, note := cellLayoutNote(dir); !warn || !strings.Contains(note, "pf migrate cell-layout") {
		t.Fatalf("a pre-Cell dir must warn naming the migration: %v %q", warn, note)
	}
	if _, err := cellcfg.ApplyMigration(dir); err != nil {
		t.Fatal(err)
	}
	if warn, note := cellLayoutNote(dir); warn {
		t.Fatalf("inside the rollback window the copy is the rollback source: %q", note)
	}
	marker := filepath.Join(cellcfg.CellDir(dir, cellcfg.DefaultProfile), cellcfg.AcceptedWorkMarker)
	if err := os.WriteFile(marker, []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
	if warn, note := cellLayoutNote(dir); !warn || !strings.Contains(note, "stale") {
		t.Fatalf("a copy kept after the window must warn: %v %q", warn, note)
	}
	if err := os.Remove(filepath.Join(dir, "daemon-id")); err != nil {
		t.Fatal(err)
	}
	if warn, _ := cellLayoutNote(dir); warn {
		t.Fatal("with the copy removed nothing is left to say")
	}
}

// containerFiles points the container probe at a test-owned marker file
// (exists) and answers its path; the package variable is the seam, so
// the machine the test runs in — a dev container with a real
// /.dockerenv — cannot flip a case.
func containerFiles(t *testing.T, exists bool) string {
	t.Helper()
	marker := filepath.Join(t.TempDir(), ".containerenv")
	old := supervisor.ContainerMarkerFiles
	if exists {
		if err := os.WriteFile(marker, []byte(""), 0o644); err != nil {
			t.Fatal(err)
		}
		supervisor.ContainerMarkerFiles = []string{marker}
	} else {
		supervisor.ContainerMarkerFiles = []string{marker}
	}
	t.Cleanup(func() { supervisor.ContainerMarkerFiles = old })
	return marker
}

// TestDoctorSupervisionContainerPass (polyforge#160, AC1): a live daemon
// whose environment carries the supervision marker, checked inside a
// container, is supervised — pass, naming the container supervisor —
// with no tmux or systemd involved. Each failing combination stays a
// warn: the marker alone (no container file, a host that inherited the
// variable), the container alone (a daemon started by hand), an empty
// environment.
func TestDoctorSupervisionContainerPass(t *testing.T) {
	// no tmux and no systemctl reachable: every non-container branch is a
	// deterministic warn, whatever the host running the test carries
	t.Setenv("PATH", t.TempDir())
	t.Setenv(supervisor.MarkerEnv, "") // the CALLER's env plays no part
	supervised := []string{"HOME", "PATH", supervisor.MarkerEnv}

	// the container supervisor: the daemon's env carries the marker and
	// the container file exists
	containerFiles(t, true)
	c := supervisionCheck(true, supervised)
	if c.Status != "pass" || !strings.Contains(c.Detail, "container supervisor") {
		t.Fatalf("a container-supervised daemon must pass naming the container supervisor: %+v", c)
	}
	// a daemon WITHOUT the marker in a container is unsupervised: warn
	if c := supervisionCheck(true, []string{"HOME", "PATH"}); c.Status != "warn" {
		t.Fatalf("a hand-started daemon in a container must stay a warn: %+v", c)
	}
	// the daemon's marker without the container file (a host shell that
	// inherited the variable): warn, never a container pass
	containerFiles(t, false)
	if c := supervisionCheck(true, supervised); c.Status != "warn" {
		t.Fatalf("the marker without the container file must stay a warn: %+v", c)
	}
}

// TestDoctorPrerequisitesInContainer (polyforge#160, Q7 B): under the
// container supervisor tmux is not required — a PATH whose only gap is
// tmux passes with the exemption named; on the host the same PATH warns
// naming tmux.
func TestDoctorPrerequisitesInContainer(t *testing.T) {
	look := func(tool string) (string, error) {
		if tool == "tmux" {
			return "", exec.ErrNotFound
		}
		return "/usr/bin/" + tool, nil
	}
	c := prerequisitesCheck(look, false)
	if c.Status != "warn" || !strings.Contains(c.Detail, "tmux") {
		t.Fatalf("on the host a missing tmux must warn: %+v", c)
	}
	c = prerequisitesCheck(look, true)
	if c.Status != "pass" || !strings.Contains(c.Detail, "container supervisor") {
		t.Fatalf("under the container supervisor a missing tmux must pass naming the exemption: %+v", c)
	}
}

// TestDoctorContainerJudgmentIsTheOneHelper (r1#2): the judgment both
// doctor rows share — a tmux loop or a systemd unit answering first
// keeps its own verdict (the daemon's environment reports NAMES only,
// so a tmux-started daemon inside a container cannot be told apart by
// the marker name and must not read as container-supervised); only the
// pure container case judges container-supervised.
func TestDoctorContainerJudgmentIsTheOneHelper(t *testing.T) {
	supervised := []string{"HOME", "PATH", supervisor.MarkerEnv}
	t.Setenv("PATH", t.TempDir()) // no tmux, no systemctl
	containerFiles(t, true)
	if !containerSupervisedDaemon(true, supervised) {
		t.Fatal("a container daemon with the marker and no tmux/systemd is container-supervised")
	}
	// a tmux loop answering: NOT container-supervised — the daemon is
	// the tmux loop's, whatever the marker name alone could suggest
	t.Setenv("PATH", fakeTmuxPath(t, 0))
	if containerSupervisedDaemon(true, supervised) {
		t.Fatal("a tmux-supervised daemon inside a container must keep the tmux verdict")
	}
	// no marker in the daemon's environment: never
	t.Setenv("PATH", t.TempDir())
	if containerSupervisedDaemon(true, []string{"HOME", "PATH"}) {
		t.Fatal("a hand-started daemon is never container-supervised")
	}
	// the daemon down: never
	if containerSupervisedDaemon(false, supervised) {
		t.Fatal("a daemon that does not answer is never container-supervised")
	}
	// the container file alone (a host that inherited the marker):
	// never
	containerFiles(t, false)
	if containerSupervisedDaemon(true, supervised) {
		t.Fatal("the marker without the container file is never container-supervised")
	}
}

// TestClaudeLayoutCheckBundleStationSkill: in the workstation's Bundle
// layout (<state>/components/releases/<id>/{bin/pf, station/skills/polyforge})
// a ~/.claude/skills/polyforge link to the station skill of the release
// this pf runs from passes — through a symlinked path too — and
// --fix-install-layout leaves it alone; a link to another release's
// skill, or a pf outside a Bundle release, keeps the warn.
func TestClaudeLayoutCheckBundleStationSkill(t *testing.T) {
	t.Setenv("POLYFORGE_DATA_DIR", "")
	oldSeed := workstationSeedRoot
	workstationSeedRoot = t.TempDir()
	t.Cleanup(func() { workstationSeedRoot = oldSeed })
	releases := filepath.Join(t.TempDir(), "components", "releases")
	release := func(id string) (pf, skill string) {
		t.Helper()
		root := filepath.Join(releases, id)
		skill = filepath.Join(root, "station", "skills", "polyforge")
		for _, d := range []string{filepath.Join(root, "bin"), skill} {
			if err := os.MkdirAll(d, 0o755); err != nil {
				t.Fatal(err)
			}
		}
		pf = filepath.Join(root, "bin", "pf")
		for _, f := range []string{pf, filepath.Join(skill, "SKILL.md")} {
			if err := os.WriteFile(f, []byte("x"), 0o755); err != nil {
				t.Fatal(err)
			}
		}
		return pf, skill
	}
	curPf, curSkill := release("11111111-1111-4111-8111-111111111111")
	_, oldSkill := release("22222222-2222-4222-8222-222222222222")
	running := func(exe string) {
		old := pfExecutable
		pfExecutable = func() (string, error) { return exe, nil }
		t.Cleanup(func() { pfExecutable = old })
	}
	link := func(t *testing.T, target string) string {
		t.Helper()
		home := displayHome(t, "-", "")
		dir := filepath.Join(home, ".claude", "skills")
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(target, filepath.Join(dir, "polyforge")); err != nil {
			t.Fatal(err)
		}
		return home
	}
	t.Run("the running release's station skill passes, and the fix leaves it", func(t *testing.T) {
		// pf reached through a symlink on PATH (~/.local/bin/pf -> the release's bin/pf)
		onPath := filepath.Join(t.TempDir(), "pf")
		if err := os.Symlink(curPf, onPath); err != nil {
			t.Fatal(err)
		}
		running(onPath)
		home := link(t, curSkill)
		for _, fix := range []bool{false, true} {
			c := claudeLayoutCheck(home, fix)
			if c.Status != "pass" || !strings.Contains(c.Detail, "workstation Bundle release") {
				t.Fatalf("fix=%v: got %s %q, want the Bundle pass", fix, c.Status, c.Detail)
			}
		}
		if got, _ := os.Readlink(filepath.Join(home, ".claude", "skills", "polyforge")); got != curSkill {
			t.Fatalf("--fix-install-layout repointed the Bundle link to %q", got)
		}
	})
	t.Run("another release's skill warns", func(t *testing.T) {
		running(curPf)
		if c := claudeLayoutCheck(link(t, oldSkill), false); c.Status != "warn" || !strings.Contains(c.Detail, "links to") {
			t.Fatalf("got %s %q, want the link-elsewhere warn", c.Status, c.Detail)
		}
	})
	t.Run("a pf outside a Bundle release keeps the warn", func(t *testing.T) {
		running(filepath.Join(t.TempDir(), "pf"))
		if c := claudeLayoutCheck(link(t, curSkill), false); c.Status != "warn" {
			t.Fatalf("got %s %q, want warn: this pf is not that release's", c.Status, c.Detail)
		}
	})
}
