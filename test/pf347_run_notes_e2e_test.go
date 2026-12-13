package test

// carries: packages/execution/src/step/stepnote.ts, apps/pf/src/verbs/step/verbs_step.ts, apps/pf/src/verbs/file/note.ts, packages/workitem/src/verbs/file/note.ts, apps/station/src/engine/connect.ts, packages/execution/src/guard/*, internal/aihub/core/notes.go, internal/aihub/server/notes.go

// pf347_run_notes_e2e_test.go — run notes end to end: a real aihub and a
// real station, a micro-lane work item whose fix step records two notes
// with `pf step note` (fakepi runs them as scripted commands). The notes
// land on the step's own work item, stamped by the station with the
// dispatch and the session's machine; the wrapped seal marks the open ones
// by kind (the decision handled, the notice a follow-up); `pf file note
// list --state` reads them back, and nothing concludes a note. A kill -9
// between the marks and the session-end converges on the same marks, made
// once.

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/http/httputil"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/silgrid/polyforge/conformance/go/oracle/aihubclient"
)

type runNoteRow struct {
	ID         string `json:"id"`
	WorkItemID string `json:"work_item_id"`
	Kind       string `json:"kind"`
	Title      string `json:"title"`
	Body       string `json:"body"`
	Evidence   string `json:"evidence"`
	Step       string `json:"step"`
	MachineID  string `json:"machine_id"`
	NotedAt    string `json:"noted_at"`
	State      string `json:"state"`
	MarkedAt   string `json:"marked_at"`
}

// Keep the ticket in draft until its target host submits it.
func sessionDraft(t *testing.T, inst *v1Install, goal string, actions []map[string]any) string {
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
	inst.trackWI(item.ID)
	inst.setPlanFull(t, item.ID, actions, nil)
	prepareSessionPlan(t, inst, item.ID)
	return item.ID
}

func runNotesWI(t *testing.T, inst *v1Install, goal string) string {
	t.Helper()
	return sessionDraft(t, inst, goal, []map[string]any{
		{"do": "envelope", "id": "fix", "run": []string{
			"pf step note --kind 自行决定 --title 'kept the old cache' --evidence 'go test ./cache → 0' 'the new one doubles the memory'",
			"pf step note --kind notice --title 'the docs page is stale'",
		}},
		{"do": "envelope", "id": "review", "outcome": "completed"},
	})
}

// runNotesOf reads the work item's notes through the hub.
func runNotesOf(t *testing.T, inst *v1Install, wi string) []runNoteRow {
	t.Helper()
	var l struct {
		Notes []runNoteRow `json:"notes"`
	}
	if err := inst.client.Do("GET", "/api/v1/work-items/"+wi+"/notes", nil, &l); err != nil {
		t.Fatalf("notes of %s: %v", wi, err)
	}
	return l.Notes
}

func runNotesDaemon(t *testing.T, inst *v1Install) *v1Daemon {
	t.Helper()
	return newSessionDaemon(t, inst)
}

func runNotesDump(t *testing.T, d *v1Daemon, wi string) {
	t.Cleanup(func() {
		if t.Failed() {
			t.Logf("daemon log tail:\n%s", d.logTail())
			for _, row := range fakeJournal(t, runNotesDir(d, wi)) {
				if row["type"] == "run" && row["exit_code"] != float64(0) {
					t.Logf("step command %v: %v", row["cmd"], row["output"])
				}
			}
		}
	})
}

func runNotesDir(d *v1Daemon, wi string) string {
	return filepath.Join(d.dataDir, "cells", "default", "capsules", wi)
}

func checkDispatches(t *testing.T, d *v1Daemon, wi, want string) {
	t.Helper()
	f, err := os.Open(filepath.Join(runNotesDir(d, wi), "ledger.jsonl"))
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	var steps []string
	for dec := json.NewDecoder(f); dec.More(); {
		var row struct{ Change struct{ Kind, Step string } }
		if err := dec.Decode(&row); err != nil {
			t.Fatal(err)
		}
		if row.Change.Kind == "step.started" {
			steps = append(steps, row.Change.Step)
		}
	}
	if strings.Join(steps, ",") != want {
		t.Fatalf("step dispatches = %v, want %s", steps, want)
	}
}

// assertMarked: the two notes, the station's stamps, the seal's marks.
func assertMarked(t *testing.T, notes []runNoteRow, wi, machine string) {
	t.Helper()
	if len(notes) != 2 {
		t.Fatalf("notes = %+v, want the two the fix step recorded", notes)
	}
	d, n := notes[0], notes[1]
	if d.Kind != "decision" || d.Title != "kept the old cache" || d.Body != "the new one doubles the memory" || d.Evidence != "go test ./cache → 0" {
		t.Fatalf("the decision note = %+v", d)
	}
	for _, x := range notes {
		if x.WorkItemID != wi || x.Step != "fix" || x.MachineID != machine || x.NotedAt == "" || x.MarkedAt == "" {
			t.Fatalf("a note without its work item, dispatch, machine or stamps: %+v", x)
		}
	}
	if d.State != "handled" || n.State != "follow_up" {
		t.Fatalf("the seal's marks: decision %s, notice %s; want handled and follow_up", d.State, n.State)
	}
}

func TestRunNotesEndToEnd(t *testing.T) {
	inst := newV1Install(t)
	d := runNotesDaemon(t, inst)
	d.start()
	wi := runNotesWI(t, inst, "pf347: run notes end to end")
	runNotesDump(t, d, wi)
	if out := d.pf(t, "submit", wi); !strings.Contains(out, "accepted") {
		t.Fatalf("submit answer: %q", out)
	}
	inst.waitWIStatus(t, wi, "done", 120*time.Second)
	notes := runNotesOf(t, inst, wi)
	assertMarked(t, notes, wi, d.machineID)

	cliCfg := filepath.Join(t.TempDir(), "cli.toml")
	if err := os.WriteFile(cliCfg, []byte("[workspace.\""+d.workspace+"\"]\nprojects = [\""+v1Project+"\"]\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	pfHuman := func(args ...string) (string, error) {
		t.Helper()
		cmd := exec.Command(inst.pfPath, append([]string{"--config", cliCfg}, args...)...)
		cmd.Env = append(os.Environ(), "PF_USER_ID=usr_root", "PF_DAEMON_SOCKET="+d.sock)
		v1BusinessCmd(t, cmd)
		var stdout, stderr strings.Builder
		cmd.Stdout, cmd.Stderr = &stdout, &stderr
		err := cmd.Run()
		return stdout.String() + stderr.String(), err
	}
	out, err := pfHuman("file", "note", "list", "--project", v1Project, "--state", "follow_up")
	if err != nil || !strings.Contains(out, notes[1].ID) || strings.Contains(out, notes[0].ID) {
		t.Fatalf("follow-up list = %q %v, want the notice %s only", out, err, notes[1].ID)
	}
	if out, err := pfHuman("file", "note", "resolve", notes[0].ID, "--agree"); err == nil {
		t.Fatalf("pf file note resolve answered %q: nothing concludes a note", out)
	}
	if got := runNotesOf(t, inst, wi)[0]; got.State != "handled" {
		t.Fatalf("the decision note = %+v, want it as the seal marked it", got)
	}
}

// Hold the real hub's successful answer, so the station cannot send done
// before SIGKILL. A retry must observe the committed write.
func crashAfterRunWrite(t *testing.T, inst *v1Install, wi, endpoint string, opts ...daemonOpt) *v1Daemon {
	t.Helper()
	target, err := url.Parse(inst.url)
	if err != nil {
		t.Fatal(err)
	}
	front := httputil.NewSingleHostReverseProxy(target)
	landed := make(chan struct{})
	release := make(chan struct{})
	front.ModifyResponse = func(resp *http.Response) error {
		r := resp.Request
		if resp.StatusCode/100 != 2 || r.Method == http.MethodGet || !strings.HasPrefix(r.URL.Path, "/api/v1/work-items/"+wi+"/") || !strings.HasSuffix(r.URL.Path, "/"+endpoint) {
			return nil
		}
		switch endpoint {
		case "mark":
			var result struct{ Notes []runNoteRow }
			if err := inst.client.Do("GET", "/api/v1/work-items/"+wi+"/notes", nil, &result); err != nil {
				return err
			}
			if len(result.Notes) != 2 || result.Notes[0].MarkedAt == "" || result.Notes[1].MarkedAt == "" {
				return nil
			}
		case "attrs":
			var item wrapStepItem
			if err := inst.client.Do("GET", "/api/v1/work-items/"+wi, nil, &item); err != nil {
				return err
			}
			if item.Attrs["wrap_report"] == nil {
				return nil
			}
		}
		select {
		case landed <- struct{}{}:
		case <-release:
		}
		<-release
		return nil
	}
	srv := httptest.NewServer(front)
	t.Cleanup(srv.Close)
	defer close(release)
	d := newSessionDaemon(t, inst, append(opts, optServerURL(srv.URL))...)
	t.Cleanup(func() { killOrphans(wi) })
	runNotesDump(t, d, wi)
	d.start()
	deadline := time.Now().Add(120 * time.Second)
	d.pf(t, "submit", wi)
	select {
	case <-landed:
		if err := d.cmd.Process.Kill(); err != nil {
			t.Fatal(err)
		}
		d.waitCrashed(time.Until(deadline))
	case <-time.After(time.Until(deadline)):
		t.Fatalf("no committed %s before session end; ticket is %s", endpoint, inst.wiStatus(t, wi))
	}
	return d
}

// The proxy URL is part of the hub identity pinned by the first process.
func restartRunWriter(d *v1Daemon) *v1Daemon {
	d.t.Helper()
	next := d.restarted()
	next.serverURL = d.serverURL
	next.entry, next.extraEnv = d.entry, d.extraEnv
	next.start()
	return next
}

func TestRunNotesKill9BetweenMarksAndSessionEnd(t *testing.T) {
	inst := newV1Install(t)
	wi := runNotesWI(t, inst, "pf347: kill -9 after the seal's marks")
	d := crashAfterRunWrite(t, inst, wi, "mark")
	if st := inst.wiStatus(t, wi); st != "wrapping" {
		t.Fatalf("work item %s at the crash, want wrapping (the marks are made in wrapping, done not yet sent)", st)
	}
	first := runNotesOf(t, inst, wi)
	assertMarked(t, first, wi, d.machineID)

	d2 := restartRunWriter(d)
	inst.waitWIStatus(t, wi, "done", 120*time.Second)
	again := runNotesOf(t, inst, wi)
	assertMarked(t, again, wi, d.machineID)
	for i := range again {
		if again[i].MarkedAt != first[i].MarkedAt {
			t.Fatalf("the restarted seal marked note %s again: %s, then %s", again[i].ID, first[i].MarkedAt, again[i].MarkedAt)
		}
	}
	checkDispatches(t, d2, wi, "fix,review")
}
