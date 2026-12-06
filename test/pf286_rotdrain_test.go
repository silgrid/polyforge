// carries: packages/pf-station/src/cells/drain.ts, packages/pf-station/src/cells/files.ts, packages/pf-station/src/engine/cell.ts
// carries: packages/pf-engine/src/runtime/recover/restart.ts

package test

// pf286_rotdrain_test.go (polyforge#286 dev.31 ROTDRAIN): a Cell's same-identity key rotation no longer waits
// forever on a job that is parked on the owner when the AIHub already refuses the Cell's old key. The Cell switches
// at once (GET /api/v1/me: the old key AUTH-401, the new one 200), at its start before the runtime reconciles and on
// the dispatch tick; then every held record is checked against the AIHub it now uses, and a work item that AIHub
// does not have (its store was replaced — the built-in AIHub's `aihub delete`) is released: the job leaves the
// Cell's list, its capsule is quarantined, nothing is sent to the AIHub. The Cell's key is a minted key of the
// test's AIHub (usr_root, as the built-in AIHub's administrator); the store replacement restarts that AIHub on its
// port with an empty data dir (a fresh store bootstraps the same usr_root, as `pf aihub init --user-id` does).
//
//   - TestPF286RotDrainParkedJobSwitchesOnRejectedKey: the old key revoked, the new one bound by a reload while a
//     job waits on the owner: the Cell stops draining within seconds, the job is still parked, the answer completes
//     it on the new key.
//   - TestPF286RotDrainKill9RejectedKeyKeepsTheParkedJob: the rotation pending (both keys good), the Host killed
//     (SIGKILL), the old key revoked while it is down, restarted: the start switches before the reconciliation, so
//     the parked job is restored parked (never blocked by the refused key), and the answer completes it.
//   - TestPF286RotDrainReplacedStoreReleasesTheParkedJob: the AIHub's store replaced under a parked job, the Cell
//     bound to the new store's key: it switches, the job is released (gone from the Cell's list, its capsule
//     quarantined), the Cell serves.
//   - TestPF286RotDrainKill9ReplacedStoreConverges: the same, the Host killed right after the reload accepted the
//     rotation and restarted: whatever point the kill hit, the job ends released and the Cell's record unmarked.
//
// Run (targeted): GOWORK=off go test ./test/ -run '^TestPF286RotDrain' -count=1 -v -timeout 20m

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
		t.Fatalf("mint key %s answer: %s (%v)", name, raw, err)
	}
	return issued.Token.ID, issued.Plain
}

// rotdrainRig is one Host whose Cell alpha holds one job parked on the owner, on a minted key of alpha's AIHub.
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

func newRotdrainRig(t *testing.T, plan []map[string]any) *rotdrainRig {
	t.Helper()
	def := newV1Install(t)
	alpha := newV1Install(t)
	plans := t.TempDir()
	def.planDir, alpha.planDir = plans, plans
	wi := alpha.newWI(t, "rotdrain parked job", plan, nil)
	k1ID, k1 := rotdrainKey(t, alpha, "rotdrain-k1")
	wsAlpha := t.TempDir()
	h := w348NewHost(t)
	h.writeHost(def.url, def.adminKey, 3, []w348WS{{path: t.TempDir(), projects: []string{"e2e"}}})
	w348WriteCellWithModel(t, h, "alpha", alpha.url, k1, 0, []w348WS{{path: wsAlpha, projects: []string{"e2e"}}})
	w348LaunchWithPlans(t, h, plans, alpha.workflowsPath(), 30*time.Second)
	if out, code := h.pf("", "--profile", "alpha", "submit", wi); code != 0 {
		t.Fatalf("submit alpha job: exit %d (%q)", code, out)
	}
	w348WaitJobStatus(t, h, "alpha", wi, "parked", 30*time.Second)
	return &rotdrainRig{h: h, alpha: alpha, plans: plans, wsAlpha: wsAlpha, wi: wi, k1ID: k1ID}
}

// bind writes key into alpha's file and has the Host apply it (the launcher's bindHubKey does the same through
// `cell rotate-key`); the held job makes it a pending rotation.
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
	quarantined := false
	_ = filepath.Walk(r.wsAlpha, func(p string, info os.FileInfo, err error) error {
		if err == nil && info.IsDir() && strings.Contains(filepath.Base(p), ".quarantined.") {
			quarantined = true
			return filepath.SkipDir
		}
		return nil
	})
	if !quarantined {
		t.Fatalf("the released job's capsule was not quarantined under %s", r.wsAlpha)
	}
	if !strings.Contains(r.stationLog(), "has no work item "+r.wi) {
		t.Fatalf("the station log does not say why %s was released (log tail: %s)", r.wi, r.h.logTail())
	}
	if out, code := r.h.pf("", "--profile", "alpha", "--json", "projects", "list"); code != 0 {
		t.Fatalf("alpha does not serve on the new key: exit %d (%q)", code, out)
	}
}

func TestPF286RotDrainParkedJobSwitchesOnRejectedKey(t *testing.T) {
	r := newRotdrainRig(t, w348ParkedPlan("hold through the rotation"))
	_, k2 := rotdrainKey(t, r.alpha, "rotdrain-k2")
	// a 401 reissue: the old key dies first, then the new one is bound
	if _, err := r.alpha.client.RevokeApiKey(r.k1ID); err != nil {
		t.Fatalf("revoke the old key: %v", err)
	}
	r.bind(t, k2)
	r.waitSwitched(t, k2, 30*time.Second)
	job := w348WaitJobStatus(t, r.h, "alpha", r.wi, "parked", 10*time.Second)
	if ni, _ := job["needs_input"].(bool); !ni {
		t.Fatalf("the parked job lost its question across the switch: %v", job)
	}
	if out, code := r.h.pf("", "--profile", "alpha", "answer", r.wi, "--text", "continue", "--by", "usr_root"); code != 0 {
		t.Fatalf("the parked job is not answerable after the switch: exit %d (%q)", code, out)
	}
	w348WaitTerminal(t, r.h, r.alpha, r.wi, 60*time.Second)
	if raw, _ := os.ReadFile(r.h.logPath); !strings.Contains(string(raw), "switched to its rotated api_key at once") {
		t.Fatalf("the station log does not name the forced switch (log tail: %s)", r.h.logTail())
	}
}

func TestPF286RotDrainKill9RejectedKeyKeepsTheParkedJob(t *testing.T) {
	// the crash ends the asking process: the reply resumes fix as the plan's second dispatch
	r := newRotdrainRig(t, []map[string]any{
		askAction("fix", "hold through the crash", nil),
		{"do": "envelope", "id": "fix", "outcome": "completed"},
		{"do": "envelope", "id": "review", "outcome": "completed"},
	})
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
	w348LaunchWithPlans(t, r.h, r.plans, r.alpha.workflowsPath(), 30*time.Second)
	r.waitSwitched(t, k2, 30*time.Second)
	job := w348WaitJobStatus(t, r.h, "alpha", r.wi, "parked", 30*time.Second)
	if ni, _ := job["needs_input"].(bool); !ni {
		t.Fatalf("the restored job lost its held question: %v", job)
	}
	if out, code := r.h.pf("", "--profile", "alpha", "answer", r.wi, "--text", "continue", "--by", "usr_root"); code != 0 {
		t.Fatalf("the restored job is not answerable: exit %d (%q)", code, out)
	}
	w348WaitTerminal(t, r.h, r.alpha, r.wi, 60*time.Second)
}

func TestPF286RotDrainReplacedStoreReleasesTheParkedJob(t *testing.T) {
	r := newRotdrainRig(t, w348ParkedPlan("hold through the store replacement"))
	r.replaceStore(t)
	_, k2 := rotdrainKey(t, r.alpha, "rotdrain-k2")
	r.bind(t, k2)
	r.waitSwitched(t, k2, 30*time.Second)
	r.waitReleased(t, 30*time.Second)
}

func TestPF286RotDrainKill9ReplacedStoreConverges(t *testing.T) {
	r := newRotdrainRig(t, []map[string]any{
		askAction("fix", "hold through the crash", nil),
		{"do": "envelope", "id": "fix", "outcome": "completed"},
		{"do": "envelope", "id": "review", "outcome": "completed"},
	})
	r.replaceStore(t)
	_, k2 := rotdrainKey(t, r.alpha, "rotdrain-k2")
	r.bind(t, k2)
	w348Kill9(t, r.h) // wherever the rotation was: pending, switched, checking, or done
	w348LaunchWithPlans(t, r.h, r.plans, r.alpha.workflowsPath(), 30*time.Second)
	r.waitSwitched(t, k2, 30*time.Second)
	r.waitReleased(t, 30*time.Second)
}
