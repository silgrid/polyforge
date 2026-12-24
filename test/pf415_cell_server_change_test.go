// carries: packages/hub/src/cells/drain.ts, packages/hub/src/cells/identity.ts, packages/hub/src/cells/files.ts, packages/hub/src/cells/lifecycle.ts, packages/hub/src/cells/reload.ts, apps/station/src/engine/station.ts, packages/hub/src/engine/cellconfig.ts

package test

// pf415_cell_server_change_test.go: a named Cell moves to another address of its AIHub in place. The other address
// is a TCP forwarder in front of the Cell's AIHub (one AIHub reached two ways, as an IP and an https domain are);
// the change goes the way the host page's cell set-server op does it: POST /profiles/alpha/prepare-server, the Cell
// file's server rewritten, the Host's apply.
//
//   - TestIdleCellMovesInOneStep: the idle Cell switches, keeps its mapping and settings, and serves a work item.
//   - TestOtherAihubOrUnreachableIsRefused: another AIHub (the key unknown there) and a closed port are refused;
//     the file and the Cell stay on the old address.
//   - TestBusyCellDrainsThenSwitches: with a job running, new submits are refused DAEMON-409; the job runs to
//     done once, then the Cell switches by itself.
//   - TestKill9AfterIdentityWrittenConverges / TestKill9BeforeApplyResumes (kill -9): the station killed
//     right after the switch rewrote identity.json, or after the file took the address but before the apply; the
//     restart serves on the new address.

import (
	"encoding/json"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// pf415Forward listens on 127.0.0.1 and relays every connection to target (host:port): another address of it.
func pf415Forward(t *testing.T, target string) string {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = ln.Close() })
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go func() {
				up, err := net.Dial("tcp", target)
				if err != nil {
					_ = c.Close()
					return
				}
				go func() { _, _ = io.Copy(up, c); _ = up.Close() }()
				_, _ = io.Copy(c, up)
				_ = c.Close()
			}()
		}
	}()
	return "http://" + ln.Addr().String()
}

type pf415Rig struct {
	h     *w348Host
	alpha *v1Install
	plans string
	// newURL is the forwarder in front of alpha's AIHub
	newURL string
}

func newPF415Rig(t *testing.T) *pf415Rig {
	t.Helper()
	def := newV1Install(t)
	alpha := newV1Install(t)
	plans := t.TempDir()
	def.planDir, alpha.planDir = plans, plans
	h := w348NewHost(t)
	wsAlpha := hostProjectDir(t, h.dataDir)
	h.writeHost(def.url, def.adminKey, 3, []w348WS{{path: hostProjectDir(t, h.dataDir), projects: []string{"e2e"}}})
	h.writeCell("alpha", alpha.url, alpha.adminKey, 2, []w348WS{{path: wsAlpha, projects: []string{"e2e"}}})
	r := &pf415Rig{h: h, alpha: alpha, plans: plans, newURL: pf415Forward(t, strings.TrimPrefix(alpha.url, "http://"))}
	return r
}

func (r *pf415Rig) launch(t *testing.T) {
	t.Helper()
	w348LaunchWithPlans(t, r.h, r.plans, r.alpha.workflowsPath(), 30*time.Second)
	// the Hub user is recorded at the first answered heartbeat; a change before it is refused
	deadline := time.Now().Add(30 * time.Second)
	for time.Now().Before(deadline) {
		var id struct {
			User string `json:"user"`
		}
		raw, _ := os.ReadFile(filepath.Join(r.h.dataDir, "cells", "alpha", "identity.json"))
		if json.Unmarshal(raw, &id) == nil && id.User != "" {
			return
		}
		time.Sleep(100 * time.Millisecond)
	}
	t.Fatalf("alpha's Hub user was never recorded (log tail: %s)", r.h.logTail())
}

// prepare is the op's first step: the Host checks and registers server.
func (r *pf415Rig) prepare(t *testing.T, server string) (int, string) {
	t.Helper()
	body, _ := json.Marshal(map[string]string{"server": server})
	return w348UDS(t, r.h.sock, "POST", "/profiles/alpha/prepare-server", nil, string(body))
}

// Only the address changes; the key, ceiling and project mappings must survive.
func (r *pf415Rig) writeServer(t *testing.T, server string) {
	t.Helper()
	r.h.patch(map[string]string{"hub": "alpha"}, map[string]any{"server": server})
}

// move runs the whole op and answers the apply's body.
func (r *pf415Rig) move(t *testing.T, server string) string {
	t.Helper()
	if code, out := r.prepare(t, server); code != http.StatusOK {
		t.Fatalf("prepare-server %s: HTTP %d (%q)", server, code, out)
	}
	r.writeServer(t, server)
	code, out := engineReload(r.h.sock, "alpha")
	if code != http.StatusOK || !strings.Contains(out, `"key":"server"`) || !strings.Contains(out, "pending-drain") {
		t.Fatalf("the apply of the new address: HTTP %d (%q)", code, out)
	}
	return out
}

// waitServing waits until alpha serves on server, idle of the change, with its mapping and ceiling.
func (r *pf415Rig) waitServing(t *testing.T, server string, bound time.Duration) {
	t.Helper()
	w348WaitProfiles(t, r.h, "alpha serves on "+server, func(rows map[string]map[string]any) bool {
		row := rows["alpha"]
		if row == nil {
			return false
		}
		draining, _ := row["draining"].(bool)
		ws, _ := row["workspaces"].([]any)
		ceiling, _ := row["cell_max_concurrent_jobs"].(float64)
		return row["state"] == "serving" && row["server"] == server && !draining && len(ws) == 1 && ceiling == 2
	}, bound)
	var id struct {
		Server string `json:"server"`
		User   string `json:"user"`
	}
	raw, _ := os.ReadFile(filepath.Join(r.h.dataDir, "cells", "alpha", "identity.json"))
	if json.Unmarshal(raw, &id) != nil || id.Server != server || id.User == "" {
		t.Fatalf("alpha's identity.json does not name %s with its user: %s", server, raw)
	}
	raw, _ = os.ReadFile(filepath.Join(r.h.dataDir, "cells", "alpha", "effective-connection.json"))
	if strings.Contains(string(raw), "pending_server") {
		t.Fatalf("alpha's connection record still holds the address change (fields: %s)", rotdrainFields(string(raw)))
	}
}

// runOne submits a short work item on alpha and waits for it to finish done.
func (r *pf415Rig) runOne(t *testing.T, title string) {
	t.Helper()
	wi := hostSessionWI(t, r.alpha, title, w348LongPlan(10))
	if out, code := r.h.pf("", "--profile", "alpha", "submit", wi); code != 0 {
		t.Fatalf("submit on alpha after the move: exit %d (%q)", code, out)
	}
	w348WaitTerminal(t, r.h, r.alpha, wi, 90*time.Second)
	if st := r.alpha.wiStatus(t, wi); st != "done" {
		t.Fatalf("%s ended %q, want done (log tail: %s)", wi, st, r.h.logTail())
	}
}

func TestIdleCellMovesInOneStep(t *testing.T) {
	r := newPF415Rig(t)
	r.launch(t)
	r.move(t, r.newURL)
	r.waitServing(t, r.newURL, 30*time.Second)
	// The line follows the Cell's serving state.
	waitUntil(t, 10*time.Second, "the station log does not name the restart on the new address", func() bool {
		return strings.Contains(r.h.logTail(), "restarted: its AIHub address changed to "+r.newURL)
	})
	r.runOne(t, "pf415 after the move")
}

func TestOtherAihubOrUnreachableIsRefused(t *testing.T) {
	r := newPF415Rig(t)
	other := newV1Install(t)
	r.launch(t)
	_, before := fixtureSection(t, r.h.hostConfigPath(), map[string]string{"hub": "alpha"})
	closed := pf415Forward(t, "127.0.0.1:1")
	ln, _ := net.Listen("tcp", "127.0.0.1:0")
	down := "http://" + ln.Addr().String()
	_ = ln.Close()
	for _, c := range []struct{ server, want string }{
		{other.url, "did not verify this Cell's api_key"},
		{down, "did not verify this Cell's api_key"},
		{closed, "did not verify this Cell's api_key"},
	} {
		code, out := r.prepare(t, c.server)
		if code != http.StatusConflict || !strings.Contains(out, c.want) || !strings.Contains(out, "keeps serving") {
			t.Fatalf("prepare-server %s: HTTP %d (%q), want 409 naming %q", c.server, code, out, c.want)
		}
	}
	if _, after := fixtureSection(t, r.h.hostConfigPath(), map[string]string{"hub": "alpha"}); before != after {
		t.Fatal("a refused address change modified the connection")
	}
	// An operator can edit the address without going through prepare.
	r.writeServer(t, other.url)
	if code, out := engineReload(r.h.sock, "alpha"); code == http.StatusOK || !strings.Contains(out, "did not verify") {
		t.Fatalf("the apply of another AIHub's address: HTTP %d (%q)", code, out)
	}
	r.writeServer(t, r.alpha.url)
	raw, _ := os.ReadFile(filepath.Join(r.h.dataDir, "cells", "alpha", "effective-connection.json"))
	if strings.Contains(string(raw), "pending_server") {
		t.Fatalf("a refused change was registered (fields: %s)", rotdrainFields(string(raw)))
	}
	r.waitServing(t, r.alpha.url, 10*time.Second)
	r.runOne(t, "pf415 after the refusals")
}

func TestBusyCellDrainsThenSwitches(t *testing.T) {
	r := newPF415Rig(t)
	hold := t.TempDir()
	wi := hostSessionWI(t, r.alpha, "pf415 held job", w348HeldPlan(hold))
	t.Cleanup(func() { _ = os.WriteFile(filepath.Join(hold, "release"), nil, 0o644) })
	r.launch(t)
	if out, code := r.h.pf("", "--profile", "alpha", "submit", wi); code != 0 {
		t.Fatalf("submit the held job: exit %d (%q)", code, out)
	}
	deadline := time.Now().Add(30 * time.Second)
	w348WaitJobStatus(t, r.h, "alpha", wi, "running", 30*time.Second)
	waitHeld(t, hold, time.Until(deadline))
	r.move(t, r.newURL)
	w348WaitProfiles(t, r.h, "alpha drains on its old address", func(rows map[string]map[string]any) bool {
		row := rows["alpha"]
		draining, _ := row["draining"].(bool)
		change, _ := row["pending_change"].(string)
		return row != nil && draining && row["server"] == r.alpha.url && strings.Contains(change, "AIHub address change to "+r.newURL)
	}, 10*time.Second)
	second := hostSessionWI(t, r.alpha, "pf415 refused while draining", w348LongPlan(10))
	if out, code := r.h.pf("", "--profile", "alpha", "submit", second); code == 0 || !strings.Contains(out, "DAEMON-409") {
		t.Fatalf("a submit while the address change drains: exit %d (%q), want DAEMON-409", code, out)
	}
	time.Sleep(time.Second) // the Cell holds the job: no switch meanwhile
	if rows := w348ProfilesRows(t, mustProfiles(t, r.h)); rows["alpha"]["server"] != r.alpha.url {
		t.Fatalf("alpha switched while it held a job: %v", rows["alpha"])
	}
	releaseHold(t, hold)
	w348WaitTerminal(t, r.h, r.alpha, wi, 90*time.Second)
	if st := r.alpha.wiStatus(t, wi); st != "done" {
		t.Fatalf("the held job ended %q, want done (log tail: %s)", st, r.h.logTail())
	}
	r.waitServing(t, r.newURL, 30*time.Second)
	r.runOne(t, "pf415 after the drain")
}

func TestKill9AfterIdentityWrittenConverges(t *testing.T) { // suite: kill9
	r := newPF415Rig(t)
	r.h.stationEnv = []string{"PF_CRASH_AT=cell.server-switch.identity-written"}
	r.launch(t)
	if code, out := r.prepare(t, r.newURL); code != http.StatusOK {
		t.Fatalf("prepare-server: HTTP %d (%q)", code, out)
	}
	r.writeServer(t, r.newURL)
	_, _ = engineReload(r.h.sock, "alpha") // the switch kills the station: the answer may not come
	select {
	case <-r.h.wait:
		r.h.cmd = nil
	case <-time.After(30 * time.Second):
		t.Fatalf("the station did not die at the crash point (log tail: %s)", r.h.logTail())
	}
	// killed between the two writes: identity.json names the new address, the record still holds the change
	raw, _ := os.ReadFile(filepath.Join(r.h.dataDir, "cells", "alpha", "identity.json"))
	if !strings.Contains(string(raw), r.newURL) {
		t.Fatalf("the crash point was reached before identity.json named the new address: %s", raw)
	}
	raw, _ = os.ReadFile(filepath.Join(r.h.dataDir, "cells", "alpha", "effective-connection.json"))
	if !strings.Contains(string(raw), "pending_server") {
		t.Fatalf("the record lost the change before the crash point (fields: %s)", rotdrainFields(string(raw)))
	}
	r.h.stationEnv = nil
	r.launch(t)
	r.waitServing(t, r.newURL, 30*time.Second)
	r.runOne(t, "pf415 after the crash")
}

func TestKill9BeforeApplyResumes(t *testing.T) { // suite: kill9
	r := newPF415Rig(t)
	r.launch(t)
	if code, out := r.prepare(t, r.newURL); code != http.StatusOK {
		t.Fatalf("prepare-server: HTTP %d (%q)", code, out)
	}
	r.writeServer(t, r.newURL)
	w348Kill9(t, r.h) // the file names the new address, the apply never came
	r.launch(t)
	r.waitServing(t, r.newURL, 30*time.Second)
	r.runOne(t, "pf415 after the restart")
}

// mustProfiles answers GET /profiles' body.
func mustProfiles(t *testing.T, h *w348Host) string {
	t.Helper()
	code, body := w348UDS(t, h.sock, "GET", "/profiles", nil, "")
	if code != http.StatusOK {
		t.Fatalf("GET /profiles: HTTP %d (%q)", code, body)
	}
	return body
}
