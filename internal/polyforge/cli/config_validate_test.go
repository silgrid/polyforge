package cli

import (
	"strings"
	"testing"
)

func TestValidateConfigForDaemon(t *testing.T) {
	clearEnv(t)
	ws := t.TempDir()
	ok := "server = \"http://127.0.0.1:1\"\n\n[workspace.\"" + ws + "\"]\nprojects = [\"e2e\"]\n"
	cfg, err := ParseConfigBytes("/tmp/cli.toml", []byte(ok))
	if err != nil {
		t.Fatal(err)
	}
	if err := ValidateConfigForDaemon(cfg); err != nil {
		t.Fatalf("a valid config was refused: %v", err)
	}

	empty, err := ParseConfigBytes("/tmp/cli.toml", []byte("server = \"http://x\"\n"))
	if err != nil {
		t.Fatal(err)
	}
	if err := ValidateConfigForDaemon(empty); err != nil {
		t.Fatalf("an empty mapping is an unbound Cell, accepted (polyforge#286): %v", err)
	}

	missing := t.TempDir() + "/does-not-exist"
	bad, err := ParseConfigBytes("/tmp/cli.toml", []byte("[workspace.\""+missing+"\"]\nprojects = [\"e2e\"]\n"))
	if err != nil {
		t.Fatal(err)
	}
	if err := ValidateConfigForDaemon(bad); err == nil {
		t.Fatal("a missing workspace must be refused")
	}

	daemonBad, err := ParseConfigBytes("/tmp/cli.toml", []byte(ok+"\n[daemon]\nmax_concurrent_jobs = 0\n"))
	if err == nil {
		t.Fatal("cap 0 must be a parse refusal")
	}
	if !strings.Contains(err.Error(), "max_concurrent_jobs") {
		t.Fatalf("the refusal must name the key, got %v", err)
	}
	_ = daemonBad
}

// TestRemovedBarLimitKeyIsRefused: the per-repo bar limit left with the
// bar lock; a cli.toml still carrying it is refused at its
// line as an unknown [daemon] key, whatever its value — never silently
// ignored (docs/upgrade.md, the workflow contract 4 section).
func TestRemovedBarLimitKeyIsRefused(t *testing.T) {
	clearEnv(t)
	ws := t.TempDir()
	base := "[workspace.\"" + ws + "\"]\nprojects = [\"e2e\"]\n\n[daemon]\n"
	for _, v := range []string{"1", "2", "0"} {
		_, err := ParseConfigBytes("/tmp/cli.toml", []byte(base+"max_concurrent_bars = 2\nmax_concurrent_bars_per_repo = "+v+"\n"))
		if err == nil || !strings.Contains(err.Error(), "line 6: [daemon] max_concurrent_bars_per_repo: unknown key") {
			t.Fatalf("value %s: want the removal's refusal at line 6, got %v", v, err)
		}
	}
	if _, err := parseConfigKey("max_concurrent_bars_per_repo"); err == nil {
		t.Fatal("`pf config get|set max_concurrent_bars_per_repo` must refuse an unknown key")
	}
}

func TestParseConfigBytesRoundTripsDurations(t *testing.T) {
	clearEnv(t)
	ws := t.TempDir()
	text := "[workspace.\"" + ws + "\"]\nprojects = [\"e2e\"]\n\n[daemon]\nstep_timeout = \"45m\"\nstall_window = \"2m\"\n"
	cfg, err := ParseConfigBytes("/tmp/cli.toml", []byte(text))
	if err != nil {
		t.Fatal(err)
	}
	if cfg.Daemon.StepTimeout.String() != "45m0s" || cfg.Daemon.StallWindow.String() != "2m0s" {
		t.Fatalf("durations = %v / %v", cfg.Daemon.StepTimeout, cfg.Daemon.StallWindow)
	}
}

// TestValidateConfigLeavesCellUnbound (polyforge#286, superseding the
// review finding 9 ruling): a write may leave a file with no mapping — the
// Cell is unbound — while a mapping left in place must still be usable.
func TestValidateConfigLeavesCellUnbound(t *testing.T) {
	clearEnv(t)
	empty, err := ParseConfigBytes("/tmp/cli-alpha.toml", []byte("server = \"http://x\"\napi_key = \"k\"\n"))
	if err != nil {
		t.Fatal(err)
	}
	if err := ValidateConfigForDaemon(empty); err != nil {
		t.Fatalf("a file with no mapping (an unbound Cell) must be accepted: %v", err)
	}

	missing := t.TempDir() + "/does-not-exist"
	bad, err := ParseConfigBytes("/tmp/cli.toml", []byte("[workspace.\""+missing+"\"]\nprojects = [\"e2e\"]\n"))
	if err != nil {
		t.Fatal(err)
	}
	if err := ValidateConfigForDaemon(bad); err == nil {
		t.Fatal("an unusable mapping left in place must still be refused")
	}
}
