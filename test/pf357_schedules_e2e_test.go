// carries: packages/pf-station/src/schedules/followupsweep.ts, packages/pf-station/src/schedules/parentwrap.ts, workflows/_schedules/followup-sweep/schedule.yaml, workflows/_schedules/parent-wrap/schedule.yaml

package test

// pf357_schedules_e2e_test.go: the built-in followup-sweep and parent-wrap
// on a real station and AIHub, their Bundle definitions shortened to a 2 s
// look (the sweep's threshold to 3). The sweep files one draft ticket with
// no lane and the schedule's source that claims every unclaimed item in its
// create, and files no second one while it is open; parent-wrap closes a
// ready planning ticket whose children finished, its note naming each
// child, and leaves one with a failed child alone.

import (
	"encoding/json"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/silgrid/polyforge/conformance/go/oracle/aihubclient"
	"github.com/silgrid/polyforge/internal/common/api"
)

// pf357Shorten rewrites a built-in schedule of inst's Bundle copy: each
// pair's old text must be there.
func pf357Shorten(t *testing.T, inst *v1Install, name string, pairs ...string) {
	t.Helper()
	path := filepath.Join(inst.workflowsPath(), "_schedules", name, "schedule.yaml")
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	text := string(raw)
	for i := 0; i+1 < len(pairs); i += 2 {
		if !strings.Contains(text, pairs[i]) {
			t.Fatalf("the shipped %s no longer says %q:\n%s", name, pairs[i], text)
		}
		text = strings.Replace(text, pairs[i], pairs[i+1], 1)
	}
	if err := os.WriteFile(path, []byte(text), 0o644); err != nil {
		t.Fatal(err)
	}
}

type pf357Item struct {
	ID         string         `json:"id"`
	Slug       string         `json:"slug"`
	Status     string         `json:"status"`
	Source     string         `json:"source"`
	BundleName *string        `json:"bundle_name"`
	Content    string         `json:"content"`
	Attrs      map[string]any `json:"attrs"`
}

func pf357Create(t *testing.T, inst *v1Install, goal string, parent string) pf357Item {
	t.Helper()
	req := aihubclient.CreateWorkItemRequest{Project: v1Project, Goal: goal, Content: strPtr(v1AcceptanceContent)}
	if parent != "" {
		req.ParentID = strPtr(parent)
	}
	raw, err := inst.client.CreateWorkItem(req)
	if err != nil {
		t.Fatalf("create %q: %v", goal, err)
	}
	var it pf357Item
	if err := json.Unmarshal(raw, &it); err != nil {
		t.Fatalf("create answer %s: %v", raw, err)
	}
	return it
}

func pf357Get(t *testing.T, inst *v1Install, id string) pf357Item {
	t.Helper()
	var it pf357Item
	if err := inst.client.Do("GET", "/api/v1/work-items/"+id, nil, &it); err != nil {
		t.Fatal(err)
	}
	return it
}

func TestPF357FollowupSweepFilesOneTicket(t *testing.T) {
	inst := newV1Install(t)
	pf357Shorten(t, inst, "followup-sweep", "every: 6h", "every: 2s", `threshold: "50"`, `threshold: "3"`)
	origin := pf357Create(t, inst, "pf357: the work item the tails came from", "")
	add := func(title, area string) {
		if err := inst.client.Do("POST", "/api/v1/followups", map[string]any{"work_item": origin.ID, "title": title, "area": area}, nil); err != nil {
			t.Fatalf("add follow-up %q: %v", title, err)
		}
	}
	add("the cache page is stale", "docs")
	add("the retry flag has no help line", "cli")

	d := newV1Daemon(t, inst)
	d.start()
	list := func(source string) []pf357Item {
		var page struct {
			Items []pf357Item `json:"items"`
		}
		if err := inst.client.Do("GET", "/api/v1/work-items?project="+url.QueryEscape(v1Project)+"&source="+url.QueryEscape(source), nil, &page); err != nil {
			t.Fatal(err)
		}
		return page.Items
	}
	time.Sleep(5 * time.Second)
	if got := list("schedule:followup-sweep"); len(got) != 0 {
		t.Fatalf("two unclaimed items filed a sweep ticket: %+v", got)
	}

	add("the doctor row of the cache is missing", "docs")
	var sweep pf357Item
	waitUntil(t, 30*time.Second, "no sweep ticket at the threshold", func() bool {
		got := list("schedule:followup-sweep")
		if len(got) == 0 {
			return false
		}
		sweep = got[0]
		return true
	})
	sweep = pf357Get(t, inst, sweep.ID)
	if sweep.Status != "draft" || (sweep.BundleName != nil && *sweep.BundleName != "") || sweep.Source != "schedule:followup-sweep" {
		t.Fatalf("the sweep ticket: %+v", sweep)
	}
	if !strings.Contains(sweep.Content, "## cli（1 条）") || !strings.Contains(sweep.Content, "## docs（2 条）") {
		t.Fatalf("the sweep ticket's body:\n%s", sweep.Content)
	}
	var fus api.FollowupsList
	if err := inst.client.Do("GET", "/api/v1/followups?project="+url.QueryEscape(v1Project)+"&state=all", nil, &fus); err != nil {
		t.Fatal(err)
	}
	for _, f := range fus.Followups {
		if f.State != api.FollowupClaimed || f.ClaimWI != sweep.ID {
			t.Fatalf("follow-up %s is %s by %q, want claimed by the sweep ticket %s", f.ID, f.State, f.ClaimWI, sweep.ID)
		}
	}

	// three more while the sweep ticket is open: no second one
	add("a", "x")
	add("b", "x")
	add("c", "x")
	time.Sleep(6 * time.Second)
	if got := list("schedule:followup-sweep"); len(got) != 1 {
		t.Fatalf("%d sweep tickets while the first is open, want 1", len(got))
	}
	if !strings.Contains(d.logTail(), "a sweep ticket is still open") {
		t.Fatalf("the open sweep ticket's hold is not logged:\n%s", d.logTail())
	}
}

func TestPF357ParentWrapClosesAFinishedParent(t *testing.T) {
	inst := newV1Install(t)
	pf357Shorten(t, inst, "parent-wrap", "every: 10m", "every: 2s")
	ready := func(id string) {
		if _, err := inst.client.TransitionWorkItem(id, api.TransitionRequest{From: "draft", To: "ready"}); err != nil {
			t.Fatalf("%s to ready: %v", id, err)
		}
	}
	wrapDone := func(id string) {
		if err := inst.client.Do("POST", "/api/v1/work-items/"+id+"/wrap", map[string]any{}, nil); err != nil {
			t.Fatalf("wrap %s: %v", id, err)
		}
	}
	parent := pf357Create(t, inst, "pf357: a plan of two", "")
	a := pf357Create(t, inst, "pf357: the first half", parent.ID)
	b := pf357Create(t, inst, "pf357: the second half", parent.ID)
	held := pf357Create(t, inst, "pf357: a plan with a failed child", "")
	failed := pf357Create(t, inst, "pf357: the child that failed", held.ID)
	ready(parent.ID)
	ready(held.ID)
	wrapDone(a.ID)
	if err := inst.client.Do("POST", "/api/v1/work-items/"+b.ID+"/cancel", map[string]any{}, nil); err != nil {
		t.Fatalf("cancel %s: %v", b.ID, err)
	}
	db := w11DB(t, inst)
	if _, err := db.Exec(`UPDATE work_items SET status='failed', closed_at=?1 WHERE id=?2`, time.Now().UTC().Format(time.RFC3339), failed.ID); err != nil {
		t.Fatal(err)
	}
	db.Close()

	d := newV1Daemon(t, inst)
	d.start()
	inst.waitWIStatus(t, parent.ID, "done", 30*time.Second)
	db = w11DB(t, inst)
	defer db.Close()
	var note string
	if err := db.QueryRow(`SELECT COALESCE(json_extract(payload,'$.note'),'') FROM wi_events WHERE work_item_id=?1 AND event_type='work_item_closed'`, parent.ID).Scan(&note); err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{"由内置定时任务 parent-wrap 收尾：2 张子票都已结束", a.Slug + " pf357: the first half（done）", b.Slug + " pf357: the second half（canceled）"} {
		if !strings.Contains(note, want) {
			t.Fatalf("the close's note lacks %q:\n%s", want, note)
		}
	}
	time.Sleep(4 * time.Second)
	if st := pf357Get(t, inst, held.ID).Status; st != "ready" {
		t.Fatalf("a plan with a failed child is %s, want ready", st)
	}
	if !strings.Contains(d.logTail(), held.Slug+" is left to a person: child ticket(s) "+failed.Slug+" failed") {
		t.Fatalf("the failed child's hold is not logged:\n%s", d.logTail())
	}
}
