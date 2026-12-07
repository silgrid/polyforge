// carries: packages/pf-station/src/analysis/*, internal/aihub/core/lease.go, internal/aihub/core/workitem.go, internal/aihub/server/landinglock.go

package test

// pf246_analysis_round_two_stations_test.go: one analysis round per ticket
// across machines, on processes only — one real AIHub and
// two stations (machines m-a and m-b, each its own data dir, workspace and
// queue), the pf CLI against each station's socket, fakepi's task persona
// holding the analysis open (hold_until) while the other station acts.
//
//   - two `pf file analysis redo` of one ticket, one through each station,
//     started together: exactly one schedules; the other is refused naming
//     the winner's machine and round, and its station runs no task;
//   - a `pf file create` through m-a schedules the analysis; once its first
//     draft is on the ticket and while it still runs, a redo through m-b —
//     which would archive that draft and start a second analysis over it —
//     is refused naming m-a, the ticket unchanged; m-a's second draft then
//     lands under its round;
//   - once m-a's analysis ends its round is released, and the same redo
//     through m-b schedules.

import (
	"encoding/json"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
)

// pf246RoundRe is the round a refusal names (a redo or a create-time round).
var pf246RoundRe = regexp.MustCompile(`analysis round ((?:redo|ana)_[0-9a-f]{16}) of \S+ is held by machine (\S+) until `)

// pf246Redo runs `pf file analysis redo` through one station.
func pf246Redo(t *testing.T, inst *v1Install, d *v1Daemon, wi string) (string, string, int) {
	t.Helper()
	return w286FilePf(t, inst, d.sock, "file", "analysis", "redo", wi)
}

// pf246Tasks answers the analysis tasks of wi one station holds.
func pf246Tasks(t *testing.T, d *v1Daemon, wi string) []w286Task {
	t.Helper()
	raw, err := engineCLI(d.sock, 30*time.Second, "task", "list")
	if err != nil {
		t.Fatalf("pf task list: %v", err)
	}
	var list struct {
		Tasks []w286Task `json:"tasks"`
	}
	if err := json.Unmarshal(raw, &list); err != nil {
		t.Fatalf("pf --json task list: %v (%s)", err, raw)
	}
	var out []w286Task
	for _, tk := range list.Tasks {
		if tk.Spec.AnalysisOf == wi {
			out = append(out, tk)
		}
	}
	return out
}

// pf246Round answers the ticket's analysis round as the AIHub stores it
// (request id and machine; "" when none).
func pf246Round(t *testing.T, inst *v1Install, wi string) (string, string) {
	t.Helper()
	db := w11DB(t, inst)
	defer db.Close()
	var rid, machine string
	if err := db.QueryRow(`SELECT request_id, machine_id FROM leases WHERE kind='analysis' AND key=?1`, wi).Scan(&rid, &machine); err != nil {
		return "", ""
	}
	return rid, machine
}

// pf246Content answers the ticket's content and updated_at.
func pf246Content(t *testing.T, inst *v1Install, wi string) (string, string) {
	t.Helper()
	item, err := inst.client.GetWorkItem(wi)
	if err != nil {
		t.Fatalf("get %s: %v", wi, err)
	}
	c := ""
	if item.Content != nil {
		c = *item.Content
	}
	return c, item.UpdatedAt
}

// pf246Create files one execution ticket through a station and answers its
// id and the analysis notice's state.
func pf246Create(t *testing.T, inst *v1Install, d *v1Daemon, goal, content string) (string, string, string) {
	t.Helper()
	out, errOut, code := w286FilePf(t, inst, d.sock, "--json", "file", "create", "--project", v1Project,
		"--bundle", vehicleLane, "--goal", goal, "--content", content)
	if code != 0 {
		t.Fatalf("pf file create: exit %d\nstdout: %s\nstderr: %s", code, out, errOut)
	}
	var created struct {
		ID string `json:"id"`
	}
	if err := json.Unmarshal([]byte(w113JSONDocOf(out)), &created); err != nil || created.ID == "" {
		t.Fatalf("pf --json file create answered no id: %v\n%s", err, out)
	}
	state, taskID, _, _ := w286AnalysisNote(errOut)
	return created.ID, state, taskID
}

func TestPF246TwoStationsOneAnalysisRound(t *testing.T) {
	inst := newV1Install(t)
	dA := newV1Daemon(t, inst, optMachineID("m-a"))
	dB := newV1Daemon(t, inst, optMachineID("m-b"))
	for _, d := range []*v1Daemon{dA, dB} {
		if err := os.WriteFile(filepath.Join(d.workspace, ".polyforge.yaml"),
			[]byte("steps:\n  e2e:\n    task: { models: ["+w286AnalysisModel+"] }\n"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	tag := strconv.FormatInt(time.Now().UnixNano(), 36)
	hold := filepath.Join(t.TempDir(), "release-the-analyses")
	plan, err := json.Marshal(map[string]any{
		"hold_until":     hold,
		"hold_before":    1,
		"analysis_write": []string{"### 1. 改动范围\n\n- PF246-DRAFT1-" + tag, "### 1. 改动范围\n\n- PF246-DRAFT2-" + tag},
		"report":         "pf246: analysis written",
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(inst.planDir, "task.json"), plan, 0o644); err != nil {
		t.Fatal(err)
	}
	dA.start()
	dB.start()
	accept := "## Acceptance\n\n- AC1 PF246-" + tag + " is analyzed once — carried by fix\n"

	// ① two redos at once, one through each station
	race, state, _ := pf246Create(t, inst, dA, "pf246: the redo race",
		"## 分析\n\n### 1. 改动范围\n\n- the old analysis\n\n"+accept)
	// a ticket that carries its analysis is decided at create, no task scheduled
	if state != "decided" && state != "" {
		t.Fatalf("a ticket that carries its analysis is decided, not analyzed, got %q", state)
	}
	type answer struct {
		stdout, stderr string
		code           int
	}
	answers := make([]answer, 2)
	start := make(chan struct{})
	var wg sync.WaitGroup
	for i, d := range []*v1Daemon{dA, dB} {
		wg.Add(1)
		go func(i int, d *v1Daemon) {
			defer wg.Done()
			<-start
			o, e, c := pf246Redo(t, inst, d, race)
			answers[i] = answer{o, e, c}
		}(i, d)
	}
	close(start)
	wg.Wait()
	won, lost := -1, -1
	for i, a := range answers {
		if a.code == 0 {
			won = i
		} else {
			lost = i
		}
	}
	if won < 0 || lost < 0 {
		t.Fatalf("exactly one redo must schedule: A exit %d (%s%s), B exit %d (%s%s)",
			answers[0].code, answers[0].stdout, answers[0].stderr, answers[1].code, answers[1].stdout, answers[1].stderr)
	}
	machines := []string{"m-a", "m-b"}
	stations := []*v1Daemon{dA, dB}
	roundID, roundMachine := pf246Round(t, inst, race)
	if roundMachine != machines[won] || !strings.HasPrefix(roundID, "redo_") {
		t.Fatalf("the AIHub's round of the ticket is %s on %s, want the winning redo's on %s", roundID, roundMachine, machines[won])
	}
	m := pf246RoundRe.FindStringSubmatch(answers[lost].stderr)
	if m == nil || m[1] != roundID || m[2] != machines[won] {
		t.Fatalf("the refused redo must name the winner's round %s on %s; stderr: %s", roundID, machines[won], answers[lost].stderr)
	}
	if n := len(pf246Tasks(t, stations[lost], race)); n != 0 {
		t.Fatalf("the refused station must run no analysis of the ticket, it holds %d", n)
	}
	waitDeadline(t, 60*time.Second, func() string { return "the winning redo's analysis task never started\n" + stations[won].logTail() },
		func() bool { return len(pf246Tasks(t, stations[won], race)) == 1 })

	// ② a create-time analysis on m-a refuses a redo through m-b while it runs
	fresh, state, taskID := pf246Create(t, inst, dA, "pf246: create versus redo", accept)
	if state != "scheduled" || taskID == "" {
		t.Fatalf("the create-time analysis must schedule on m-a: state %q task %q\n%s", state, taskID, dA.logTail())
	}
	waitDeadline(t, 60*time.Second, func() string { return "m-a's first draft never reached the ticket\n" + dA.logTail() },
		func() bool { c, _ := pf246Content(t, inst, fresh); return strings.Contains(c, "PF246-DRAFT1-"+tag) })
	before, beforeAt := pf246Content(t, inst, fresh)
	_, errOut, code := pf246Redo(t, inst, dB, fresh)
	m = pf246RoundRe.FindStringSubmatch(errOut)
	if code == 0 || m == nil || m[2] != "m-a" || !strings.HasPrefix(m[1], "ana_") {
		t.Fatalf("a redo through m-b while m-a analyzes must be refused naming m-a's round: exit %d stderr %s", code, errOut)
	}
	if after, afterAt := pf246Content(t, inst, fresh); after != before || afterAt != beforeAt {
		t.Fatalf("the refused redo changed the ticket:\n%s\n→\n%s", before, after)
	}

	// ③ the analyses end: their rounds go with them, and m-b's redo now schedules
	if err := os.WriteFile(hold, []byte("go\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	waitDeadline(t, 120*time.Second, func() string { return "m-a's create-time analysis never completed\n" + dA.logTail() },
		func() bool {
			for _, tk := range pf246Tasks(t, dA, fresh) {
				if tk.ID == taskID && tk.State == "completed" {
					return true
				}
			}
			return false
		})
	if c, _ := pf246Content(t, inst, fresh); !strings.Contains(c, "PF246-DRAFT2-"+tag) || strings.Contains(c, "## 历次分析") {
		t.Fatalf("m-a's second draft must land under its round, nothing archived over it:\n%s", c)
	}
	waitDeadline(t, 30*time.Second, func() string { return "m-b's redo after the round ended: " + errOut + "\n" + dA.logTail() },
		func() bool {
			_, errOut, code = pf246Redo(t, inst, dB, fresh)
			return code == 0
		})
	if rid, machine := pf246Round(t, inst, fresh); machine != "m-b" || !strings.HasPrefix(rid, "redo_") {
		t.Fatalf("after m-b's redo the ticket's round is %s on %s, want m-b's redo round", rid, machine)
	}
}
