package test

// pf357_wrap_step_e2e_test.go: the lane's wrap step end to end on a real
// station and AIHub — the work item is marked wrapping before the step
// dispatches, the step's script marks the run notes, reports the follow-up
// to the ledger, stores the summary and registers wrap_report, and the work
// item closes done carrying it; a station killed after the wrap step handed
// off, before the close, finishes it on restart with nothing written twice,
// and one killed for good there is returned to ready by an admin's pf ops
// end-session and finished the same way by another host.

import (
	"encoding/json"
	"net/url"
	"strings"
	"testing"
	"time"
)

// Re-entry must use the original notes and summary, even on a different machine.
const wrapStepCommands = `python3 - <<'PY'
import json, subprocess
notes = json.loads(subprocess.check_output(["pf", "--json", "step", "note", "list"]))["notes"]
for note in notes:
    if note["state"] != "open":
        continue
    notice = note["kind"] == "notice"
    if notice:
        subprocess.check_call(["pf", "step", "followup", "--title", note["title"], "--note", note["id"], "--area", "docs"])
    subprocess.check_call(["pf", "step", "note", "mark", note["id"], "--as", "follow-up" if notice else "handled",
                           "--reason", "reported for docs" if notice else "the choice stands, written in the hand-off"])
PY`

func wrapAction() map[string]any {
	return map[string]any{"do": "envelope", "id": "wrap", "run": []string{
		"mkdir -p artifacts && printf 'fix and review passed\\n' > artifacts/wrap.md",
		wrapStepCommands,
		"pf step remember --type experience.wrap --title 'cache review' '做了什么：e2e 收尾'",
	}, "output": map[string]any{"summary": "fix and review passed"}}
}

func wrapStepWI(t *testing.T, inst *v1Install, goal string) string {
	t.Helper()
	inst.keepWrap = true
	return unsubmittedWI(t, inst, goal, []map[string]any{
		{"do": "envelope", "id": "fix", "run": []string{
			"pf step note --kind 自行决定 --title 'kept the old cache' 'the new one doubles the memory'",
			"pf step note --kind notice --title 'the docs page of the cache is stale'",
		}},
		{"do": "envelope", "id": "review", "outcome": "completed"},
		wrapAction(),
	})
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
	if states["kept the old cache"] != "handled" || states["the docs page of the cache is stale"] != "follow_up" {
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

func TestWrapStepRunsWhileWrapping(t *testing.T) {
	inst := newV1Install(t)
	wi := wrapStepWI(t, inst, "the wrap step")
	d := runNotesDaemon(t, inst)
	d.start()
	t.Cleanup(func() { killOrphans(wi) })
	runNotesDump(t, d, wi)
	d.pf(t, "submit", wi)
	inst.waitWIStatus(t, wi, "done", 120*time.Second)
	wrapStepChecks(t, inst, wi)
	ev := strings.Join(wrapStepEvents(t, inst, wi), ",")
	if !strings.Contains(ev, "session_wrapping") {
		t.Fatalf("no wrapping before the close: %s", ev)
	}
	checkDispatches(t, d, wi, "fix,review,wrap")
}

func TestWrapStepKill9AfterItsHandOff(t *testing.T) { // suite: kill9
	inst := newV1Install(t)
	wi := wrapStepWI(t, inst, "kill -9 after the wrap step's hand-off")
	d := crashAfterRunWrite(t, inst, wi, "attrs")
	if st := inst.wiStatus(t, wi); st != "wrapping" {
		t.Fatalf("work item %s at the crash, want wrapping (the wrap step ran in it)", st)
	}
	restartRunWriter(d)
	inst.waitWIStatus(t, wi, "done", 120*time.Second)
	wrapStepChecks(t, inst, wi)
}

// TestWrapStepFinishedOnAnotherHost: host A is killed -9 in the wrap
// step, after it wrote the ledger, the run note marks and the summary and
// before the close; an admin's pf ops end-session returns the work item,
// wrapping on a silent host, to ready, the operator names B its primary
// host, B claims it, runs
// the wrap step again from the chain and closes it done — one ledger item,
// one summary, the notes marked once.
func TestWrapStepFinishedOnAnotherHost(t *testing.T) { // suite: kill9
	inst := newV1Install(t)
	wi := wrapStepWI(t, inst, "a host dies in the wrap step")
	crashAfterRunWrite(t, inst, wi, "attrs", optMachineID("m-a"))
	killOrphans(wi)
	if st := inst.wiStatus(t, wi); st != "wrapping" {
		t.Fatalf("work item %s at the crash, want wrapping", st)
	}
	endSession(t, inst, wi, "pf357: host A died in the wrap step")
	plan := []map[string]any{
		{"do": "envelope", "id": "fix", "outcome": "completed"},
		{"do": "envelope", "id": "review", "outcome": "completed"},
		wrapAction(),
	}
	inst.setPlanFull(t, wi, append(plan, plan[2]), nil)
	prepareSessionPlan(t, inst, wi)
	dB := newSessionDaemon(t, inst, optMachineID("m-b"))
	dB.start()
	pf468Primary(t, inst, "m-b")
	runNotesDump(t, dB, wi)
	dB.pf(t, "submit", wi)
	inst.waitWIStatus(t, wi, "done", 150*time.Second)
	wrapStepChecks(t, inst, wi)

	db := w11DB(t, inst)
	defer db.Close()
	var claimer string
	if err := db.QueryRow(`SELECT COALESCE(json_extract(payload,'$.machine_id'),'') FROM wi_events WHERE work_item_id=?1
		AND event_type='session_claimed' ORDER BY id DESC LIMIT 1`, wi).Scan(&claimer); err != nil || claimer != "m-b" {
		t.Fatalf("the last claim was machine %q (%v), want m-b", claimer, err)
	}
	var wrapping, summaries int
	if err := db.QueryRow(`SELECT COUNT(*) FROM wi_events WHERE work_item_id=?1 AND event_type='session_wrapping'`, wi).Scan(&wrapping); err != nil {
		t.Fatal(err)
	}
	if wrapping != 2 {
		t.Fatalf("%d wrapping marks, want 2 (one per host)", wrapping)
	}
	if err := db.QueryRow(`SELECT COUNT(*) FROM run_summaries WHERE work_item_id=?1 AND outcome='done'`, wi).Scan(&summaries); err != nil {
		t.Fatal(err)
	}
	if summaries != 1 {
		t.Fatalf("%d done run summaries, want 1", summaries)
	}
	var machine string
	if err := db.QueryRow(`SELECT COALESCE(json_extract(payload,'$.old_machine_id'),'')
		FROM wi_events WHERE work_item_id=?1 AND event_type='session_superseded'`, wi).Scan(&machine); err != nil {
		t.Fatalf("no session_superseded event: %v\n%s", err, dB.logTail())
	}
	if machine != "m-a" {
		t.Fatalf("session_superseded old machine %q, want m-a", machine)
	}
}
