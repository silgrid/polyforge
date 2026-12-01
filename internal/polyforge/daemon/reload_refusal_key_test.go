package daemon

// reload_refusal_key_test.go: a reload refused for its mapping — a
// cross-Cell conflict, a stranding removal, an emptied mapping of a busy
// Cell — leaves
// no api_key rotation behind (review of polyforge#289 × #291): the
// connection check records a rotation, so it runs after every refusal
// that applies nothing.

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/silgrid/polyforge/internal/polyforge/mapping"
)

func TestRefusedReloadRecordsNoKeyRotation(t *testing.T) {
	hub := keyUserHub(t, map[string]string{"k-old": "usr_1", "k-new": "usr_1"})
	td := newTestDaemon(t, func(c *Config) { c.Server, c.APIKey = hub.URL, "k-old" })
	<-td.ready
	if err := writeIdentity(td.cfg.DataDir, cellIdentity{Server: hub.URL, User: "usr_1"}); err != nil {
		t.Fatal(err)
	}
	ws, err := td.cfg.Mapping.WorkspaceFor("proj")
	if err != nil {
		t.Fatal(err)
	}
	other := filepath.Join(t.TempDir(), "ws-other")
	if err := os.MkdirAll(other, 0o755); err != nil {
		t.Fatal(err)
	}
	// the Cell is busy, so an adopted rotation would stay pending
	td.q.mu.Lock()
	td.q.inflight["wi_busy"] = qEntry{}
	td.q.mu.Unlock()
	t.Cleanup(func() {
		td.q.mu.Lock()
		delete(td.q.inflight, "wi_busy")
		td.q.mu.Unlock()
	})
	path := filepath.Join(t.TempDir(), "cli.toml")
	td.cfg.ConfigPath = path
	write := func(body string) {
		t.Helper()
		if err := os.WriteFile(path, []byte("server = \""+hub.URL+"\"\napi_key = \"k-new\"\n\n"+body), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	noRotation := func(what string) {
		t.Helper()
		if p := td.pendingChange(); p != "" {
			t.Fatalf("%s: the refused reload left a pending rotation %q", what, p)
		}
		if rec, ok := readEffective(td.cfg.DataDir); ok && rec.PendingAPIKey != "" {
			t.Fatalf("%s: the refused reload persisted a pending rotation: %+v", what, rec)
		}
	}

	// a cross-Cell conflict (another Cell serves proj in the new directory)
	td.cfg.CrossCellConflict = func(p *mapping.Plan) string {
		if _, err := p.WorkspaceFor("other-proj"); err == nil {
			return "Cell alpha: workspace " + other + " maps project(s) other-proj in both Cells"
		}
		return ""
	}
	write("[workspace.\"" + ws + "\"]\nprojects = [\"proj\"]\n\n[workspace.\"" + other + "\"]\nprojects = [\"other-proj\"]\n")
	if _, err := td.reloadConfig(); err == nil || !strings.Contains(err.Error(), "DAEMON-409") || !strings.Contains(err.Error(), "nothing was applied") {
		t.Fatalf("a conflicting mapping must be refused DAEMON-409: %v", err)
	}
	noRotation("cross-Cell conflict")

	// an emptied mapping while the Cell holds work (polyforge#286: an idle
	// Cell may go unbound; a busy one is refused)
	write("")
	if _, err := td.reloadConfig(); err == nil || !strings.Contains(err.Error(), "holds work") {
		t.Fatalf("an emptied mapping of a busy Cell must be refused: %v", err)
	}
	noRotation("emptied mapping")

	// the same file with an acceptable mapping takes the rotation (pending: the Cell is busy)
	write("[workspace.\"" + ws + "\"]\nprojects = [\"proj\"]\n")
	resp, err := td.reloadConfig()
	if err != nil {
		t.Fatalf("an acceptable reload: %v", err)
	}
	var keyStatus string
	for _, o := range resp.Outcomes {
		if o.Key == "api_key" {
			keyStatus = o.Status
		}
	}
	if keyStatus != "pending-drain" || td.pendingChange() == "" {
		t.Fatalf("the accepted reload must record the rotation pending: status %q pending %q", keyStatus, td.pendingChange())
	}
}
