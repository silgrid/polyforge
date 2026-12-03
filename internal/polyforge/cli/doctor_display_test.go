package cli

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// doctor_display_test.go: the harness checks — the retired Claude Code
// statusLine face, the pi package shapes, the retired
// chat state row, and the unchanged exit code.

// displayHome builds a scratch HOME: claudeSettings / piSettings are
// written when non-empty; "-" creates the harness dir without settings.
func displayHome(t *testing.T, claudeSettings, piSettings string) string {
	t.Helper()
	home := t.TempDir()
	for _, h := range []struct{ dir, body string }{
		{filepath.Join(home, ".claude"), claudeSettings},
		{filepath.Join(home, ".pi", "agent"), piSettings},
	} {
		if h.body == "" {
			continue
		}
		if err := os.MkdirAll(h.dir, 0o755); err != nil {
			t.Fatal(err)
		}
		if h.body != "-" {
			if err := os.WriteFile(filepath.Join(h.dir, "settings.json"), []byte(h.body), 0o644); err != nil {
				t.Fatal(err)
			}
		}
	}
	return home
}

// writeScript writes an executable script under dir.
func writeScript(t *testing.T, dir, name, body string) string {
	t.Helper()
	p := filepath.Join(dir, name)
	if err := os.WriteFile(p, []byte(body), 0o755); err != nil {
		t.Fatal(err)
	}
	return p
}

func statusLineSettings(cmd string) string {
	b, _ := json.Marshal(map[string]any{"statusLine": map[string]any{"type": "command", "command": cmd}})
	return string(b)
}

// TestClaudeStatuslineCheck: a statusLine still running
// the retired `pf watch --statusline` — directly or through a script —
// warns with the removal; anything else passes.
func TestClaudeStatuslineCheck(t *testing.T) {
	scripts := t.TempDir()
	withPf := writeScript(t, scripts, "with-pf.sh", "#!/bin/sh\ninput=$(cat)\necho main\nprintf '%s' \"$input\" | pf watch --statusline --harness-session - 2>/dev/null\n")
	withoutPf := writeScript(t, scripts, "without-pf.sh", "#!/bin/sh\necho main\n# pf watch --statusline (commented out)\n")
	cases := []struct {
		name     string
		settings string
		status   string
		detail   string
	}{
		{"no ~/.claude", "", "skip", "not set up"},
		{"settings.json absent", "-", "pass", "no "},
		{"malformed settings.json", "{not json", "warn", "cannot tell"},
		{"no statusLine", `{"hooks":{}}`, "pass", "does not run"},
		{"statusLine runs pf directly", statusLineSettings("pf watch --statusline --harness-session -"), "warn", "remove that invocation"},
		{"statusLine runs pf quoted", statusLineSettings("bash -c 'pf watch --statusline --harness-session -'"), "warn", "retired"},
		{"statusLine script runs pf", statusLineSettings("bash " + withPf), "warn", withPf},
		{"statusLine script without pf", statusLineSettings("bash " + withoutPf), "pass", "does not run"},
		{"inline command without pf", statusLineSettings("echo hi"), "pass", "does not run"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			c := claudeStatuslineCheck(displayHome(t, tc.settings, ""))
			if c.Status != tc.status || !strings.Contains(c.Detail, tc.detail) {
				t.Fatalf("got %s %q, want %s carrying %q", c.Status, c.Detail, tc.status, tc.detail)
			}
		})
	}
}

func TestPiPackageCheck(t *testing.T) {
	cases := []struct {
		name     string
		settings string
		status   string
		detail   string
	}{
		{"no pi", "", "skip", "not set up"},
		{"settings.json absent", "-", "warn", "re-run tools/install.sh"},
		{"malformed settings.json", "[1,", "warn", "cannot tell"},
		{"package not installed", `{"packages":["git:git@github.com:other/repo.git"]}`, "warn", "release/current"},
		{"package installed", `{"packages":["git:git@github.com:other/repo.git","git:git@github.com:silgrid/polyforge.git@v2.2.1"]}`, "pass", "silgrid/polyforge"},
		{"package installed (object entry)", `{"packages":[{"source":"https://github.com/silgrid/polyforge"}]}`, "pass", "silgrid/polyforge"},
		{"extension listed", `{"extensions":[{"x":1},"/src/polyforge/skills/polyforge/extensions/pf-chat.ts"]}`, "pass", "pf-chat.ts"},
		// polyforge#174: the local release checkout install.sh references
		{"local release package", `{"packages":["~/.local/share/polyforge/release/current"]}`, "pass", "release/current"},
		{"local release package missing", `{"packages":["/nonexistent/release/current"]}`, "warn", "re-run tools/install.sh"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			home := displayHome(t, "", tc.settings)
			t.Setenv("POLYFORGE_DATA_DIR", "")
			layoutRelease(t, home)
			c := piPackageCheck(filepath.Join(home, ".pi", "agent"), home)
			if c.Status != tc.status || !strings.Contains(c.Detail, tc.detail) {
				t.Fatalf("got %s %q, want %s carrying %q", c.Status, c.Detail, tc.status, tc.detail)
			}
		})
	}
}

// TestRetiredChatStateIsReportedAndPruned (AC2): the
// chat-subscription leftovers in the data dir and the old watcher's
// runtime files are reported (warn, exit code unchanged) and
// --prune-chat-state deletes exactly them.
func TestRetiredChatStateIsReportedAndPruned(t *testing.T) {
	home := displayHome(t, "", "")
	data, rt := filepath.Join(home, "data"), filepath.Join(home, "rt", "polyforge")
	for _, p := range []string{
		filepath.Join(data, "chats.json"), filepath.Join(data, "chat-subs.json"),
		filepath.Join(data, "chat-status", "x"), filepath.Join(rt, "chat-chat_1.lock"),
		filepath.Join(rt, "chat-chat_1.status"), filepath.Join(rt, "session-ab.chat"),
	} {
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte("{}"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	keep := []string{filepath.Join(data, "decisions.json"), filepath.Join(rt, "other.lock")}
	for _, p := range keep {
		_ = os.WriteFile(p, []byte("{}"), 0o600)
	}
	env := map[string]string{"HOME": home, "PI_CODING_AGENT_DIR": "", "POLYFORGE_DATA_DIR": data, "XDG_RUNTIME_DIR": filepath.Dir(rt)}
	code, stdout, doc := doctorStatus(t, env, "--json", "doctor", "--harness")
	if code != 0 {
		t.Fatalf("--harness exit %d: %s", code, stdout)
	}
	st, detail := doctorFind(t, doc, docChRetiredChat)
	if st != "warn" || !strings.Contains(detail, "6 file(s)") || !strings.Contains(detail, "--prune-chat-state") {
		t.Fatalf("report = %s %q", st, detail)
	}
	if code, _, _ := runPf(t, env, "doctor", "--harness", "--prune-chat-state"); code == 0 {
		t.Fatal("--prune-chat-state must not combine with the read-only --harness")
	}
	_, _, doc = doctorStatus(t, env, "--json", "doctor", "--prune-chat-state")
	if st, detail := doctorFind(t, doc, docChRetiredChat); st != "pass" || !strings.Contains(detail, "deleted 6") {
		t.Fatalf("prune = %s %q", st, detail)
	}
	if found, _ := retiredChatFiles(data, rt); len(found) != 0 {
		t.Fatalf("left behind: %v", found)
	}
	for _, p := range keep {
		if _, err := os.Stat(p); err != nil {
			t.Fatalf("a live file was deleted: %s", p)
		}
	}
	if st, _ := doctorFind(t, func() doctorDoc { _, _, d := doctorStatus(t, env, "--json", "doctor", "--harness"); return d }(), docChRetiredChat); st != "pass" {
		t.Fatalf("after the prune the row = %s", st)
	}
}

// TestDoctorDisplayGapKeepsExitCode pins that unwired harnesses warn
// without moving the exit code: --harness exits 0, and an otherwise
// healthy machine still passes the full doctor with exit 0.
func TestDoctorDisplayGapKeepsExitCode(t *testing.T) {
	home := displayHome(t, "{not json", `{"packages":[]}`)
	env := map[string]string{"HOME": home, "PI_CODING_AGENT_DIR": ""}
	code, stdout, doc := doctorStatus(t, env, "--json", "doctor", "--harness")
	if code != 0 || !doc.OK || len(doc.Checks) != 6 {
		t.Fatalf("--harness: exit %d ok %v checks %+v (output %s)", code, doc.OK, doc.Checks, stdout)
	}
	for _, name := range []string{docChClaudeStatusline, docChPiPackage} {
		if st, _ := doctorFind(t, doc, name); st != "warn" {
			t.Fatalf("%s = %s, want warn", name, st)
		}
	}

	// PI_CODING_AGENT_DIR overrides ~/.pi/agent.
	env["PI_CODING_AGENT_DIR"] = filepath.Join(t.TempDir(), "absent")
	_, _, doc = doctorStatus(t, env, "--json", "doctor", "--harness")
	if st, _ := doctorFind(t, doc, docChPiPackage); st != "skip" {
		t.Fatalf("PI_CODING_AGENT_DIR not honoured: pi check %s", st)
	}

	srv := aiSever(t, &reqRecorder{}, map[string]bool{"polyforge": true}, 0, "")
	env = doctorServerConfig(t, srv.URL, "k_ok", liveDaemonSocket(t, "m-h"), "polyforge")
	env["HOME"], env["PI_CODING_AGENT_DIR"] = home, ""
	code, stdout, doc = doctorStatus(t, env, "--json", "doctor")
	if code != 0 || !doc.OK {
		t.Fatalf("healthy machine with unwired harnesses: exit %d ok %v (output %s)", code, doc.OK, stdout)
	}
	if st, _ := doctorFind(t, doc, docChClaudeStatusline); st != "warn" {
		t.Fatalf("claude statusline = %s, want warn", st)
	}
}

// TestPiPackageCheckNamesBothModes (polyforge#166 u3, Q2): a missing pi
// package warns with both install modes on the same line — the image's
// page (docs/workstation.md, the retired v0.2.x image's owner since
// polyforge#293 moved the newcomer mainline, docs/getting-started.md, to
// the Mac app) beside the host installer pointer (re-run tools/install.sh)
// — the existing host substring kept, no runtime mode detection.
func TestPiPackageCheckNamesBothModes(t *testing.T) {
	home := displayHome(t, "", "-")
	t.Setenv("POLYFORGE_DATA_DIR", "")
	layoutRelease(t, home)
	c := piPackageCheck(filepath.Join(home, ".pi", "agent"), home)
	if c.Status != "warn" {
		t.Fatalf("a missing pi package must warn, got %s %q", c.Status, c.Detail)
	}
	for _, want := range []string{"docs/workstation.md", "v0.2.x", "re-run tools/install.sh"} {
		if !strings.Contains(c.Detail, want) {
			t.Fatalf("the pi-package warn must name %q on the same line as the other mode's pointer (Q2): %s", want, c.Detail)
		}
	}
	// polyforge#293: the newcomer mainline no longer teaches the image, so
	// the image user is never sent there.
	if strings.Contains(c.Detail, "docs/getting-started.md") {
		t.Fatalf("the pi-package warn must not point an image user at docs/getting-started.md (the Mac app mainline since polyforge#293): %s", c.Detail)
	}
}

// bundleReleaseFixture builds a workstation Bundle release under
// releases (<id>/bin/pf and <id>/station/skills/polyforge/SKILL.md) and
// answers its pf and station skill.
func bundleReleaseFixture(t *testing.T, releases, id string) (pf, skill string) {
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

// TestPiChecksBundleStationSkillLink: a v0.3 host's workstation links
// ~/.pi/agent/skills/polyforge to the station skill of its Bundle release
// (workstation/service/session-skills.ts) instead of registering a pi
// package in settings.json. Both pi rows (`pi package`, `pi install
// layout`) pass that link when it resolves to the station skill of the
// release this pf runs from — with or without a settings.json — and keep
// the warn when neither form is present, when the link dangles (a pruned
// release), when it names another release's skill, or when this pf runs
// outside a Bundle release.
func TestPiChecksBundleStationSkillLink(t *testing.T) {
	t.Setenv("POLYFORGE_DATA_DIR", "")
	oldSeed := workstationSeedRoot
	workstationSeedRoot = t.TempDir()
	t.Cleanup(func() { workstationSeedRoot = oldSeed })
	releases := filepath.Join(t.TempDir(), "components", "releases")
	curPf, curSkill := bundleReleaseFixture(t, releases, "11111111-1111-4111-8111-111111111111")
	_, oldSkill := bundleReleaseFixture(t, releases, "22222222-2222-4222-8222-222222222222")
	gone := filepath.Join(releases, "33333333-3333-4333-8333-333333333333", "station", "skills", "polyforge")
	running := func(t *testing.T, exe string) {
		old := pfExecutable
		pfExecutable = func() (string, error) { return exe, nil }
		t.Cleanup(func() { pfExecutable = old })
	}
	// home answers a scratch HOME whose pi agent dir holds settings
	// ("-": none) and, when target is set, the skill link to it.
	home := func(t *testing.T, settings, target string) (string, string) {
		t.Helper()
		h := displayHome(t, "", settings)
		agent := filepath.Join(h, ".pi", "agent")
		if target != "" {
			if err := os.MkdirAll(filepath.Join(agent, "skills"), 0o755); err != nil {
				t.Fatal(err)
			}
			if err := os.Symlink(target, filepath.Join(agent, "skills", "polyforge")); err != nil {
				t.Fatal(err)
			}
		}
		return h, agent
	}
	both := func(h, agent string) []doctorCheck {
		return []doctorCheck{piPackageCheck(agent, h), piLayoutCheck(agent, h)}
	}
	for _, settings := range []string{"-", `{}`, `{"packages":["npm:x"]}`} {
		t.Run("the running release's station skill link passes (settings "+settings+")", func(t *testing.T) {
			// pf reached through a symlink on PATH, as on the host
			onPath := filepath.Join(t.TempDir(), "pf")
			if err := os.Symlink(curPf, onPath); err != nil {
				t.Fatal(err)
			}
			running(t, onPath)
			for _, c := range both(home(t, settings, curSkill)) {
				if c.Status != "pass" || !strings.Contains(c.Detail, "station skill") || !strings.Contains(c.Detail, curSkill) {
					t.Fatalf("%s: got %s %q, want the Bundle station-skill pass", c.Name, c.Status, c.Detail)
				}
			}
		})
	}
	t.Run("a relative link to the running release's skill passes", func(t *testing.T) {
		running(t, curPf)
		h, agent := home(t, "-", "")
		dir := filepath.Join(agent, "skills")
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
		rel, err := filepath.Rel(dir, curSkill)
		if err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(rel, filepath.Join(dir, "polyforge")); err != nil {
			t.Fatal(err)
		}
		for _, c := range both(h, agent) {
			if c.Status != "pass" {
				t.Fatalf("%s: got %s %q, want pass", c.Name, c.Status, c.Detail)
			}
		}
	})
	t.Run("neither form warns", func(t *testing.T) {
		running(t, curPf)
		for _, c := range both(home(t, "-", "")) {
			if c.Status != "warn" || !strings.Contains(c.Detail, "re-run tools/install.sh") || !strings.Contains(c.Detail, "skills/polyforge") {
				t.Fatalf("%s: got %s %q, want the neither-form warn naming both forms", c.Name, c.Status, c.Detail)
			}
		}
	})
	t.Run("a dangling link warns", func(t *testing.T) {
		running(t, curPf)
		for _, c := range both(home(t, "-", gone)) {
			if c.Status != "warn" || !strings.Contains(c.Detail, "dangling") || !strings.Contains(c.Detail, gone) {
				t.Fatalf("%s: got %s %q, want the dangling-link warn", c.Name, c.Status, c.Detail)
			}
		}
	})
	t.Run("a link to another release's skill warns", func(t *testing.T) {
		running(t, curPf)
		for _, c := range both(home(t, "-", oldSkill)) {
			if c.Status != "warn" || !strings.Contains(c.Detail, "links to "+oldSkill) {
				t.Fatalf("%s: got %s %q, want the link-elsewhere warn", c.Name, c.Status, c.Detail)
			}
		}
	})
	t.Run("a pf outside a Bundle release keeps the warn", func(t *testing.T) {
		running(t, filepath.Join(t.TempDir(), "pf"))
		for _, c := range both(home(t, "-", curSkill)) {
			if c.Status != "warn" {
				t.Fatalf("%s: got %s %q, want warn: this pf is not that release's", c.Name, c.Status, c.Detail)
			}
		}
	})
	t.Run("a settings package still passes beside a dangling link", func(t *testing.T) {
		running(t, curPf)
		h, agent := home(t, `{"packages":["~/.local/share/polyforge/release/current"]}`, gone)
		layoutRelease(t, h)
		for _, c := range both(h, agent) {
			if c.Status != "pass" || !strings.Contains(c.Detail, "release/current") {
				t.Fatalf("%s: got %s %q, want the settings-package pass", c.Name, c.Status, c.Detail)
			}
		}
	})
}
