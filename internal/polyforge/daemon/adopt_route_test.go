package daemon

// adopt_route_test: POST /jobs/{wi}/adopt — the daemon half of
// `pf submit <id> --adopt-capsule <chain.bundle>`: it stages an exported
// capsule chain for a queued registration ticket, refuses one the daemon
// or the hub says is past that, and a step agent's process tree cannot
// reach it.

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/silgrid/polyforge/internal/common/api"
	"github.com/silgrid/polyforge/internal/polyforge/cli"
	"github.com/silgrid/polyforge/internal/polyforge/runtime"
)

// minimalChainBundle bundles a one-commit capsule chain (capsule.json of
// wi_exported on lane demo-bundle) the way the exporter does.
func minimalChainBundle(t *testing.T) (bundle, head string) {
	t.Helper()
	dir := t.TempDir()
	run := func(args ...string) string {
		t.Helper()
		out, err := exec.Command("git", append([]string{"-C", dir}, args...)...).CombinedOutput()
		if err != nil {
			t.Fatalf("git %v: %v: %s", args, err, out)
		}
		return strings.TrimSpace(string(out))
	}
	run("init", "-q", "-b", "main")
	if err := os.WriteFile(filepath.Join(dir, "capsule.json"), []byte(`{"work_item_id":"wi_exported","capsule_id":"cap_wi_exported","project":"workstation","bundle_name":"demo-bundle","repos":{}}`), 0o644); err != nil {
		t.Fatal(err)
	}
	run("add", ".")
	run("commit", "-q", "-m", "claim")
	bundle = filepath.Join(t.TempDir(), "chain.bundle")
	run("bundle", "create", bundle, "--all")
	return bundle, run("rev-parse", "HEAD")
}

func adoptErr(t *testing.T, err error) (code, reason string) {
	t.Helper()
	var ae *api.Error
	if !errors.As(err, &ae) {
		t.Fatalf("want a typed error, got %v", err)
	}
	var extra struct {
		Reason string `json:"reason"`
	}
	_ = json.Unmarshal(ae.Extra, &extra)
	return ae.Code, extra.Reason
}

// A queued registration ticket takes the chain: the answer states what it
// carries and the store is in the daemon's data dir.
func TestAdoptRouteStagesAQueuedRegistrationTicket(t *testing.T) {
	td := newTestDaemon(t, nil)
	td.hub.mu.Lock()
	td.hub.status["wi_reg"] = api.StatusQueued
	td.hub.mu.Unlock()
	bundle, head := minimalChainBundle(t)

	raw, err := td.client.AdoptCapsule("wi_reg", bundle)
	if err != nil {
		t.Fatalf("adopt: %v", err)
	}
	var ans cli.AdoptResponse
	if err := json.Unmarshal(raw, &ans); err != nil {
		t.Fatalf("answer %s: %v", raw, err)
	}
	if ans.WorkItemID != "wi_reg" || ans.SourceWorkItem != "wi_exported" || ans.Lane != "demo-bundle" || ans.Head != head || ans.BoundLane != "" {
		t.Fatalf("answer = %+v", ans)
	}
	if _, err := os.Stat(filepath.Join(td.cfg.DataDir, "adopt", "wi_reg.git")); err != nil {
		t.Fatalf("the chain is not staged: %v", err)
	}
}

// The refusals before anything is staged: a work item that is not queued
// (ADOPT_NOT_QUEUED), one the hub does not know (CORE-404 passed through),
// a body without a bundle (DAEMON-400).
func TestAdoptRouteRefusals(t *testing.T) {
	td := newTestDaemon(t, nil)
	bundle, _ := minimalChainBundle(t)
	td.hub.mu.Lock()
	td.hub.status["wi_run"] = api.StatusRunning
	td.hub.unknown = map[string]bool{"wi_gone": true}
	td.hub.status["wi_q"] = api.StatusQueued
	td.hub.mu.Unlock()

	_, err := td.client.AdoptCapsule("wi_run", bundle)
	if code, reason := adoptErr(t, err); code != api.ErrDaemonConflict || reason != runtime.AdoptNotQueued {
		t.Fatalf("a running work item = %v, want DAEMON-409 %s", err, runtime.AdoptNotQueued)
	}
	if _, err := td.client.AdoptCapsule("wi_gone", bundle); err == nil || !strings.Contains(err.Error(), api.ErrCoreNotFound) {
		t.Fatalf("an unknown work item = %v, want CORE-404", err)
	}
	if code, _ := adoptErr(t, func() error { _, err := td.client.AdoptCapsule("wi_q", ""); return err }()); code != api.ErrDaemonBadInput {
		t.Fatalf("a body without a bundle = %s, want DAEMON-400", code)
	}
	if ents, _ := os.ReadDir(filepath.Join(td.cfg.DataDir, "adopt")); len(ents) != 0 {
		t.Fatalf("a refusal staged %d entries", len(ents))
	}
}

// A step agent's process tree is refused DAEMON-403 (the step-origin
// guard): an adoption is the owner's move.
func TestAdoptRouteStepOriginRefused(t *testing.T) {
	td := newTestDaemon(t, nil)
	td.hub.mu.Lock()
	td.hub.status["wi_reg"] = api.StatusQueued
	td.hub.mu.Unlock()
	bundle, _ := minimalChainBundle(t)
	cmd := exec.Command(os.Args[0], "-test.run=^TestAdoptRouteHelperProcess$", "-test.count=1")
	cmd.Env = append(os.Environ(), "PFADOPT_SOCK="+td.sock, "PFADOPT_BUNDLE="+bundle, "PF_WI_ID=wi_other", "PF_DAEMON_ID="+td.cfg.MachineID)
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("child: %v\n%s", err, out)
	}
	if got := string(out); !strings.Contains(got, "PFADOPT-STATUS 403") || !strings.Contains(got, api.ErrDaemonForbidden) {
		t.Fatalf("a step process reached the adopt route: %s", got)
	}
	if _, err := os.Stat(filepath.Join(td.cfg.DataDir, "adopt", "wi_reg.git")); !os.IsNotExist(err) {
		t.Fatalf("the refused call staged a chain: %v", err)
	}
}

// TestAdoptRouteHelperProcess is not a test: re-executed as a child, it
// posts one adopt request over the socket named in its environment.
func TestAdoptRouteHelperProcess(t *testing.T) {
	sock := os.Getenv("PFADOPT_SOCK")
	if sock == "" {
		t.Skip("helper process only")
	}
	c := &http.Client{Transport: &http.Transport{
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			var d net.Dialer
			return d.DialContext(ctx, "unix", sock)
		}}, Timeout: 30 * time.Second}
	defer c.CloseIdleConnections()
	body, _ := json.Marshal(map[string]string{"bundle": os.Getenv("PFADOPT_BUNDLE")})
	resp, err := c.Post("http://daemon/jobs/wi_reg/adopt", "application/json", strings.NewReader(string(body)))
	if err != nil {
		fmt.Println("PFADOPT-ERROR", err)
		return
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(resp.Body)
	fmt.Println("PFADOPT-STATUS", resp.StatusCode, strings.TrimSpace(string(raw)))
}
