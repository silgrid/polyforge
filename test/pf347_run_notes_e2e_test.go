package test

// carries: packages/pf-station/src/step/stepnote.ts, packages/pf-cli/src/verbs/step/verbs_step.ts, packages/pf-cli/src/verbs/file/note.ts, packages/pf-engine/src/runtime/core/runtime.ts, internal/aihub/core/notes.go, internal/aihub/server/notes.go

// pf347_run_notes_e2e_test.go — run notes end to end: a real aihub and a
// real station, a micro-lane work item whose fix step records two notes
// with `pf step note` (fakepi runs them as scripted commands). The notes
// land on the step's own work item, stamped by the station with the
// dispatch and the session's machine; the wrapped seal marks the open ones
// by kind (the decision waits pending, the notice becomes a follow-up);
// `pf file note list --unresolved` shows the pending one, the owner agrees
// and AIHub records the role. A kill -9 between the marks and the
// session-end converges on the same marks, made once.

import (
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/silgrid/polyforge/conformance/go/oracle/aihubclient"
)

type runNoteRow struct {
	ID            string `json:"id"`
	WorkItemID    string `json:"work_item_id"`
	Kind          string `json:"kind"`
	Title         string `json:"title"`
	Body          string `json:"body"`
	Evidence      string `json:"evidence"`
	Step          string `json:"step"`
	MachineID     string `json:"machine_id"`
	NotedAt       string `json:"noted_at"`
	State         string `json:"state"`
	MarkedAt      string `json:"marked_at"`
	ResolvedBasis string `json:"resolved_basis"`
	FollowupWI    string `json:"followup_wi"`
}

// runNotesWI files a micro-lane work item whose fix step records the two
// notes and hands off.
func runNotesWI(t *testing.T, inst *v1Install, goal string) string {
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
			"pf step note --kind 自行决定 --title 'kept the old cache' --evidence 'go test ./cache → 0' 'the new one doubles the memory'",
			"pf step note --kind notice --title 'the docs page is stale'",
		}},
		{"do": "envelope", "id": "review", "outcome": "completed"},
	}, nil)
	inst.trackWI(item.ID)
	return item.ID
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
	commandPath := inst.binDir + string(os.PathListSeparator) + os.Getenv("PATH")
	return newV1Daemon(t, inst, optDaemonKeys("command_path = "+strconv.Quote(commandPath)), optHostChain())
}

func runNotesDump(t *testing.T, d *v1Daemon, wi string) {
	t.Cleanup(func() {
		if t.Failed() {
			t.Logf("daemon log tail:\n%s", d.logTail())
			if raw, err := os.ReadFile(filepath.Join(d.capsuleDir(wi), "runtime-state", "step-calls.jsonl")); err == nil {
				t.Logf("step-calls.jsonl:\n%s", raw)
			}
		}
	})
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
	if d.State != "pending" || n.State != "follow_up" {
		t.Fatalf("the seal's marks: decision %s, notice %s; want pending and follow_up", d.State, n.State)
	}
}

func TestPF347RunNotesEndToEnd(t *testing.T) {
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
	pfHuman := func(args ...string) string {
		t.Helper()
		cmd := exec.Command(inst.pfPath, append([]string{"--config", cliCfg}, args...)...)
		cmd.Env = append(os.Environ(), "PF_USER_ID=usr_root", "PF_DAEMON_SOCKET="+d.sock)
		v1BusinessCmd(t, cmd)
		var stdout, stderr strings.Builder
		cmd.Stdout, cmd.Stderr = &stdout, &stderr
		if err := cmd.Run(); err != nil {
			t.Fatalf("pf %v: %v (stdout %q stderr %q)", args, err, stdout.String(), stderr.String())
		}
		return stdout.String()
	}
	out := pfHuman("file", "note", "list", "--project", v1Project, "--unresolved", "--related")
	if !strings.Contains(out, notes[0].ID) || strings.Contains(out, notes[1].ID) {
		t.Fatalf("unresolved list = %q, want the decision %s only", out, notes[0].ID)
	}
	out = pfHuman("file", "note", "resolve", notes[0].ID, "--disagree", "the new cache is fine")
	prefix := notes[0].ID + " disagreed (as admin): follow-up "
	if !strings.HasPrefix(out, prefix) {
		t.Fatalf("resolve answer = %q", out)
	}
	followup := strings.TrimSpace(strings.TrimPrefix(out, prefix))
	if out := pfHuman("file", "note", "list", "--project", v1Project, "--unresolved"); out != "no notes\n" {
		t.Fatalf("unresolved list after the disagreement = %q", out)
	}
	if got := runNotesOf(t, inst, wi)[0]; got.State != "disagreed" || got.ResolvedBasis != "admin" || got.FollowupWI != followup {
		t.Fatalf("the disagreed note = %+v, want its follow-up %s", got, followup)
	}
	var f struct {
		Status string `json:"status"`
		Goal   string `json:"goal"`
	}
	if err := inst.client.Do("GET", "/api/v1/work-items/"+followup, nil, &f); err != nil || f.Status != "draft" || !strings.Contains(f.Goal, "kept the old cache") {
		t.Fatalf("the follow-up: %+v %v", f, err)
	}
	var deps struct {
		BlockedBy []struct {
			WI   string `json:"wi_id"`
			Kind string `json:"kind"`
		} `json:"blocked_by"`
	}
	if err := inst.client.Do("GET", "/api/v1/work-items/"+followup+"/dependencies", nil, &deps); err != nil ||
		len(deps.BlockedBy) != 1 || deps.BlockedBy[0].WI != wi || deps.BlockedBy[0].Kind != "follows_up" {
		t.Fatalf("the follow-up's relation: %+v %v", deps, err)
	}
}

func TestPF347RunNotesKill9BetweenMarksAndSessionEnd(t *testing.T) {
	inst := newV1Install(t)
	d := armed(runNotesDaemon(t, inst), "seal.notes-marked")
	d.start()
	wi := runNotesWI(t, inst, "pf347: kill -9 after the seal's marks")
	t.Cleanup(func() { killOrphans(wi) })
	runNotesDump(t, d, wi)
	d.pfAnyExit("submit", wi)
	d.waitCrashed(120 * time.Second)
	if st := inst.wiStatus(t, wi); st != "wrapping" {
		t.Fatalf("work item %s at the crash, want wrapping (the marks are made in wrapping, done not yet sent)", st)
	}
	first := runNotesOf(t, inst, wi)
	assertMarked(t, first, wi, d.machineID)

	d2 := d.restarted()
	d2.start()
	inst.waitWIStatus(t, wi, "done", 120*time.Second)
	again := runNotesOf(t, inst, wi)
	assertMarked(t, again, wi, d.machineID)
	for i := range again {
		if again[i].MarkedAt != first[i].MarkedAt {
			t.Fatalf("the restarted seal marked note %s again: %s, then %s", again[i].ID, first[i].MarkedAt, again[i].MarkedAt)
		}
	}
	if got := spawnJournal(t, d2.capsuleDir(wi)); len(got) != 2 {
		t.Fatalf("spawn journal has %d dispatches, want 2 (a completed step ran again)", len(got))
	}
}
