package cli

// submit_adopt_test.go: `pf submit <id> --adopt-capsule <chain.bundle>` —
// the daemon stages the exported chain, the CLI binds the work item's lane
// with the caller's own key when it has none, then submits; the
// acceptance and analysis prechecks do not apply; a step process is
// refused before anything happens.

import (
	"encoding/json"
	"io"
	"net/http"
	"path/filepath"
	"strings"
	"testing"
)

const adoptHead = "0123456789abcdef0123456789abcdef01234567"

const adoptAnswer = `{"work_item_id":"wi_abc","source_work_item":"wi_old","lane":"develop","bound_lane":"",` +
	`"head":"` + adoptHead + `","current_step":"review","workflow_status":"running",` +
	`"steps_done":["build"],"task_refs":["demo-src"],"wip_refs":["demo-src"]}`

// adoptRig serves the canned work item (bound to lane when non-empty, no
// acceptance or analysis section) and a daemon answering the adopt with
// adoptAns and the claim; it answers the env and both recorders.
func adoptRig(t *testing.T, lane, adoptAns string, adoptStatus int) (map[string]string, *reqRecorder, *daemonFixture) {
	t.Helper()
	wi := cannedWI
	if lane != "" {
		wi = strings.Replace(cannedWI, `"status":"queued"`, `"status":"queued","bundle_name":"`+lane+`"`, 1)
	}
	var rec reqRecorder
	aihub := newFakeAihub(t, &rec, func(w http.ResponseWriter, r *http.Request) {
		io.WriteString(w, wi)
	})
	d := newDaemonFixture(t)
	d.answers["POST /jobs/wi_abc/adopt"] = func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(adoptStatus)
		io.WriteString(w, adoptAns)
	}
	d.answer("POST", "/jobs/wi_abc/claim", `{"accepted":true,"work_item_id":"wi_abc","state":"claimed","machine_id":"m-1","capsule_path":"/ws/capsules/pf-42"}`)
	return map[string]string{"PF_SERVER": aihub.URL, "PF_DAEMON_SOCKET": d.sock}, &rec, d
}

// The unbound registration ticket: the adopt (with the bundle's absolute
// path), the lane bound with the caller's key, then the claim — and the
// human face says where the chain resumes.
func TestSubmitAdoptBindsTheLaneThenSubmits(t *testing.T) {
	env, hubRec, d := adoptRig(t, "", adoptAnswer, http.StatusOK)
	code, stdout, stderr := runPf(t, env, "submit", "wi_abc", "--adopt-capsule", "v02-import/chain.bundle")
	if code != 0 {
		t.Fatalf("code=%d stderr=%s", code, stderr)
	}
	var adoptBody struct {
		Bundle string `json:"bundle"`
	}
	var order []string
	for _, r := range d.rec.all() {
		order = append(order, r.Method+" "+r.Path)
		if r.Path == "/jobs/wi_abc/adopt" {
			_ = json.Unmarshal([]byte(r.Body), &adoptBody)
		}
	}
	if strings.Join(order, ", ") != "POST /jobs/wi_abc/adopt, POST /jobs/wi_abc/claim" {
		t.Fatalf("daemon calls %v, want the adopt then the claim", order)
	}
	if want, _ := filepath.Abs("v02-import/chain.bundle"); adoptBody.Bundle != want {
		t.Fatalf("the adopt names %q, want the absolute path %q", adoptBody.Bundle, want)
	}
	var patched bool
	for _, r := range hubRec.all() {
		if r.Method == "PATCH" {
			patched = r.Path == "/api/v1/work-items/wi_abc" && strings.Contains(r.Body, `"bundle_name":"develop"`)
		}
	}
	if !patched {
		t.Fatalf("the lane was not bound with a PATCH bundle_name=develop: %+v", hubRec.all())
	}
	for _, want := range []string{
		"adopted capsule 0123456789ab of wi_old into pf-42: lane develop, resumes at step review, done: build, task repos: demo-src, uncommitted work: demo-src\n",
		"submitted pf-42 (accepted by the local daemon)\n",
		"placement: claimed by machine m-1, capsule /ws/capsules/pf-42\n",
	} {
		if !strings.Contains(stdout, want) {
			t.Errorf("stdout %q lacks %q", stdout, want)
		}
	}
}

// A work item already on the chain's lane is not re-bound, and the
// acceptance and analysis prechecks do not apply (it carries neither
// section; a plain submit refuses it).
func TestSubmitAdoptSkipsThePrechecksAndAnExistingBinding(t *testing.T) {
	env, hubRec, _ := adoptRig(t, "develop", strings.Replace(adoptAnswer, `"bound_lane":""`, `"bound_lane":"develop"`, 1), http.StatusOK)
	code, stdout, stderr := runPf(t, env, "--json", "submit", "wi_abc", "--adopt-capsule", "/abs/chain.bundle")
	if code != 0 {
		t.Fatalf("code=%d stderr=%s", code, stderr)
	}
	for _, r := range hubRec.all() {
		if r.Method == "PATCH" {
			t.Fatalf("a work item already on the lane was re-bound: %+v", r)
		}
	}
	var out struct {
		Accepted bool   `json:"accepted"`
		State    string `json:"state"`
		Adopt    struct {
			Lane      string   `json:"lane"`
			Head      string   `json:"head"`
			StepsDone []string `json:"steps_done"`
			LaneBound bool     `json:"lane_bound"`
			BoundLane *string  `json:"bound_lane"`
		} `json:"adopt"`
	}
	if err := json.Unmarshal([]byte(stdout), &out); err != nil {
		t.Fatalf("--json stdout is not one object: %v (%q)", err, stdout)
	}
	if !out.Accepted || out.State != "claimed" || out.Adopt.Lane != "develop" || out.Adopt.Head != adoptHead ||
		len(out.Adopt.StepsDone) != 1 || out.Adopt.LaneBound || out.Adopt.BoundLane != nil {
		t.Fatalf("--json answer = %+v", out)
	}
	// the control: the plain submit of the same ticket is refused
	code, _, stderr = runPf(t, env, "submit", "wi_abc")
	if code != 1 || !strings.Contains(stderr, "no acceptance section") {
		t.Fatalf("control: the plain submit = %d %q, want the acceptance refusal", code, stderr)
	}
}

// A staging refusal stops everything: no binding, no claim, the daemon's
// typed error as the verdict.
func TestSubmitAdoptRefusalStopsBeforeBinding(t *testing.T) {
	refusal := `{"code":"DAEMON-409","detail":"adopt into wi_abc refused: lane develop cannot continue the capsule chain here","extra":{"reason":"ADOPT_LANE_UNFIT","lane":"develop","missing_steps":["review"]}}`
	env, hubRec, d := adoptRig(t, "", refusal, http.StatusConflict)
	code, _, stderr := runPf(t, env, "--json", "submit", "wi_abc", "--adopt-capsule", "/abs/chain.bundle")
	if code != 1 || !strings.Contains(stderr, `"ADOPT_LANE_UNFIT"`) || !strings.Contains(stderr, "DAEMON-409") {
		t.Fatalf("code=%d stderr=%q, want exit 1 with the typed refusal", code, stderr)
	}
	for _, r := range hubRec.all() {
		if r.Method == "PATCH" {
			t.Fatalf("a refused adoption bound the lane: %+v", r)
		}
	}
	for _, r := range d.rec.all() {
		if strings.HasSuffix(r.Path, "/claim") {
			t.Fatalf("a refused adoption submitted: %+v", r)
		}
	}
}

// Inside a workflow step the flag is refused before any call.
func TestSubmitAdoptRefusedInAStep(t *testing.T) {
	env, hubRec, d := adoptRig(t, "", adoptAnswer, http.StatusOK)
	env["PF_WI_ID"], env["PF_DAEMON_ID"] = "wi_step", "m-1"
	code, _, stderr := runPf(t, env, "submit", "wi_abc", "--adopt-capsule", "/abs/chain.bundle")
	if code != 1 || !strings.Contains(stderr, "DAEMON-403") {
		t.Fatalf("code=%d stderr=%q, want DAEMON-403", code, stderr)
	}
	if n := len(d.rec.all()) + len(hubRec.all()); n != 0 {
		t.Fatalf("the refused step call made %d requests", n)
	}
}

// Inside a task agent the verb is refused before any call (taskRefusal:
// a task never drives the daemon).
func TestSubmitAdoptRefusedInATask(t *testing.T) {
	env, hubRec, d := adoptRig(t, "", adoptAnswer, http.StatusOK)
	env["PF_TASK_ID"], env["PF_DAEMON_ID"] = "task_x", "m-1"
	code, _, stderr := runPf(t, env, "submit", "wi_abc", "--adopt-capsule", "/abs/chain.bundle")
	if code != 1 || !strings.Contains(stderr, "DAEMON-403") {
		t.Fatalf("code=%d stderr=%q, want DAEMON-403", code, stderr)
	}
	if n := len(d.rec.all()) + len(hubRec.all()); n != 0 {
		t.Fatalf("the refused task call made %d requests", n)
	}
}

// A chain without an execution record starts at the lane's first step,
// and the line says so — the one exact shape interface §4 pins.
func TestSubmitAdoptLineForAChainWithoutARecord(t *testing.T) {
	noRecord := `{"work_item_id":"wi_abc","source_work_item":"wi_old","lane":"develop","bound_lane":"",` +
		`"head":"` + adoptHead + `","current_step":"","workflow_status":"","steps_done":[],"task_refs":[],"wip_refs":[]}`
	env, _, _ := adoptRig(t, "", noRecord, http.StatusOK)
	code, stdout, stderr := runPf(t, env, "submit", "wi_abc", "--adopt-capsule", "/abs/chain.bundle")
	if code != 0 {
		t.Fatalf("code=%d stderr=%s", code, stderr)
	}
	if want := "adopted capsule 0123456789ab of wi_old into pf-42: lane develop, resumes at the first step\n"; !strings.HasPrefix(stdout, want) {
		t.Fatalf("stdout %q, want it to open with %q", stdout, want)
	}
}
