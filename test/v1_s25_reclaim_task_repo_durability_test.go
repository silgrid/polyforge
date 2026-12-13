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
	if n := len(recoveryBirths(t, dir)); n != 4 {
		t.Fatalf("got %d step processes before reclaim, want fix and three review crashes", n)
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

// The tool runs as a direct child of the review harness. Kill that
// process before handoff, leaving the station alive to count the exit.
func crashReviewPlan(authored string) []map[string]any {
	crash := map[string]any{"id": "review", "run": []string{`kill -KILL "$PPID"`}}
	return []map[string]any{recoveryFix(authored), crash, crash, crash, {"id": "review", "ms": 120000}}
}

func TestReclaimTaskRepoNotDurable(t *testing.T) {
	inst, remote := newV1InstallTaskRepo(t)
	wi := inst.newWI(t, "bounded failure then reclaim keeps the task commit", crashReviewPlan(""), nil)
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
	waitUntil(t, 120*time.Second, "review not redispatched", func() bool {
		r := recoveryRunAt(dir)
		return r.Round > round && r.Step == "review" && r.Session != "" && len(recoveryBirths(t, dir)) == 5
	})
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
