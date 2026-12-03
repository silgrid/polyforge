package daemon

// w286_unbound_cell_test.go (polyforge#286, owner 2026-12-01: an AIHub may
// have no workspace): a reload that removes a Cell's last mapping leaves
// the Cell unbound — refused while the Cell holds work (a job record of
// any state, a queued or claiming submit, a running task), else its
// execution plane closes at once with the no-workspace reason on GET
// /status and GET /profiles while queries keep serving — and the first
// mapping opens it again, with no restart. A Cell closed for another
// reason keeps it. A closed Cell's queue takes no round-robin turn.

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/silgrid/polyforge/internal/common/api"
	"github.com/silgrid/polyforge/internal/polyforge/cli"
	"github.com/silgrid/polyforge/internal/polyforge/task"
)

// w286CellFile points td's reloads at a file of its own and answers the
// writer of its mapping ("" = no [workspace] section).
func w286CellFile(t *testing.T, td *testDaemon) func(ws string) {
	t.Helper()
	path := filepath.Join(t.TempDir(), "cli.toml")
	td.cfg.ConfigPath = path
	return func(ws string) {
		t.Helper()
		body := ""
		if ws != "" {
			body = "[workspace.\"" + ws + "\"]\nprojects = [\"proj\"]\n"
		}
		if err := os.WriteFile(path, []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
	}
}

func w286WorkspaceOutcome(t *testing.T, resp *cli.ConfigReloadResponse) cli.ConfigKeyOutcome {
	t.Helper()
	for _, o := range resp.Outcomes {
		if o.Key == "[workspace]" {
			return o
		}
	}
	t.Fatalf("the reload reports no [workspace] outcome: %+v", resp.Outcomes)
	return cli.ConfigKeyOutcome{}
}

func TestW286ReloadUnbindsAndRebindsLive(t *testing.T) {
	td := newTestDaemon(t, nil)
	ws, err := td.cfg.Mapping.WorkspaceFor("proj")
	if err != nil {
		t.Fatal(err)
	}
	write := w286CellFile(t, td)

	write("")
	resp, err := td.reloadConfig()
	if err != nil {
		t.Fatalf("removing the last mapping of an idle Cell must be accepted: %v", err)
	}
	if o := w286WorkspaceOutcome(t, resp); o.Status != "next-claim" || !strings.Contains(o.Detail, "unbound") {
		t.Fatalf("the unbinding reload's [workspace] outcome = %+v", o)
	}
	if got := td.executionDisabled(); got != execDisabledNoWorkspace {
		t.Fatalf("an unbound Cell's execution plane must close with the no-workspace reason, got %q", got)
	}
	if !td.plan().Empty() {
		t.Fatalf("the reload did not apply the empty mapping: %v", td.plan().Workspaces())
	}
	var st cli.StatusResponse
	code, body := stepGet(t, td.sock, "/status")
	if code != 200 || json.Unmarshal([]byte(body), &st) != nil || st.ExecutionDisabled != execDisabledNoWorkspace {
		t.Fatalf("GET /status of an unbound Cell = %d %s", code, body)
	}
	var pr cli.ProfilesResponse
	code, body = stepGet(t, td.sock, "/profiles")
	if code != 200 || json.Unmarshal([]byte(body), &pr) != nil || len(pr.Profiles) != 1 || pr.Profiles[0].ExecutionDisabled != execDisabledNoWorkspace {
		t.Fatalf("GET /profiles of an unbound Cell = %d %s", code, body)
	}
	if _, err := td.client.ClaimWithModels("wi_new", "normal", nil); err == nil || !strings.Contains(err.Error(), "no workspace configured") {
		t.Fatalf("a submit to an unbound Cell must be refused naming the reason: %v", err)
	}
	if td.takeNext() != nil {
		t.Fatal("an unbound Cell took a queue entry")
	}

	write(ws)
	resp, err = td.reloadConfig()
	if err != nil {
		t.Fatalf("binding a workspace again: %v", err)
	}
	if o := w286WorkspaceOutcome(t, resp); !strings.Contains(o.Detail, "open") {
		t.Fatalf("the binding reload's [workspace] outcome = %+v", o)
	}
	if got := td.executionDisabled(); got != "" {
		t.Fatalf("the first mapping must open the execution plane, still %q", got)
	}
	td.submitClaim(t, "wi_after")
}

func TestW286UnbindRefusedWhileTheCellHoldsWork(t *testing.T) {
	refused := func(t *testing.T, td *testDaemon, want string) {
		t.Helper()
		write := w286CellFile(t, td)
		write("")
		_, err := td.reloadConfig()
		if err == nil || !strings.Contains(err.Error(), "DAEMON-409") || !strings.Contains(err.Error(), "holds work") || !strings.Contains(err.Error(), want) {
			t.Fatalf("unbinding a Cell that holds %s must be refused naming it: %v", want, err)
		}
		if td.plan().Empty() || td.executionDisabled() != "" {
			t.Fatalf("a refused unbind applied something: mapping empty %v, execution_disabled %q", td.plan().Empty(), td.executionDisabled())
		}
		// the CLI's preflight (POST /config/check) refuses it before any write
		if err := td.checkMappingProposal(nil); err == nil || !strings.Contains(err.Error(), want) {
			t.Fatalf("the preflight of an unbind must refuse it too: %v", err)
		}
	}

	t.Run("job", func(t *testing.T) {
		td := newTestDaemon(t, nil)
		td.submitClaim(t, "wi_run")
		refused(t, td, "job wi_run (running)")
	})
	t.Run("queued submit", func(t *testing.T) {
		td := newTestDaemon(t, nil)
		// no free slot, so the dispatch tick leaves the entry queued
		td.q.mu.Lock()
		max := td.q.maxConc
		td.q.maxConc = 0
		td.q.pending = append(td.q.pending, qEntry{WorkItemID: "wi_waiting"})
		td.q.mu.Unlock()
		t.Cleanup(func() {
			td.q.mu.Lock()
			td.q.pending, td.q.maxConc = nil, max
			td.q.mu.Unlock()
		})
		refused(t, td, "1 queued submit(s)")
	})
	t.Run("claim under way", func(t *testing.T) {
		td := newTestDaemon(t, nil)
		td.q.mu.Lock()
		td.q.inflight["wi_claiming"] = qEntry{WorkItemID: "wi_claiming"}
		td.q.mu.Unlock()
		t.Cleanup(func() {
			td.q.mu.Lock()
			delete(td.q.inflight, "wi_claiming")
			td.q.mu.Unlock()
		})
		refused(t, td, "1 queued submit(s)")
	})
	t.Run("running task", func(t *testing.T) {
		td := taskDaemon(t, blockRunner{}, taskYaml)
		if code, body := stepDo(t, td.sock, "POST", "/task/spawn", `{"project":"proj","prompt":"x"}`); code != 200 {
			t.Fatalf("spawn = %d %s", code, body)
		}
		refused(t, td, "1 running task(s)")
	})
}

func TestW286UnbindKeepsAnotherClosedReason(t *testing.T) {
	td := newTestDaemon(t, func(c *Config) { c.ExecutionDisabled = execDisabledNoModelSource })
	ws, err := td.cfg.Mapping.WorkspaceFor("proj")
	if err != nil {
		t.Fatal(err)
	}
	write := w286CellFile(t, td)
	write("")
	if _, err := td.reloadConfig(); err != nil {
		t.Fatal(err)
	}
	if got := td.executionDisabled(); got != execDisabledNoModelSource {
		t.Fatalf("unbinding must keep the Cell's own closed reason, got %q", got)
	}
	write(ws)
	if _, err := td.reloadConfig(); err != nil {
		t.Fatal(err)
	}
	if got := td.executionDisabled(); got != execDisabledNoModelSource {
		t.Fatalf("binding again must not open a Cell closed for its model source, got %q", got)
	}
}

// TestW286ClosedCellTakesNoTurn: a Cell whose execution plane is closed
// keeps its queue, but takes no round-robin turn — its turn would starve
// every other Cell of the Host.
func TestW286ClosedCellTakesNoTurn(t *testing.T) {
	alpha := slotCell("alpha", 4, "wi_a1")
	alpha.execDisabled = execDisabledNoWorkspace
	beta := slotCell("beta", 4, "wi_b1", "wi_b2")
	s := &hostSlots{max: 4, tasks: &task.Slots{}, cells: func() []*Daemon { return []*Daemon{alpha, beta} }}
	for i := 0; i < 2; i++ {
		if e := s.take(beta); e == nil {
			t.Fatalf("start %d: the open Cell waited for a closed Cell's turn", i+1)
		}
	}
	if alpha.q.LenPending() != 1 {
		t.Fatal("a closed Cell's queue must be kept")
	}
}

// TestW286UnbindClosesThePlaneBeforeTheHeldWorkCheck: the unbinding
// reload closes the execution plane before it checks the Cell's held
// work, so a submit landing between that check and the mapping's
// removal is refused instead of starting a job on an unbound Cell. The
// window is the reload's own key verification: the hub's heartbeat
// handler submits while the reload waits on it.
func TestW286UnbindClosesThePlaneBeforeTheHeldWorkCheck(t *testing.T) {
	var cell atomic.Pointer[testDaemon]
	var raced atomic.Bool
	submitErr := make(chan error, 1)
	hub := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		key := strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer ")
		if key == "k-new" && raced.CompareAndSwap(false, true) {
			_, err := cell.Load().client.ClaimWithModels("wi_race", "normal", nil)
			submitErr <- err
		}
		_ = json.NewEncoder(w).Encode(api.MachineHeartbeatResult{MachineID: "m-test", OperatorID: "usr_1"})
	}))
	t.Cleanup(hub.Close)
	td := newTestDaemon(t, func(c *Config) { c.Server, c.APIKey = hub.URL, "k-old" })
	cell.Store(td)
	<-td.ready
	if err := writeIdentity(td.cfg.DataDir, cellIdentity{Server: hub.URL, User: "usr_1"}); err != nil {
		t.Fatal(err)
	}
	mkBare(t, td.cfg.GitRemoteBase, "wi_race")
	path := filepath.Join(t.TempDir(), "cli.toml")
	td.cfg.ConfigPath = path
	if err := os.WriteFile(path, []byte("server = \""+hub.URL+"\"\napi_key = \"k-new\"\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	_, rerr := td.reloadConfig()
	if !raced.Load() {
		t.Fatal("the reload never verified the new key: the race window was not exercised")
	}
	serr := <-submitErr
	if rerr == nil && td.plan().Empty() {
		if held := td.heldWork(); len(held) > 0 {
			t.Fatalf("the reload unbound a Cell that holds work %v (the submit in its window answered %v)", held, serr)
		}
		if serr == nil || !strings.Contains(serr.Error(), "no workspace configured") {
			t.Fatalf("a submit inside the unbinding reload must be refused naming the closed plane: %v", serr)
		}
		return
	}
	if !td.plan().Empty() && td.executionDisabled() != "" {
		t.Fatalf("a refused unbind left the plane closed: %q (reload %v)", td.executionDisabled(), rerr)
	}
}
