package test

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// A successful answer alone does not prove durability: the original
// checkout must be out of the way before inspecting the replacement.
func reclaimReview(t *testing.T, d *v1Daemon, wi, dir string) {
	t.Helper()
	inst := d.inst
	before := recoveryRunAt(dir)
	if before.Step != "review" || before.Status != "needs_owner" || before.Awaiting != "owner" || before.Session != "" {
		t.Fatalf("expected interrupted review parked for owner: %+v", before)
	}
	var fix struct {
		Step, Status string
		Round        int
	}
	var sealed recoveryRun
	if json.Unmarshal([]byte(inst.bareFileAtMain(t, wi, "run.json")), &sealed) != nil || sealed.WI != wi || sealed.Seq != before.Seq || sealed.Status != before.Status || sealed.Step != "review" {
		t.Fatal("hub lacks the parked review checkpoint")
	}
	if json.Unmarshal([]byte(inst.bareFileAtMain(t, wi, "handoffs.jsonl")), &fix) != nil || fix.Step != "fix" || fix.Status != "done" || fix.Round != 1 {
		t.Fatal("expected exactly one completed fix on hub")
	}
	births := recoveryBirths(t, dir)
	if len(births) != 4 {
		t.Fatalf("got %d step processes before reclaim, want fix and three review crashes", len(births))
	}
	events := d.watch(t, wi).Events
	if len(events) != 11 || events[3].Kind != "decision" || events[10].Kind != "decision" {
		t.Fatalf("expected fix, three consecutive review attempts and park, got %d events", len(events))
	}
	seen := make(map[float64]bool)
	for i, b := range births[1:] {
		start, end := events[4+2*i], events[5+2*i]
		var opened, closed struct{ Step, Session, Cause string }
		eventBody(t, start, &opened)
		eventBody(t, end, &closed)
		pid, _ := b["pid"].(float64)
		if b["wi"] != wi || b["type"] != "spawn" || pid <= 1 || seen[pid] || b["spawn_n"] != float64(3+i) || b["resume"] != (i > 0) {
			t.Fatalf("review attempt %d: pid=%v round=%v resume=%v", i+1, pid, b["spawn_n"], b["resume"])
		}
		seen[pid] = true
		if start.Kind != "step.started" || opened.Step != "review" || opened.Session == "" || opened.Session != b["handle"] || opened.Session != births[1]["handle"] ||
			end.Kind != "step.ended" || closed.Session != opened.Session || closed.Cause != "exit_other" {
			t.Fatalf("review attempt %d: %+v -> %+v", i+1, opened, closed)
		}
	}
	if out := d.pf(t, "answer", wi, "--text", "continue"); !strings.Contains(out, "message") {
		t.Fatalf("answer: %q", out)
	}
	waitUntil(t, 30*time.Second, "dead capsule never quarantined", func() bool {
		entries, err := os.ReadDir(filepath.Dir(dir))
		if err != nil {
			return false
		}
		for _, e := range entries {
			if strings.HasPrefix(e.Name(), wi+".quarantined.") {
				return true
			}
		}
		return false
	})
}

func waitReclaimedReview(t *testing.T, dir string, round int, bound time.Duration) {
	t.Helper()
	waitUntil(t, bound, "review not redispatched", func() bool {
		r := recoveryRunAt(dir)
		births := recoveryBirths(t, dir)
		if r.Round <= round || r.Step != "review" || r.Session == "" || len(births) != 5 {
			return false
		}
		b := births[4]
		return b["type"] == "spawn" && b["spawn_n"] == float64(r.Round) && b["handle"] == r.Session
	})
}

// The tool runs as a direct child of the review harness. Kill that
// process before the hand-off, leaving the station alive to count the exit.
func crashReviewWI(t *testing.T, inst *v1Install, title, authored string) string {
	t.Helper()
	wi := inst.newWI(t, title, nil, nil)
	crash := map[string]any{"id": "review", "run": []string{`kill -KILL "$PPID"`}}
	actions := []map[string]any{recoveryFix(authored), crash, crash, crash, {"id": "review", "ms": 120000}}
	writePlanExtra(t, inst, wi, actions, nil, map[string]any{"project_exit_limit": 3})
	return wi
}

func TestReclaimTaskRepoNotDurable(t *testing.T) {
	inst, remote := newV1InstallTaskRepo(t)
	wi := crashReviewWI(t, inst, "bounded failure then reclaim keeps the task commit", "")
	t.Cleanup(func() { killOrphans(wi) })
	d := newSessionDaemon(t, inst)
	dir := submitSessionPlan(t, d, wi)
	inst.waitWIStatus(t, wi, "parked", 180*time.Second)
	repo := filepath.Join(dir, "repos", "demo-src")
	head := strings.TrimSpace(gitRun(t, repo, "rev-parse", "HEAD"))
	if head == "" || head == remote.head {
		t.Fatalf("fix left no commit: %q, origin %q", head, remote.head)
	}
	work, err := os.ReadFile(filepath.Join(repo, "work.txt"))
	if err != nil || !strings.Contains(string(work), wi) {
		t.Fatalf("missing work.txt before reclaim: %q, %v", work, err)
	}
	if carrier := strings.TrimSpace(gitRun(t, inst.bareRepo(wi), "rev-parse", "refs/pf-task/demo-src")); carrier != head {
		t.Fatalf("carrier %s, want %s", carrier, head)
	}
	round := recoveryRunAt(dir).Round
	reclaimReview(t, d, wi, dir)
	waitUntil(t, 90*time.Second, "reclaimed task repo missing", func() bool { st, err := os.Stat(filepath.Join(repo, ".git")); return err == nil && st.IsDir() })
	waitReclaimedReview(t, dir, round, 120*time.Second)
	if got := strings.TrimSpace(gitRun(t, repo, "rev-parse", "HEAD")); got != head {
		t.Fatalf("reclaimed HEAD %s, want %s (origin %s)", got, head, remote.head)
	}
	if b, err := os.ReadFile(filepath.Join(repo, "work.txt")); err != nil || string(b) != string(work) {
		t.Fatalf("lost committed work: %q, %v", b, err)
	}
	if got := d.watch(t, wi).Execution.Steps["fix"].Status; got != "next" {
		t.Fatalf("fix decision after reclaim: %s", got)
	}
}
