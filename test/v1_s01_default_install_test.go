package test

import (
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
)

// These callers need the actual submit reply, not only a successful exit.
func submitAcceptedSession(t *testing.T, d *v1Daemon, wi string, fix map[string]any) string {
	t.Helper()
	writePlanExtra(t, d.inst, wi, nil, nil, map[string]any{
		"session_turn": true,
		"by_step": map[string][]map[string]any{
			"fix":    {fix},
			"review": {{"id": "review"}},
		},
	})
	d.start()
	if out := d.pf(t, "submit", wi); !strings.Contains(out, "accepted") {
		t.Fatalf("submit answer: %q", out)
	}
	return filepath.Join(d.dataDir, "cells", "default", "capsules", wi)
}

// Decisions consume rounds too. Match both handoffs to the dispatched
// sessions and the guard's ordered start/finish events, not just the last one.
func checkSealedSession(t *testing.T, d *v1Daemon, wi, dir string, bound time.Duration) []string {
	t.Helper()
	type sessionRun struct {
		WI, Status, Session string
		Seq                 int64
		Rework              *int
		Lane                struct{ Header struct{ Lane string } }
	}
	var run sessionRun
	waitUntil(t, bound, "run never reached done", func() bool {
		run = sessionRun{}
		b, err := os.ReadFile(filepath.Join(dir, "run.json"))
		return err == nil && json.Unmarshal(b, &run) == nil && run.Status == "done"
	})
	snap := d.watch(t, wi)
	if run.WI != wi || run.Session != "" || run.Lane.Header.Lane != vehicleLane || run.Seq < 4 || snap.LastSeq != run.Seq || snap.Execution.WorkflowStatus != "done" {
		t.Fatalf("sealed run %s status=%s session=%q seq=%d; watch=%s seq=%d", run.WI, run.Status, run.Session, run.Seq, snap.Execution.WorkflowStatus, snap.LastSeq)
	}
	data, err := os.ReadFile(filepath.Join(dir, "handoffs.jsonl"))
	if err != nil {
		t.Fatal(err)
	}
	lines := strings.Split(strings.TrimSuffix(string(data), "\n"), "\n")
	if len(lines) != 2 {
		t.Fatalf("got %d handoffs, want fix and review", len(lines))
	}
	var kinds []string
	for i, e := range snap.Events {
		if e.Seq != int64(i+1) {
			t.Fatalf("event %d has sequence %d", i, e.Seq)
		}
		kinds = append(kinds, e.Kind)
	}
	if strings.Join(kinds, ",") != "run.opened,step.started,step.handed_off,decision,step.started,step.handed_off,decision" {
		t.Fatalf("unexpected run lifecycle (no recovery expected): %v", kinds)
	}
	if run.Rework == nil || *run.Rework != 0 {
		t.Error("expected a recorded, unused rework budget")
	}
	var sessions []string
	var consumed time.Duration
	for i, step := range []string{"fix", "review"} {
		var h struct {
			Step, Session, Status, Body string
			Round                       int
		}
		if err := json.Unmarshal([]byte(lines[i]), &h); err != nil {
			t.Fatal(err)
		}
		start, end := snap.Events[1+3*i], snap.Events[2+3*i]
		var opened, closed struct{ Session, Step string }
		var decision struct{ Action, Target string }
		eventBody(t, start, &opened)
		eventBody(t, end, &closed)
		eventBody(t, snap.Events[3+3*i], &decision)
		if step == "fix" {
			if decision.Action != "next" || decision.Target != "review" || snap.Execution.Steps[step].Status != decision.Action {
				t.Errorf("%s decision %+v, watch %+v", step, decision, snap.Execution.Steps[step])
			}
		} else if decision.Action != "done" || snap.Execution.Steps[step].Status != "done" {
			t.Errorf("%s decision %+v, watch %+v", step, decision, snap.Execution.Steps[step])
		}
		if h.Step != step || h.Status != "done" || h.Round != 1+2*i || h.Body != step+" completed." ||
			h.Session == "" || contains(sessions, h.Session) || opened.Step != step || opened.Session != h.Session || closed.Session != h.Session {
			t.Errorf("dispatch %d (%s): handoff %+v, opened %+v, closed %+v", i+1, step, h, opened, closed)
		}
		sessions = append(sessions, h.Session)
		begin, err1 := time.Parse(time.RFC3339Nano, start.At)
		finish, err2 := time.Parse(time.RFC3339Nano, end.At)
		if err1 != nil || err2 != nil || !finish.After(begin) {
			t.Errorf("%s missing elapsed time: start=%s end=%s", step, start.At, end.At)
		}
		consumed += finish.Sub(begin)
	}
	if consumed <= 0 || consumed > bound {
		t.Errorf("steps consumed %s within a %s run", consumed, bound)
	}
	return sessions
}

func TestDefaultInstallSmoke(t *testing.T) { // suite: kill9
	inst, remote := newV1InstallTaskRepo(t)
	wi := inst.newWI(t, "smoke the default install end to end", nil, nil)
	d := newSessionDaemon(t, inst)
	hold := t.TempDir()
	capDir := submitAcceptedSession(t, d, wi, holdAction("fix", hold))
	waitHeld(t, hold, 60*time.Second)
	waitUntil(t, 30*time.Second, "the job never started running", func() bool {
		for _, j := range d.status(t).Jobs {
			if j.WorkItemID == wi && j.Status == "running" {
				return true
			}
		}
		return false
	})
	sess := inst.sessionOf(t, wi)
	if sess.Fingerprint == "" || sess.Machine != "m-e2e" {
		t.Fatalf("running work item carries no session block: %+v", sess)
	}
	rawID, err := os.ReadFile(filepath.Join(capDir, "capsule.json"))
	var idnMap map[string]any
	if err != nil {
		t.Errorf("capsule.json: %v", err)
	} else if err := json.Unmarshal(rawID, &idnMap); err != nil {
		t.Errorf("capsule.json unparsable: %v", err)
	}
	for _, gone := range []string{"generation", "attempt_id"} {
		if _, ok := idnMap[gone]; ok {
			t.Errorf("capsule.json carries lineage key %q", gone)
		}
	}
	if idnMap["work_item_id"] != wi || idnMap["bundle_name"] != vehicleLane {
		t.Errorf("capsule identity wrong: %v", idnMap)
	}
	repoDir := filepath.Join(capDir, "repos", "demo-src")
	if _, err := os.Stat(filepath.Join(repoDir, ".git")); err != nil {
		t.Fatalf("task repo not cloned into the capsule: %v", err)
	}
	if b, err := os.ReadFile(filepath.Join(repoDir, "hello.txt")); err != nil || string(b) != "hello\n" {
		t.Fatalf("cloned task repo content wrong: %q, %v", b, err)
	}
	repos, _ := idnMap["repos"].(map[string]any)
	if got, _ := repos["demo-src"].(string); got != remote.head {
		t.Errorf("capsule baseline for demo-src = %q, want remote HEAD %q", got, remote.head)
	}
	if _, err := os.Stat(filepath.Join(capDir, "lane", "LANE.md")); err != nil {
		t.Fatalf("materialized bundle missing: %v", err)
	}
	releaseHold(t, hold)
	sessions := checkSealedSession(t, d, wi, capDir, 60*time.Second)
	inst.waitWIStatus(t, wi, "done", 60*time.Second)
	if sess2 := inst.sessionOf(t, wi); sess2.Fingerprint != "" {
		t.Fatalf("wrapped work item still names session %q", sess2.Fingerprint)
	}
	if st := d.status(t); len(st.Jobs) != 0 {
		t.Fatalf("daemon still holds jobs after wrap: %+v", st.Jobs)
	}
	waitUntil(t, 10*time.Second, "step processes survived the wrap", func() bool {
		return len(orphanPIDs(wi)) == 0
	})
	log, err := os.ReadFile(d.logPath)
	if err != nil || !strings.Contains(string(log), wi+" published ") || strings.Contains(string(log), "needs_recovery") {
		t.Errorf("want a published capsule and no needs_recovery event for %s (%v)", wi, err)
	}
	if n := inst.bareCommitCount(t, wi); n < 2 {
		t.Errorf("sealed chain too short before restart: %d commits", n)
	}
	if inst.bareHasPath(t, wi, "repos") {
		t.Error("task repos entered capsule history before restart")
	}
	ledger, err := os.ReadFile(filepath.Join(capDir, "ledger.jsonl"))
	if err != nil {
		t.Fatal(err)
	}
	d.crash()
	d.start()
	time.Sleep(5 * time.Second) // allow a duplicate dispatch to surface
	if after := checkSealedSession(t, d, wi, capDir, 60*time.Second); !slices.Equal(after, sessions) {
		t.Errorf("restart changed dispatches: %v -> %v", sessions, after)
	}
	if again, err := os.ReadFile(filepath.Join(capDir, "ledger.jsonl")); err != nil || !slices.Equal(again, ledger) {
		t.Errorf("restart changed the finished run's ledger (%v)", err)
	}
	if st := d.status(t); len(st.Jobs) != 0 {
		t.Errorf("restart resurrected sealed jobs: %+v", st.Jobs)
	}
	inst.waitBareCommits(t, wi, 2, 40*time.Second)
	if n := inst.bareCommitCount(t, wi); n < 2 {
		t.Fatalf("sealed chain too short: %d commits", n)
	}
	if inst.bareHasPath(t, wi, "repos") {
		t.Fatal("capsule chain must not carry repos/ (gitignored, own .git)")
	}
	waitUntil(t, 30*time.Second, "sealed chain never carried run.json", func() bool {
		return inst.bareHasPath(t, wi, "run.json")
	})
	var sealed struct{ WI, Status string }
	if err := json.Unmarshal([]byte(inst.bareFileAtMain(t, wi, "run.json")), &sealed); err != nil || sealed.WI != wi || sealed.Status != "done" {
		t.Fatalf("wrong run.json at main: %+v (%v)", sealed, err)
	}
	for _, id := range sessions {
		path := "session/" + id + ".jsonl"
		if !inst.bareHasPath(t, wi, path) || strings.TrimSpace(inst.bareFileAtMain(t, wi, path)) == "" {
			t.Errorf("sealed chain misses the harness transcript %s", path)
		}
	}
}
