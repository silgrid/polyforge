package test

// carries: tools/install.sh, test/w20_install_wording_test.go

// w20_install_wording_test.go (polyforge#20, review r1#1): the
// installer's mapping wordings print VERBATIM. The lines that name a `pf`
// command inside a double-quoted echo must carry escaped backticks —
// unescaped, the shell runs a command substitution at print time: a fresh
// install once really ran `pf daemon ensure` while printing a hint (its
// refusal spilling into the installer's output) and the hint lost those
// very words. Since polyforge#286 (owner ruling 2026-12-01) a machine no
// Cell of maps is a legal, unbound state: step 4 starts its daemon, and
// the hints say what an unbound daemon does.

import (
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// TestW20InstallGateWording (review r1#1): both mapping hints print
// literally — the fresh-install hint, the step-3 hint of a kept config
// with no mapping — no stray command runs while printing them, and the
// daemon starts on the unbound machine.
func TestW20InstallGateWording(t *testing.T) {
	t.Run("fresh install", func(t *testing.T) {
		ic := w113InstallPrep(t)
		t.Cleanup(func() { w113KillArgv(ic.home) })
		out, code := w113RunInstall(t, ic)
		if code != 0 {
			t.Fatalf("install.sh (fresh): exit %d (output %q)", code, out)
		}
		const want = "step 4 starts the daemon now: until a Cell has a mapping it serves reads only (`pf recall`, `pf queue --project P`), and the running daemon takes the mapping without a restart."
		if !strings.Contains(out, want) {
			t.Fatalf("the fresh-install hint does not print verbatim (a command substitution ate it):\n%s", out)
		}
		if strings.Contains(out, "not starting the daemon:") || strings.Contains(out, "SKIP: no [workspace]") {
			t.Fatalf("the fresh install still gates the daemon on a mapping:\n%s", out)
		}
	})
	t.Run("no Cell maps", func(t *testing.T) {
		ic := w113InstallPrep(t)
		t.Cleanup(func() { w113KillArgv(ic.home) })
		cfgPath := filepath.Join(ic.home, ".config", "polyforge", "cli.toml")
		w113ConfigFile(t, cfgPath, "http://127.0.0.1:8080", "w113key", "", nil)
		out, code := w113RunInstall(t, ic)
		if code != 0 {
			t.Fatalf("install.sh (no mapping in any Cell): exit %d (output %q)", code, out)
		}
		want := "ACTION: no [workspace] mapping in any Cell yet (cli.toml or a cli-*.toml beside it; there is no default `project` key): the daemon serves this machine's reads and executes no work item until a Cell has one. Add one section per workspace through `pf config`"
		if !strings.Contains(out, want) {
			t.Fatalf("the step-3 hint does not print verbatim (a command substitution ate it):\n%s", out)
		}
		if strings.Contains(out, "not starting the daemon:") || strings.Contains(out, "SKIP: no [workspace]") {
			t.Fatalf("step 4 still gates the daemon on a mapping:\n%s", out)
		}
		// step 4 started the daemon through pf daemon ensure
		argv := w113FindDaemonArgv(t, ic.home, 15*time.Second)
		if !strings.Contains(strings.Join(argv, " "), cfgPath) {
			t.Fatalf("the unbound machine's daemon did not start through pf daemon ensure (argv %v)", argv)
		}
	})
}
