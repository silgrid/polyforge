package test

// pf357_wrap_step_e2e_test.go: the lane's wrap step end to end on a real
// station and AIHub — the work item is marked wrapping before the step
// dispatches, the step's script marks the run notes, reports the follow-up
// to the ledger, stores the summary and registers wrap_report, and the work
// item closes done carrying it; a station killed after the wrap step handed
// off, before the close, finishes it on restart with nothing written twice.

import (
	"encoding/json"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/silgrid/polyforge/conformance/go/oracle/aihubclient"
)

// wrapStepScript builds artifacts/wrap/wrap.json from the run notes (a
// notice becomes a follow-up, anything else waits for the owner) and runs
// the wrap skill's line.
const wrapStepScript = `"${PF_PYTHON:-python3}" - <<'PY'
import json, os, subprocess
notes = json.loads(subprocess.run(["pf", "--json", "step", "note", "list"], capture_output=True, check=True).stdout)["notes"]
marks, fus = [], []
for n in notes:
    if n["state"] != "open":
        continue
    if n["kind"] == "notice":
        marks.append({"note": n["id"], "as": "follow-up"})
        fus.append({"title": n["title"], "note": n["id"], "area": "docs"})
    else:
        marks.append({"note": n["id"], "as": "pending", "reason": "a choice to confirm"})
os.makedirs("artifacts/wrap", exist_ok=True)
with open("artifacts/wrap/wrap.json", "w") as f:
    json.dump({"schema": "pf-wrap/1", "conclusion": "pf357 e2e: fix and review passed",
               "evidence": ["artifacts/handoff.md"], "marks": marks, "followups": fus,
               "summary": {"title": "pf357 e2e: wrapped", "body": "做了什么：e2e 收尾\n"}}, f)
PY
"${PF_PYTHON:-python3}" "$PF_SHARED_DIR/scripts/wrap.py" --json --out artifacts/wrap/result.json`

func wrapStepWI(t *testing.T, inst *v1Install, goal string) string {
	t.Helper()
	raw, err := inst.client.CreateWorkItem(aihubclient.CreateWorkItemRequest{
		Project: v1Project, Goal: goal, Content: strPtr(v1AcceptanceContent), BundleName: strPtr(vehicleLane),
	})
	if err != nil {
		t.Fatalf("create work item: %v", err)
	}
	var item struct {
		ID string `json:"id"`
	}
	if err := json.Unmarshal(raw, &item); err != nil {
		t.Fatalf("create work item answer: %v (%s)", err, raw)
	}
	inst.setPlanFull(t, item.ID, []map[string]any{
		{"do": "envelope", "id": "fix", "run": []string{
			"pf step note --kind 自行决定 --title 'kept the old cache' 'the new one doubles the memory'",
			"pf step note --kind notice --title 'the docs page of the cache is stale'",
		}},
		{"do": "envelope", "id": "review", "outcome": "completed"},
		{"do": "envelope", "id": "wrap", "run": []string{wrapStepScript}},
	}, nil)
	inst.trackWI(item.ID)
	return item.ID
}

type wrapStepItem struct {
	Status string                     `json:"status"`
	Attrs  map[string]json.RawMessage `json:"attrs"`
}

func wrapStepEvents(t *testing.T, inst *v1Install, wi string) []string {
	t.Helper()
	var it struct {
		Attrs struct {
			Events []struct {
				Type    string         `json:"type"`
				Payload map[string]any `json:"payload"`
			} `json:"events"`
		} `json:"attrs"`
	}
	if err := inst.client.Do("GET", "/api/v1/work-items/"+wi+"?include=events", nil, &it); err != nil {
		t.Fatalf("events of %s: %v", wi, err)
	}
	var out []string
	for _, e := range it.Attrs.Events {
		out = append(out, e.Type)
	}
	return out
}

func wrapStepChecks(t *testing.T, inst *v1Install, wi string) {
	t.Helper()
	var it wrapStepItem
	if err := inst.client.Do("GET", "/api/v1/work-items/"+wi, nil, &it); err != nil {
		t.Fatal(err)
	}
	var rep struct {
		Conclusion string   `json:"conclusion"`
		Followups  []string `json:"followups"`
		Memory     string   `json:"memory"`
	}
	if err := json.Unmarshal(it.Attrs["wrap_report"], &rep); err != nil || !strings.Contains(rep.Conclusion, "fix and review passed") || len(rep.Followups) != 1 || rep.Memory == "" {
		t.Fatalf("wrap_report = %s (%v)", it.Attrs["wrap_report"], err)
	}
	states := map[string]string{}
	for _, n := range runNotesOf(t, inst, wi) {
		states[n.Title] = n.State
	}
	if states["kept the old cache"] != "pending" || states["the docs page of the cache is stale"] != "follow_up" {
		t.Fatalf("the run notes' marks: %v", states)
	}
	var page struct {
		Followups []struct {
			ID      string `json:"id"`
			Area    string `json:"area"`
			Sources []struct {
				WorkItemID string `json:"work_item_id"`
				Step       string `json:"step"`
			} `json:"sources"`
		} `json:"followups"`
		Total int `json:"total"`
	}
	if err := inst.client.Do("GET", "/api/v1/followups?project="+url.QueryEscape(v1Project)+"&source="+wi, nil, &page); err != nil {
		t.Fatal(err)
	}
	if page.Total != 1 || page.Followups[0].Area != "docs" || page.Followups[0].Sources[0].Step != "wrap" {
		t.Fatalf("the ledger: %+v", page)
	}
	var mem struct {
		Items []struct {
			ID string `json:"id"`
		} `json:"items"`
	}
	if err := inst.client.Do("GET", "/api/v1/memories/search?project="+url.QueryEscape(v1Project)+"&type=experience.wrap&sort=updated&limit=50", nil, &mem); err != nil {
		t.Fatal(err)
	}
	n := 0
	for _, m := range mem.Items {
		if m.ID == rep.Memory {
			n++
		}
	}
	if len(mem.Items) != 1 || n != 1 {
		t.Fatalf("wrap summaries = %+v, want the one %s", mem.Items, rep.Memory)
	}
}

func TestPF357WrapStepRunsWhileWrapping(t *testing.T) {
	inst := newV1Install(t)
	inst.keepWrap = true
	d := runNotesDaemon(t, inst)
	d.start()
	wi := wrapStepWI(t, inst, "pf357: the wrap step")
	t.Cleanup(func() { killOrphans(wi) })
	runNotesDump(t, d, wi)
	d.pf(t, "submit", wi)
	inst.waitWIStatus(t, wi, "done", 120*time.Second)
	wrapStepChecks(t, inst, wi)
	ev := strings.Join(wrapStepEvents(t, inst, wi), ",")
	if !strings.Contains(ev, "session_wrapping") {
		t.Fatalf("no wrapping before the close: %s", ev)
	}
	if got := spawnJournal(t, d.capsuleDir(wi)); len(got) != 3 {
		t.Fatalf("spawn journal has %d dispatches, want 3 (fix, review, wrap)", len(got))
	}
}

func TestPF357WrapStepKill9AfterItsHandOff(t *testing.T) {
	inst := newV1Install(t)
	inst.keepWrap = true
	d := armed(runNotesDaemon(t, inst), "driver.collected:wrap")
	d.start()
	wi := wrapStepWI(t, inst, "pf357: kill -9 after the wrap step's hand-off")
	t.Cleanup(func() { killOrphans(wi) })
	runNotesDump(t, d, wi)
	d.pfAnyExit("submit", wi)
	d.waitCrashed(120 * time.Second)
	if st := inst.wiStatus(t, wi); st != "wrapping" {
		t.Fatalf("work item %s at the crash, want wrapping (the wrap step ran in it)", st)
	}
	d2 := d.restarted()
	d2.start()
	inst.waitWIStatus(t, wi, "done", 120*time.Second)
	wrapStepChecks(t, inst, wi)
}
