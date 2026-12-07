// carries: packages/pf-station/src/schedules/modelwait.ts, internal/aihub/core/workitem.go

package test

// pf352_model_wait_test.go: the built-in stall-local's model wait on
// processes only — one AIHub and one station whose step chain is two
// fixture models, stall-local looking every second with a 3 s ladder.
// Both models die with a model-class error: the work item parks with "no
// usable model"; with nobody saying resume, the station resumes it after
// the wait (resume-parked with a note counting it), claims it here, and
// the model now answering, it runs to done.

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestPF352ModelWaitResumesAParkedWorkItemByItself(t *testing.T) {
	inst := newV1Install(t)
	sched := filepath.Join(inst.workflowsPath(), "_schedules", "stall-local", "schedule.yaml")
	raw, err := os.ReadFile(sched)
	if err != nil {
		t.Fatal(err)
	}
	text := strings.Replace(strings.Replace(string(raw), "every: 60s", "every: 1s", 1), "backoff: 5m,10m,20m,40m,60m", "backoff: 3s", 1)
	if text == string(raw) || !strings.Contains(text, "backoff: 3s") {
		t.Fatalf("the shipped stall-local changed shape:\n%s", raw)
	}
	if err := os.WriteFile(sched, []byte(text), 0o644); err != nil {
		t.Fatal(err)
	}
	wi := inst.newWI(t, "model wait: both models gone, then one back",
		[]map[string]any{
			{"do": "envelope", "id": "fix", "outcome": "completed", "crash": "before", "crash_stderr": w079ProviderErr},
			{"do": "envelope", "id": "fix", "outcome": "completed", "crash": "before", "crash_stderr": w079ProviderErr},
			{"do": "envelope", "id": "fix", "outcome": "completed"},
			{"do": "envelope", "id": "review", "outcome": "completed"},
		}, nil)
	t.Cleanup(func() { killOrphans(wi) })
	d := newV1Daemon(t, inst, optHostChain("pi:fixture-gateway/mw-a", "pi:fixture-gateway/mw-b"))
	d.start()
	d.pf(t, "submit", wi)

	inst.waitWIStatus(t, wi, "parked", 120*time.Second)
	if reason := readExecution(t, d.capsuleDir(wi)).BlockedReason; !strings.Contains(reason, "no usable model") {
		t.Fatalf("parked for %q, want no usable model", reason)
	}
	inst.waitWIStatus(t, wi, "done", 120*time.Second)

	db := w11DB(t, inst)
	defer db.Close()
	var note string
	if err := db.QueryRow(`SELECT COALESCE(json_extract(payload,'$.note'),'') FROM wi_events WHERE work_item_id=?1 AND event_type='wi_resumed'`, wi).
		Scan(&note); err != nil {
		t.Fatalf("no wi_resumed event: %v\n%s", err, d.logTail())
	}
	if note != "自动续跑：模型不可用，第 1 次" {
		t.Fatalf("wi_resumed note %q", note)
	}
	var store struct {
		Items map[string]struct {
			N int `json:"n"`
		} `json:"items"`
	}
	blob, err := os.ReadFile(filepath.Join(d.dataDir, "cells", "default", "schedules", "model-wait.json"))
	if err != nil || json.Unmarshal(blob, &store) != nil || store.Items[wi].N != 1 {
		t.Fatalf("model-wait.json %s (%v): want one automatic resume of %s", blob, err, wi)
	}
}
