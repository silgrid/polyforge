// carries: packages/hub/src/cells/drain.ts, packages/hub/src/cells/files.ts, packages/hub/src/engine/cell.ts
// carries: apps/station/src/engine/connect.ts, packages/execution/src/guard/*

package test

// A refused key cannot drain a held step. After switching, the station must distinguish
// a surviving claim from a missing work item without writing to the replacement store.

import (
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/silgrid/polyforge/conformance/go/oracle/aihubclient"
)

// rotdrainKey mints a usr_root key on inst's AIHub: its id (to revoke it) and its plain value.
func rotdrainKey(t *testing.T, inst *v1Install, name string) (string, string) {
	t.Helper()
	raw, err := inst.client.CreateApiKey(aihubclient.ApiKeyCreateRequest{UserID: "usr_root", Name: name})
	if err != nil {
		t.Fatalf("mint key %s: %v", name, err)
	}
	var issued struct {
		Token struct {
			ID string `json:"id"`
		} `json:"token"`
		Plain string `json:"plain"`
	}
	if err := json.Unmarshal(raw, &issued); err != nil || issued.Plain == "" || issued.Token.ID == "" {
		t.Fatalf("invalid mint key response for %s: %v", name, err)
	}
	return issued.Token.ID, issued.Plain
}

// rotdrainRig is one Host whose Cell alpha holds one running job, on a minted key of alpha's AIHub.
type rotdrainRig struct {
	h       *w348Host
	alpha   *v1Install
	plans   string
	wsAlpha string
	wi      string
	k1ID    string
	// earlierLogs holds the station logs of this test's earlier starts: every start truncates the log file
	earlierLogs string
}

// stationLog is everything the station logged in this test: the earlier starts' logs, then the current one.
func (r *rotdrainRig) stationLog() string {
	raw, _ := os.ReadFile(r.h.logPath)
	return r.earlierLogs + string(raw)
}

func newRotdrainRig(t *testing.T, before, after string) *rotdrainRig {
	t.Helper()
	alpha := newV1Install(t)
	k1ID, k1 := rotdrainKey(t, alpha, "rotdrain-k1")
	r := startHeldJob(t, alpha, k1, 0, before, after)
	r.k1ID = k1ID
	return r
}

func startHeldJob(t *testing.T, alpha *v1Install, key string, limit int, before, after string) *rotdrainRig {
	t.Helper()
	def := newV1Install(t)
	plans := t.TempDir()
	def.planDir, alpha.planDir = plans, plans
	plan := w348HeldPlan(before)
	if after != "" {
		plan = w348HoldPlan(before, after)
	}
	wi := w348SessionWI(t, alpha, "held job", plan)
	wsAlpha := t.TempDir()
	h := w348NewHost(t)
	h.writeHost(def.url, def.adminKey, 3, []w348WS{{path: t.TempDir(), projects: []string{"e2e"}}})
	w348WriteCellWithModel(t, h, "alpha", alpha.url, key, limit, []w348WS{{path: wsAlpha, projects: []string{"e2e"}}})
	w348LaunchWithPlans(t, h, plans, alpha.workflowsPath(), 30*time.Second)
	if out, code := h.pf("", "--profile", "alpha", "submit", wi); code != 0 {
		t.Fatalf("submit alpha job: exit %d (%q)", code, out)
	}
	// A run is visible before the first step has actually taken its dispatch.
	deadline := time.Now().Add(30 * time.Second)
	w348WaitJobStatus(t, h, "alpha", wi, "running", time.Until(deadline))
	waitHeld(t, before, time.Until(deadline))
	return &rotdrainRig{h: h, alpha: alpha, plans: plans, wsAlpha: wsAlpha, wi: wi}
}

// The held step keeps a same-identity rotation pending while both keys work.
func (r *rotdrainRig) bind(t *testing.T, key string) {
	t.Helper()
	w348WriteCellWithModel(t, r.h, "alpha", r.alpha.url, key, 0, []w348WS{{path: r.wsAlpha, projects: []string{"e2e"}}})
	if code, out := engineReload(r.h.sock, "alpha"); code != http.StatusOK {
		t.Fatalf("the rotation was refused: HTTP %d (%q)", code, out)
	}
}

// replaceStore restarts alpha's AIHub on its port over an empty data dir: a fresh store with the same usr_root.
func (r *rotdrainRig) replaceStore(t *testing.T) {
	t.Helper()
	r.alpha.stopAihub()
	r.alpha.dataDir = t.TempDir()
	r.alpha.restartAihub()
	dropIdleHubConns()
	r.alpha.adminKey = v1HarvestBootstrapKey(t, r.alpha.dataDir, r.alpha.aihubLog)
	r.alpha.client = aihubclient.New(r.alpha.url, r.alpha.adminKey)
}

// waitSwitched waits until alpha no longer drains, its record names key as the effective one with no rotation
// pending and no check due (reverify_held gone).
func (r *rotdrainRig) waitSwitched(t *testing.T, key string, bound time.Duration) {
	t.Helper()
	w348WaitProfiles(t, r.h, "alpha switched", func(rows map[string]map[string]any) bool {
		row := rows["alpha"]
		draining, _ := row["draining"].(bool)
		return row != nil && !draining
	}, bound)
	path := filepath.Join(r.h.dataDir, "cells", "alpha", "effective-connection.json")
	deadline := time.Now().Add(bound)
	last := ""
	for time.Now().Before(deadline) {
		raw, _ := os.ReadFile(path)
		last = string(raw)
		var rec map[string]any
		if json.Unmarshal(raw, &rec) == nil && rec["api_key"] == key && rec["pending_api_key"] == nil && rec["reverify_held"] == nil {
			return
		}
		time.Sleep(100 * time.Millisecond)
	}
	t.Fatalf("alpha's connection record never settled on the new key with no check due (fields: %s; log tail: %s)", rotdrainFields(last), r.h.logTail())
}

// rotdrainFields names the record's keys (never its values: they are credentials).
func rotdrainFields(raw string) string {
	var rec map[string]any
	if json.Unmarshal([]byte(raw), &rec) != nil {
		return "unreadable"
	}
	var names []string
	for k := range rec {
		names = append(names, k)
	}
	return strings.Join(names, ",")
}

// waitReleased waits until alpha holds no job of wi, and checks the job was released (capsule quarantined, the
// reason in the station log), never blocked or parked on the refused key.
func (r *rotdrainRig) waitReleased(t *testing.T, bound time.Duration) {
	t.Helper()
	deadline := time.Now().Add(bound)
	held := ""
	for time.Now().Before(deadline) {
		held = ""
		for _, j := range w348Jobs(w348StatusDoc(t, r.h)) {
			if p, _ := j["profile"].(string); p != "alpha" {
				continue
			}
			if id, _ := j["work_item_id"].(string); id == r.wi {
				held, _ = j["status"].(string)
			}
		}
		if held == "" {
			break
		}
		time.Sleep(100 * time.Millisecond)
	}
	if held != "" {
		t.Fatalf("alpha still holds %s (%s) after the store was replaced (log tail: %s)", r.wi, held, r.h.logTail())
	}
	root := filepath.Join(r.h.dataDir, "cells", "alpha", "capsules")
	entries, err := os.ReadDir(root)
	if err != nil {
		t.Fatal(err)
	}
	quarantined := false
	for _, entry := range entries {
		if entry.Name() == r.wi {
			t.Fatalf("released job %s still has a live capsule", r.wi)
		}
		if entry.IsDir() && strings.HasPrefix(entry.Name(), r.wi+".quarantined.") {
			quarantined = true
		}
	}
	if !quarantined {
		t.Fatalf("the released job's capsule %s was not quarantined under %s", r.wi, root)
	}
	if !strings.Contains(r.stationLog(), "has no work item "+r.wi) {
		t.Fatalf("the station log does not say why %s was released (log tail: %s)", r.wi, r.h.logTail())
	}
	if out, code := r.h.pf("", "--profile", "alpha", "--json", "projects", "list"); code != 0 {
		t.Fatalf("alpha does not serve on the new key: exit %d (%q)", code, out)
	}
}

func (r *rotdrainRig) waitDone(t *testing.T, wi string, bound time.Duration) {
	t.Helper()
	w348WaitTerminal(t, r.h, r.alpha, wi, bound)
	if status := r.alpha.wiStatus(t, wi); status != "done" {
		t.Fatalf("work item %s ended %q, want done", wi, status)
	}
}

func TestRotDrainParkedJobSwitchesOnRejectedKey(t *testing.T) {
	hold := t.TempDir()
	r := newRotdrainRig(t, hold, "")
	_, k2 := rotdrainKey(t, r.alpha, "rotdrain-k2")
	// a 401 reissue: the old key dies first, then the new one is bound
	if _, err := r.alpha.client.RevokeApiKey(r.k1ID); err != nil {
		t.Fatalf("revoke the old key: %v", err)
	}
	r.bind(t, k2)
	r.waitSwitched(t, k2, 30*time.Second)
	w348WaitJobStatus(t, r.h, "alpha", r.wi, "running", 10*time.Second)
	if out, code := r.h.pf("", "--profile", "alpha", "answer", r.wi, "--text", "continue", "--by", "usr_root"); code != 0 {
		t.Fatalf("the held job takes no message after the switch: exit %d (%q)", code, out)
	}
	releaseHold(t, hold)
	r.waitDone(t, r.wi, 60*time.Second)
	if raw, _ := os.ReadFile(r.h.logPath); !strings.Contains(string(raw), "switched to its rotated api_key at once") {
		t.Fatalf("the station log does not name the forced switch (log tail: %s)", r.h.logTail())
	}
}

func TestRotDrainKill9RejectedKeyKeepsTheParkedJob(t *testing.T) {
	// the crash ends the holding process: fix's second dispatch holds again
	before, after := t.TempDir(), t.TempDir()
	r := newRotdrainRig(t, before, after)
	_, k2 := rotdrainKey(t, r.alpha, "rotdrain-k2")
	r.bind(t, k2) // both keys good: the rotation drains
	w348WaitProfiles(t, r.h, "alpha draining", func(rows map[string]map[string]any) bool {
		draining, _ := rows["alpha"]["draining"].(bool)
		return draining
	}, 10*time.Second)
	w348Kill9(t, r.h)
	if _, err := r.alpha.client.RevokeApiKey(r.k1ID); err != nil {
		t.Fatalf("revoke the old key: %v", err)
	}
	r.relaunch(t)
	r.waitSwitched(t, k2, 30*time.Second)
	w348WaitJobStatus(t, r.h, "alpha", r.wi, "running", 30*time.Second)
	waitHeld(t, after, 30*time.Second)
	if out, code := r.h.pf("", "--profile", "alpha", "answer", r.wi, "--text", "continue", "--by", "usr_root"); code != 0 {
		t.Fatalf("the restored job takes no message: exit %d (%q)", code, out)
	}
	releaseHold(t, after)
	r.waitDone(t, r.wi, 60*time.Second)
}

func TestRotDrainReplacedStoreReleasesTheParkedJob(t *testing.T) {
	r := newRotdrainRig(t, t.TempDir(), "")
	r.replaceStore(t)
	_, k2 := rotdrainKey(t, r.alpha, "rotdrain-k2")
	r.bind(t, k2)
	r.waitSwitched(t, k2, 30*time.Second)
	r.waitReleased(t, 30*time.Second)
}

func TestRotDrainKill9ReplacedStoreConverges(t *testing.T) {
	r := newRotdrainRig(t, t.TempDir(), t.TempDir())
	r.replaceStore(t)
	_, k2 := rotdrainKey(t, r.alpha, "rotdrain-k2")
	r.bind(t, k2)
	w348Kill9(t, r.h) // wherever the rotation was: pending, switched, checking, or done
	r.relaunch(t)
	r.waitSwitched(t, k2, 30*time.Second)
	r.waitReleased(t, 30*time.Second)
}
