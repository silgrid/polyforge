// carries: packages/settings/src/model/config-file.ts, packages/settings/src/store/config-file.ts, packages/hub/src/cells/reload.ts, apps/station/src/engine/status.ts
package test

import (
	"bytes"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/silgrid/polyforge/conformance/go/oracle/pfstatus"
)

func w22Read(t *testing.T, path string) []byte {
	t.Helper()
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	return data
}

func w22Config(t *testing.T, ws string, maxJobs int) string {
	t.Helper()
	return fixtureConfig(t, "", map[string]any{"max_jobs": maxJobs},
		map[string]map[string]any{"default": fixtureHub("http://127.0.0.1:1", "w22-SENTINEL-KEY")},
		map[string]map[string]any{ws: fixtureWorkspace("default", "e2e")})
}

// A reader cannot infer the reload class from a successful file write.
func TestConfigListCarriesReloadClass(t *testing.T) {
	ws := t.TempDir()
	cfg := w22Config(t, ws, 5)
	d := w113NewDaemon(t, nil, w113DOptConfig(cfg))
	d.start()
	defer d.stop()
	host, cas := fixtureSection(t, cfg, "host")
	if host["max_jobs"] != float64(5) || len(cas) != 64 {
		t.Fatal("missing file capacity or section digest")
	}
	hub := map[string]string{"hub": "default"}
	visible, _ := fixtureSection(t, cfg, hub)
	if _, exposed := visible["api_key"]; exposed || !bytes.Contains(w22Read(t, cfg), []byte("w22-SENTINEL-KEY")) {
		t.Fatal("expected a disk-only hub key")
	}
	operator := t.TempDir()
	if err := os.WriteFile(filepath.Join(operator, "auth.json"), []byte("{}\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := fixtureUpdate(t, cfg, "host", map[string]any{
		"max_jobs": 6, "step_timeout": "4h", "stall_window": "35m", "claude_bin": "/nonexistent/claude-next",
		"socket": filepath.Join(t.TempDir(), "next.sock"), "harness_root": t.TempDir(), "operator_agent_dir": operator,
	}, cas); err != nil {
		t.Fatal(err)
	}
	w3Update(t, cfg, hub, map[string]any{"user_id": "usr_changed", "api_key": nil})
	if err := fixtureProject(t, cfg, ws, "another", map[string]any{"hub": "default"}); err != nil {
		t.Fatal(err)
	}
	raw := engineReloadOK(t, d.sock, "default")
	if strings.Contains(raw, "w22-SENTINEL-KEY") {
		t.Fatal("reload disclosed a key")
	}
	var reload pfstatus.ReloadStatus
	if err := json.Unmarshal([]byte(raw), &reload); err != nil {
		t.Fatal(err)
	}
	want := map[string]string{
		"socket": "restart-only", "harness_root": "restart-only", "operator_agent_dir": "restart-only",
		"user_id": "cli-only", "api_key": "connection-change", "claude_bin": "live", "step_timeout": "live",
		"stall_window": "live", "host.max_jobs": "live", "[workspace]": "next-claim",
	}
	for _, row := range reload.Outcomes {
		if row.Class == "" {
			t.Fatalf("missing reload class for %s", row.Key)
		}
		if expected, ok := want[row.Key]; ok {
			if row.Class != expected {
				t.Fatalf("%s class %q, want %q", row.Key, row.Class, expected)
			}
			delete(want, row.Key)
		}
	}
	if len(want) != 0 {
		t.Fatalf("missing reload outcomes: %v", want)
	}
	// Changing the default server in place must fail before any other edit takes effect.
	w3Update(t, cfg, hub, map[string]any{"server": "http://127.0.0.1:2", "api_key": "w22-SENTINEL-KEY"})
	w3Update(t, cfg, "host", map[string]any{"max_jobs": 8})
	code, detail := engineReload(d.sock, "default")
	if code != 409 || !strings.Contains(detail, "new profile") || strings.Contains(detail, "w22-SENTINEL-KEY") {
		t.Fatalf("expected a masked connection-change refusal: HTTP %d", code)
	}
	w3Capacity(t, d.sock, 6)
}

func w22Reject(t *testing.T, cfg string, section any, patch map[string]any, key string) {
	t.Helper()
	_, cas := fixtureSection(t, cfg, section)
	before := w3SHA(t, cfg)
	err := fixtureUpdate(t, cfg, section, patch, cas)
	if err == nil || !strings.Contains(err.Error(), key) {
		t.Fatalf("expected refusal naming %s: %v", key, err)
	}
	if w3SHA(t, cfg) != before {
		t.Fatalf("refused %s write changed the file", key)
	}
}

func TestKeySchemaComesFromTheValidator(t *testing.T) {
	cfg := w22Config(t, t.TempDir(), 5)
	for _, bad := range []any{0, -1, 1.5, "2"} {
		w22Reject(t, cfg, "host", map[string]any{"max_jobs": bad}, "max_jobs")
	}
	for _, value := range []int{1, 1 << 30} {
		w3Update(t, cfg, "host", map[string]any{"max_jobs": value})
	}
	for _, key := range []string{"step_timeout", "stall_window"} {
		for _, bad := range []any{60, "1day", "0s"} {
			w22Reject(t, cfg, "host", map[string]any{key: bad}, key)
		}
		w3Update(t, cfg, "host", map[string]any{key: "1h30m"})
	}
	host, _ := fixtureSection(t, cfg, "host")
	if host["max_jobs"] != float64(1<<30) || host["step_timeout"] != "1h30m" || host["stall_window"] != "1h30m" {
		t.Fatalf("validator round trip: %v", host)
	}
}

func TestStaleHashRefusedWithKeyDiff(t *testing.T) {
	cfg := w22Config(t, t.TempDir(), 5)
	before, cas := fixtureSection(t, cfg, "host")
	raw := w22Read(t, cfg)
	edited := bytes.Replace(raw, []byte("max_jobs = 5"), []byte("max_jobs = 6"), 1)
	if bytes.Equal(raw, edited) {
		t.Fatal("missing capacity to edit")
	}
	fixtureRawConfig(t, cfg, string(edited))
	err := fixtureUpdate(t, cfg, "host", map[string]any{"max_jobs": 7}, cas)
	if err == nil || !strings.Contains(err.Error(), "ConfigConflict") || strings.Contains(err.Error(), "w22-SENTINEL-KEY") {
		t.Fatal("expected a secret-free conflict")
	}
	if !bytes.Equal(w22Read(t, cfg), edited) {
		t.Fatal("stale write touched the hand edit")
	}
	// The settings conflict asks the caller to refresh the section.
	after, current := fixtureSection(t, cfg, "host")
	if current == cas || before["max_jobs"] != float64(5) || after["max_jobs"] != float64(6) {
		t.Fatalf("expected max_jobs 5 -> 6, got %v -> %v", before, after)
	}
}

func TestFirstWriterWinsInsideTheLock(t *testing.T) {
	cfg := w22Config(t, t.TempDir(), 5)
	_, cas := fixtureSection(t, cfg, "host")
	var writers []*exec.Cmd
	for _, value := range []int{7, 8} {
		cmd := w3Writer(t, cfg, "", "host", map[string]any{"max_jobs": value}, cas)
		if err := cmd.Start(); err != nil {
			t.Fatal(err)
		}
		writers = append(writers, cmd)
	}
	wins, winner := 0, 0
	for i, cmd := range writers {
		if err := cmd.Wait(); err == nil {
			wins++
			winner = i + 7
		} else if !strings.Contains(cmd.Stderr.(*strings.Builder).String(), "ConfigConflict") {
			t.Errorf("writer %d failed without a CAS conflict: %v", i, err)
		}
	}
	if wins != 1 {
		t.Fatalf("same CAS: %d writers won", wins)
	}
	host, next := fixtureSection(t, cfg, "host")
	if next == cas || host["max_jobs"] != float64(winner) || bytes.Count(w22Read(t, cfg), []byte("max_jobs =")) != 1 {
		t.Fatalf("expected only winner %d: %v", winner, host)
	}
}

func TestWorkspaceSummarizeWritePinned(t *testing.T) {
	ws := t.TempDir()
	cfg := w22Config(t, ws, 5)
	for _, key := range []string{"summarize.interval_sec", "summarize.language", "summarize.models"} {
		w22Reject(t, cfg, map[string]string{"workspace": ws}, map[string]any{key: "10"}, key)
	}
}

func TestDaemonMaxConfiguredFact(t *testing.T) {
	cfg := w22Config(t, t.TempDir(), 6)
	d := w113NewDaemon(t, nil, w113DOptConfig(cfg))
	d.start()
	defer d.stop()
	pid := d.cmd.Process.Pid
	check := func(effective, configured int) {
		t.Helper()
		host := w3Status(t, d.sock)
		code, out := w348UDS(t, d.sock, "GET", "/status", map[string]string{"X-PF-Profile": "default"}, "")
		var cell pfstatus.StatusResponse
		if code != 200 || json.Unmarshal([]byte(out), &cell) != nil {
			t.Fatalf("hub status: HTTP %d", code)
		}
		if host.Queue.MaxConcurrent != configured || host.Queue.MaxConfigured != configured || cell.Queue.MaxConcurrent != effective || cell.Queue.MaxConfigured != configured {
			t.Fatalf("host=%+v hub=%+v; want effective %d configured %d", host.Queue, cell.Queue, effective, configured)
		}
	}
	check(6, 6)
	// A hub ceiling constrains execution without changing the configured host cap.
	hub := map[string]string{"hub": "default"}
	w3Update(t, cfg, hub, map[string]any{"max_jobs": 2})
	w3Outcome(t, d.sock, "max_jobs", "live", "applied")
	check(2, 6)
	w3Update(t, cfg, hub, map[string]any{"max_jobs": nil})
	w3Update(t, cfg, "host", map[string]any{"max_jobs": 9})
	check(2, 6)
	w3Outcome(t, d.sock, "host.max_jobs", "live", "applied")
	if d.cmd.Process.Pid != pid {
		t.Fatal("reload restarted the station")
	}
	check(9, 9)
}
