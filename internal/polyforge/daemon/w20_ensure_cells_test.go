package daemon

// carries: internal/polyforge/daemon/ensure.go, internal/polyforge/daemon/w20_ensure_cells_test.go

// w20_ensure_cells_test.go (polyforge#20, AC5): the `pf daemon ensure`
// start gate is machine-wide (Q7=b) — since polyforge#286 (owner ruling
// 2026-12-01) it asks for a Cell to serve, not for a mapping: a valid
// named Cell admits the launch plan even when cli.toml has no api_key; a
// machine with no Cell to serve (an invalid named Cell does not count) is
// refused naming every checked file, and never with the retired "the
// daemon would refuse to start" wording. Every Cell unbound:
// w286_unbound_cell_test.go.

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// w20EnsureConfig writes one config file under dir and answers its path.
func w20EnsureConfig(t *testing.T, dir, name, body string) string {
	t.Helper()
	p := filepath.Join(dir, name)
	if err := os.WriteFile(p, []byte(body), 0o600); err != nil {
		t.Fatal(err)
	}
	return p
}

// TestW20Ensure (AC5): the launch plan's start gate reads every Cell.
func TestW20Ensure(t *testing.T) {
	t.Setenv("POLYFORGE_DATA_DIR", t.TempDir())
	dir := t.TempDir()
	sock := filepath.Join(dir, "d.sock")
	ws := t.TempDir()
	hostNoKey := "server = \"http://127.0.0.1:1\"\ndaemon_socket = \"" + sock + "\"\n"
	alphaValid := "server = \"http://127.0.0.1:2\"\napi_key = \"ka\"\n\n[workspace.\"" + ws + "\"]\nprojects = [\"proj\"]\n"
	// a named Cell whose connection is incomplete: the Cell is invalid,
	// so it is no Cell to serve
	alphaInvalid := "server = \"http://127.0.0.1:2\"\n\n[workspace.\"" + ws + "\"]\nprojects = [\"proj\"]\n"

	t.Run("a valid named Cell admits the plan", func(t *testing.T) {
		host := w20EnsureConfig(t, dir, "cli.toml", hostNoKey)
		w20EnsureConfig(t, dir, "cli-alpha.toml", alphaValid)
		p, err := planEnsure(host, "", time.Second)
		if err != nil {
			t.Fatalf("planEnsure: %v", err)
		}
		if p.refuse != nil {
			t.Fatalf("the plan refuses on a machine whose alpha Cell is valid: %v", p.refuse)
		}
	})
	t.Run("an invalid named Cell does not, and the refusal names every checked file", func(t *testing.T) {
		host := w20EnsureConfig(t, dir, "cli.toml", hostNoKey)
		alpha := w20EnsureConfig(t, dir, "cli-alpha.toml", alphaInvalid)
		p, err := planEnsure(host, "", time.Second)
		if err != nil {
			t.Fatalf("planEnsure: %v", err)
		}
		if p.refuse == nil {
			t.Fatal("the plan admits a machine whose only Cell with a credential is invalid")
		}
		msg := p.refuse.Error()
		for _, want := range []string{"no Cell has an AIHub connection", host, alpha} {
			if !strings.Contains(msg, want) {
				t.Fatalf("the refusal lacks %q: %s", want, msg)
			}
		}
		if strings.Contains(msg, "would refuse") || strings.Contains(msg, "[workspace") {
			t.Fatalf("the refusal still carries a retired wording: %s", msg)
		}
	})
}
