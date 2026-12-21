package test

import (
	"strings"
	"testing"
	"time"
)

// Put the nested repo outside repos/ so the real capsule index sees it.
// Hold review still: only retries of the same sequence measure backoff.
func TestLocalGitlinkPrecheckAndRetryBackoff(t *testing.T) {
	inst := newV1Install(t)
	hold := t.TempDir()
	review := holdAction("review", hold)
	review["run"] = append(review["run"].([]string), `rm -rf poison/.git`)
	review["ms"] = 15000
	poison := `git init -q poison && cd poison && echo inner >inner.txt && git add inner.txt && git -c user.name=fixture -c user.email=fixture@invalid commit -qm inner`
	wi := inst.newWI(t, "embedded repo refused locally; retries back off", []map[string]any{{"id": "fix", "run": []string{poison}}, review}, nil)
	d := newSessionDaemon(t, inst)
	t.Cleanup(func() { killOrphans(wi) })
	dir := submitSessionPlan(t, d, wi)
	// Two project wake windows would exceed the hold deadline. Use the
	// public decision and step tools once the real fix's hand-off lands.
	deadline := time.Now().Add(30 * time.Second)
	waitUntil(t, time.Until(deadline), "fix handoff", func() bool {
		r := recoveryRunAt(dir)
		return r.Step == "fix" && r.Awaiting == "butler" && r.Seq == 3
	})
	d.pf(t, "run", "decide", wi, "--next", "review", "--expect", "fix@1", "--why", "fix handed off")
	d.pf(t, "agent", "start", "--role", "step", wi, "review")
	waitHeld(t, hold, time.Until(deadline))
	if got := strings.TrimSpace(gitRun(t, dir, "-C", "poison", "rev-parse", "--show-prefix")); got != "" {
		t.Fatalf("not a nested repo: %s", got)
	}
	events := func() []recoveryEvent { return recoveryEvents(t, d, "run/default/"+wi) }
	waitUntil(t, 30*time.Second, "no push_poisoned_local", func() bool { return recoveryEventCount(t, d, wi, "push_poisoned_local") > 0 })
	waitUntil(t, 150*time.Second, "a same-sequence retry after two refusals", func() bool {
		var prev recoveryEvent
		n := 0
		for _, e := range events() {
			if e.Kind == "push_failed" {
				t.Fatal("local gitlink refusal misclassified as push_failed")
			}
			if e.Kind != "push_poisoned_local" {
				continue
			}
			if e.Data.Seq == 0 || e.At.IsZero() {
				t.Fatal("refusal missing sequence or timestamp")
			}
			if n >= 2 && prev.Data.Seq == e.Data.Seq {
				if gap, want := e.At.Sub(prev.At), (10*time.Second)<<(n-1); gap < want-time.Second {
					t.Fatalf("refusal %d of seq %d retried after %v, want %v", n, e.Data.Seq, gap, want)
				}
				return true
			}
			prev = e
			n++
		}
		return false
	})
	published := recoveryEventCount(t, d, wi, "published")
	releaseHold(t, hold)
	inst.waitWIStatus(t, wi, "done", 180*time.Second)
	waitUntil(t, 60*time.Second, "cleanup did not recover the chain", func() bool { return recoveryEventCount(t, d, wi, "published") > published })
	inst.waitBareCommits(t, wi, 1, 60*time.Second)
	for _, rev := range strings.Fields(gitRun(t, inst.bareRepo(wi), "rev-list", "main")) {
		for _, line := range strings.Split(gitRun(t, inst.bareRepo(wi), "ls-tree", "-r", rev), "\n") {
			if strings.HasPrefix(line, "160000") {
				t.Fatalf("gitlink in published history at %s: %s", rev, line)
			}
		}
	}
	if !inst.bareHasPath(t, wi, "poison/inner.txt") {
		t.Fatal("formerly embedded file lost")
	}
	checkRecoveryHandoffs(t, d, wi, dir)
}
